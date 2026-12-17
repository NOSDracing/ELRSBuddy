// unit.mjs — checksums, MAVLink framing, firmware detection, journal parsing.
//   node tests/unit.mjs
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { crc8D5, bootloaderFrame, espTrainingBytes } from '../src/js/elrs.js';
import { crc16xmodem, buildBlock } from '../src/js/xmodem.js';
import { md5 } from '../src/js/md5.js';
import { MavParser, decode, paramSet, paramRequestRead, commandLong, MSG } from '../src/js/mavlink.js';
import { loadFirmware, espChipMatches } from '../src/js/firmware.js';
import { journalFromText } from '../src/js/journal.js';
import { ByteQueue } from '../src/js/serial.js';
import { encV2 } from './sim.mjs';

let failures = 0;
const check = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); if (!cond) failures++; };
const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join(' ');

// ---------- ELRS frames (values match ExpressLRS python bootloader.py)
{
  // python: calc_crc8([0x32, ord('b'), ord('l')]) with poly 0xD5
  let c = 0; for (const b of [0x32, 0x62, 0x6c]) { c ^= b; for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0xd5) & 0xff : (c << 1) & 0xff; }
  check(crc8D5([0x32, 0x62, 0x6c]) === c, `crc8 D5 of "bl" command = 0x${c.toString(16)}`);
  const f = bootloaderFrame();
  check(hex(f.subarray(0, 5)) === 'ec 04 32 62 6c' && f.length === 6, `bootloader frame ${hex(f)}`);
  const t = espTrainingBytes();
  check(t.length === 36 && t[0] === 7 && t[3] === 0x20 && t[35] === 0x55, 'ESP training bytes 07 07 12 20 + 32×55');
}

// ---------- XMODEM
{
  check(crc16xmodem(new TextEncoder().encode('123456789')) === 0x31c3, 'CRC-16/XMODEM("123456789") = 0x31C3');
  const blk = buildBlock(1, new Uint8Array([1, 2, 3]), true);
  check(blk.length === 133 && blk[0] === 1 && blk[1] === 1 && blk[2] === 0xfe && blk[6] === 0x1a, 'XMODEM block layout + 0x1A fill');
  const b256 = buildBlock(256, new Uint8Array(128), true);
  check(b256[1] === 0 && b256[2] === 0xff, 'block number wraps at 256');
}

// ---------- MD5
{
  const data = new Uint8Array(100000).map((_, i) => (i * 31) & 0xff);
  check(md5(data) === createHash('md5').update(data).digest('hex'), 'md5 matches node crypto (100 KB)');
  check(md5(new Uint8Array(0)) === 'd41d8cd98f00b204e9800998ecf8427e', 'md5 of empty input');
  const odd = new Uint8Array(55).fill(0x61);
  check(md5(odd) === createHash('md5').update(odd).digest('hex'), 'md5 at the 55-byte padding edge');
}

// ---------- MAVLink
{
  const p = new MavParser();
  const msgs = p.push(new Uint8Array([0x00, 0x11, ...paramSet(1, 1, 'SERIAL_PASS2', 3, 2), ...paramRequestRead(1, 1, 'SERIAL3_PROTOCOL'), ...commandLong(1, 1, 246, [1])]));
  check(msgs.length === 3 && msgs[0].msgid === MSG.PARAM_SET && msgs[1].msgid === MSG.PARAM_REQUEST_READ && msgs[2].msgid === MSG.COMMAND_LONG, 'v1 frames parse after junk bytes');

  // v2 PARAM_VALUE with trailing-zero truncation
  const pv = new Uint8Array(25);
  new DataView(pv.buffer).setFloat32(0, 23, true);
  'SERIAL3_PROTOCOL'.split('').forEach((c, i) => { pv[8 + i] = c.charCodeAt(0); });
  pv[24] = 2;
  const frame = encV2(MSG.PARAM_VALUE, pv);
  const m = new MavParser().push(frame)[0];
  const d = decode(m);
  check(m.v2 && d.name === 'SERIAL3_PROTOCOL' && d.value === 23 && d.type === 2, 'v2 PARAM_VALUE decodes');
  const hb = new Uint8Array(9); hb[5] = 3; hb[6] = 0x80;
  const hbm = new MavParser().push(encV2(0, hb))[0];
  check(decode(hbm).armed === true && decode(hbm).autopilot === 3, 'v2 heartbeat with truncated payload decodes (armed flag)');
  // corrupted CRC is dropped, following frame still parses
  const bad = frame.slice(); bad[12] ^= 0xff;
  const r = new MavParser().push(new Uint8Array([...bad, ...frame]));
  check(r.length === 1, 'bad-CRC frame dropped, next frame recovered');
  // split delivery
  const sp = new MavParser();
  const a = sp.push(frame.subarray(0, 7)), b = sp.push(frame.subarray(7));
  check(a.length === 0 && b.length === 1, 'frame split across reads');
}

