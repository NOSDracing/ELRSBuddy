// app.js — UI controller for ELRSBuddy.
import { Link, preferredApi, requestPort, findPermittedPort, serialApis, sleep } from './serial.js';
import { FLASH_BAUD } from './elrs.js';
import { loadFirmware, fmtSize, hex32 } from './firmware.js';
import { MavSession } from './mavlink.js';
import { apScan, apFlash, apRestore, apReboot, protoName, describeOptions, baudFromParam, OPT_INVERT, OPT_HALFDUPLEX, RCIN } from './ardupilot.js';
import { bfProbe, bfFlash } from './betaflight.js';
import { loadJournal, saveJournal, clearJournal, journalFromText } from './journal.js';

export const APP_VERSION = '0.1.0';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const state = {
  api: null,
  link: null,
  info: null, // apScan() or bfProbe() result
  fw: null,
  busy: false,
  lastRx: null,
};

// ---------------------------------------------------------------- log
const logEl = $('log');
const logLines = [];
function log(msg, cls = '') {
  const t = new Date().toTimeString().slice(0, 8);
  logLines.push(`${t}  ${cls === 'd' ? '· ' : cls === 'e' ? '✕ ' : cls === 'w' ? '! ' : ''}${msg}`);
  const line = document.createElement('div');
  if (cls === 'd') line.className = 'dl';
  line.innerHTML = `<span class="t">${t}</span>  <span class="${cls}">${esc(msg)}</span>`;
  logEl.appendChild(line);
  if (logEl.childElementCount > 4000) logEl.firstChild.remove();
  logEl.scrollTop = logEl.scrollHeight;
}
const ui = {
  log: (m) => log(m),
  ok: (m) => log(m, 's'),
  warn: (m) => log(m, 'w'),
  err: (m) => log(m, 'e'),
  dbg: (m) => log(m, 'd'),
};

// ---------------------------------------------------------------- progress
const progress = {
  total: 1, done: 0, cur: '',
  start(label, total = 0) {
    this.total = total || 1; this.done = 0; this.cur = label;
    $('progressWrap').hidden = false;
    $('progressLabel').textContent = label;
    document.querySelector('.progress').classList.toggle('indeterminate', !total);
    this._paint();
  },
  ensure(label, total) { if (this.cur !== label || this.total !== total) this.start(label, total); },
  label(l) { $('progressLabel').textContent = l; },
  set(done) { this.done = done; this._paint(); },
  indeterminate(on) { document.querySelector('.progress').classList.toggle('indeterminate', on); this._paint(); },
  _paint() {
    const ind = document.querySelector('.progress').classList.contains('indeterminate');
    const p = Math.min(100, Math.round((this.done / this.total) * 100));
    $('progressBar').style.width = p + '%';
    $('progressPct').textContent = ind ? '' : p + '%';
  },
  finish(label) { this.indeterminate(false); this.set(this.total); this.label(label); },
};
ui.progress = progress;

// ---------------------------------------------------------------- steps
const STEPS = [
  ['scan', 'Read FC setup'],
  ['save', 'Save original settings'],
  ['release', 'Free the receiver port'],
  ['passthrough', 'Start passthrough'],
  ['bootloader', 'Receiver bootloader'],
  ['flash', 'Write firmware'],
  ['exit', 'Leave passthrough'],
  ['restore', 'Restore FC settings'],
];
function resetSteps() {
  $('steps').innerHTML = STEPS.map(([id, name]) => `<li data-step="${id}"><span>${esc(name)}</span><span class="sd"></span></li>`).join('');
}
ui.step = (id, st, detail = '') => {
  const li = document.querySelector(`#steps li[data-step="${id}"]`);
  if (!li) return;
  li.className = st;
  li.querySelector('.sd').textContent = detail;
  if (st === 'active') ui.dbg(`Step: ${li.firstChild.textContent}`);
};
function failActiveStep() {
  document.querySelectorAll('#steps li.active').forEach((li) => { li.className = 'fail'; });
}

