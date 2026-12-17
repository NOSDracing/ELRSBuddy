// rx.js — flash the receiver once the FC is relaying bytes to it.
import { FLASH_BAUD, rebootEspToRom, enterStm32Bootloader } from './elrs.js';
import { xmodemSend } from './xmodem.js';
import { flashEsp } from './espflash.js';
import { fmtSize } from './firmware.js';

// link: open Link at FLASH_BAUD whose bytes reach the receiver.
// Leaves the link open again afterwards.
export async function flashReceiver(link, fw, ui) {
  const { log, ok, dbg, progress, step } = ui;
  if (fw.kind === 'esp') {
    step('bootloader', 'active');
    progress.start('Rebooting receiver to download mode', 0);
    const target = await rebootEspToRom(link, { log, dbg });
    step('bootloader', 'done', target || 'no target reported');

    step('flash', 'active');
    await link.close();
    let res;
    try {
      res = await flashEsp(link.port, fw, {
        baud: FLASH_BAUD,
        log,
        dbg,
        onPhase: (p) => { progress.label(p); dbg(p); },
        onProgress: (done, total) => { progress.ensure('Writing flash', total); progress.set(done); },
      });
    } finally {
      await link.open(FLASH_BAUD);
    }
    ok(`Receiver flashed (${res.chipName})`);
    step('flash', 'done', res.chipName);
    return { target, chip: res.chipDesc };
  }

  if (fw.kind === 'stm32') {
    step('bootloader', 'active');
    progress.start('Entering ELRS bootloader', 0);
    await link.drain(100);
    const info = await enterStm32Bootloader(link, { log, dbg });
    step('bootloader', 'done', info.target || info.blType || 'bootloader ready');

    step('flash', 'active');
    const blocks = Math.ceil(fw.data.length / 128);
    progress.start(`Sending ${fmtSize(fw.data.length)} over XMODEM`, blocks);
    log(`Sending ${fmtSize(fw.data.length)} (${blocks} blocks)`);
    let lastPct = -1;
    await xmodemSend(link, fw.data, {
      startByte: 0x43,
      log,
      dbg,
      onProgress: (i, n) => {
        progress.set(i);
        const pct = Math.floor((i / n) * 100);
        if (pct % 10 === 0 && pct !== lastPct) { lastPct = pct; dbg(`XMODEM ${pct}% (${i}/${n})`); }
      },
    });
    ok('Receiver flashed. The ELRS bootloader starts the new firmware.');
    step('flash', 'done', `${blocks} blocks`);
    return { target: info.target, chip: 'STM32' };
  }
  throw new Error('Unknown firmware type');
}
