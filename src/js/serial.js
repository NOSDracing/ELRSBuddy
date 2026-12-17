// serial.js — serial access for ELRS Buddy.
//
// Two browser APIs, one SerialPort-shaped object:
//   * Web Serial: the browser's own SerialPort (desktop Chrome/Edge, newer Android Chrome)
//   * WebUSB CDC-ACM: UsbSerialPort below (Android Chrome). It has the same
//     open()/close()/readable/writable/setSignals()/getInfo() surface as a
//     native SerialPort, so esptool-js can drive it unchanged.
//
// Link wraps either one with a byte queue for our own protocols
// (MAVLink, Betaflight CLI, ELRS bootloader, XMODEM).

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex4 = (n) => (n ?? 0).toString(16).padStart(4, '0');
const PARITY_CODE = { none: 0, odd: 1, even: 2 };

// ---------------------------------------------------------------- WebUSB CDC

export class UsbSerialPort {
  constructor(device) {
    this.device = device;
    this.readable = null;
    this.writable = null;
    this._signals = { dataTerminalReady: true, requestToSend: true };
  }

  getInfo() {
    return { usbVendorId: this.device.vendorId, usbProductId: this.device.productId };
  }

  get serialNumber() { return this.device.serialNumber || ''; }

  _findInterfaces() {
    const d = this.device;
    let comm = null, data = null;
    for (const intf of d.configuration.interfaces) {
      const a = intf.alternates[0];
      if (a.interfaceClass === 0x02 && a.interfaceSubclass === 0x02 && comm === null) comm = intf;
      if (a.interfaceClass === 0x0a && data === null) data = intf;
    }
    if (!data) throw new Error('This USB device has no CDC serial data interface');
    const eps = data.alternates[0].endpoints;
    this.epIn = eps.find((e) => e.direction === 'in' && e.type === 'bulk');
    this.epOut = eps.find((e) => e.direction === 'out' && e.type === 'bulk');
    if (!this.epIn || !this.epOut) throw new Error('CDC data interface has no bulk endpoints');
    this.commIntf = comm ? comm.interfaceNumber : null;
    this.dataIntf = data.interfaceNumber;
  }

  async _lineCoding(baudRate, dataBits, stopBits, parity) {
    if (this.commIntf === null) return;
    const lc = new Uint8Array(7);
    const dv = new DataView(lc.buffer);
    dv.setUint32(0, baudRate, true);
    lc[4] = stopBits === 2 ? 2 : 0;
    lc[5] = PARITY_CODE[parity] ?? 0;
    lc[6] = dataBits;
    try {
      await this.device.controlTransferOut({ requestType: 'class', recipient: 'interface', request: 0x20, value: 0, index: this.commIntf }, lc);
    } catch { /* some devices ignore SET_LINE_CODING */ }
  }

  async setSignals(sig = {}) {
    Object.assign(this._signals, sig);
    if (this.commIntf === null || !this.device.opened) return;
    const v = (this._signals.dataTerminalReady ? 1 : 0) | (this._signals.requestToSend ? 2 : 0);
    try {
      await this.device.controlTransferOut({ requestType: 'class', recipient: 'interface', request: 0x22, value: v, index: this.commIntf });
    } catch { /* optional */ }
  }

  async open({ baudRate = 115200, dataBits = 8, stopBits = 1, parity = 'none' } = {}) {
    if (this.readable) throw new DOMException('The port is already open.', 'InvalidStateError');
    const d = this.device;
    if (!d.opened) await d.open();
    if (d.configuration === null) await d.selectConfiguration(1);
    this._findInterfaces();
    if (this.commIntf !== null) { try { await d.claimInterface(this.commIntf); } catch { /* optional */ } }
    await d.claimInterface(this.dataIntf);
    await this._lineCoding(baudRate, dataBits, stopBits, parity);
    await this.setSignals();
    this._closing = false;

    const ep = this.epIn;
    this.readable = new ReadableStream({
      pull: async (ctrl) => {
        for (;;) {
          if (this._closing) { try { ctrl.close(); } catch { /* closed */ } return; }
          let r;
          try {
            r = await d.transferIn(ep.endpointNumber, ep.packetSize * 16);
          } catch (e) {
            // closed by us: end the stream; anything else (unplug, FC reboot): error it
            if (this._closing) { try { ctrl.close(); } catch { /* closed */ } return; }
            try { ctrl.error(new DOMException(e.message || 'USB device lost', 'NetworkError')); } catch { /* closed */ }
            return;
          }
          if (r.status === 'stall') { try { await d.clearHalt('in', ep.endpointNumber); } catch { /* ignore */ } continue; }
          if (r.data && r.data.byteLength) {
            const bytes = new Uint8Array(r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength));
            try { ctrl.enqueue(bytes); } catch { /* cancelled */ }
            return;
          }
        }
      },
      cancel: () => { /* pending transferIn ends when the interface is released */ },
    }, { highWaterMark: 0 });

