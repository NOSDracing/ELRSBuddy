// ardupilot.js — receiver flashing through ArduPilot serial passthrough.
//
//  1. Find the receiver's UART: the SERIALn port with SERIALn_PROTOCOL = 23 (RCIN).
//  2. Journal the original values of everything we will touch (journal.js).
//  3. Release the port from RC input (SERIALn_PROTOCOL → MAVLink2 or None),
//     set SERIALn_BAUD 420 (older firmware uses it for passthrough), set
//     SERIAL_PASS1 0 (USB) and SERIAL_PASSTIMO, reboot so the protocol
//     change takes effect.
//  4. SERIAL_PASS2 = n. ArduPilot starts relaying USB ↔ SERIALn one second
//     later, copying the USB host's baud and parity onto SERIALn.
//  5. Flash the receiver (rx.js).
//  6. Stop sending. After SERIAL_PASSTIMO seconds without USB data ArduPilot
//     ends passthrough on its own and MAVLink comes back.
//  7. Write the journaled values back, verify, reboot.

import { MavSession, MAV_AUTOPILOT_ARDUPILOTMEGA, MAV_PARAM_TYPE, fmtVal } from './mavlink.js';
import { sleep } from './serial.js';
import { saveJournal, updateJournal, clearJournal, loadJournal } from './journal.js';
import { flashReceiver } from './rx.js';

export const RCIN = 23;
export const MIN_TIMEOUT_S = 10;
export const MAX_SERIAL = 9;
export const PROTOCOLS = {
  '-1': 'None', 1: 'MAVLink1', 2: 'MAVLink2', 3: 'FrSky D', 4: 'FrSky SPort', 5: 'GPS', 7: 'Alexmos',
  8: 'SToRM32', 9: 'Rangefinder', 10: 'FrSky SPort Passthrough', 11: 'Lidar360', 13: 'Beacon',
  14: 'Volz', 15: 'SBus servo', 16: 'ESC telemetry', 17: 'Devo telemetry', 18: 'OpticalFlow',
  19: 'RobotisServo', 20: 'NMEA output', 21: 'WindVane', 22: 'SLCAN', 23: 'RCIN', 24: 'EFI',
  25: 'LTM', 26: 'RunCam', 27: 'HottTelem', 28: 'Scripting', 29: 'Crossfire VTX', 30: 'Generator',
  31: 'Winch', 32: 'MSP', 33: 'DJI FPV', 34: 'AirSpeed', 35: 'ADSB', 36: 'AHRS', 37: 'SmartAudio',
  38: 'FETtecOneWire', 39: 'Torqeedo', 40: 'AIS', 41: 'CoDevESC', 42: 'DisplayPort', 43: 'MAVLink High Latency',
  44: 'IRC Tramp', 45: 'DDS XRCE', 46: 'IMUDATA', 48: 'PPP', 49: 'i-BUS Telemetry', 50: 'IOMCU',
};
export const protoName = (v) => PROTOCOLS[String(v)] || `protocol ${v}`;
const OPT_INVERT = 0x3, OPT_HALFDUPLEX = 0x4, OPT_SWAP = 0x8;

export function describeOptions(v) {
  const bits = [];
  if (v & 1) bits.push('RX inverted');
  if (v & 2) bits.push('TX inverted');
  if (v & OPT_HALFDUPLEX) bits.push('half-duplex');
  if (v & OPT_SWAP) bits.push('TX/RX swapped');
  return bits.length ? bits.join(', ') : 'full-duplex, not inverted';
}

const baudFromParam = (v) => {
  const map = { 1: 1200, 2: 2400, 4: 4800, 9: 9600, 19: 19200, 38: 38400, 57: 57600, 100: 100000, 111: 111100, 115: 115200, 230: 230400, 256: 256000, 460: 460800, 500: 500000, 921: 921600, 1500: 1500000, 2000: 2000000 };
  if (map[v]) return map[v];
  return v > 2000 ? v : v * 1000;
};

// ---------------------------------------------------------------- scan

