// mavlink.js — the slice of MAVLink ELRS Buddy needs: heartbeats, parameter
// read/write, reboot, command acks and status text. Sends MAVLink 1, parses
// MAVLink 1 and 2 (ArduPilot answers on USB in MAVLink 2).

import { sleep } from './serial.js';

export const MSG = { HEARTBEAT: 0, PARAM_REQUEST_READ: 20, PARAM_VALUE: 22, PARAM_SET: 23, COMMAND_LONG: 76, COMMAND_ACK: 77, STATUSTEXT: 253 };
const CRC_EXTRA = { 0: 50, 20: 214, 22: 220, 23: 168, 76: 152, 77: 143, 253: 83 };
const PAYLOAD_LEN = { 0: 9, 20: 20, 22: 25, 23: 23, 76: 33, 77: 10, 253: 54 };

export const MAV_PARAM_TYPE = { UINT8: 1, INT8: 2, UINT16: 3, INT16: 4, UINT32: 5, INT32: 6, REAL32: 9 };
export const MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN = 246;
export const MAV_AUTOPILOT_ARDUPILOTMEGA = 3;
const MAV_MODE_FLAG_SAFETY_ARMED = 0x80;

function crcAccumulate(b, crc) {
  let tmp = b ^ (crc & 0xff);
  tmp = (tmp ^ (tmp << 4)) & 0xff;
  return ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff;
}
export function x25crc(bytes, crc = 0xffff) {
  for (const b of bytes) crc = crcAccumulate(b, crc);
  return crc;
}

// ---------------------------------------------------------------- encode

let seq = 0;
export function encodeV1(msgid, payload, sysid = 255, compid = 190) {
  const header = new Uint8Array([payload.length, seq++ & 0xff, sysid, compid, msgid]);
  let crc = x25crc(header);
  crc = x25crc(payload, crc);
  crc = crcAccumulate(CRC_EXTRA[msgid], crc);
  const pkt = new Uint8Array(6 + payload.length + 2);
  pkt[0] = 0xfe; pkt.set(header, 1); pkt.set(payload, 6);
  pkt[pkt.length - 2] = crc & 0xff; pkt[pkt.length - 1] = crc >> 8;
  return pkt;
}

function putName(buf, off, name) {
  for (let i = 0; i < 16; i++) buf[off + i] = i < name.length ? name.charCodeAt(i) : 0;
}

export function paramRequestRead(ts, tc, name) {
  const p = new Uint8Array(20);
  const dv = new DataView(p.buffer);
  dv.setInt16(0, -1, true);
  p[2] = ts; p[3] = tc;
  putName(p, 4, name);
  return encodeV1(MSG.PARAM_REQUEST_READ, p);
}

export function paramSet(ts, tc, name, value, type) {
  const p = new Uint8Array(23);
  new DataView(p.buffer).setFloat32(0, value, true);
  p[4] = ts; p[5] = tc;
  putName(p, 6, name);
  p[22] = type;
  return encodeV1(MSG.PARAM_SET, p);
}

export function commandLong(ts, tc, command, params = []) {
  const p = new Uint8Array(33);
  const dv = new DataView(p.buffer);
  for (let i = 0; i < 7; i++) dv.setFloat32(i * 4, params[i] ?? 0, true);
  dv.setUint16(28, command, true);
  p[30] = ts; p[31] = tc; p[32] = 0;
  return encodeV1(MSG.COMMAND_LONG, p);
}

// ---------------------------------------------------------------- parse

export class MavParser {
  constructor() { this.buf = new Uint8Array(0); this.badCrc = 0; }