// ---------------------------------------------------------------- modal
function confirmModal({ title, html, okText = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    $('modalTitle').textContent = title;
    $('modalBody').innerHTML = html;
    $('modalOk').textContent = okText;
    $('modalOk').disabled = danger;
    $('modal').hidden = false;
    $('modalOk').focus();
    const done = (v) => {
      $('modal').hidden = true;
      $('modalOk').onclick = $('modalCancel').onclick = $('modalX').onclick = null;
      document.removeEventListener('keydown', onKey);
      resolve(v);
    };
    const onKey = (e) => { if (e.key === 'Escape') done(false); };
    document.addEventListener('keydown', onKey);
    $('modalOk').onclick = () => done(true);
    $('modalCancel').onclick = () => done(false);
    $('modalX').onclick = () => done(false);
    // "type to confirm" style gate for risky plans
    const gate = $('modalBody').querySelector('[data-gate]');
    if (gate) gate.onchange = () => { $('modalOk').disabled = !gate.checked; };
  });
}
function alertModal(title, html) {
  $('modalCancel').hidden = true;
  return confirmModal({ title, html, okText: 'OK' }).finally(() => { $('modalCancel').hidden = false; });
}

// ---------------------------------------------------------------- busy guard
let wakeLock = null;
async function withBusy(label, fn) {
  if (state.busy) return;
  state.busy = true;
  refresh();
  navigator.wakeLock?.request('screen').then((l) => { wakeLock = l; }).catch(() => {});
  try {
    await fn();
  } catch (e) {
    if (e?.name === 'NotFoundError' && /No port|No device/i.test(e.message)) {
      ui.log('No device selected.');
    } else {
      if (!e.reported) ui.err(`${label} failed: ${e.message || e}`);
      failActiveStep();
      progress.indeterminate(false);
      progress.label(`${label} failed`);
      await alertModal(`${label} failed`, `<p>${esc(e.message || e)}</p>${loadJournal() ? '<p class="warnline">The original FC settings are saved. Open the Restore tab to put them back once the FC answers MAVLink again.</p>' : ''}`);
    }
  } finally {
    state.busy = false;
    try { await wakeLock?.release(); } catch { /* ignore */ }
    wakeLock = null;
    refresh();
  }
}
window.addEventListener('beforeunload', (e) => { if (state.busy) { e.preventDefault(); e.returnValue = ''; } });

// ---------------------------------------------------------------- rendering
const kvHtml = (pairs) => pairs.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('');

function selectedPort() {
  const v = $('rxPort').value;
  if (!state.info || v === '') return null;
  if (state.info.fw === 'ardupilot') return state.info.ports.find((p) => String(p.n) === v) || null;
  return state.info.ports.find((p) => p.id === v) || null;
}

function renderFc() {
  const i = state.info;
  if (!state.link) { $('fcInfo').innerHTML = kvHtml([['Status', 'Not connected']]); return; }
  const rows = [['Port', esc(state.link.describe())], ['Via', esc(state.link.kind)]];
  if (!i) rows.push(['Firmware', '<span class="warnline">No reply (MAVLink or CLI)</span>']);
  else if (i.fw === 'ardupilot') {
    rows.push(['Firmware', 'ArduPilot <span class="muted">MAVLink</span>']);
    rows.push(['System', `${i.sysid}${i.armed ? ' <span class="errline">ARMED</span>' : ' <span class="muted">disarmed</span>'}`]);
    rows.push(['Passthru', `<span class="mono">PASS1 ${i.pass1} · PASS2 ${i.pass2} · TIMO ${i.passtimo}</span>`]);
  } else {
    rows.push(['Firmware', `${esc(i.version || 'Betaflight CLI')} <span class="muted">beta</span>`]);
    if (i.alreadyPassthrough) rows.push(['Mode', '<span class="warnline">Already in passthrough</span>']);
  }
  $('fcInfo').innerHTML = kvHtml(rows);
}

