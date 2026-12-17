// firmware.js — load a receiver firmware file and work out what it is.
//
// ESP receivers: an ESP image (magic 0xE9). ESP32-family app images go to
// 0x10000 (what ELRS passthrough flashing writes); ESP8285/ESP8266 images are
// full images written at 0x0. A merged ESP32 image (bootloader + partitions +
// app) is detected and written at 0x0.
// STM32 receivers: an app-only .bin for the ELRS bootloader (starts with a
// Cortex-M vector table), sent over XMODEM.

export const ESP_CHIPS = {
  0: 'ESP32', 2: 'ESP32-S2', 5: 'ESP32-C3', 9: 'ESP32-S3', 12: 'ESP32-C2', 13: 'ESP32-C6',
  16: 'ESP32-H2', 18: 'ESP32-P4', 20: 'ESP32-C61', 23: 'ESP32-C5',
};
const ELRS_STM32_MAGIC = [0xbe, 0xef, 0xba, 0xbe, 0xca, 0xfe, 0xf0, 0x0d];

export const fmtSize = (n) => (n >= 1024 * 1024 ? `${(n / 1048576).toFixed(2)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);
export const hex32 = (n) => '0x' + (n >>> 0).toString(16).toUpperCase().padStart(8, '0');

async function gunzip(u8) {
  if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot unpack .gz files');
  const ds = new DecompressionStream('gzip');
  const stream = new Blob([u8]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function loadFirmware(name, bytes) {
  let data = bytes;
  let gz = false;
  if (data[0] === 0x1f && data[1] === 0x8b) { data = await gunzip(data); gz = true; }
  const fw = { name, size: data.length, fileSize: bytes.length, data, gz, kind: 'unknown', checks: [], blocking: false };
  const add = (level, text) => { fw.checks.push({ level, text }); if (level === 'err') fw.blocking = true; };
  if (gz) add('info', `Unpacked from .gz (${fmtSize(bytes.length)} → ${fmtSize(data.length)})`);

  if (data.length < 64) { add('err', 'File is too small to be firmware'); return fw; }

  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);

  // ---------- ESP ----------
  const merged0 = data[0] === 0xe9 && data.length > 0x8002 && data[0x8000] === 0xaa && data[0x8001] === 0x50;
  const merged1000 = data[0] === 0xff && data.length > 0x8002 && data[0x1000] === 0xe9 && data[0x8000] === 0xaa && data[0x8001] === 0x50;
  if (data[0] === 0xe9 || merged1000) {
    fw.kind = 'esp';
    const esp = { layout: 'app', chipId: null, chipName: null };
    fw.esp = esp;
    if (merged0 || merged1000) {
      esp.layout = 'merged';
      const hdr = merged1000 ? 0x1000 : 0;
      readEsp32Header(data, dv, hdr, esp);
      add('warn', `Merged ESP32 image (bootloader + partition table + app), written from 0x0. ELRS passthrough normally writes the app only.`);
    } else {
      const seg0 = dv.getUint32(8, true);
      const looks8266 = (seg0 & 0xfff00000) === 0x40100000 || (seg0 & 0xfff00000) === 0x3ff00000 || (data.length > 0x1010 && data[0x1000] === 0xe9 && data[8] !== 0xee);
      if (looks8266) {
        esp.layout = 'esp8266';
        esp.chipName = 'ESP8266/ESP8285';
      } else {
        readEsp32Header(data, dv, 0, esp);
      }
    }
    esp.address = esp.layout === 'app' ? 0x10000 : 0x0;
    if (esp.chipName) add('ok', `ESP image for ${esp.chipName}${esp.chipId !== null ? ` (chip ID ${esp.chipId})` : ''}`);
    else add('warn', `ESP image with unknown chip ID ${esp.chipId}. The chip is checked again after connecting.`);
    add('info', `Will be written at ${hex32(esp.address)}`);

    try {
      const opts = readElrsEspOptions(data, dv, esp);
      if (opts) {
        fw.elrs = opts;
        if (opts.product) add('ok', `ELRS firmware: ${opts.product}${opts.lua ? ` (${opts.lua})` : ''}`);
        if (opts.options) {
          const o = opts.options;
          const bits = [];
          if (o.uid) bits.push('binding UID set'); else bits.push('no binding UID (traditional bind)');
          if (o['rcvr-uart-baud']) bits.push(`UART ${o['rcvr-uart-baud']} baud`);
          if (o.domain !== undefined) bits.push(`domain ${o.domain}`);
          add('info', `ELRS options: ${bits.join(', ')}`);
        }
      } else {
        add('warn', 'No ExpressLRS options block found. Is this ELRS receiver firmware?');
      }
    } catch { add('warn', 'Could not read the ExpressLRS options block'); }

    if (esp.address === 0x10000 && data.length > 0x3f0000) add('err', 'Image is larger than any ESP receiver app partition');
    return fw;
  }

  // ---------- STM32 ----------
  const sp = dv.getUint32(0, true);
  const reset = dv.getUint32(4, true);
  const spOk = sp >= 0x20000000 && sp <= 0x20080000;
  const resetOk = (reset & 1) === 1 && reset >= 0x08000000 && reset < 0x08200000;
  if (spOk && resetOk) {
    fw.kind = 'stm32';
    fw.stm32 = { sp, reset };
    add('ok', `STM32 image: stack ${hex32(sp)}, reset vector ${hex32(reset)}`);
    if (reset < 0x08001000) {
      add('err', 'Reset vector is at the start of flash, so this image includes (or replaces) a bootloader. The ELRS bootloader expects an app-only .bin built for passthrough or UART flashing.');
    }
    const magicAt = findSeq(data, ELRS_STM32_MAGIC);
    if (magicAt >= 0) {
      fw.elrs = { stm32ConfigAt: magicAt };
      add('ok', 'ExpressLRS configuration block found');
    } else {
      add('warn', 'No ExpressLRS configuration block found. Is this ELRS receiver firmware?');
    }
    if (data.length > 0x1c000) add('warn', `Image is ${fmtSize(data.length)}. Many STM32 receivers have 64–128 KB of flash, part of it used by the bootloader.`);
    return fw;
  }

  if (name.toLowerCase().endsWith('.hex')) add('err', 'Intel HEX files are not supported here. Use the .bin from the ELRS build.');
  else add('err', 'Not recognised as ESP or STM32 receiver firmware');
  return fw;
}

function readEsp32Header(data, dv, off, esp) {
  esp.chipId = dv.getUint16(off + 12, true);
  esp.chipName = ESP_CHIPS[esp.chipId] || null;
  esp.headerAt = off;
}

// ELRS appends product name (128), Lua name (16) and an options JSON (512)
// right after the image ends.
function readElrsEspOptions(data, dv, esp) {
  let start, segPos;
  if (esp.layout === 'esp8266') {
    start = data[0x1000] === 0xe9 ? 0x1000 : 0;
    segPos = start + 8;
  } else if (esp.layout === 'app') {
    start = 0;
    segPos = 24;
  } else {
    return null; // merged images: not worth digging for
  }
  let segs = data[start + 1];
  if (segs === 0 || segs > 16) return null;
  let pos = segPos;
  while (segs--) {
    if (pos + 8 > data.length) return null;
    pos += 8 + dv.getUint32(pos + 4, true);
  }
  pos = (pos + 16) & ~15;
  if (esp.layout === 'app' && data[23] === 1) pos += 32; // appended SHA-256
  if (pos + 128 + 16 > data.length) return null;
  const str = (a, n) => { let s = ''; for (let i = 0; i < n; i++) { const c = data[a + i]; if (!c) break; if (c < 0x20 || c > 0x7e) return null; s += String.fromCharCode(c); } return s; };
  const product = str(pos, 128);
  const lua = str(pos + 128, 16);
  let options = null;
  const jsonStart = pos + 144;
  if (jsonStart < data.length && data[jsonStart] === 0x7b) {
    let end = jsonStart;
    while (end < data.length && end < jsonStart + 512 && data[end]) end++;
    try { options = JSON.parse(new TextDecoder().decode(data.subarray(jsonStart, end))); } catch { options = null; }
  }
  if (!product && !options) return null;
  return { product: product || '', lua: lua || '', options };
}

export function findSeq(hay, needle) {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

// Chip detected over the wire vs the chip the file was built for.
export function espChipMatches(fw, detectedName) {
  const n = (detectedName || '').toUpperCase();
  if (fw.esp.layout === 'esp8266') return n.startsWith('ESP8266') || n.startsWith('ESP8285');
  if (!fw.esp.chipName) return true; // unknown ID: can't say
  return n.startsWith(fw.esp.chipName.toUpperCase()) && !(fw.esp.chipName === 'ESP32' && /ESP32-/.test(n));
}
