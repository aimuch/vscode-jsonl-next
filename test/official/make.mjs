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
const oneCaseALine = (tool, cases, more = {}) => `{"tool":${JSON.stringify(tool)},${JSON.stringify(more).slice(1, -1)}${Object.keys(more).length ? ',' : ''}"cases":[\n${cases.map((c) => JSON.stringify(c)).join(',\n')}\n]}\n`;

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
  writeFileSync(join(here, 'jq.json'), oneCaseALine(version, cases, { builtins: JSON.parse(spawnSync('jq', ['-nc', '[builtins | sort | .[]]'], { encoding: 'utf8' }).stdout) }));
  console.log(`${version}: ${cases.length} cases`);
}

/** A value as SQLite writes it; a field of an object gets the name "outer.inner". */
const literal = (v) => (v === null ? 'NULL' : typeof v === 'boolean' ? String(Number(v)) : typeof v === 'string' ? `'${v.replaceAll("'", "''")}'` : v.rawJSON ?? String(v));

function sql() {
  const version = `sqlite ${spawnSync('sqlite3', ['--version'], { encoding: 'utf8' }).stdout.split(' ')[0]}`;
  const exact = (_k, v, ctx) => (typeof v === 'number' && ctx?.source !== undefined && /^-?\d+$/.test(ctx.source) && String(v) !== ctx.source ? { rawJSON: ctx.source } : v);
  const rows = lines('sql.jsonl').map((l) => JSON.parse(l, exact));
  const flat = rows.map((r) => ({ ...r, user: undefined, 'user.name': r.user.name }));
  const names = Object.keys(flat[0]).filter((k) => k !== 'user');
  // A column that no record has: ours is NULL, SQLite needs it to exist.
  const setup = [
    `CREATE TABLE t(${[...names, 'absent'].map((n) => `"${n}"`).join(',')});`,
    ...flat.map((r) => `INSERT INTO t VALUES(${names.map((n) => literal(r[n])).join(',')},NULL);`),
    '.mode json',
  ];
  const cases = lines('sql.txt').map((line) => {
    const [ours, theirs = ours] = line.split(' ==> ');
    const query = theirs === 'SELECT * FROM t' ? `SELECT ${names.map((n) => `"${n}"`).join(',')} FROM t` : theirs;
    const r = spawnSync('sqlite3', ['-batch', ':memory:'], { input: `${setup.join('\n')}\n${query}\n;\n`, encoding: 'utf8' });
    if (r.stderr) throw new Error(`${query}: ${r.stderr}`);
    return { q: ours, out: r.stdout.trim() ? JSON.parse(r.stdout, exact).map((o) => Object.values(o).map((v) => v?.rawJSON ?? v)) : [] };
  });
  writeFileSync(join(here, 'sql.json'), oneCaseALine(version, cases));
  console.log(`${version}: ${cases.length} cases`);
}

const only = process.argv[2];
if (!only || only === 'jq') jq();
if (!only || only === 'sql') sql();