function renderRx() {
  const p = selectedPort();
  const rows = [];
  if (!state.info) rows.push(['Status', 'Connect the FC to find the receiver port']);
  else if (state.info.fw === 'ardupilot') {
    if (p) {
      rows.push(['Port', `SERIAL${p.n} <span class="muted">${esc(protoName(p.protocol))}</span>`]);
      if (p.baudParam !== null) rows.push(['Baud', `${baudFromParam(p.baudParam).toLocaleString()} <span class="muted">param ${p.baudParam}</span>`]);
      const bad = p.options & (OPT_INVERT | OPT_HALFDUPLEX);
      rows.push(['Wiring', bad ? `<span class="warnline">${esc(describeOptions(p.options))}</span>` : esc(describeOptions(p.options))]);
    } else rows.push(['Status', '<span class="warnline">No RC input port found. Pick the port by hand.</span>']);
  } else if (p) {
    rows.push(['Port', `${esc(p.id)} <span class="muted">Serial RX</span>`]);
    if (state.info.problems?.length) rows.push(['Config', `<span class="warnline">${esc(state.info.problems.join('; '))}</span>`]);
  }
  if (state.fw && state.fw.kind !== 'unknown') rows.push(['Firmware', esc(state.fw.kind === 'esp' ? state.fw.esp.chipName || 'ESP' : 'STM32')]);
  if (state.lastRx) rows.push(['Last flash', `<span style="color:var(--ok)">OK</span> <span class="muted">${esc(state.lastRx.chip || '')}${state.lastRx.target ? ' · ' + esc(state.lastRx.target) : ''}</span>`]);
  $('rxInfo').innerHTML = kvHtml(rows);
}

function renderPorts() {
  const sel = $('rxPort');
  const i = state.info;
  if (!i) { sel.innerHTML = '<option value="">Connect the FC first</option>'; return; }
  if (i.fw === 'ardupilot') {
    sel.innerHTML = i.ports.map((p) => {
      const mark = p.protocol === RCIN ? ' ★' : '';
      return `<option value="${p.n}">SERIAL${p.n} · ${esc(protoName(p.protocol))}${mark}</option>`;
    }).join('');
    if (i.rcin.length) sel.value = String(i.rcin[0]);
    $('rxPortHint').textContent = i.rcin.length > 1
      ? `More than one port is set to RC input (SERIAL${i.rcin.join(', SERIAL')}). Pick the one wired to the ELRS receiver.`
      : i.rcin.length ? `SERIAL${i.rcin[0]} is set to RC input (protocol 23) and was picked automatically.` : 'No port is set to RC input. Pick the receiver\'s port by hand.';
  } else {
    sel.innerHTML = i.ports.map((p) => `<option value="${esc(p.id)}">Port ${esc(p.id)}${p.rx ? ' · Serial RX ★' : ''}</option>`).join('');
    if (i.rxPort !== null) sel.value = i.rxPort;
    $('rxPortHint').textContent = i.rxPort !== null ? `Port ${i.rxPort} has Serial RX enabled and was picked automatically.` : 'No port has Serial RX enabled.';
  }
}

function renderFile() {
  const fw = state.fw;
  if (!fw) { $('fileCard').hidden = true; return; }
  $('fileCard').hidden = false;
  const badge = fw.kind === 'esp' ? (fw.esp.chipName || 'ESP') : fw.kind === 'stm32' ? 'STM32' : 'Unknown';
  $('fileCard').innerHTML = `
    <div><span class="badge">${esc(badge)}</span><span class="fname">${esc(fw.name)}</span> <span class="muted">· ${fmtSize(fw.size)}</span></div>
    <ul class="checks">${fw.checks.map((c) => `<li class="${c.level}">${esc(c.text)}</li>`).join('')}</ul>`;
}

function renderJournal() {
  const j = loadJournal();
  $('restoreDot').hidden = !j;
  $('journalDownload').disabled = !j;
  $('journalDiscard').disabled = !j || state.busy;
  if (!j) {
    $('journalView').innerHTML = '<p>No unfinished session. Nothing needs restoring.</p>';
    $('journalBanner').hidden = true;
    return;
  }
  const when = new Date(j.startedAt).toLocaleString();
  $('journalView').innerHTML = `
    <p>Started ${esc(when)} on ${esc(j.deviceName || 'an FC')} (system ${esc(j.sysid ?? '?')}), receiver on SERIAL${esc(j.port)}. Stage: <span class="mono">${esc(j.stage)}</span>.</p>
    <table class="plan"><tr><th>Parameter</th><th>Original value</th></tr>
    ${Object.entries(j.original).map(([k, v]) => `<tr><td class="mono">${esc(k)}</td><td class="mono">${esc(v.value)}</td></tr>`).join('')}</table>`;
  $('journalBanner').hidden = false;
  $('journalBanner').innerHTML = `An earlier session changed FC settings and did not finish putting them back (SERIAL${esc(j.port)}, ${esc(when)}). Connect that FC and restore them.<br><button class="btn small" id="bannerRestore">Open Restore</button>`;
  $('bannerRestore').onclick = () => showTab('restore');
}

