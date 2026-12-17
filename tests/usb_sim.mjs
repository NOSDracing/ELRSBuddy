// usb_sim.mjs — the Android path: UsbSerialPort (WebUSB CDC-ACM) against a
// fake USB device, through the full ArduPilot flow, plus esptool-js's
// Transport running on top of UsbSerialPort.
//   node tests/usb_sim.mjs [-v]
import { SimFC, SimStm32Rx, memLocalStorage } from './sim.mjs';
globalThis.localStorage = memLocalStorage();
const { Link, UsbSerialPort, sleep } = await import('../src/js/serial.js');
const { apFlash } = await import('../src/js/ardupilot.js');
const { loadFirmware } = await import('../src/js/firmware.js');
const { FLASH_BAUD } = await import('../src/js/elrs.js');
const { Transport } = await import('../src/vendor/esptool-js/esptool.mjs');

const VERBOSE = process.argv.includes('-v');
let failures = 0;
const check = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) failures++; };

// Minimal WebUSB device with a CDC comm + data interface.
class FakeUsbDevice {
  constructor(onOut) {
    this.vendorId = 0x1209; this.productId = 0x5740; this.productName = 'SimFC'; this.serialNumber = 'SIM1';
    this.opened = false; this.configuration = null; this.onOut = onOut;
    this.inQ = []; this.waiters = []; this.lineCodings = []; this.claimed = new Set(); this.gone = false;
  }
  async open() { if (this.gone) throw new DOMException('gone', 'NotFoundError'); this.opened = true; }
  async selectConfiguration() {
    this.configuration = { interfaces: [
      { interfaceNumber: 0, alternates: [{ interfaceClass: 2, interfaceSubclass: 2, endpoints: [{ direction: 'in', type: 'interrupt', endpointNumber: 3, packetSize: 16 }] }] },
      { interfaceNumber: 1, alternates: [{ interfaceClass: 0x0a, interfaceSubclass: 0, endpoints: [{ direction: 'in', type: 'bulk', endpointNumber: 1, packetSize: 64 }, { direction: 'out', type: 'bulk', endpointNumber: 2, packetSize: 64 }] }] },
    ] };
  }
  async claimInterface(n) { if (this.claimed.has(n)) throw new DOMException('claimed', 'InvalidStateError'); this.claimed.add(n); }
  async releaseInterface(n) {
    this.claimed.delete(n);
    if (n === 1) { const w = this.waiters; this.waiters = []; w.forEach((f) => f.reject(new DOMException('transfer aborted', 'AbortError'))); }
  }
  async close() { this.opened = false; this.configuration = null; }
  async clearHalt() {}
  async controlTransferOut(setup, data) {
    if (setup.request === 0x20) { const baud = new DataView(data.buffer).getUint32(0, true); this.lineCodings.push({ baud, parity: data[5] }); this.onLineCoding?.(baud, data[5]); }
    return { status: 'ok' };
  }
  async transferOut(ep, data) {
    if (this.gone) throw new DOMException('gone', 'NetworkError');
    this.onOut(new Uint8Array(data));
    return { status: 'ok', bytesWritten: data.length };
  }
  transferIn() {
    if (this.gone || !this.claimed.has(1)) return Promise.reject(new DOMException('not claimed', 'InvalidStateError'));
    if (this.inQ.length) { const b = this.inQ.shift(); return Promise.resolve({ status: 'ok', data: new DataView(b.buffer, b.byteOffset, b.byteLength) }); }
    return new Promise((resolve, reject) => this.waiters.push({ resolve: (b) => resolve({ status: 'ok', data: new DataView(b.buffer, b.byteOffset, b.byteLength) }), reject }));
  }
  push(b) {
    for (let i = 0; i < b.length; i += 64) {
      const chunk = b.slice(i, i + 64);
      const w = this.waiters.shift();
      if (w) w.resolve(chunk); else this.inQ.push(chunk);
    }
  }
  unplug() { this.gone = true; this.opened = false; const w = this.waiters; this.waiters = []; w.forEach((f) => f.reject(new DOMException('device lost', 'NetworkError'))); }
}

function usbFor(fcSim) {
  const dev = new FakeUsbDevice((b) => fcSim.fromUsb(b));
  dev.onLineCoding = (baud, parity) => { fcSim.usbBaud = baud; fcSim.usbParity = ['none', 'odd', 'even'][parity]; };
  fcSim.port = { deliver: (b) => dev.push(b), kill: () => dev.unplug() };
  return dev;
}

function stm32Image(size) {
  const d = new Uint8Array(size); const dv = new DataView(d.buffer);
  dv.setUint32(0, 0x20005000, true); dv.setUint32(4, 0x08004135, true);
  d.set([0xbe, 0xef, 0xba, 0xbe, 0xca, 0xfe, 0xf0, 0x0d], 0x100);
  for (let i = 0x110; i < size; i++) d[i] = (i * 13) & 0xff;
  return d;
}