    this.writable = new WritableStream({
      write: async (chunk) => {
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        const r = await d.transferOut(this.epOut.endpointNumber, bytes);
        if (r.status !== 'ok') throw new Error(`USB write failed (${r.status})`);
      },
    });
  }

  async close() {
    this._closing = true;
    try { if (this.readable && !this.readable.locked) await this.readable.cancel(); } catch { /* ignore */ }
    try { if (this.writable && !this.writable.locked) await this.writable.close(); } catch { /* ignore */ }
    try { await this.device.releaseInterface(this.dataIntf); } catch { /* ignore */ }
    if (this.commIntf !== null) { try { await this.device.releaseInterface(this.commIntf); } catch { /* ignore */ } }
    try { await this.device.close(); } catch { /* ignore */ }
    this.readable = null;
    this.writable = null;
  }
}

// ---------------------------------------------------------------- API choice

export function serialApis() {
  const nav = typeof navigator !== 'undefined' ? navigator : {};
  return { webserial: 'serial' in nav, webusb: 'usb' in nav, android: /Android/i.test(nav.userAgent || '') };
}

// Desktop: Web Serial (the OS owns CDC devices, so WebUSB can't claim them).
// Android: WebUSB CDC (works on every Chrome version with OTG).
export function preferredApi() {
  const a = serialApis();
  if (a.android && a.webusb) return 'webusb';
  if (a.webserial) return 'webserial';
  if (a.webusb) return 'webusb';
  return null;
}

export async function requestPort(api) {
  if (api === 'webserial') return navigator.serial.requestPort();
  if (api === 'webusb') return new UsbSerialPort(await navigator.usb.requestDevice({ filters: [] }));
  throw new Error('This browser has no Web Serial or WebUSB. Use Chrome or Edge.');
}

export function portIdentity(port, api) {
  const i = port.getInfo?.() || {};
  return { api, vid: i.usbVendorId ?? null, pid: i.usbProductId ?? null, serial: port.serialNumber || '' };
}

export function describePort(port, api) {
  const id = portIdentity(port, api);
  const name = api === 'webusb' ? (port.device.productName || 'USB device') : 'Serial port';
  return id.vid != null ? `${name} (${hex4(id.vid)}:${hex4(id.pid)})` : name;
}

// Find an already-permitted port matching a previous identity (after the FC
// reboots it re-enumerates as a new object). Returns null if not present.
export async function findPermittedPort(id) {
  if (id.api === 'webusb') {
    const devs = await navigator.usb.getDevices();
    const d = devs.find((x) => x.vendorId === id.vid && x.productId === id.pid && (!id.serial || x.serialNumber === id.serial));
    return d ? new UsbSerialPort(d) : null;
  }
  const ports = await navigator.serial.getPorts();
  return ports.find((p) => {
    const i = p.getInfo();
    return i.usbVendorId === id.vid && i.usbProductId === id.pid && p.connected !== false && !p.readable;
  }) || null;
}

// ---------------------------------------------------------------- byte queue

export class ByteQueue {
  constructor() { this.buf = new Uint8Array(0); this.waiters = []; }
  push(chunk) {
    if (!chunk.length) return;
    const n = new Uint8Array(this.buf.length + chunk.length);
    n.set(this.buf); n.set(chunk, this.buf.length);
    this.buf = n;
    const w = this.waiters; this.waiters = [];
    w.forEach((f) => f());
  }
  get length() { return this.buf.length; }
  _wait(ms) {
    return new Promise((res) => {
      const t = setTimeout(res, ms);
      this.waiters.push(() => { clearTimeout(t); res(); });
    });
  }
  take(n) { const out = this.buf.slice(0, n); this.buf = this.buf.slice(n); return out; }
  // exactly n bytes or throw
  async read(n, timeoutMs) {
    const deadline = performance.now() + timeoutMs;
    while (this.buf.length < n) {
      const left = deadline - performance.now();
      if (left <= 0) throw new Error(`Serial read timeout (wanted ${n} bytes, got ${this.buf.length})`);
      await this._wait(left);
    }
    return this.take(n);
  }
  // whatever arrives (at least 1 byte) or an empty array on timeout
  async readSome(timeoutMs, max = 4096) {
    if (!this.buf.length) await this._wait(timeoutMs);
    return this.take(Math.min(max, this.buf.length));
  }
  // bytes up to and including the first delimiter; '' (empty array) on timeout,
  // leaving the data in the queue
  async readUntil(delims, timeoutMs) {
    const ds = delims.map((d) => (typeof d === 'string' ? new TextEncoder().encode(d) : d));
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      let best = -1, bestLen = 0;
      for (const d of ds) {
        const i = indexOfSeq(this.buf, d);
        if (i !== -1 && (best === -1 || i < best)) { best = i; bestLen = d.length; }
      }
      if (best !== -1) return this.take(best + bestLen);
      const left = deadline - performance.now();
      if (left <= 0) return new Uint8Array(0);
      await this._wait(left);
    }
  }
  clear() { this.buf = new Uint8Array(0); }
}