function refresh() {
  const b = state.busy;
  const connected = !!state.link;
  $('connectBtn').hidden = connected;
  $('connectBtn').disabled = b || !state.api;
  $('disconnectBtn').hidden = !connected;
  $('disconnectBtn').disabled = b;
  $('rescanBtn').hidden = !connected;
  $('rescanBtn').disabled = b;
  $('fcDot').className = 'dot' + (connected ? (b ? ' busy' : state.info ? ' on' : '') : '');
  $('rxDot').className = 'dot' + (state.lastRx ? ' on' : b && connected ? ' busy' : '');
  $('rxPort').disabled = b || !state.info || state.info.alreadyPassthrough;
  $('fileInput').disabled = b;
  $('releaseMode').disabled = b;
  $('passTimeout').disabled = b;
  $('apOptions').hidden = state.info?.fw === 'betaflight';

  const ap = state.info?.fw === 'ardupilot';
  const j = loadJournal();
  let label = 'Flash receiver';
  let can = false;
  if (!connected) label = 'Connect the FC';
  else if (!state.info) label = 'FC not recognised';
  else if (state.info.armed) label = 'Disarm the vehicle';
  else if (ap && j) label = 'Restore the saved session first';
  else if (!selectedPort() && !state.info.alreadyPassthrough) label = 'Pick the receiver port';
  else if (!state.fw) label = 'Choose a firmware file';
  else if (state.fw.blocking) label = 'Fix the file errors above';
  else can = true;
  $('flashBtn').disabled = b || !can;
  $('flashBtn').textContent = label;

  $('restoreBtn').disabled = b || !j || !ap;
  $('rebootBtn').disabled = b || !ap;
  renderJournal();
}

function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => {
    const on = t.dataset.tab === name;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', on);
  });
  document.querySelectorAll('.panel').forEach((p) => { p.hidden = p.id !== `tab-${name}`; });
}

// ---------------------------------------------------------------- FC connection
function attachLink(link) {
  link.onLost = () => {
    if (state.link !== link) return;
    if (state.reconnecting) return; // expected during an FC reboot
    if (state.busy) { ui.dbg('USB device dropped off (FC rebooting)'); return; }
    ui.warn('USB connection lost');
    if (!state.busy) { state.link = null; state.info = null; renderAll(); }
  };
  state.link = link;
}

// Used after an FC reboot: wait for the same USB device to come back and reopen it.
const fc = {
  get link() { return state.link; },
  async reconnect({ timeoutMs = 30000 } = {}) {
    const old = state.link;
    const id = old.identity();
    state.reconnecting = true;
    try {
      await old.close();
      ui.log('Waiting for the FC to come back on USB…');
      progress.start('Waiting for FC', 0);
      await sleep(2500);
      const t0 = performance.now();
      let tries = 0;
      while (performance.now() - t0 < timeoutMs) {
        tries++;
        let port = null;
        try { port = await findPermittedPort(id); } catch (e) { ui.dbg(`Port lookup: ${e.message}`); }
        if (port) {
          const link = new Link(port, id.api);
          try {
            await link.open(FLASH_BAUD);
            attachLink(link);
            ui.ok(`Reconnected (${link.describe()})`);
            renderFc();
            return link;
          } catch (e) {
            ui.dbg(`Reopen attempt ${tries}: ${e.message}`);
            try { await link.close(); } catch { /* ignore */ }
          }
        }
        await sleep(700);
      }
      throw new Error('The FC did not reappear on USB. Replug it, press Connect FC, then use the Restore tab.');
    } finally {
      state.reconnecting = false;
    }
  },
};

