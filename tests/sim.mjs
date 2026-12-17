// sim.mjs — simulated hardware for Node tests:
//   SimFC: ArduPilot over USB (MAVLink params, reboot, SERIAL_PASS1/2 passthrough
//          with SERIAL_PASSTIMO timeout, 1 s start delay, USB baud follow)
//   SimStm32Rx: an ELRS STM32 receiver (app that answers "bl", then the ELRS
//          serial bootloader receiving XMODEM-CRC)
import { MavParser, decode, x25crc, MSG } from '../src/js/mavlink.js';
import { crc16xmodem } from '../src/js/xmodem.js';

const EXTRA = { 0: 50, 22: 220, 77: 143, 253: 83 };
let seq = 0;
function crcAcc(b, crc) {
  let tmp = b ^ (crc & 0xff);
  tmp = (tmp ^ (tmp << 4)) & 0xff;
  return ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff;
}
export function encV2(msgid, payload, sys = 1, comp = 1) {
  let len = payload.length;
  while (len > 1 && payload[len - 1] === 0) len--; // MAVLink 2 truncation
  const p = payload.subarray(0, len);
  const h = new Uint8Array([0xfd, len, 0, 0, seq++ & 0xff, sys, comp, msgid & 0xff, (msgid >> 8) & 0xff, msgid >> 16]);
  let crc = x25crc(h.subarray(1));
  crc = x25crc(p, crc);
  crc = crcAcc(EXTRA[msgid], crc);
  const out = new Uint8Array(h.length + len + 2);
  out.set(h); out.set(p, h.length);
  out[out.length - 2] = crc & 0xff; out[out.length - 1] = crc >> 8;
  return out;
}

export class SimPort {
  constructor(fc) { this.fc = fc; this.readable = null; this.writable = null; this.dead = false; }
  getInfo() { return { usbVendorId: 0x1209, usbProductId: 0x5740 }; }
  async open({ baudRate, parity = 'none' }) {
    if (this.dead) throw new DOMException('device gone', 'NetworkError');
    if (this.readable) throw new DOMException('already open', 'InvalidStateError');
    this.fc.usbBaud = baudRate; this.fc.usbParity = parity;
    this.readable = new ReadableStream({ start: (c) => { this.ctrl = c; } });
    this.writable = new WritableStream({ write: (chunk) => this.fc.fromUsb(new Uint8Array(chunk)) });
    this.fc.port = this;
  }
  async setSignals() {}
  deliver(b) { try { this.ctrl?.enqueue(b); } catch { /* closed */ } }
  kill() { this.dead = true; try { this.ctrl?.error(new DOMException('device lost', 'NetworkError')); } catch { /* */ } }
  async close() {
    try { this.ctrl?.close(); } catch { /* */ }
    this.readable = null; this.writable = null; this.ctrl = null;
    if (this.fc.port === this) this.fc.port = null;
  }
}

const T = { INT8: 2, INT16: 4, INT32: 6 };

export class SimFC {
  constructor({ rx, rcinPort = 3, log = () => {} } = {}) {
    this.rx = rx; rx.fc = this;
    this.log = log;
    this.params = new Map();
    const set = (k, v, t) => this.params.set(k, { v, t });
    for (let n = 0; n <= 6; n++) {
      set(`SERIAL${n}_PROTOCOL`, n === 0 ? 2 : n === rcinPort ? 23 : n === 1 ? 2 : n === 4 ? 5 : -1, T.INT8);
      set(`SERIAL${n}_BAUD`, n === 0 ? 115 : 57, T.INT32);
      set(`SERIAL${n}_OPTIONS`, 0, T.INT16);
    }
    set('SERIAL_PASS1', 0, T.INT8);
    set('SERIAL_PASS2', -1, T.INT8);
    set('SERIAL_PASSTIMO', 15, T.INT8);
    this.active = this._snapshotProtocols();
    this.parser = new MavParser();
    this.port = null;
    this.up = true;
    this.pass = null; // { n, startAt, lastUsb, relaying }
    this.reboots = 0;
    this.passSessions = [];
    this.hb = setInterval(() => this._heartbeat(), 1000);
    this.tick = setInterval(() => this._passTick(), 50);
  }
  stop() { clearInterval(this.hb); clearInterval(this.tick); }
  newPort() { return new SimPort(this); }
  _snapshotProtocols() { const a = {}; for (const [k, p] of this.params) if (k.endsWith('_PROTOCOL')) a[k] = p.v; return a; }
  _send(b) { if (this.up && this.port) this.port.deliver(b); }

  _heartbeat() {
    if (!this.up || this.pass?.relaying) return;
    const p = new Uint8Array(9);
    p[4] = 2; p[5] = 3; p[6] = 0x51; p[7] = 3; p[8] = 3;
    this._send(encV2(MSG.HEARTBEAT, p));
  }

  _paramValue(name) {
    const e = this.params.get(name);
    const p = new Uint8Array(25);
    const dv = new DataView(p.buffer);
    dv.setFloat32(0, e.v, true);
    dv.setUint16(4, this.params.size, true);
    for (let i = 0; i < 16 && i < name.length; i++) p[8 + i] = name.charCodeAt(i);
    p[24] = e.t;
    this._send(encV2(MSG.PARAM_VALUE, p));
  }

