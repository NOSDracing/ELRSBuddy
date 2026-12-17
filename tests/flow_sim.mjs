// flow_sim.mjs — end-to-end: ArduPilot passthrough flash of an STM32 ELRS
// receiver against the simulators, including journaling and restore.
//   node tests/flow_sim.mjs [-v]
import { SimFC, SimStm32Rx, memLocalStorage } from './sim.mjs';

globalThis.localStorage = memLocalStorage();
const { Link, sleep } = await import('../src/js/serial.js');
const { apScan, apFlash, apRestore } = await import('../src/js/ardupilot.js');
const { loadFirmware } = await import('../src/js/firmware.js');
const { loadJournal } = await import('../src/js/journal.js');
const { FLASH_BAUD } = await import('../src/js/elrs.js');

const VERBOSE = process.argv.includes('-v');
let failures = 0;
const check = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); if (!cond) failures++; };

function makeUi() {
  const lines = [];
  const L = (lvl) => (m) => { lines.push(`${lvl} ${m}`); if (VERBOSE || lvl === 'ERR') console.log(`   ${lvl} ${m}`); };
  const steps = {};
  return {
    lines,
    log: L('   '), ok: L(' OK'), warn: L('WRN'), err: L('ERR'), dbg: L('dbg'),
    steps,
    step: (id, st) => { steps[id] = st; },
    progress: { start() {}, ensure() {}, label() {}, set() {}, indeterminate() {}, finish() {} },
  };
}

// STM32 app image: vector table + ELRS config magic + filler
function stm32Image(size = 5000) {
  const d = new Uint8Array(size);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, 0x20005000, true);
  dv.setUint32(4, 0x08004135, true);
  d.set([0xbe, 0xef, 0xba, 0xbe, 0xca, 0xfe, 0xf0, 0x0d], 0x200);
  for (let i = 0x210; i < size; i++) d[i] = (i * 7) & 0xff;
  return d;
}

async function setup(opts = {}) {
  const rx = new SimStm32Rx({ log: VERBOSE ? (m) => console.log('   ' + m) : () => {}, ...opts.rx });
  const fcSim = new SimFC({ rx, log: VERBOSE ? (m) => console.log('   ' + m) : () => {} });
  const link = new Link(fcSim.newPort(), 'webserial');
  await link.open(FLASH_BAUD);
  const fc = {
    link,
    async reconnect() {
      try { await this.link.close(); } catch { /* */ }
      for (let i = 0; i < 60; i++) {
        await sleep(250);
        if (!fcSim.up) continue;
        const l = new Link(fcSim.newPort(), 'webserial');
        try { await l.open(FLASH_BAUD); this.link = l; return l; } catch { /* */ }
      }
      throw new Error('sim FC never came back');
    },
  };
  return { rx, fcSim, fc };
}

// ---------------------------------------------------------------- happy path
{
  console.log('\n# ArduPilot → STM32 receiver, release = MAVLink2');
  const { rx, fcSim, fc } = await setup();
  const ui = makeUi();
  const t0 = Date.now();
  const info = await apScan(fc.link, ui);
  check(info && info.rcin.length === 1 && info.rcin[0] === 3, `scan finds RCIN on SERIAL3 (got ${JSON.stringify(info?.rcin)})`);
  check(info.passtimo === 15 && info.pass2 === -1, 'scan reads passthrough params');

  const data = stm32Image();
  const fw = await loadFirmware('sim_rx.bin', data);
  check(fw.kind === 'stm32' && !fw.blocking, 'firmware recognised as STM32 app image');

  const res = await apFlash(fc, ui, fw, { port: 3, release: 'mavlink', timeoutS: 10 });
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  check(!!rx.flashedImage, 'receiver got an image');
  check(rx.flashedImage && rx.flashedImage.length === Math.ceil(data.length / 128) * 128, 'image length = padded blocks');
  check(rx.flashedImage && data.every((b, i) => rx.flashedImage[i] === b), 'image bytes match the file');
  check(rx.badBaud === 0, 'receiver never saw bytes at the wrong baud');
  check(fcSim.passSessions.length === 1 && fcSim.passSessions[0].rcinActive === false, 'passthrough ran with RC input released');
  check(res.target === 'SIM_STM32_900_RX', `receiver target reported (${res.target})`);
  const P = (k) => fcSim.params.get(k).v;
  check(P('SERIAL3_PROTOCOL') === 23 && P('SERIAL3_BAUD') === 57 && P('SERIAL_PASSTIMO') === 15 && P('SERIAL_PASS1') === 0 && P('SERIAL_PASS2') === -1, 'all params restored to originals');
  check(loadJournal() === null, 'journal cleared after verified restore');
  await sleep(1500);
  check(fcSim.reboots === 2, `FC rebooted twice (release + final), got ${fcSim.reboots}`);
  check(Object.values(ui.steps).every((s) => s === 'done'), `all steps done ${JSON.stringify(ui.steps)}`);
  console.log(`   (took ${secs} s)`);
  fcSim.stop();
  await fc.link.close();
}