async function identify() {
  state.info = null;
  const link = state.link;
  ui.log('Looking for ArduPilot (MAVLink)…');
  const mav = new MavSession(link, { log: ui.log, dbg: ui.dbg });
  let info = null;
  try {
    info = await apScan(link, ui, { mav });
  } finally {
    await mav.stop();
  }
  if (info) {
    ui.ok(`ArduPilot, system ${info.sysid}. Ports: ${info.ports.map((p) => `SERIAL${p.n}=${p.protocol}`).join(' ')}`);
    if (info.rcin.length) ui.log(`Receiver port: SERIAL${info.rcin.join(', SERIAL')} (RC input)`);
    else ui.warn('No SERIALn_PROTOCOL is set to 23 (RC input).');
    if (info.armed) ui.err('Vehicle is armed. Flashing is blocked until it is disarmed.');
  } else {
    ui.log('No MAVLink heartbeat. Trying the Betaflight CLI…');
    info = await bfProbe(link, ui);
    if (info?.alreadyPassthrough) ui.warn('The FC is already in passthrough to an ELRS bootloader.');
    else if (info) {
      ui.ok(`Betaflight CLI: ${info.version || 'connected'}`);
      if (info.problems.length) ui.warn(`Serial RX config: ${info.problems.join('; ')}`);
    } else {
      ui.warn('No reply from MAVLink or a CLI. If a passthrough session is still running, wait for its timeout or replug the FC.');
    }
  }
  state.info = info;
  renderAll();
}

function renderAll() { renderFc(); renderPorts(); renderRx(); renderFile(); refresh(); }

$('connectBtn').onclick = () => withBusy('Connect', async () => {
  const port = await requestPort(state.api); // first await: keeps the click's user activation
  const link = new Link(port, state.api);
  await link.open(FLASH_BAUD);
  attachLink(link);
  ui.ok(`Connected to ${link.describe()} via ${link.kind}`);
  renderFc();
  await identify();
});

$('rescanBtn').onclick = () => withBusy('Scan', identify);

$('disconnectBtn').onclick = () => withBusy('Disconnect', async () => {
  const link = state.link;
  if (state.info?.fw === 'betaflight' && !state.info.alreadyPassthrough) {
    try { await link.write('exit\r\n'); ui.log('Left the Betaflight CLI (FC reboots, nothing saved)'); } catch { /* ignore */ }
    await sleep(150);
  }
  state.link = null; state.info = null;
  await link.close();
  ui.log('Disconnected');
  renderAll();
});

// ---------------------------------------------------------------- file
$('fileInput').onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const bytes = new Uint8Array(await f.arrayBuffer());
    state.fw = await loadFirmware(f.name, bytes);
    ui.log(`Loaded ${f.name} (${fmtSize(state.fw.size)}): ${state.fw.kind === 'esp' ? `ESP ${state.fw.esp.chipName || ''} image → ${hex32(state.fw.esp.address)}` : state.fw.kind === 'stm32' ? 'STM32 app image (XMODEM)' : 'not recognised'}`);
    for (const c of state.fw.checks) if (c.level === 'err') ui.err(c.text); else if (c.level === 'warn') ui.warn(c.text); else ui.dbg(c.text);
  } catch (err) {
    state.fw = null;
    ui.err(`Could not read ${f.name}: ${err.message}`);
  }
  renderAll();
};

$('rxPort').onchange = () => { renderRx(); refresh(); };

// settings persistence
const SETTINGS = 'elrsbuddy.settings';
try {
  const s = JSON.parse(localStorage.getItem(SETTINGS) || '{}');
  if (s.release) $('releaseMode').value = s.release;
  if (s.timeout) $('passTimeout').value = s.timeout;
  if (s.verbose === false) $('verboseToggle').checked = false;
} catch { /* ignore */ }
function saveSettings() {
  localStorage.setItem(SETTINGS, JSON.stringify({ release: $('releaseMode').value, timeout: Number($('passTimeout').value), verbose: $('verboseToggle').checked }));
}
$('releaseMode').onchange = saveSettings;
$('passTimeout').onchange = () => {
  let v = Math.round(Number($('passTimeout').value) || 20);
  v = Math.min(120, Math.max(10, v));
  $('passTimeout').value = v;
  saveSettings();
};