export async function apScan(link, ui, { mav: given } = {}) {
  const mav = given || new MavSession(link, { log: ui.log, dbg: ui.dbg });
  try {
    const hb = await mav.waitHeartbeat(1500);
    if (!hb) return null;
    const sysid = mav.target.sys;
    ui.dbg(`Heartbeat from system ${sysid} component ${mav.target.comp} (autopilot ${hb.autopilot}, type ${hb.type})`);
    if (hb.autopilot !== MAV_AUTOPILOT_ARDUPILOTMEGA) ui.warn(`MAVLink autopilot type ${hb.autopilot} is not ArduPilot. Passthrough parameters may not exist.`);

    const protoNames = [];
    for (let n = 1; n <= MAX_SERIAL; n++) protoNames.push(`SERIAL${n}_PROTOCOL`);
    const got = await mav.getParams([...protoNames, 'SERIAL_PASS1', 'SERIAL_PASS2', 'SERIAL_PASSTIMO']);
    if (!got.has('SERIAL_PASS2')) throw new Error('This firmware has no SERIAL_PASS2 parameter (serial passthrough is missing or the parameter list did not load).');

    const ports = [];
    for (let n = 1; n <= MAX_SERIAL; n++) {
      const p = got.get(`SERIAL${n}_PROTOCOL`);
      if (p) ports.push({ n, protocol: Math.round(p.value) });
    }
    const extra = await mav.getParams(ports.flatMap((p) => [`SERIAL${p.n}_BAUD`, `SERIAL${p.n}_OPTIONS`]));
    for (const p of ports) {
      const b = extra.get(`SERIAL${p.n}_BAUD`);
      const o = extra.get(`SERIAL${p.n}_OPTIONS`);
      p.baudParam = b ? Math.round(b.value) : null;
      p.options = o ? Math.round(o.value) : 0;
    }
    const rcin = ports.filter((p) => p.protocol === RCIN).map((p) => p.n);
    return {
      fw: 'ardupilot',
      sysid,
      armed: hb.armed,
      ports,
      rcin,
      pass1: Math.round(got.get('SERIAL_PASS1')?.value ?? 0),
      pass2: Math.round(got.get('SERIAL_PASS2').value),
      passtimo: Math.round(got.get('SERIAL_PASSTIMO')?.value ?? 15),
    };
  } finally {
    if (!given) await mav.stop();
  }
}

// ---------------------------------------------------------------- flash

