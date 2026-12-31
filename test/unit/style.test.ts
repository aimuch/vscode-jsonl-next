// The design system in numbers: src/webview/style.css may use a few sizes only, and every color
// comes from the theme. A new value fails here: use the closest one there is.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const css = readFileSync(join(process.cwd(), 'src/webview/style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
/** The tokens and the two fixed palettes come first; the rules follow. */
const rules = css.slice(css.indexOf('*::-webkit-scrollbar'));
const values = (prop: string) => [...rules.matchAll(new RegExp(`(?<![\\w-])(?:${prop}): ([^;]+);`, 'g'))].map((m) => m[1].replace(/\s+/g, ' '));
const extra = (found: string[], allowed: RegExp) => [...new Set(found.filter((v) => !allowed.test(v)))];

test('style: five sizes of text, three of corners', () => {
  assert.deepEqual(extra(values('font-size'), /^(var\(--fs-(xs|sm|md|lg|xl)\)|var\(--mono-size\)|var\(--vscode-font-size, 13px\)|inherit)$/), []);
  assert.deepEqual(extra(values('border-radius'), /^((var\(--r-(sm|md|lg)\)|0| )+|999px|50%|inherit)$/), []);
});

test('style: eight steps of space', () => {
  const steps = values('gap|row-gap|column-gap|padding(?:-\\w+)*|margin(?:-\\w+)*').filter((v) => !/calc|var|max|min/.test(v)).flatMap((v) => v.split(' '));
  assert.deepEqual(extra(steps, /^(-?(2|4|6|8|10|12|16|24)px|0|auto)$/), []);
});

test('style: three heights of controls', () => {
  const found: string[] = [];
  for (const [, sel, body] of rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/(btn|chip|badge|\.search|input|select)(:[\w-]+)*\s*$/.test(sel) || /checkbox|::|textarea/.test(sel)) continue;
    for (const m of body.matchAll(/(?<![\w-])height: (\d+px);/g)) found.push(`${sel.trim()}: ${m[1]}`);
  }
  assert.deepEqual(found, []);
});

test('style: colors come from the theme, blur only behind what floats', () => {
  assert.deepEqual(rules.match(/#[0-9a-f]{3,8}\b(?=[^{}]*;)|rgba?\([^)]*\)/gi)?.filter((c) => !/rgba\((121|100|191)/.test(c)) ?? [], []);
  assert.deepEqual(extra(values('backdrop-filter'), /^var\(--glass-blur\)$/), []);
  assert.ok(!/text-transform: uppercase/.test(rules));
  for (const q of ['prefers-reduced-motion', 'prefers-reduced-transparency']) assert.ok(rules.includes(q), q);
});