// ---------------------------------------------------------------- full flow over WebUSB
{
  console.log('\n# ArduPilot flow over WebUSB CDC (Android path)');
  const rx = new SimStm32Rx({ log: VERBOSE ? (m) => console.log('   ' + m) : () => {} });
  const fcSim = new SimFC({ rx, log: VERBOSE ? (m) => console.log('   ' + m) : () => {} });
  let dev = usbFor(fcSim);
  const link = new Link(new UsbSerialPort(dev), 'webusb');
  await link.open(FLASH_BAUD);
  check(dev.lineCodings.at(-1).baud === 420000, 'SET_LINE_CODING sent 420000 baud');
  const fc = {
    link,
    async reconnect() {
      try { await this.link.close(); } catch { /* */ }
      for (let i = 0; i < 60; i++) {
        await sleep(250);
        if (!fcSim.up) continue;
        dev = usbFor(fcSim); // re-enumerated device
        const l = new Link(new UsbSerialPort(dev), 'webusb');
        try { await l.open(FLASH_BAUD); this.link = l; return l; } catch { /* */ }
      }
      throw new Error('never came back');
    },
  };
  const steps = {};
  const L = (p) => (m) => { if (VERBOSE || p === 'ERR') console.log(`   ${p} ${m}`); };
  const ui = { log: L('   '), ok: L(' OK'), warn: L('WRN'), err: L('ERR'), dbg: L('dbg'), step: (id, s) => { steps[id] = s; }, progress: { start() {}, ensure() {}, label() {}, set() {}, indeterminate() {} } };
  const data = stm32Image(6000);
  const fw = await loadFirmware('rx.bin', data);
  await apFlash(fc, ui, fw, { port: 3, release: 'mavlink', timeoutS: 10 });
  check(rx.flashedImage && data.every((b, i) => rx.flashedImage[i] === b), 'image arrived intact over WebUSB');
  check(fcSim.params.get('SERIAL3_PROTOCOL').v === 23 && fcSim.params.get('SERIAL_PASSTIMO').v === 15, 'params restored over WebUSB');
  check(Object.values(steps).every((s) => s === 'done'), 'all steps done');
  fcSim.stop();
  await fc.link.close();
}

// ---------------------------------------------------------------- esptool-js Transport on UsbSerialPort
{
  console.log('\n# esptool-js Transport on UsbSerialPort');
  const echo = new FakeUsbDevice((b) => setTimeout(() => echo.push(b), 1));
  const port = new UsbSerialPort(echo);
  const t = new Transport(port, false);
  t.trace = () => {};
  await t.connect(420000);
  check(echo.lineCodings.at(-1).baud === 420000, 'Transport.connect opens the port at 420000');
  t.readLoop();
  // SLIP-framed packet out, echoed back, read as a packet. esptool-js's own SLIP
  // framing is not an identity round trip, so compare bytes on the wire.
  const pkt = new Uint8Array([0x01, 0x08, 0x24, 0x00, 0xc0, 0xdb, 0x55]);
  const framed = t.slipWriter(pkt);
  const seen = [];
  const origOut = echo.onOut;
  echo.onOut = (b) => { seen.push(...b); origOut(b); };
  await t.write(pkt); // write() does the SLIP framing itself
  const raw = await t.read(1000);
  const body = raw[0] === 0xc0 ? raw.subarray(1, raw.length - 1) : raw;
  check(seen.length === framed.length && seen.every((b, i) => b === framed[i]), 'bytes written by esptool reach the device unchanged');
  check(body.length === pkt.length && body.every((b, i) => b === pkt[i]), 'echo decodes back to the original packet (SLIP escaping intact)');
  await t.disconnect();
  check(!echo.opened && echo.claimed.size === 0, 'Transport.disconnect releases interfaces and closes the device');
  // our Link can take the port back afterwards, then hand it to esptool again
  const link = new Link(port, 'webusb');
  await link.open(FLASH_BAUD);
  await link.write(new Uint8Array([1, 2, 3]));
  const back = await link.read(3, 500);
  check(back[0] === 1 && back[2] === 3, 'Link reopens the same port after esptool');
  await link.close();
  const t2 = new Transport(port, false);
  t2.trace = () => {};
  await t2.connect(420000);
  t2.readLoop();
  await t2.write(new Uint8Array([9, 9]));
  const r2 = await t2.read(1000);
  const g2 = r2[0] === 0xc0 ? r2.subarray(1, r2.length - 1) : r2;
  check(g2.length === 2 && g2[0] === 9, 'second esptool session on the same port');
  await t2.disconnect();
}

console.log(failures ? `\n${failures} FAILED` : '\nall WebUSB tests passed');
process.exit(failures ? 1 : 0);