// ---------------------------------------------------------------- flash
function planHtml(p, release, timeoutS) {
  const i = state.info;
  const rows = [];
  const relVal = release === 'none' ? -1 : 2;
  if (release !== 'skip' && p.protocol !== relVal) rows.push([`SERIAL${p.n}_PROTOCOL`, p.protocol, relVal]);
  if (p.baudParam !== 420 && p.baudParam !== 420000) rows.push([`SERIAL${p.n}_BAUD`, p.baudParam ?? '?', 420]);
  if (i.passtimo !== timeoutS) rows.push(['SERIAL_PASSTIMO', i.passtimo, timeoutS]);
  if (i.pass1 !== 0) rows.push(['SERIAL_PASS1', i.pass1, 0]);
  rows.push(['SERIAL_PASS2', i.pass2, `${p.n} (temporary)`]);
  return `<table class="plan"><tr><th>Parameter</th><th>Now</th><th>During</th></tr>${rows.map(([k, a, b]) => `<tr><td class="mono">${k}</td><td class="mono">${esc(a)}</td><td class="mono to">${esc(b)}</td></tr>`).join('')}</table>`;
}

$('flashBtn').onclick = async () => {
  const fw = state.fw;
  const p = selectedPort();
  const i = state.info;
  if (!fw || !i) return;
  const warnings = [];
  const release = $('releaseMode').value;
  const timeoutS = Number($('passTimeout').value) || 20;

  let html = `<dl class="kv">${kvHtml([
    ['Firmware', `${esc(fw.name)} <span class="muted">${fmtSize(fw.size)}</span>`],
    ['Receiver', fw.kind === 'esp' ? `ESP ${esc(fw.esp.chipName || '')} · esptool at ${hex32(fw.esp.address)}` : 'STM32 · ELRS bootloader (XMODEM)'],
  ])}</dl>`;

  if (i.fw === 'ardupilot') {
    if (p.protocol !== RCIN) warnings.push(`SERIAL${p.n} is set to ${protoName(p.protocol)}, not RC input. Make sure the receiver really is on this port.`);
    if (p.options & OPT_HALFDUPLEX) warnings.push(`SERIAL${p.n} is configured half-duplex. Bootloader flashing needs both TX and RX wires.`);
    if (p.options & OPT_INVERT) warnings.push(`SERIAL${p.n} has inversion set. ELRS uses non-inverted serial.`);
    html += `<p>These FC parameters change for the session and are put back afterwards:</p>${planHtml(p, release, timeoutS)}`;
    html += `<p class="muted">${release === 'skip' ? 'No reboot is needed before flashing.' : 'The FC reboots once now and once at the end.'} After flashing, the app waits ${timeoutS} s for passthrough to time out before restoring.</p>`;
  } else {
    if (i.problems?.length) warnings.push(...i.problems);
    html += `<p>Betaflight: <span class="mono">serialpassthrough ${esc(p ? p.id : '?')} ${FLASH_BAUD}</span>. Nothing is saved on the FC. Unplug the FC afterwards.</p>`;
  }
  for (const c of fw.checks) if (c.level === 'warn') warnings.push(c.text);
  if (warnings.length) html += `<ul>${warnings.map((w) => `<li class="warnline">${esc(w)}</li>`).join('')}</ul>`;
  html += '<p>Keep the FC plugged in and this page open until it finishes.</p>';

  if (!(await confirmModal({ title: 'Flash receiver', html, okText: 'Flash' }))) return;

  resetSteps();
  await withBusy('Flash', async () => {
    state.lastRx = null;
    const t0 = performance.now();
    ui.log(`=== Flashing ${fw.name} through ${i.fw === 'ardupilot' ? `ArduPilot SERIAL${p.n}` : `Betaflight port ${p?.id}`} ===`);
    let rx;
    if (i.fw === 'ardupilot') rx = await apFlash(fc, ui, fw, { port: p.n, release, timeoutS });
    else rx = await bfFlash(fc, ui, fw, { port: p.id });
    state.lastRx = rx;
    const secs = Math.round((performance.now() - t0) / 1000);
    progress.finish('Done');
    ui.ok(`=== Done in ${secs} s ===`);
    renderRx();
    await alertModal('Receiver flashed', `<p>${esc(fw.name)} was written${rx.chip ? ` to the ${esc(rx.chip)}` : ''}.</p>${i.fw === 'ardupilot' ? '<p>FC settings were restored and the FC is rebooting.</p>' : '<p>Unplug the FC to leave passthrough.</p>'}`);
    if (i.fw === 'ardupilot') {
      // the FC reboots after restore; reconnect quietly so the UI stays live
      try { await fc.reconnect({ timeoutMs: 20000 }); await identify(); } catch { state.link = null; state.info = null; }
    }
  });
};