// ---------------------------------------------------------------- skip release + corrupted block retry
{
  console.log('\n# release = skip, one corrupted XMODEM block');
  const { rx, fcSim, fc } = await setup({ rx: { corruptBlock: 5 } });
  const ui = makeUi();
  const data = stm32Image(3000);
  const fw = await loadFirmware('sim_rx.bin', data);
  await apFlash(fc, ui, fw, { port: 3, release: 'skip', timeoutS: 10 });
  check(rx.flashedImage && data.every((b, i) => rx.flashedImage[i] === b), 'image correct after a NAK + resend');
  check(ui.lines.some((l) => /block 5\/\d+ NAK/.test(l)), 'NAK was logged and the block resent');
  check(fcSim.reboots === 0, `no reboot when not releasing the port (got ${fcSim.reboots})`);
  check(fcSim.params.get('SERIAL_PASSTIMO').v === 15 && fcSim.params.get('SERIAL3_BAUD').v === 57, 'params restored');
  fcSim.stop();
  await fc.link.close();
}

// ---------------------------------------------------------------- receiver silent → auto restore
{
  console.log('\n# receiver never answers → error, automatic restore');
  const { rx, fcSim, fc } = await setup();
  rx.fromFc = () => {}; // dead receiver
  const ui = makeUi();
  const fw = await loadFirmware('sim_rx.bin', stm32Image(1000));
  let err = null;
  // fewer bootloader attempts would be nicer for test time; the real default is 10 × 2 s
  try { await apFlash(fc, ui, fw, { port: 3, release: 'none', timeoutS: 10 }); } catch (e) { err = e; }
  check(err && /did not enter its bootloader/.test(err.message), `flash fails with a clear error (${err?.message?.slice(0, 60)}…)`);
  check(fcSim.params.get('SERIAL3_PROTOCOL').v === 23 && fcSim.params.get('SERIAL_PASSTIMO').v === 15, 'automatic restore put the params back');
  check(loadJournal() === null, 'journal cleared after automatic restore');
  fcSim.stop();
  await fc.link.close();
}

// ---------------------------------------------------------------- interrupted session → restore from journal
{
  console.log('\n# interrupted session restored later from the journal');
  const { fcSim, fc } = await setup();
  const ui = makeUi();
  const fw = await loadFirmware('sim_rx.bin', stm32Image(1000));
  // pull the plug right after the FC parameters change
  const origSet = fcSim.fromUsb.bind(fcSim);
  let sets = 0;
  fcSim.fromUsb = (b) => { origSet(b); if (b[0] === 0xfe && b[5] === 23 && ++sets === 2) { setTimeout(() => fcSim.port?.kill(), 20); } };
  fc.reconnect = async () => { throw new Error('cable pulled'); };
  try { await apFlash(fc, ui, fw, { port: 3, release: 'mavlink', timeoutS: 10 }); } catch { /* expected */ }
  const j = loadJournal();
  check(j && j.original.SERIAL3_PROTOCOL.value === 23 && j.original.SERIAL_PASSTIMO.value === 15, 'journal holds the original values after the failure');
  check(fcSim.params.get('SERIAL3_PROTOCOL').v !== 23 || fcSim.params.get('SERIAL3_BAUD').v !== 57, 'FC was left modified (as a real interruption would)');
  // "replug" and restore from the Restore tab
  fcSim.fromUsb = origSet;
  const link2 = new (await import('../src/js/serial.js')).Link(fcSim.newPort(), 'webserial');
  await link2.open(FLASH_BAUD);
  const fc2 = { link: link2, reconnect: async () => link2 };
  await apRestore(fc2, ui, loadJournal(), { reboot: false });
  const P = (k) => fcSim.params.get(k).v;
  check(P('SERIAL3_PROTOCOL') === 23 && P('SERIAL3_BAUD') === 57 && P('SERIAL_PASSTIMO') === 15, 'restore from journal put everything back');
  check(loadJournal() === null, 'journal cleared');
  fcSim.stop();
  await link2.close();
}

// ---------------------------------------------------------------- armed
{
  console.log('\n# armed vehicle is refused');
  const { fcSim, fc } = await setup();
  const { encV2 } = await import('./sim.mjs');
  fcSim._heartbeat = function () { if (!this.up) return; const p = new Uint8Array(9); p[4] = 2; p[5] = 3; p[6] = 0xd1; p[7] = 4; p[8] = 3; this._send(encV2(0, p)); };
  const ui = makeUi();
  const fw = await loadFirmware('sim_rx.bin', stm32Image(1000));
  let err = null;
  try { await apFlash(fc, ui, fw, { port: 3, release: 'mavlink', timeoutS: 10 }); } catch (e) { err = e; }
  check(err && /armed/i.test(err.message), 'flash refused while armed');
  check(fcSim.params.get('SERIAL3_PROTOCOL').v === 23, 'nothing changed');
  check(loadJournal() === null, 'no journal left behind');
  fcSim.stop();
  await fc.link.close();
}

console.log(failures ? `\n${failures} FAILED` : '\nall flow tests passed');
process.exit(failures ? 1 : 0);
