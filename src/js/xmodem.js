// xmodem.js — XMODEM sender (128-byte blocks, CRC-16 or checksum), as used by
// the ExpressLRS STM32 serial bootloader.

import { sleep } from './serial.js';

const SOH = 0x01, EOT = 0x04, ACK = 0x06, NAK = 0x15, CAN = 0x18, C = 0x43, FILL = 0x1a;
const BLOCK = 128;

export function crc16xmodem(buf) {
  let crc = 0;
  for (const b of buf) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

export function buildBlock(num, data, crcMode) {
  const blk = new Uint8Array(BLOCK).fill(FILL);
  blk.set(data.subarray(0, BLOCK));
  const out = new Uint8Array(3 + BLOCK + (crcMode ? 2 : 1));
  out[0] = SOH; out[1] = num & 0xff; out[2] = 0xff - (num & 0xff);
  out.set(blk, 3);
  if (crcMode) {
    const c = crc16xmodem(blk);
    out[3 + BLOCK] = c >> 8; out[4 + BLOCK] = c & 0xff;
  } else {
    let s = 0; for (const b of blk) s = (s + b) & 0xff;
    out[3 + BLOCK] = s;
  }
  return out;
}

// Sends `data` once the receiver has asked for it. Pass startByte if the
// caller already consumed the receiver's 'C'/NAK.
export async function xmodemSend(link, data, { onProgress, log, dbg, startByte = null, startTimeoutMs = 10000, firstAckTimeoutMs = 20000, ackTimeoutMs = 4000, maxRetries = 10 } = {}) {
  const blocks = Math.ceil(data.length / BLOCK);
  if (!blocks) throw new Error('Empty firmware image');

  let start = startByte;
  const t0 = performance.now();
  while (start !== C && start !== NAK) {
    if (performance.now() - t0 > startTimeoutMs) throw new Error('XMODEM: receiver never asked for data');
    try { start = (await link.read(1, 500))[0]; } catch { start = null; }
  }
  const crcMode = start === C;
  dbg?.(`XMODEM: ${crcMode ? 'CRC-16' : 'checksum'} mode, ${blocks} blocks of ${BLOCK} bytes`);
  await sleep(20);
  link.q.clear(); // drop the rest of the 'CCC…' run

  let i = 0;
  let retries = 0;
  while (i < blocks) {
    const num = (i + 1) & 0xff;
    const pkt = buildBlock(num, data.subarray(i * BLOCK, (i + 1) * BLOCK), crcMode);
    await link.write(pkt);
    let resp;
    try {
      // the first block can wait on a flash erase
      resp = (await link.read(1, i === 0 ? firstAckTimeoutMs : ackTimeoutMs))[0];
    } catch {
      resp = null;
    }
    if (resp === ACK) {
      i++; retries = 0;
      onProgress?.(i, blocks);
      continue;
    }
    if (resp === CAN) {
      let second = null;
      try { second = (await link.read(1, 500))[0]; } catch { /* none */ }
      if (second === CAN) throw new Error(`XMODEM: receiver cancelled the transfer at block ${i + 1}`);
    }
    retries++;
    const why = resp === null ? 'timeout' : resp === NAK ? 'NAK' : resp === C ? "'C'" : `0x${resp.toString(16)}`;
    log?.(`XMODEM: block ${i + 1}/${blocks} ${why}, resending (${retries}/${maxRetries})`);
    if (retries >= maxRetries) throw new Error(`XMODEM: block ${i + 1} failed ${maxRetries} times (${why})`);
    await sleep(50);
    link.q.clear();
  }

  for (let k = 0; k < 6; k++) {
    await link.write(new Uint8Array([EOT]));
    let resp = null;
    try { resp = (await link.read(1, 2000))[0]; } catch { /* timeout */ }
    if (resp === ACK) { dbg?.('XMODEM: EOT acknowledged'); return { blocks, crcMode }; }
    dbg?.(`XMODEM: EOT answered with ${resp === null ? 'nothing' : '0x' + resp.toString(16)}, retrying`);
  }
  throw new Error('XMODEM: the receiver never acknowledged the end of transfer');
}
