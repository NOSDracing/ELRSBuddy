// elrs.js — talking to a running ExpressLRS receiver and its bootloaders.
//
// A running ELRS receiver accepts a CRSF "bl" command frame and reboots into
// its bootloader: ESP receivers into the chip's ROM download mode (then
// esptool takes over), STM32 receivers into the ELRS serial bootloader, which
// prints a few lines and then asks for an XMODEM transfer with 'C' characters.
// The same frames ExpressLRS's own flashers send.

import { sleep, toText } from './serial.js';

export const FLASH_BAUD = 420000;

export function crc8D5(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0xd5) & 0xff : (crc << 1) & 0xff;
  }
  return crc;
}

// CRSF frame to the receiver address (0xEC): type 0x32 (command), "bl"
export function bootloaderFrame() {
  const f = [0xec, 0x04, 0x32, 0x62, 0x6c];
  return new Uint8Array([...f, crc8D5(f.slice(2))]);
}

// ESP ROM baud-training bytes. Sent first so a receiver that is already in
// ROM download mode (boot button held) doesn't lock onto the wrong baud rate
// when it sees the CRSF frame.
export function espTrainingBytes() {
  const t = new Uint8Array(4 + 32);
  t.set([0x07, 0x07, 0x12, 0x20]);
  t.fill(0x55, 4);
  return t;
}

const clean = (s) => s.replace(/[^\x20-\x7e]/g, '').trim();

// ESP: ask the running firmware to reboot into ROM download mode. Returns the
// target name the receiver printed (empty if it said nothing, e.g. it was
// already in download mode or runs very old firmware).
export async function rebootEspToRom(link, { log, dbg }) {
  await link.drain(150);
  dbg?.('ELRS → ROM training bytes');
  await link.write(espTrainingBytes());
  await sleep(200);
  dbg?.('ELRS → CRSF bootloader command (EC 04 32 "bl")');
  await link.write(bootloaderFrame());
  const line = clean(await link.readLine(800));
  if (line) log?.(`Receiver reports target: ${line}`);
  else log?.('Receiver did not report a target name (already in download mode, or old firmware). Continuing.');
  await sleep(500);
  return line;
}

// STM32: get the ELRS serial bootloader to the point where it is sending 'C'
// (ready for XMODEM-CRC). Returns what it learned about the receiver.
export async function enterStm32Bootloader(link, { log, dbg, attempts = 10 }) {
  const info = { target: '', blType: '', blVersion: '' };
  const enc = new TextEncoder();

  dbg?.('Checking whether the bootloader is already waiting (CCC)…');
  if (toText(await link.q.readUntil(['CCC'], 1500)).includes('CCC')) {
    log?.('Bootloader is already waiting for a transfer.');
    return info;
  }

  let got = false;
  let delayBeforeB = 500;
  for (let attempt = 1; attempt <= attempts && !got; attempt++) {
    log?.(`Asking the receiver to reboot into its bootloader (attempt ${attempt}/${attempts})`);
    await link.write(bootloaderFrame());
    const until = performance.now() + 2000;
    while (performance.now() < until && !got) {
      const raw = toText(await link.q.readUntil(['\n', 'CCC'], Math.max(10, until - performance.now())));
      if (!raw) continue;
      const line = clean(raw);
      if (!line) continue;
      dbg?.(`RX: ${line}`);
      if (line.includes('BL_TYPE')) {
        info.blType = line.slice(line.indexOf('BL_TYPE') + 7).trim();
        log?.(`Bootloader type: ${info.blType}`);
        delayBeforeB = 100;
      } else if (/===\s*[vV].*===/.test(line)) {
        info.blVersion = line.replace(/=/g, '').trim();
        log?.(`Bootloader version: ${info.blVersion}`);
      } else if (line.includes('hold down button')) {
        // ELRS bootloader prompt; 'bbbbbb' is the answer that skips the button
        await sleep(delayBeforeB);
        dbg?.("ELRS → 'bbbbbb'");
        await link.write(enc.encode('bbbbbb'));
        got = true;
      } else if (line.includes('CCC')) {
        got = true;
      } else if (line.includes('_RX')) {
        info.target = line;
        log?.(`Receiver reports target: ${line}`);
      }
    }
  }
  if (!got) throw new Error('The receiver did not enter its bootloader. Check the wiring (TX and RX both connected, not inverted) and that the receiver runs ELRS.');

  log?.('Bootloader entered, waiting for sync…');
  const sync = toText(await link.q.readUntil(['CCC'], 15000));
  if (!sync.includes('CCC')) throw new Error('No sync from the ELRS bootloader (expected "CCC").');
  log?.('Bootloader sync OK');
  return info;
}
