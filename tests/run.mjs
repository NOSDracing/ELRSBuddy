// run.mjs — runs every test file in turn.  node tests/run.mjs
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const here = dirname(fileURLToPath(import.meta.url));
let bad = 0;
for (const f of ['unit.mjs', 'flow_sim.mjs', 'usb_sim.mjs']) {
  console.log(`\n===== ${f} =====`);
  const r = spawnSync(process.execPath, [join(here, f), ...process.argv.slice(2)], { stdio: 'inherit' });
  if (r.status !== 0) bad++;
}
console.log(bad ? `\n${bad} test file(s) failed` : '\nall tests passed');
process.exit(bad ? 1 : 0);
