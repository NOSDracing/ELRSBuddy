// espflash.js — flash an ESP receiver in ROM download mode with esptool-js,
// set up for passthrough the way ExpressLRS does it:
//   * one baud rate for everything (no baud change: the FC relays bytes and
//     can't follow a mid-session switch reliably)
//   * no reset lines (the receiver was put in download mode by the "bl" frame)
//   * 2 KB RAM and flash blocks (FC passthrough buffers are small)

import { ESPLoader, Transport } from '../vendor/esptool-js/esptool.mjs';
import { espChipMatches, hex32, fmtSize } from './firmware.js';
import { md5 } from './md5.js';

export async function flashEsp(port, fw, { baud, log, dbg, onProgress, onPhase }) {
  const transport = new Transport(port, false);
  let lineBuf = '';
  const terminal = {
    clean() {},
    writeLine(s) { const t = (lineBuf + s).trim(); lineBuf = ''; if (t) dbg(`esptool: ${t}`); },
    write(s) { lineBuf += s; },
  };
  const loader = new ESPLoader({ transport, baudrate: baud, romBaudrate: baud, terminal, debugLogging: false });
  loader.romBaudrate = baud; // esptool-js 0.6 ignores the constructor option
  loader.baudrate = baud;
  loader.ESP_RAM_BLOCK = 0x0800;

  let chipName = '';
  try {
    onPhase?.('Connecting to the ESP ROM bootloader');
    let desc;
    try {
      desc = await loader.main('no_reset');
    } catch (e) {
      throw new Error(`Could not sync with the ESP bootloader: ${e.message || e}. The receiver may not have entered download mode.`);
    }
    chipName = loader.chip.CHIP_NAME;
    log(`Chip: ${desc}`);
    try { log(`MAC: ${await loader.chip.readMac(loader)}`); } catch { /* optional */ }

    if (!espChipMatches(fw, chipName)) {
      throw new Error(`Wrong firmware for this receiver: the chip is ${chipName}, the file is for ${fw.esp.chipName}. Nothing was written.`);
    }

    loader.FLASH_WRITE_SIZE = 0x0800;
    const address = fw.esp.address;
    log(`Writing ${fmtSize(fw.data.length)} at ${hex32(address)} (compressed, verified by MD5)`);
    onPhase?.('Writing flash');
    await loader.writeFlash({
      fileArray: [{ data: fw.data, address }],
      flashSize: 'keep',
      flashMode: 'keep',
      flashFreq: 'keep',
      eraseAll: false,
      compress: true,
      reportProgress: (_i, written, total) => onProgress?.(written, total),
      calculateMD5Hash: (image) => md5(image),
    });
    log('Flash written and verified');

    onPhase?.('Restarting the receiver');
    if (chipName === 'ESP8266') {
      await loader.after('soft_reset').catch(() => {});
      log('Receiver restarted (soft reset)');
    } else if (typeof loader.chip.watchdogReset === 'function' && chipName !== 'ESP32') {
      try {
        await loader.chip.watchdogReset(loader);
        log('Receiver restarted (watchdog reset)');
      } catch (e) {
        log(`Could not restart the receiver automatically (${e.message || e}). Power-cycle it to start the new firmware.`);
      }
    } else {
      log('This chip cannot be restarted over serial. Power-cycle the receiver to start the new firmware.');
    }
    return { chipName, chipDesc: desc };
  } finally {
    try { await transport.disconnect(); } catch { /* ignore */ }
  }
}