// ---------- firmware detection
function esp32App(chipId, { elrs = true, hash = true } = {}) {
  const seg = 4096;
  const img = new Uint8Array(24 + 8 + seg + 48 + 32 + 128 + 16 + 512);
  img[0] = 0xe9; img[1] = 1; img[8] = 0xee;
  new DataView(img.buffer).setUint16(12, chipId, true);
  img[23] = hash ? 1 : 0;
  new DataView(img.buffer).setUint32(24, 0x3fc80000, true);
  new DataView(img.buffer).setUint32(28, seg, true);
  let pos = ((24 + 8 + seg + 16) & ~15) + (hash ? 32 : 0);
  if (elrs) {
    const put = (s, at) => { for (let i = 0; i < s.length; i++) img[at + i] = s.charCodeAt(i); };
    put('DAKEFPV ELRS 900RX', pos); put('DAKE 900', pos + 128);
    put('{"uid":[1,2,3,4,5,6],"rcvr-uart-baud":420000,"domain":1}', pos + 144);
  }
  return img;
}
{
  const fw = await loadFirmware('c3.bin', esp32App(5));
  check(fw.kind === 'esp' && fw.esp.chipName === 'ESP32-C3' && fw.esp.address === 0x10000, 'ESP32-C3 app → 0x10000');
  check(fw.elrs?.product === 'DAKEFPV ELRS 900RX' && fw.elrs.options['rcvr-uart-baud'] === 420000, 'ELRS product name + options read');
  check(espChipMatches(fw, 'ESP32-C3') && !espChipMatches(fw, 'ESP32') && !espChipMatches(fw, 'ESP32-S3'), 'chip match: C3 only');
  const plain = await loadFirmware('s3.bin', esp32App(9, { elrs: false }));
  check(plain.esp.chipName === 'ESP32-S3' && plain.checks.some((c) => c.level === 'warn' && /options block/.test(c.text)), 'no ELRS block → warning');
  const classic = await loadFirmware('e32.bin', esp32App(0));
  check(espChipMatches(classic, 'ESP32') && !espChipMatches(classic, 'ESP32-C3'), 'chip match: classic ESP32 only');

  const gz = await loadFirmware('c3.bin.gz', new Uint8Array(gzipSync(esp32App(5))));
  check(gz.gz && gz.esp.chipName === 'ESP32-C3', '.gz unpacked and detected');

  const merged = new Uint8Array(0x20000); merged[0] = 0xe9; merged[1] = 3; merged[8] = 0xee; merged[12] = 5; merged[0x8000] = 0xaa; merged[0x8001] = 0x50;
  const mf = await loadFirmware('merged.bin', merged);
  check(mf.esp.layout === 'merged' && mf.esp.address === 0 && mf.esp.chipName === 'ESP32-C3', 'merged C3 image → 0x0');

  const e8266 = new Uint8Array(0x3000); e8266[0] = 0xe9; e8266[1] = 1; new DataView(e8266.buffer).setUint32(8, 0x4010f000, true); e8266[0x1000] = 0xe9;
  const ef = await loadFirmware('8285.bin', e8266);
  check(ef.esp.layout === 'esp8266' && ef.esp.address === 0 && espChipMatches(ef, 'ESP8266'), 'ESP8285 full image → 0x0');

  const st = new Uint8Array(4096); const dv = new DataView(st.buffer);
  dv.setUint32(0, 0x20005000, true); dv.setUint32(4, 0x08000135, true);
  const sf = await loadFirmware('full.bin', st);
  check(sf.kind === 'stm32' && sf.blocking, 'STM32 image with bootloader-start reset vector is blocked');
  dv.setUint32(4, 0x08004135, true);
  const sf2 = await loadFirmware('app.bin', st);
  check(sf2.kind === 'stm32' && !sf2.blocking, 'STM32 app image accepted');
  const junk = await loadFirmware('x.bin', new Uint8Array(1000).fill(0x42));
  check(junk.kind === 'unknown' && junk.blocking, 'random data rejected');
}

// ---------- journal file
{
  const ok = journalFromText(JSON.stringify({ v: 1, port: 3, original: { SERIAL3_PROTOCOL: { value: 23, type: 2 }, SERIAL_PASS2: { value: -1, type: 2 } } }));
  check(ok.port === 3, 'session file accepted');
  let threw = false;
  try { journalFromText(JSON.stringify({ v: 1, original: { FRAME_CLASS: { value: 1, type: 2 } } })); } catch { threw = true; }
  check(threw, 'session file touching non-serial params rejected');
}

// ---------- ByteQueue
{
  const q = new ByteQueue();
  setTimeout(() => q.push(new TextEncoder().encode('hello\nCC')), 20);
  setTimeout(() => q.push(new TextEncoder().encode('C')), 40);
  const a = await q.readUntil(['\n'], 500);
  const b = await q.readUntil(['CCC'], 500);
  const c = await q.readUntil(['x'], 50);
  check(new TextDecoder().decode(a) === 'hello\n' && new TextDecoder().decode(b) === 'CCC' && c.length === 0, 'readUntil across chunks + timeout');
}

console.log(failures ? `\n${failures} FAILED` : '\nall unit tests passed');
process.exit(failures ? 1 : 0);
