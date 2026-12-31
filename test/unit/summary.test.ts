import assert from 'node:assert/strict';
import test from 'node:test';
import type { JObj } from '../../src/webview/json';
import { planSummary, summaryHtml } from '../../src/webview/summary';

const textOf = (html: string) => html.replace(/<[^>]*>/g, '').replace(/&#(\d+);/g, (_m, n: string) => String.fromCharCode(Number(n)));

test('summary lines: the fields are chosen from the records', () => {
  const logs: JObj[] = Array.from({ length: 10 }, (_, i) => ({ id: i, '@timestamp': `2026-01-0${1 + (i % 2)}T10:00:0${i}.5Z`, Severity: i % 2 ? 'WARNING' : 'info', logger: 'app.db', message: `text ${i}`, extra: { a: 1 } }));
  const plan = planSummary(logs, '@timestamp');
  assert.deepEqual([plan?.time, plan?.level, plan?.source, plan?.message, plan?.day, plan?.ms], ['@timestamp', 'Severity', 'logger', 'message', true, true]);
  assert.equal(textOf(summaryHtml(plan!, logs[1])), '01-02 10:00:01.500 WARNING app.db text 1 id 1 extra {1}');
  assert.match(summaryHtml(plan!, logs[1]), /class="sm-c sm-l warn"/);
  // Seconds since 1970, and a record without the usual fields.
  const epoch = planSummary([{ t: 1_790_000_000, body: 'hello there' }], 't');
  assert.equal(textOf(summaryHtml(epoch!, { t: 1_790_000_000, body: 'hello there' })), '14:13:20 hello there');
  assert.equal(textOf(summaryHtml(epoch!, { other: '<b>' })), ' other <b>');
});

test('summary lines: no known name', () => {
  // The field that reads like a sentence, not the longest token.
  const rows: JObj[] = [{ hash: 'a'.repeat(200), notes: 'some words here' }, { hash: 'b'.repeat(200), notes: 'other words there' }];
  assert.equal(planSummary(rows)?.message, 'notes');
  assert.equal(planSummary([{ a: 1 }])?.message, undefined);
  assert.equal(planSummary([]), undefined);
  const chat: JObj[] = [{ conversations: [{ from: 'system', value: 'S' }, { from: 'human', value: 'Hi <there>' }] }];
  assert.equal(textOf(summaryHtml(planSummary(chat)!, chat[0])), 'Hi <there>');
  // Names of Object.prototype are fields like any other.
  assert.equal(textOf(summaryHtml(planSummary([{ a: 1 }])!, { toString: 'x' } as unknown as JObj)), 'toString x');
});
