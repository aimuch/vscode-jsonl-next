// Our jq and SQL against the results of the official tools, kept in test/official.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseJson } from '../../src/webview/json';
import { compactJson, compileJq } from '../../src/webview/query';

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