// ---------------------------------------------------------------- restore tab
$('restoreBtn').onclick = () => withBusy('Restore', async () => {
  resetSteps();
  const ok = await apRestore(fc, ui, loadJournal());
  if (ok) {
    progress.finish('Restored');
    await alertModal('Settings restored', '<p>The original FC settings are back and verified. The FC is rebooting if the receiver port was changed.</p>');
    try { await fc.reconnect({ timeoutMs: 20000 }); await identify(); } catch { /* user can reconnect */ }
  }
});

$('journalDownload').onclick = () => {
  const j = loadJournal();
  if (!j) return;
  download(`elrsbuddy-session-${j.startedAt.replace(/[:.]/g, '-')}.json`, JSON.stringify(j, null, 2), 'application/json');
};
$('journalLoad').onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const j = journalFromText(await f.text());
    if (loadJournal() && !(await confirmModal({ title: 'Replace saved session', html: '<p>A session is already saved here. Replace it with the file?</p>', okText: 'Replace' }))) return;
    saveJournal(j);
    ui.ok(`Loaded session file ${f.name}`);
  } catch (err) { ui.err(`Could not load ${f.name}: ${err.message}`); }
  refresh();
};
$('journalDiscard').onclick = async () => {
  if (!(await confirmModal({ title: 'Discard saved session', html: '<p>Forget the saved original values? Only do this if the FC settings are already correct.</p>', okText: 'Discard' }))) return;
  clearJournal();
  ui.log('Saved session discarded');
  refresh();
};
$('rebootBtn').onclick = () => withBusy('Reboot', async () => { await apReboot(state.link, ui); });

// ---------------------------------------------------------------- log controls
$('verboseToggle').onchange = () => { logEl.classList.toggle('quiet', !$('verboseToggle').checked); saveSettings(); };
logEl.classList.toggle('quiet', !$('verboseToggle').checked);
$('logClear').onclick = () => { logEl.innerHTML = ''; logLines.length = 0; };
$('logCopy').onclick = async () => {
  try { await navigator.clipboard.writeText(logLines.join('\n')); ui.log('Log copied'); } catch { ui.warn('Clipboard not available'); }
};
$('logSave').onclick = () => download(`elrsbuddy-log-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`, logLines.join('\n') + '\n', 'text/plain');

function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ---------------------------------------------------------------- tabs, install, boot
document.querySelectorAll('.tab').forEach((t) => { t.onclick = () => showTab(t.dataset.tab); });

let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('installBtn').hidden = false; });
$('installBtn').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $('installBtn').hidden = true; };

function checkCompat() {
  const msgs = [];
  if (!window.isSecureContext) msgs.push('This page must be served over HTTPS (or from localhost) for USB access.');
  state.api = preferredApi();
  if (!state.api) msgs.push('This browser has no Web Serial or WebUSB. Use Chrome or Edge on Windows, macOS, Linux or Android.');
  if (msgs.length) { $('compatBanner').hidden = false; $('compatBanner').innerHTML = msgs.map(esc).join('<br>'); }
  const a = serialApis();
  log(`ELRSBuddy ${APP_VERSION} · serial via ${state.api || 'none'} (Web Serial ${a.webserial ? 'yes' : 'no'}, WebUSB ${a.webusb ? 'yes' : 'no'}${a.android ? ', Android' : ''})`);
}

$('appVersion').textContent = `v${APP_VERSION}`;
resetSteps();
checkCompat();
renderAll();
const pending = loadJournal();
if (pending) ui.warn(`Unfinished session from ${new Date(pending.startedAt).toLocaleString()}: original FC settings are saved. See the Restore tab.`);

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch((e) => ui.dbg(`Service worker: ${e.message}`));
}
