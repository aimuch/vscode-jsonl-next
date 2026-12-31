// Our jq and SQL against the results of the official tools, kept in test/official.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { isObj, parseJson, plainText, RawNum, type JVal } from '../../src/webview/json';
import { compactJson, compileJq } from '../../src/webview/query';
import { executeSql, parseSql } from '../../src/webview/sql';

const official = (name: string) => JSON.parse(readFileSync(join(process.cwd(), 'test/official', name), 'utf8'));

/** Known differences: why each one stays. */
const JQ_DIFFERENT = new Map<string, string>([
  // More than jq has: these are errors there.
  ['[1,null]|toarray,(3|toarray)', 'toarray is supported'],
  ['[1,2]|toarray', 'toarray is supported'],
  ['.n|toarray', 'toarray is supported'],
  ['[leaf_paths]|length', 'leaf_paths is supported'],
  ['"NBSWY3DP"|@base32d', '@base32d is supported'],
  ['"abc"|ascii_downcase|@base32|.,@base32d', '@base32 is supported'],
  ['@base32 "\\(.s)"', '@base32 is supported'],
  ['[{"key":false},{"key":null},{"key":1},{"name":"n","value":2}]|from_entries', 'a key that is not text becomes its JSON text'],
  // There is no process and no file of its own here.
  ['halt_error?', 'the message is an error of the query'],
  ['input_filename', 'null'],
  ['[1,2]|input_filename', 'null'],
  // Numbers and platforms.
  ['[infinite,-infinite,nan]', 'infinity inside an array is written as null'],
  ['5|drem(.;3),remainder(.;3),hypot(3;4),fma(2;3;4),fdim(5;3),copysign(1;-2),scalbln(.;2),nextafter(1;2)', 'nextafter is not supported'],
  ['"Thu, 05 Mar 2015 23:51:47 +0000"|strptime("%a, %d %b %Y %H:%M:%S %z")', 'the result of %z depends on the platform'],
  ['"10:20"|strptime("%H:%M")', 'the weekday of a time without a date depends on the platform'],
  ['"ab"|test("(?<x>a)(?<x>b)")', 'two groups with one name'],
  ['.a|bsearch(2)', 'the input is not sorted'],
]);

/** The same values: 1E+2 and 100 are one number. */
const plain = (lines: string[]) => JSON.stringify(lines.map((l) => JSON.parse(l)));

test('jq: the same results as the official jq', () => {
  const { cases } = official('jq.json') as { cases: { q: string; in: string; out: string[]; error?: boolean }[] };
  const wrong: string[] = [];
  for (const c of cases) {
    if (JQ_DIFFERENT.has(c.q)) continue;
    let got: string[] = [];
    let error = '';
    try {
      const run = compileJq(c.q).run(parseJson(c.in));
      if (run.capped) error = 'too many results';
      got = run.outs.map((o) => compactJson(o.v));
    } catch (e) {
      error = (e as Error).message;
    }
    // A run that fails gives no results here, jq prints the ones before the error.
    const same = c.error ? !!error : !error && (JSON.stringify(got) === JSON.stringify(c.out) || plain(got) === plain(c.out));
    if (!same) wrong.push(`${c.q}\n    jq:   ${c.error ? 'ERROR ' : ''}${c.out.join(' ').slice(0, 150)}\n    ours: ${error ? `ERROR ${error}` : got.join(' ').slice(0, 150)}`);
  }
  assert.equal(wrong.length, 0, `${wrong.length} of ${cases.length} differ:\n${wrong.join('\n')}`);
});

const flat = (v: JVal): unknown => (v instanceof RawNum ? plainText(v) : typeof v === 'boolean' ? Number(v) : v);
const near = (a: unknown, b: unknown) => a === b || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= 1e-4);

