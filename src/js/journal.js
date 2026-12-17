// journal.js — remembers the FC settings ELRS Buddy is about to change, before
// it changes them, so an interrupted session (cable pulled, tab closed, error)
// can be put back later, even from a fresh page load.

const KEY = 'elrsbuddy.session.v1';

export function loadJournal() {
  try {
    const j = JSON.parse(localStorage.getItem(KEY) || 'null');
    return j && j.v === 1 ? j : null;
  } catch { return null; }
}

export function saveJournal(j) {
  j.v = 1;
  j.updatedAt = new Date().toISOString();
  localStorage.setItem(KEY, JSON.stringify(j));
  return j;
}

export function updateJournal(patch) {
  const j = loadJournal();
  if (!j) return null;
  return saveJournal({ ...j, ...patch });
}

export function clearJournal() { localStorage.removeItem(KEY); }

export function journalFromText(text) {
  const j = JSON.parse(text);
  if (j.v !== 1 || !j.original || typeof j.original !== 'object') throw new Error('Not an ELRS Buddy session file');
  for (const [k, p] of Object.entries(j.original)) {
    if (!/^SERIAL\d?_[A-Z0-9]+$/.test(k) || typeof p.value !== 'number' || typeof p.type !== 'number') throw new Error(`Bad entry ${k} in session file`);
  }
  return j;
}