  push(chunk) {
    const n = new Uint8Array(this.buf.length + chunk.length);
    n.set(this.buf); n.set(chunk, this.buf.length);
    this.buf = n;
    const out = [];
    for (;;) {
      let i = 0;
      while (i < this.buf.length && this.buf[i] !== 0xfe && this.buf[i] !== 0xfd) i++;
      if (i) this.buf = this.buf.slice(i);
      if (this.buf.length < 3) break;
      const v2 = this.buf[0] === 0xfd;
      const len = this.buf[1];
      const hdr = v2 ? 10 : 6;
      const sig = v2 && (this.buf[2] & 0x01) ? 13 : 0;
      const total = hdr + len + 2 + sig;
      if (this.buf.length < total) break;
      const f = this.buf.slice(0, total);
      const msgid = v2 ? f[7] | (f[8] << 8) | (f[9] << 16) : f[5];
      const extra = CRC_EXTRA[msgid];
      if (extra === undefined) { this.buf = this.buf.slice(total); continue; } // not ours: skip whole frame
      let crc = x25crc(f.subarray(1, hdr + len));
      crc = crcAccumulate(extra, crc);
      if ((f[hdr + len] | (f[hdr + len + 1] << 8)) !== crc) {
        this.badCrc++;
        this.buf = this.buf.slice(1); // resync on the next start byte
        continue;
      }
      // MAVLink 2 trims trailing zero bytes; pad back out
      const payload = new Uint8Array(Math.max(len, PAYLOAD_LEN[msgid] || 0));
      payload.set(f.subarray(hdr, hdr + len));
      out.push({ msgid, sysid: v2 ? f[5] : f[3], compid: v2 ? f[6] : f[4], payload, v2 });
      this.buf = this.buf.slice(total);
    }
    return out;
  }
}

const getName = (p, off) => {
  let s = '';
  for (let i = 0; i < 16; i++) { const c = p[off + i]; if (!c) break; s += String.fromCharCode(c); }
  return s;
};

export function decode(m) {
  const dv = new DataView(m.payload.buffer, m.payload.byteOffset, m.payload.byteLength);
  switch (m.msgid) {
    case MSG.HEARTBEAT:
      return { customMode: dv.getUint32(0, true), type: m.payload[4], autopilot: m.payload[5], baseMode: m.payload[6], systemStatus: m.payload[7], armed: !!(m.payload[6] & MAV_MODE_FLAG_SAFETY_ARMED) };
    case MSG.PARAM_VALUE:
      return { value: dv.getFloat32(0, true), count: dv.getUint16(4, true), index: dv.getUint16(6, true), name: getName(m.payload, 8), type: m.payload[24] };
    case MSG.COMMAND_ACK:
      return { command: dv.getUint16(0, true), result: m.payload[2] };
    case MSG.STATUSTEXT: {
      let s = '';
      for (let i = 1; i < 51; i++) { const c = m.payload[i]; if (!c) break; s += String.fromCharCode(c); }
      return { severity: m.payload[0], text: s };
    }
    default: return {};
  }
}

// ---------------------------------------------------------------- session

// Listens on a Link and answers parameter and command requests. Stop it
// before anything else (passthrough, bootloaders) needs the byte stream.
export class MavSession {
  constructor(link, { log = () => {}, dbg = () => {} } = {}) {
    this.link = link;
    this.log = log;
    this.dbg = dbg;
    this.parser = new MavParser();
    this.waiters = new Set();
    this.target = null; // { sys, comp }
    this.lastHeartbeat = null;
    this.running = true;
    this.statusTexts = [];
    this._loop = this._run();
  }

  async _run() {
    while (this.running && this.link.isOpen) {
      let bytes;
      try { bytes = await this.link.readSome(100); } catch { break; }
      if (!this.running) break;
      if (!bytes.length) continue;
      for (const m of this.parser.push(bytes)) this._dispatch(m);
    }
  }

  _dispatch(m) {
    const d = decode(m);
    m.data = d;
    if (m.msgid === MSG.HEARTBEAT && d.autopilot !== 8 && d.type !== 6) {
      // first non-GCS heartbeat picks the target (component 1 = autopilot)
      if (!this.target || (this.target.sys === m.sysid && m.compid === 1)) this.target = { sys: m.sysid, comp: m.compid };
      if (m.sysid === this.target.sys) this.lastHeartbeat = { ...d, sysid: m.sysid, compid: m.compid, at: performance.now() };
    } else if (m.msgid === MSG.STATUSTEXT) {
      this.statusTexts.push(d.text);
      this.log(`FC: ${d.text}`);
    } else if (m.msgid === MSG.PARAM_VALUE) {
      this.dbg(`MAV ← PARAM_VALUE ${d.name} = ${fmtVal(d.value)} (type ${d.type})`);
    } else if (m.msgid === MSG.COMMAND_ACK) {
      this.dbg(`MAV ← COMMAND_ACK cmd ${d.command} result ${d.result}`);
    }
    for (const w of [...this.waiters]) {
      if (w.pred(m)) { this.waiters.delete(w); clearTimeout(w.t); w.resolve(m); }
    }
  }