test('SQL: the same results as SQLite', () => {
  const records = readFileSync(join(process.cwd(), 'test/official/sql.jsonl'), 'utf8').trim().split('\n').map(parseJson);
  const { cases } = official('sql.json') as { cases: { q: string; out: unknown[][] }[] };
  const wrong: string[] = [];
  for (const { q, out } of cases) {
    let got: unknown[][] | string;
    try {
      // SELECT * gives {"user":{"name":…}} as it is; SQLite has a column "user.name" at the end.
      got = executeSql(parseSql(q), records).rows.map((r) => {
        const { user, ...rest } = r as Record<string, JVal>;
        return [...Object.values(rest), ...(user && isObj(user) ? [user.name] : [])].map(flat);
      });
    } catch (e) {
      got = (e as Error).message;
    }
    const same = typeof got !== 'string' && got.length === out.length && got.every((r, i) => r.length === out[i].length && r.every((v, k) => near(v, out[i][k])));
    if (!same) wrong.push(`${q}\n    sqlite: ${JSON.stringify(out).slice(0, 220)}\n    ours:   ${JSON.stringify(got).slice(0, 220)}`);
  }
  assert.equal(wrong.length, 0, `${wrong.length} of ${cases.length} differ:\n${wrong.join('\n')}`);
});

test('SQL: what is not supported says so, and long columns stay apart', () => {
  const fails = (q: string, why: RegExp) => assert.throws(() => parseSql(q), why, q);
  fails('SELECT * FROM a JOIN b ON a.id = b.id', /JOIN is not supported/);
  fails('SELECT * FROM (SELECT 1)', /Subqueries are not supported/);
  fails('SELECT id FROM t WHERE id IN (SELECT id FROM t)', /Subqueries are not supported/);
  fails('SELECT SUM(ms) OVER (ORDER BY id) FROM t', /Window functions/);
  fails('SELECT nope(ms) FROM t', /Unknown function NOPE\(\)/);
  fails('SELECT lower(a, b) FROM t', /LOWER\(\) takes 1 values, not 2/);
  fails('SELECT * FROM t WHERE COUNT(*) > 1', /HAVING, not in WHERE/);
  fails('SELECT SUM(COUNT(*)) FROM t', /cannot hold another aggregate/);
  fails("SELECT 'abc FROM t", /has no end/);
  fails("SELECT date_trunc('hour') FROM t", /takes 2 values/);
  fails('SELECT * FROM t WHERE ms >', /Expected a column or a value near "end"/);
  const names = (q: string) => Object.keys(executeSql(parseSql(q), [{ ms: 1, level: 'a' }]).rows[0]);
  assert.deepEqual(names('SELECT COUNT(*), SUM(ms), p95(ms), SUM(ms * 2), ms + 1, COUNT(DISTINCT level), COUNT(level) FROM t'), ['count_all', 'sum_ms', 'p95_ms', 'sum_ms_2', 'ms + 1', 'count_level', 'count_level_2']);
  // A word that is no field is text, as before.
  assert.equal(executeSql(parseSql('SELECT * WHERE level = a'), [{ level: 'a' }, { level: 'b' }]).rows.length, 1);
});

test('SQL: percentiles of very many numbers are estimated, and it says so', () => {
  function* records(n: number): Iterable<JVal> {
    for (let i = 1; i <= n; i++) yield { n: i };
  }
  const q = parseSql('SELECT p90(n) AS p, COUNT(*) AS c FROM t');
  assert.deepEqual([executeSql(q, records(1001)).rows, executeSql(q, records(1001)).estimated], [[{ p: 901, c: 1001 }], false]);
  const big = executeSql(q, records(1_100_000));
  assert.equal(big.estimated, true);
  assert.ok(Math.abs(Number(big.rows[0].p) / 990_000 - 1) < 0.02, `${big.rows[0].p}`);
});

test('jq: every function of the official jq is here, except the ones listed', () => {
  // jq -nc '[builtins | sort | .[]]'
  const { builtins } = official('jq.json') as { builtins: string[] };
  const without = /^(?:modulemeta|get_jq_origin|get_prog_origin|get_search_list|builtins|erfc?|gamma|lgamma|lgamma_r|tgamma|j[01n]|y[01n]|nextafter|nexttoward)\//;
  const missing = builtins.filter((f) => {
    const [name, n] = f.split('/');
    try {
      compileJq(Number(n) ? `${name}(${Array(Number(n)).fill('.').join(';')})` : name);
      return false;
    } catch {
      return !without.test(f);
    }
  });
  assert.deepEqual(missing, []);
  assert.ok(builtins.length > 200);
});
