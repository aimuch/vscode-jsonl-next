// Asks the official tools (jq, sqlite3) for the results that the tests compare ours with.
// Only needed after a change to jq.txt or sql.txt:  node test/official/make.mjs
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const lines = (name) =>
  readFileSync(join(here, name), 'utf8')
    .split('\n')
    .filter((l) => l && !l.startsWith('# '));
const oneCaseALine = (tool, cases) => `{"tool":${JSON.stringify(tool)},"cases":[\n${cases.map((c) => JSON.stringify(c)).join(',\n')}\n]}\n`;

function jq() {
  const version = spawnSync('jq', ['--version'], { encoding: 'utf8' }).stdout.trim();
  let input = 'null';
  const cases = [];
  for (const line of lines('jq.txt')) {
    if (line.startsWith('< ')) {
      input = line.slice(2);
      continue;
    }
    const r = spawnSync('jq', ['-c', line], { input, encoding: 'utf8', timeout: 10_000 });
    // Results before an error count too; `error` says that there was one.
    cases.push({ q: line, in: input, out: r.stdout.split('\n').filter(Boolean), ...(r.status ? { error: true } : {}) });
  }
  writeFileSync(join(here, 'jq.json'), oneCaseALine(version, cases));
  console.log(`${version}: ${cases.length} cases`);
}

jq();