  waitFor(pred, timeoutMs) {
    return new Promise((resolve) => {
      const w = { pred, resolve };
      w.t = setTimeout(() => { this.waiters.delete(w); resolve(null); }, timeoutMs);
      this.waiters.add(w);
    });
  }

  async waitHeartbeat(timeoutMs = 4000) {
    if (this.lastHeartbeat && performance.now() - this.lastHeartbeat.at < 1500) return this.lastHeartbeat;
    const m = await this.waitFor((x) => x.msgid === MSG.HEARTBEAT && x.data.autopilot !== 8 && x.data.type !== 6, timeoutMs);
    return m ? this.lastHeartbeat : null;
  }

  _t() {
    if (!this.target) throw new Error('No MAVLink target yet (no heartbeat)');
    return this.target;
  }

  async send(pkt) { await this.link.write(pkt); }

  async getParam(name, { timeoutMs = 700, retries = 4 } = {}) {
    const t = this._t();
    for (let i = 0; i < retries; i++) {
      this.dbg(`MAV → PARAM_REQUEST_READ ${name}`);
      const wait = this.waitFor((m) => m.msgid === MSG.PARAM_VALUE && m.data.name === name, timeoutMs);
      await this.send(paramRequestRead(t.sys, t.comp, name));
      const m = await wait;
      if (m) return { name, value: m.data.value, type: m.data.type };
    }
    return null;
  }

  // Reads many at once (parallel requests, then retries for the missing ones).
  async getParams(names, { rounds = 3, windowMs = 900 } = {}) {
    const t = this._t();
    const found = new Map();
    const onValue = (m) => { if (m.msgid === MSG.PARAM_VALUE && names.includes(m.data.name)) found.set(m.data.name, { name: m.data.name, value: m.data.value, type: m.data.type }); return false; };
    const w = { pred: onValue, resolve: () => {} };
    this.waiters.add(w);
    try {
      for (let r = 0; r < rounds; r++) {
        const missing = names.filter((n) => !found.has(n));
        if (!missing.length) break;
        for (const n of missing) {
          this.dbg(`MAV → PARAM_REQUEST_READ ${n}`);
          await this.send(paramRequestRead(t.sys, t.comp, n));
          await sleep(15);
        }
        const until = performance.now() + windowMs;
        while (performance.now() < until && names.some((n) => !found.has(n))) await sleep(40);
      }
    } finally {
      this.waiters.delete(w);
    }
    return found;
  }

  async setParam(name, value, type, { timeoutMs = 800, retries = 4 } = {}) {
    const t = this._t();
    for (let i = 0; i < retries; i++) {
      this.dbg(`MAV → PARAM_SET ${name} = ${fmtVal(value)}`);
      const wait = this.waitFor((m) => m.msgid === MSG.PARAM_VALUE && m.data.name === name, timeoutMs);
      await this.send(paramSet(t.sys, t.comp, name, value, type));
      const m = await wait;
      if (m) {
        if (Math.abs(m.data.value - value) < 1e-3) return true;
        throw new Error(`${name} was set to ${fmtVal(value)} but the FC reports ${fmtVal(m.data.value)}`);
      }
    }
    throw new Error(`No reply from the FC when setting ${name}`);
  }

  async reboot() {
    const t = this._t();
    this.dbg('MAV → COMMAND_LONG PREFLIGHT_REBOOT_SHUTDOWN (1 = reboot autopilot)');
    const ack = this.waitFor((m) => m.msgid === MSG.COMMAND_ACK && m.data.command === MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN, 1500);
    await this.send(commandLong(t.sys, t.comp, MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN, [1]));
    const m = await ack;
    if (m && m.data.result !== 0) throw new Error(`FC refused the reboot command (result ${m.data.result}). Is it armed?`);
    return !!m;
  }

  async stop() {
    this.running = false;
    for (const w of this.waiters) { clearTimeout(w.t); w.resolve(null); }
    this.waiters.clear();
    try { await this._loop; } catch { /* ignore */ }
  }
}

export function fmtVal(v) {
  return Number.isInteger(v) ? String(v) : (Math.round(v * 1e4) / 1e4).toString();
}