// fc: { link, reconnect(): Promise<Link> }, ui: logging/progress/steps
export async function apFlash(fc, ui, fw, opts) {
  const { port: n, release = 'mavlink' } = opts;
  // the quiet gaps (passthrough start, bootloader entry, flash erase) must fit inside the timeout
  const timeoutS = Math.min(120, Math.max(MIN_TIMEOUT_S, Math.round(opts.timeoutS || 20)));
  const P = `SERIAL${n}_`;
  const releaseValue = release === 'none' ? -1 : 2;
  let mav = new MavSession(fc.link, { log: ui.log, dbg: ui.dbg });
  let changed = false;
  let protocolChanged = false;

  try {
    // ---- scan / checks
    ui.step('scan', 'active');
    const hb = await mav.waitHeartbeat(4000);
    if (!hb) throw new Error('No MAVLink heartbeat from the FC. If a passthrough session is still running, wait for its timeout or replug the FC.');
    if (hb.armed) throw new Error('The vehicle is armed. Disarm before flashing the receiver.');
    const names = [`${P}PROTOCOL`, `${P}BAUD`, 'SERIAL_PASS1', 'SERIAL_PASS2', 'SERIAL_PASSTIMO'];
    const orig = await mav.getParams(names);
    const missing = names.filter((x) => !orig.has(x));
    if (missing.length) throw new Error(`Could not read ${missing.join(', ')} from the FC`);
    const o = (k) => Math.round(orig.get(k).value);
    ui.log(`SERIAL${n}: ${protoName(o(`${P}PROTOCOL`))}, baud param ${o(`${P}BAUD`)}; SERIAL_PASS1 ${o('SERIAL_PASS1')}, SERIAL_PASS2 ${o('SERIAL_PASS2')}, SERIAL_PASSTIMO ${o('SERIAL_PASSTIMO')}`);
    if (o('SERIAL_PASS2') !== -1) ui.warn(`SERIAL_PASS2 is already ${o('SERIAL_PASS2')}. It will be put back afterwards.`);
    ui.step('scan', 'done', `SERIAL${n} · ${protoName(o(`${P}PROTOCOL`))}`);

    // ---- plan + journal
    ui.step('save', 'active');
    const plan = [];
    if (release !== 'skip' && o(`${P}PROTOCOL`) !== releaseValue) plan.push([`${P}PROTOCOL`, releaseValue]);
    if (o(`${P}BAUD`) !== 420 && o(`${P}BAUD`) !== 420000) plan.push([`${P}BAUD`, 420]);
    if (o('SERIAL_PASSTIMO') !== timeoutS) plan.push(['SERIAL_PASSTIMO', timeoutS]);
    if (o('SERIAL_PASS1') !== 0) plan.push(['SERIAL_PASS1', 0]);
    protocolChanged = plan.some(([k]) => k === `${P}PROTOCOL`);

    const original = {};
    for (const k of [...plan.map(([k]) => k), 'SERIAL_PASS2']) {
      const p = orig.get(k);
      original[k] = { value: Math.round(p.value), type: p.type || MAV_PARAM_TYPE.INT8 };
    }
    saveJournal({
      startedAt: new Date().toISOString(),
      device: fc.link.identity(),
      deviceName: fc.link.describe(),
      sysid: mav.target.sys,
      port: n,
      original,
      protocolChanged,
      timeoutS,
      stage: 'saved',
    });
    ui.ok(`Saved the original settings: ${Object.entries(original).map(([k, v]) => `${k}=${v.value}`).join(', ')}`);
    ui.step('save', 'done', `${Object.keys(original).length} values`);

    // ---- apply
    ui.step('release', 'active');
    for (const [k, v] of plan) {
      ui.log(`Setting ${k} = ${v}`);
      changed = true;
      await mav.setParam(k, v, original[k].type);
    }
    updateJournal({ stage: 'changed' });

    if (protocolChanged) {
      ui.log('Rebooting the FC so the port change takes effect…');
      ui.progress.start('Rebooting FC', 0);
      await mav.reboot().catch((e) => { throw e; });
      await mav.stop();
      await fc.reconnect();
      mav = new MavSession(fc.link, { log: ui.log, dbg: ui.dbg });
      const hb2 = await mav.waitHeartbeat(12000);
      if (!hb2) throw new Error('The FC did not come back after rebooting');
      const now = await mav.getParam(`${P}PROTOCOL`);
      if (!now || Math.round(now.value) !== releaseValue) throw new Error(`${P}PROTOCOL did not stick after the reboot`);
      ui.ok(`FC back up. SERIAL${n} is now ${protoName(releaseValue)}.`);
    }
    ui.step('release', 'done', protocolChanged ? `${protoName(releaseValue)} + reboot` : 'no reboot needed');

    // ---- passthrough
    ui.step('passthrough', 'active');
    ui.progress.start('Starting passthrough', 0);
    await mav.waitHeartbeat(4000);
    updateJournal({ stage: 'passthrough' });
    ui.log(`Setting SERIAL_PASS2 = ${n} (USB ↔ SERIAL${n})`);
    await mav.setParam('SERIAL_PASS2', n, original.SERIAL_PASS2.type);
    // ArduPilot waits 1 s before taking the ports; MAVLink on this USB port stops then.
    const tPass = performance.now();
    for (;;) {
      await sleep(200);
      const el = performance.now() - tPass;
      const quiet = !mav.lastHeartbeat || performance.now() - mav.lastHeartbeat.at > 1500;
      if (el > 1200 && quiet) break;
      if (el > 4500) throw new Error('MAVLink is still running on this USB port, so passthrough did not take it over. Connect to the FC\'s first USB serial port (SERIAL0).');
    }
    await mav.stop();
    mav = null;
    await fc.link.drain(150);
    ui.ok(`Passthrough active: USB ↔ SERIAL${n} at 420000 baud`);
    ui.step('passthrough', 'done', `USB ↔ SERIAL${n}`);

    // ---- receiver
    const rx = await flashReceiver(fc.link, fw, ui);

    // ---- leave passthrough
    await leavePassthrough(fc, ui, timeoutS);

    // ---- restore
    await apRestore(fc, ui, loadJournal());
    return rx;
  } catch (e) {
    if (mav) await mav.stop();
    if (!changed && loadJournal()?.stage === 'saved') clearJournal();
    if (changed || loadJournal()?.stage === 'passthrough') {
      ui.err(`${e.message || e}`);
      ui.warn('Trying to put the FC settings back…');
      try {
        if (!fc.link.isOpen) await fc.reconnect();
        await leavePassthrough(fc, ui, timeoutS, { quiet: true });
        await apRestore(fc, ui, loadJournal());
      } catch (e2) {
        ui.err(`Automatic restore failed: ${e2.message || e2}. The original values are saved; use the Restore tab once the FC answers again.`);
      }
      e.reported = true;
    }
    throw e;
  }
}

