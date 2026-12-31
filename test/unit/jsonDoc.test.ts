// One large JSON document that is edited: the value after every change must be the one a parse of
// the whole text gives. The changes are random, valid or not, like typing, pasting and many cursors.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseJson, type JVal } from '../../src/webview/json';
import { JsonDoc, utf8Length, type Splice } from '../../src/webview/jsonDoc';
import { compactJson } from '../../src/webview/query';
import { buildLines, RecordLines } from '../../src/webview/views/lines';
import { rng } from './random';

const parse = (text: string): JVal | undefined => {
  try {
    return parseJson(text);
  } catch {
    return undefined;
  }
};
/** With the order of the names and the exact numbers. */
const show = (v: JVal | undefined) => (v === undefined ? 'invalid' : JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && 'src' in x ? `num:${x.src}` : x)));

function make(r: () => number, depth: number): unknown {
  const pick = Math.floor(r() * (depth > 0 ? 8 : 5));
  if (pick === 0) return Math.floor(r() * 1000) - 500;
  if (pick === 1) return ['', 'a "quoted" \\ text', '中文 😀', 'x'.repeat(Math.floor(r() * 30)), '],[', '{"a":1}'][Math.floor(r() * 6)];
  if (pick === 2) return [true, false, null][Math.floor(r() * 3)];
  if (pick < 5) return r() * 10;
  const n = Math.floor(r() * 6);
  if (pick < 7) return Object.fromEntries(Array.from({ length: n }, (_, i) => [['k', 'a"b', '7', '名', 'long key', ''][i] + (r() < 0.5 ? i : ''), make(r, depth - 1)]));
  return Array.from({ length: n }, () => make(r, depth - 1));
}

const TYPED = [' ', '\n', ',', '"', '[', ']', '{', '}', ':', '1', '-', 'e', '.', '\\', 'true', 'null', '"k":', '"7":1,', ',"new":{"a":[1,2]}', '[1,2],', '],[', '},{', '12345678901234567890', '"__proto__":1,', '\t', '中', '//'];

function run(seed: number, wide: boolean, steps: number): { valid: number; known: number } {
  const r = rng(seed);
  // Members over 16 KB are parts of their own: the deep one is inside two of them.
  const items = Array.from({ length: wide ? 400 : 6 }, () => make(r, 3));
  const root = r() < 0.5 ? items : Object.fromEntries(items.map((v, i) => [r() < 0.1 ? String(i) : `m${i}`, v]));
  const big = { before: 1, rows: root, deep: { list: items, note: 'n' }, after: [1] };
  let text = JSON.stringify(wide ? big : root, null, r() < 0.5 ? 2 : 0) + (r() < 0.3 ? '\n' : '');
  if (r() < 0.2) text = `\n  ${text}`;
  const doc = new JsonDoc(text, parse(text), Buffer.byteLength(text), 1);
  let good = text;
  const out = { valid: 0, known: 0 };
  for (let step = 0; step < steps; step++) {
    const batch: Splice[] = [];
    if (text !== good && r() < 0.35) {
      // Undo: back to the last valid text, as one change of the part that differs.
      let a = 0;
      while (a < text.length && text[a] === good[a]) a++;
      let b = 0;
      while (b < Math.min(text.length, good.length) - a && text[text.length - 1 - b] === good[good.length - 1 - b]) b++;
      batch.push({ at: a, len: text.length - a - b, text: good.slice(a, good.length - b) });
    } else {
      const cursors = r() < 0.15 ? 3 : 1;
      const spots = Array.from({ length: cursors }, () => Math.floor(r() * (text.length + 1))).sort((x, y) => y - x);
      let limit = text.length;
      for (const at of spots) {
        const kind = r();
        let len = kind < 0.4 ? 0 : kind < 0.8 ? 1 : Math.floor(r() * 40);
        len = Math.min(len, limit - at);
        if (len < 0) continue;
        // A copy of another part of the text is often valid JSON.
        const from = Math.floor(r() * text.length);
        batch.push({ at, len, text: kind >= 0.4 && r() < 0.6 ? '' : r() < 0.15 ? text.slice(from, from + 30) : TYPED[Math.floor(r() * TYPED.length)] });
        limit = at;
      }
    }
    let ok = true;
    for (const c of batch) {
      text = text.slice(0, c.at) + c.text + text.slice(c.at + c.len);
      ok = doc.splice(c) && ok;
    }
    assert.ok(ok);
    assert.equal(doc.length, text.length);
    const want = parse(text);
    const got = doc.resolve();
    if (got !== undefined) {
      out.known++;
      assert.equal(show(got), show(want), `seed ${seed} step ${step}: ${JSON.stringify(batch)}`);
    }
    if (want !== undefined) {
      out.valid++;
      good = text;
      if (got === undefined) doc.accept(want);
    }
    if (step % 50 === 0) {
      assert.equal(doc.bytes, utf8Length(text));
      assert.equal(doc.text(), text);
      const a = Math.floor(r() * text.length);
      assert.equal(doc.slice(a, a + 100_000), text.slice(a, a + 100_000));
    }
  }
  return out;
}

