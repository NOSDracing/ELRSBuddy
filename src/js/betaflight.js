// betaflight.js — receiver flashing through the Betaflight CLI's
// serialpassthrough command (also INAV). Nothing is saved on the FC; the
// passthrough lasts until the FC is power-cycled.

import { FLASH_BAUD } from './elrs.js';
import { sleep, toText } from './serial.js';
import { flashReceiver } from './rx.js';

async function cli(link, cmd, timeoutMs = 1500) {
  await link.write(`${cmd}\r\n`);
  return toText(await link.q.readUntil(['# '], timeoutMs));
}

// Returns null if no CLI answered.
export async function bfProbe(link, ui) {
  await link.drain(50);
  await link.write('#');
  const hello = toText(await link.q.readUntil(['# ', 'CCC'], 1500));
  if (hello.includes('CCC')) return { fw: 'betaflight', alreadyPassthrough: true, problems: [], ports: [] };
  if (!hello.includes('#')) return null;
  ui.dbg(`CLI: ${hello.replace(/\s+/g, ' ').trim()}`);

  const ver = await cli(link, 'version');
  const version = (ver.split(/\r?\n/).find((l) => /Betaflight|INAV|Emuflight/i.test(l)) || '').replace(/^#\s*/, '').trim();

  const get = async (name) => {
    const r = await cli(link, `get ${name}`);
    const m = r.match(new RegExp(`${name}\\s*=\\s*(\\S+)`));
    return m ? m[1] : null;
  };
  const problems = [];
  const provider = await get('serialrx_provider');
  if (provider && !['CRSF', 'ELRS', 'MAVLINK'].includes(provider)) problems.push(`serialrx_provider is ${provider} (expected CRSF)`);
  if ((await get('serialrx_inverted')) === 'ON') problems.push('serialrx_inverted is ON');
  if ((await get('serialrx_halfduplex')) === 'ON') problems.push('serialrx_halfduplex is ON (needs full duplex)');

  const serial = await cli(link, 'serial', 2000);
  const ports = [];
  for (const line of serial.split(/\r?\n/)) {
    const m = line.match(/serial\s+((?:UART)?\d+)\s+(\d+)\s/);
    if (m) ports.push({ id: m[1], mask: Number(m[2]), rx: (Number(m[2]) & 64) === 64 });
  }
  return { fw: 'betaflight', version, provider, problems, ports, rxPort: ports.find((p) => p.rx)?.id ?? null };
}

export async function bfFlash(fc, ui, fw, { port }) {
  ui.step('scan', 'done', `port ${port}`);
  ui.step('save', 'skip', 'nothing saved on Betaflight');
  ui.step('release', 'skip');
  ui.step('passthrough', 'active');
  if (port != null) {
    ui.log(`CLI: serialpassthrough ${port} ${FLASH_BAUD}`);
    await fc.link.write(`serialpassthrough ${port} ${FLASH_BAUD}\r\n`);
    await sleep(300);
    await fc.link.drain(300);
    ui.ok('Passthrough active');
  } else {
    ui.log('FC is already in passthrough');
  }
  ui.step('passthrough', 'done', `port ${port}`);
  const rx = await flashReceiver(fc.link, fw, ui);
  ui.step('exit', 'skip', 'replug the FC');
  ui.step('restore', 'skip');
  ui.warn('Betaflight stays in passthrough until it is power-cycled. Unplug the FC to finish.');
  return rx;
}