export function indexOfSeq(hay, needle) {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

export const toText = (u8) => Array.from(u8, (b) => String.fromCharCode(b)).join('');

// ---------------------------------------------------------------- Link

export class Link {
  constructor(port, api) {
    this.port = port;
    this.api = api;
    this.q = new ByteQueue();
    this.isOpen = false;
    this.lost = false;
    this.onLost = null;
    this.rxCount = 0;
    this.txCount = 0;
    this.tap = null; // optional (dir, bytes) => void for verbose tracing
  }

  identity() { return portIdentity(this.port, this.api); }
  describe() { return describePort(this.port, this.api); }
  get kind() { return this.api === 'webusb' ? 'WebUSB CDC' : 'Web Serial'; }

  async open(baudRate = 420000, parity = 'none') {
    await this.port.open({ baudRate, parity, dataBits: 8, stopBits: 1, bufferSize: 65536 });
    try { await this.port.setSignals?.({ dataTerminalReady: true, requestToSend: true }); } catch { /* optional */ }
    this.baud = baudRate;
    this.parity = parity;
    this.writer = this.port.writable.getWriter();
    this.isOpen = true;
    this.lost = false;
    this.q.clear();
    this._pumpDone = this._pump();
  }

  async _pump() {
    this.reading = true;
    try {
      while (this.reading && this.port.readable) {
        this.reader = this.port.readable.getReader();
        try {
          for (;;) {
            const { value, done } = await this.reader.read();
            if (done) {
              // a stream that ends without us cancelling it means the port went away
              if (this.reading) this._markLost(new Error('port closed'));
              this.reading = false;
              break;
            }
            if (value && value.length) {
              this.rxCount += value.length;
              this.tap?.('rx', value);
              this.q.push(value);
            }
          }
        } catch (e) {
          const recoverable = ['BufferOverrunError', 'FramingError', 'BreakError', 'ParityError'];
          if (!recoverable.includes(e?.name)) { if (this.reading) this._markLost(e); break; }
        } finally {
          try { this.reader.releaseLock(); } catch { /* ignore */ }
          this.reader = null;
        }
        if (!this.reading) break;
        if (!this.port.readable) { this._markLost(new Error('port closed')); break; }
      }
    } finally {
      this.reading = false;
    }
  }

  _markLost(err) {
    if (this.lost) return;
    this.lost = true;
    this.isOpen = false;
    this.onLost?.(err);
  }

  async write(bytes) {
    if (!this.isOpen) throw new Error('Serial port is not open');
    const u8 = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
    this.tap?.('tx', u8);
    this.txCount += u8.length;
    await this.writer.write(u8);
  }

  read(n, timeoutMs = 1000) { return this.q.read(n, timeoutMs); }
  readSome(timeoutMs = 100, max) { return this.q.readSome(timeoutMs, max); }
  async readLine(timeoutMs = 1000, delims = ['\n']) { return toText(await this.q.readUntil(delims, timeoutMs)); }
  async drain(ms = 50) { await sleep(ms); this.q.clear(); }

  // Close streams and the port. Safe to call more than once.
  async close() {
    this.reading = false;
    this.isOpen = false;
    try { await this.reader?.cancel(); } catch { /* ignore */ }
    try { await this._pumpDone; } catch { /* ignore */ }
    try { this.writer?.releaseLock(); } catch { /* ignore */ }
    this.writer = null;
    try { await this.port.close(); } catch { /* ignore */ }
  }

  // Same port at another line setting. Over ArduPilot passthrough the FC copies
  // the USB host's baud and parity to the receiver's UART.
  async reopen(baudRate, parity = 'none') {
    await this.close();
    await sleep(60);
    await this.open(baudRate, parity);
  }
}