  fromUsb(bytes) {
    if (!this.up) return;
    if (this.pass?.relaying) {
      this.pass.lastUsb = Date.now();
      this.pass.usbBytes += bytes.length;
      // ArduPilot copies the USB host's line settings to the target UART
      this.rx.fromFc(bytes, { baud: this.usbBaud, parity: this.usbParity });
      return;
    }
    for (const m of this.parser.push(bytes)) {
      const name = (off) => { let s = ''; for (let i = 0; i < 16; i++) { const c = m.payload[off + i]; if (!c) break; s += String.fromCharCode(c); } return s; };
      if (m.msgid === MSG.PARAM_REQUEST_READ) {
        const n = name(4);
        if (this.params.has(n)) this._paramValue(n);
      } else if (m.msgid === MSG.PARAM_SET) {
        const n = name(6);
        const v = new DataView(m.payload.buffer).getFloat32(0, true);
        if (!this.params.has(n)) continue;
        this.params.get(n).v = Math.round(v);
        this.log(`FC: ${n} = ${Math.round(v)}`);
        this._paramValue(n);
        if (n === 'SERIAL_PASS2' && Math.round(v) >= 0 && this.params.get('SERIAL_PASS1').v === 0) {
          this.pass = { n: Math.round(v), startAt: Date.now(), lastUsb: Date.now(), relaying: false, usbBytes: 0 };
        }
      } else if (m.msgid === MSG.COMMAND_LONG) {
        const dv = new DataView(m.payload.buffer);
        if (dv.getUint16(28, true) === 246 && dv.getFloat32(0, true) === 1) {
          const ack = new Uint8Array(10); ack[0] = 246; ack[1] = 0; ack[2] = 0;
          this._send(encV2(MSG.COMMAND_ACK, ack));
          setTimeout(() => this._reboot(), 50);
        }
      }
    }
  }

  _reboot() {
    this.reboots++;
    this.log('FC: rebooting');
    this.up = false;
    this.pass = null;
    const old = this.port;
    old?.kill();
    this.port = null;
    if (this.params.get('SERIAL_PASSTIMO').v !== -1) this.params.get('SERIAL_PASS2').v = -1;
    setTimeout(() => {
      this.active = this._snapshotProtocols();
      this.up = true;
      this.parser = new MavParser();
      this.log('FC: back up');
    }, 1200);
  }

  _passTick() {
    const p = this.pass;
    if (!p || !this.up) return;
    if (!p.relaying && Date.now() - p.startAt >= 1000) {
      p.relaying = true;
      p.lastUsb = Date.now();
      p.rcinActive = this.active[`SERIAL${p.n}_PROTOCOL`] === 23;
      this.passSessions.push(p);
      this.log(`FC: passthrough USB <-> SERIAL${p.n} (RCIN active: ${p.rcinActive})`);
    }
    const timo = this.params.get('SERIAL_PASSTIMO').v;
    if (p.relaying && timo > 0 && Date.now() - p.lastUsb > timo * 1000) {
      this.log('FC: passthrough timed out');
      this.params.get('SERIAL_PASS2').v = -1;
      this.pass = null;
    }
  }

  fromRx(bytes) { if (this.pass?.relaying) this._send(bytes); }
}

// ---------------------------------------------------------------- STM32 RX

export class SimStm32Rx {
  constructor({ target = 'SIM_STM32_900_RX', log = () => {}, corruptBlock = -1 } = {}) {
    this.target = target; this.log = log;
    this.mode = 'app';
    this.buf = [];
    this.image = [];
    this.flashedImage = null;
    this.corruptBlock = corruptBlock;
    this.badBaud = 0;
  }
  _out(s) { const b = typeof s === 'string' ? new TextEncoder().encode(s) : s; setTimeout(() => this.fc.fromRx(b), 2); }
  fromFc(bytes, { baud }) {
    if (baud !== 420000) { this.badBaud += bytes.length; return; } // wrong baud = garbage to the receiver
    for (const b of bytes) this.buf.push(b);
    this._process();
  }
  _startC() {
    clearInterval(this.cTimer);
    this.cTimer = setInterval(() => { if (this.mode === 'bl-wait') this._out('C'); }, 300);
  }
  _process() {
    if (this.mode === 'app') {
      const s = this.buf.join(',');
      const frame = [0xec, 0x04, 0x32, 0x62, 0x6c].join(',');
      if (s.includes(frame)) {
        this.buf = [];
        this.mode = 'bl-prompt';
        this.log('RX: rebooting to bootloader');
        setTimeout(() => {
          this._out(`${this.target}\r\n`);
          this._out('=== v0.5.6 ===\r\nBL_TYPE: FULL\r\nhold down button\r\n');
        }, 100);
      }
      return;
    }
    if (this.mode === 'bl-prompt') {
      const s = String.fromCharCode(...this.buf);
      if (s.includes('bbbbbb')) { this.buf = []; this.mode = 'bl-wait'; this._startC(); }
      return;
    }
    if (this.mode === 'bl-wait' || this.mode === 'xfer') {
      while (this.buf.length) {
        if (this.buf[0] === 0x04) { // EOT
          this.buf.shift();
          this._out(new Uint8Array([0x06]));
          if (this.mode === 'xfer') {
            this.flashedImage = Uint8Array.from(this.image);
            this.mode = 'app';
            clearInterval(this.cTimer);
            this.log(`RX: received ${this.flashedImage.length} bytes, starting app`);
          }
          continue;
        }
        if (this.buf[0] !== 0x01) { this.buf.shift(); continue; }
        if (this.buf.length < 133) return;
        const blk = this.buf.splice(0, 133);
        this.mode = 'xfer';
        const num = blk[1];
        const data = blk.slice(3, 131);
        const crc = (blk[131] << 8) | blk[132];
        const expect = (this.image.length / 128 + 1) & 0xff;
        let ok = blk[2] === 0xff - num && crc === crc16xmodem(Uint8Array.from(data));
        if (ok && this.corruptBlock === num) { ok = false; this.corruptBlock = -1; }
        if (!ok) { this._out(new Uint8Array([0x15])); continue; }
        if (num === expect) this.image.push(...data);
        this._out(new Uint8Array([0x06]));
      }
    }
  }
}

export function memLocalStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}