// Wait, silently, for ArduPilot's passthrough timeout. Any byte we send from
// USB would restart its timer, so this only listens.
export async function leavePassthrough(fc, ui, timeoutS, { quiet = false } = {}) {
  ui.step('exit', 'active');
  const mav = new MavSession(fc.link, { log: ui.log, dbg: ui.dbg });
  try {
    if (!quiet) ui.log(`Waiting for the FC to end passthrough (SERIAL_PASSTIMO ${timeoutS} s after the last USB data)…`);
    const total = timeoutS + 20;
    ui.progress.start('Waiting for passthrough timeout', total);
    const t0 = performance.now();
    let hb = null;
    while (!hb) {
      const el = (performance.now() - t0) / 1000;
      if (el > total) break;
      ui.progress.set(el);
      ui.progress.label(`Waiting for passthrough timeout · ${Math.max(0, Math.ceil(timeoutS - el))} s`);
      hb = await mav.waitHeartbeat(1000);
      if (!fc.link.isOpen) throw new Error('Lost the USB connection while waiting for the FC');
    }
    if (!hb) throw new Error('The FC did not return to MAVLink after the passthrough timeout. Replug the FC, then use the Restore tab.');
    ui.ok('Passthrough ended, MAVLink is back');
    ui.step('exit', 'done');
  } finally {
    await mav.stop();
  }
}

// ---------------------------------------------------------------- restore

export async function apRestore(fc, ui, journal, { reboot = true } = {}) {
  if (!journal) { ui.log('Nothing to restore.'); return false; }
  ui.step('restore', 'active');
  const mav = new MavSession(fc.link, { log: ui.log, dbg: ui.dbg });
  try {
    const hb = await mav.waitHeartbeat(5000);
    if (!hb) throw new Error('No MAVLink heartbeat. If passthrough is still running, wait for its timeout or replug the FC, then try again.');
    if (journal.sysid && mav.target.sys !== journal.sysid) ui.warn(`This FC is system ${mav.target.sys}; the saved session was for system ${journal.sysid}.`);
    const entries = Object.entries(journal.original);
    // SERIAL_PASS2 last: putting back a persistent passthrough would cut MAVLink
    entries.sort(([a], [b]) => (a === 'SERIAL_PASS2') - (b === 'SERIAL_PASS2'));
    ui.progress.start('Restoring FC settings', entries.length);
    let i = 0;
    for (const [k, p] of entries) {
      if (k === 'SERIAL_PASS2' && p.value !== -1) ui.warn(`SERIAL_PASS2 was ${p.value} before; putting it back starts passthrough again.`);
      ui.log(`Restoring ${k} = ${p.value}`);
      await mav.setParam(k, p.value, p.type);
      ui.progress.set(++i);
    }
    const check = await mav.getParams(entries.map(([k]) => k).filter((k) => k !== 'SERIAL_PASS2'));
    for (const [k, p] of entries) {
      if (k === 'SERIAL_PASS2') continue;
      const v = check.get(k);
      if (!v || Math.round(v.value) !== p.value) throw new Error(`Read-back of ${k} gave ${v ? fmtVal(v.value) : 'nothing'}, expected ${p.value}`);
    }
    clearJournal();
    ui.ok('Original FC settings restored and verified');
    if (reboot && journal.protocolChanged) {
      ui.log('Rebooting the FC so RC input takes the port back…');
      try { await mav.reboot(); } catch (e) { ui.warn(`Reboot command: ${e.message}. Power-cycle the FC.`); }
    }
    ui.step('restore', 'done');
    return true;
  } finally {
    await mav.stop();
  }
}

export async function apReboot(link, ui) {
  const mav = new MavSession(link, { log: ui.log, dbg: ui.dbg });
  try {
    if (!(await mav.waitHeartbeat(3000))) throw new Error('No MAVLink heartbeat');
    await mav.reboot();
    ui.ok('Reboot command sent');
  } finally { await mav.stop(); }
}

export { baudFromParam, OPT_INVERT, OPT_HALFDUPLEX };