test('edited JSON: after 12,000 random changes the value is that of the whole text', () => {
  let valid = 0;
  let known = 0;
  for (let seed = 1; seed <= 100; seed++) {
    const o = run(seed, false, 100);
    valid += o.valid;
    known += o.known;
  }
  for (let seed = 1000; seed < 1010; seed++) {
    const o = run(seed, true, 200);
    valid += o.valid;
    known += o.known;
  }
  assert.ok(valid > 3000, `${valid} valid texts`);
  assert.ok(known > valid * 0.8, `${known} of ${valid} without a parse of the whole text`);
});

test('edited JSON: only what changed is new, and the old value stays as it was', () => {
  const value = { a: 1, rows: Array.from({ length: 5000 }, (_, i) => ({ id: i, tags: ['x'] })) };
  const text = JSON.stringify(value, null, 2);
  const before = parseJson(text) as typeof value;
  const doc = new JsonDoc(text, before as JVal, text.length, 1);
  const at = text.indexOf('"id": 4000') + 6;
  doc.splice({ at, len: 4, text: '4999999999999999999' });
  const after = doc.resolve() as typeof value;
  assert.equal(before.rows[4000].id, 4000);
  assert.equal(compactJson(after.rows[4000] as JVal), '{"id":4999999999999999999,"tags":["x"]}');
  assert.equal(after.rows[4000].tags[0], 'x');
  assert.equal(after.rows[3999], before.rows[3999]);
  // Invalid while a string is open, valid again with its end: the whole text is not needed.
  doc.splice({ at: at - 6, len: 0, text: '"' });
  assert.ok(doc.resolve() === undefined);
  doc.splice({ at: at - 5, len: 0, text: 'n":0,' });
  assert.deepEqual(Object.keys((doc.resolve() as typeof value).rows[4000]), ['n', 'id', 'tags']);
  // A name that is there twice: only a parse of the whole text decides.
  doc.splice({ at: 1, len: 0, text: '"rows":0,' });
  assert.ok(doc.resolve() === undefined);
  assert.equal(doc.indexed, false);
});

test('lines of a wide root are those of the whole record', () => {
  const r = rng(5);
  for (const obj of [false, true]) {
    const items = Array.from({ length: 700 }, () => make(r, 3) as JVal);
    items[3] = '{"in":[1,{"x":2}]}';
    items[4] = 'two\nlines';
    const root = (obj ? Object.fromEntries(items.map((v, i) => [`k${i}`, v])) : items) as JVal;
    const every = buildLines(root, new Set()).filter((l) => l.kind === 'open');
    for (const depth of [1, 2, Infinity]) {
      for (const n of [0, 30]) {
        const folds = new Set(Array.from({ length: n }, () => every[Math.floor(r() * every.length)].path).filter(Boolean));
        const key = (i: number) => buildLines(root, new Set(), 1).filter((l) => l.d === 1)[i].path;
        const unpacked = new Set(n ? [key(3)] : []);
        const multi = new Set(n ? [key(4)] : []);
        const want = buildLines(root, folds, depth, unpacked, multi);
        const got = new RecordLines(root, folds, depth, unpacked, multi);
        assert.equal(got.length, want.length);
        for (let j = 0; j < want.length; j++) assert.deepEqual({ key: undefined, ...got.at(j) }, { key: undefined, ...want[j] });
        assert.equal(got.at(want.length), undefined);
        for (let k = 0; k < 20; k++) {
          const l = want[Math.floor(r() * want.length)];
          assert.equal(got.find(l.path), want.findIndex((x) => x.path === l.path && x.kind !== 'close'));
        }
      }
    }
  }
});
