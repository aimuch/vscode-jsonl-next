// Speed of a large file in the real webview (Chrome): `node test/bench/run.mjs [MB]`, 60 MB unless told otherwise.
// Each time is also given in "passes": 1 pass is the time this computer needs for JSON.parse of every
// line. That number is nearly the same on slow and fast computers, so `--check` can compare it with
// the limits below (CI does): a change that makes something much slower fails.
import * as esbuild from 'esbuild';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { workerSource } from '../../esbuild-worker.mjs';
import { startServer } from '../web/server.mjs';

const CHROME =
  process.env.CHROME_PATH ??
  ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find((p) => existsSync(p));
const MB = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 60);
const check = process.argv.includes('--check');

/** The most passes a step may take: about three times what it takes now. */
const LIMITS = {
  'first lines on screen': 2,
  'whole file read': 6,
  'search: text': 2,
  'search: rare text': 2,
  'search: field': 0.5,
  'search: jq': 0.5,
  'search: jq that reads every record': 9,
  'grid: sort numbers': 1,
  'grid: sort texts': 9,
  'grid: turn that sort around': 0.6,
  'time window': 0.4,
  pivot: 1,
  SQL: 0.5,
  'field counts': 3.5,
  quality: 13,
  'scroll: long lines': 0.03,
  'scroll: grid of 200 columns': 0.03,
  'scroll: long chats': 0.03,
  'scroll: Chinese text and long numbers': 0.03,
  'edit: 30 MB of JSON, first key': 2.5,
  'edit: 30 MB of JSON, next keys': 0.12,
};
/** The longest time the view may be blocked, in passes (and never under 50 ms). */
const BLOCK_LIMIT = 0.5;

if (!CHROME) {
  console.error('No Chrome found. Set CHROME_PATH.');
  process.exit(2);
}
await esbuild.build({ entryPoints: ['src/webview/style.css'], outfile: 'dist/webview.css', logLevel: 'error' });
const bundle = await esbuild.build({ entryPoints: ['test/bench/entry.ts'], bundle: true, write: false, format: 'iife', target: 'chrome114', minify: true, plugins: [workerSource(true)] });
const server = await startServer(0);
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--enable-precise-memory-info', '--js-flags=--expose-gc'] });

async function measure() {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('**/dist/webview.js', (r) => r.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text }));
  await page.goto(`http://127.0.0.1:${server.address().port}/test/web/harness.html`);
  await page.waitForFunction(() => window.app && window.__posted.some((m) => m.type === 'ready'));
  const out = await page.evaluate(run, MB);
  if (errors.length) throw new Error(errors.join('\n'));
  await page.close();
  return out;
}

/** Runs in the page. */
async function run(mb) {
  const { app, harness } = window;
  const services = ['api', 'auth', 'billing', 'search', 'gateway', 'worker'];
  const words = 'checkout database query timeout retry upstream connection cache miss user session token request finished'.split(' ');
  const record = (i) => ({
    id: 1000 + i,
    ts: new Date(1.79e12 + i * 37).toISOString(),
    level: i % 97 === 0 ? 'error' : i % 11 === 0 ? 'warn' : 'info',
    service: services[(i * 7) % 6],
    ms: (i * 7919) % 2003,
    trace_id: `tr_${((i * 2654435761) >>> 0).toString(16)}`,
    msg: `${words[i % 13]} ${words[(i * 5) % 13]} ${words[(i * 11) % 13]}`,
    user: { id: `u_${i % 5000}`, plan: i % 3 ? 'free' : 'pro' },
  });
  const chunks = [];
  let bytes = 0;
  let n = 0;
  let pass = 0;
  while (bytes < mb * 1048576) {
    const lines = Array.from({ length: 20_000 }, () => JSON.stringify(record(n++)));
    // The yardstick: every line parsed once, the best of two.
    let best = Infinity;
    for (let k = 0; k < 2; k++) {
      const t0 = performance.now();
      for (const l of lines) JSON.parse(l);
      best = Math.min(best, performance.now() - t0);
    }
    pass += best;
    const data = new TextEncoder().encode(`${lines.join('\n')}\n`);
    chunks.push(data);
    bytes += data.length;
  }

  const blocks = [];
  new PerformanceObserver((l) => l.getEntries().forEach((e) => blocks.push(e.duration))).observe({ entryTypes: ['longtask'] });
  // One channel for all turns: thousands of them would be garbage that blocks the page when collected.
  const turns = [];
  const channel = new MessageChannel();
  channel.port1.onmessage = () => turns.shift()();
  const next = () =>
    new Promise((r) => {
      turns.push(r);
      channel.port2.postMessage(0);
    });
  const rest = (ms) => new Promise((r) => setTimeout(r, ms));
  const steps = {};
  const time = async (name, start, done = () => true) => {
    await rest(100);
    blocks.length = 0;
    const t0 = performance.now();
    start();
    while (!done()) {
      if (performance.now() - t0 > 60_000) throw new Error(`${name}: no end`);
      await next();
    }
    const ms = performance.now() - t0;
    await rest(60);
    steps[name] = { ms, block: Math.max(0, ...blocks) };
  };
  const heap = () => {
    window.gc();
    return Math.round(performance.memory.usedJSHeapSize / 1048576);
  };

  await time(
    'first lines on screen',
    () => {
      const doc = { uri: 'file:///bench.jsonl', fileName: 'bench.jsonl', languageId: 'jsonl', isJsonl: true, host: 'preview', large: { bytes, gzip: false }, readOnly: true };
      harness.send({ type: 'init', doc, text: '', version: 500, config: harness.config({ reports: false }) });
      // One piece per task: copying them all at once would block the page, which the real host does not do.
      let k = 0;
      const send = async () => {
        for (; k < chunks.length; k++) {
          harness.send({ type: 'chunk', version: 500, data: chunks[k], done: k === chunks.length - 1 });
          await next();
        }
      };
      void send();
    },
    () => !!document.querySelector('.formatted .row'),
  );
  await time('whole file read', () => undefined, () => app.model.complete);
  steps['whole file read'].ms += steps['first lines on screen'].ms;
  chunks.length = 0;
  const heapMB = heap();
  if (app.model.valid !== n) throw new Error(`${app.model.valid} of ${n} records`);

  const search = async (name, q, matches) => {
    await time(name, () => app.setQuery(q), () => !app.searching);
    let want = 0;
    for (let i = 0; i < n; i++) if (matches(record(i))) want++;
    if (app.matches.length !== want) throw new Error(`${name}: ${app.matches.length} matches, not ${want}`);
  };
  await search('search: text', 'upstream', (r) => r.msg.includes('upstream'));
  await search('search: rare text', 'tr_deadbe', (r) => r.trace_id.startsWith('tr_deadbe'));
  await search('search: field', 'level=error', (r) => r.level === 'error');
  await search('search: jq', '.ms > 1900 and .level == "error"', (r) => r.ms > 1900 && r.level === 'error');
  await search('search: jq that reads every record', '.trace_id | test("^tr_ab")', (r) => r.trace_id.startsWith('tr_ab'));
  app.setQuery('');
  app.setView('grid');
  const { grid } = app.views;
  const sort = (col, dir) => () => {
    app.state.grid.sort = { col, dir };
    grid.render();
  };
  await time('grid: sort numbers', sort('ms', -1), () => !grid.stopRows);
  if (app.model.value(grid.visibleRecordIds()[0]).ms !== 2002) throw new Error('the grid is not sorted');
  await time('grid: sort texts', sort('trace_id', 1), () => !grid.stopRows);
  const smallest = grid.visibleRecordIds()[0];
  await time('grid: turn that sort around', sort('trace_id', -1), () => !grid.stopRows);
  if (grid.visibleRecordIds().at(-1) !== smallest) throw new Error('the sort was not turned around');
  app.state.grid.sort = null;
  grid.render();
  app.state.timelineOpen = true;
  app.paintTimeline();
  await time('time window', () => app.setTimelineRange([1.79e12 + (n / 2) * 37, 1.79e12 + n * 37]), () => grid.visibleRecordIds().length === n / 2);
  app.setTimelineRange(null);
  const panel = async (name, open, close) => {
    await time(name, open, () => !app.panels.busy);
    close();
  };
  await panel('pivot', () => app.panels.openPivot('service'), () => app.panels.closePivot());
  await time('SQL', () => app.setQuery('SELECT service, COUNT(*) AS n, AVG(ms) AS a FROM t GROUP BY service'), () => !app.searching);
  if (app.model.count !== 6) throw new Error('SQL: not 6 services');
  app.setQuery('');
  await time('field counts', () => app.toggleFields(true), () => !app.fieldsPanel.stopRun);
  app.toggleFields(false);
  await panel('quality', () => app.panels.openQuality(), () => app.panels.closeQuality());
  // One scroll step: script, style and layout (the median of 60).
  const wide = Array.from({ length: 2000 }, (_, i) => JSON.stringify(Object.fromEntries(Array.from({ length: 200 }, (_, k) => [`field_${k}`, k % 3 ? (i * k) % 1000 : words[(i + k) % 13]])))).join('\n');
  const heapEndMB = heap();
  harness.send({ type: 'init', doc: { uri: 'file:///wide.jsonl', fileName: 'wide.jsonl', languageId: 'jsonl', isJsonl: true, host: 'preview' }, text: wide, version: 501, bytes: wide.length, config: harness.config({ reports: false }) });
  while (app.model.count !== 2000 || !app.model.complete) await next();
  const scroll = async (name, view, el, row) => {
    await rest(100);
    const all = [];
    const firstRow = el.querySelector(row).id;
    for (let k = 1; k <= 60; k++) {
      el.scrollTop = 5000 + k * 40;
      const t0 = performance.now();
      view.paint();
      void el.scrollHeight;
      all.push(performance.now() - t0);
      if (k % 5 === 0) await rest(0);
    }
    if (!el.querySelector(row) || el.querySelector(row).id === firstRow) throw new Error(`${name}: the view did not scroll`);
    steps[name] = { ms: all.sort((a, b) => a - b)[30], block: 0 };
  };
  app.setView('formatted');
  await scroll('scroll: long lines', app.views.formatted, document.querySelector('.formatted .scroller'), '.row');
  app.setView('grid');
  await scroll('scroll: grid of 200 columns', app.views.grid, document.querySelector('.gscroll'), '.grow');
  // Other shapes of text: long turns of a chat, and Chinese text with numbers that need all their digits.
  const small = async (name, file, make) => {
    const text = Array.from({ length: 2000 }, (_, i) => JSON.stringify(make(i)).replace(/"(\d{19})"/g, '$1')).join('\n');
    harness.send({ type: 'init', doc: { uri: `file:///${file}`, fileName: file, languageId: 'jsonl', isJsonl: true, host: 'preview' }, text, version: 502, bytes: text.length, config: harness.config({ reports: false }) });
    while (app.model.count !== 2000 || !app.model.complete || app.doc.fileName !== file) await next();
    app.setView('formatted');
    await scroll(name, app.views.formatted, document.querySelector('.formatted .scroller'), '.row');
  };
  const talk = 'The query waits for a lock that the other session holds until it ends. '.repeat(60);
  await small('scroll: long chats', 'chat.jsonl', (i) => ({ id: i, messages: Array.from({ length: 6 }, (_, k) => ({ role: k % 2 ? 'assistant' : 'user', content: `${i}/${k} ${talk}` })) }));
  await small('scroll: Chinese text and long numbers', 'zh.jsonl', (i) => ({ 编号: String(9007199254740993000n + BigInt(i)), 内容: `第 ${i} 行：请求超时，正在重试。`.repeat(40) }));

  // Typing in one JSON value of 30 MB.
  const items = Array.from({ length: Math.round((20 * 1048576) / 150) }, (_, i) => record(i));
  let length = 0;
  let version = 600;
  {
    const text = JSON.stringify(items, null, 2);
    length = text.length;
    window.editAt = text.indexOf('"msg": "', Math.floor(length / 2)) + 9;
    harness.send({ type: 'init', doc: { uri: 'file:///big.json', fileName: 'big.json', languageId: 'json', isJsonl: false, host: 'preview' }, text, version, bytes: length, config: harness.config({ reports: false }) });
  }
  items.length = 0;
  while (app.model.isJsonl || !app.model.complete) await next();
  const keys = [];
  for (let k = 0; k < 21; k++) {
    await rest(k === 0 ? 200 : 20);
    const old = app.model;
    const t0 = performance.now();
    harness.send({ type: 'edit', base: version, version: ++version, lineCount: 1, chars: ++length, eol: 1, changes: [{ sl: 0, sc: 0, el: 0, ec: 0, at: window.editAt, len: 0, text: 'x' }] });
    while (app.model === old) await next();
    void document.body.offsetHeight;
    keys.push(performance.now() - t0);
  }
  if (harness.posted('resync').length || !app.model.valid) throw new Error('the change was not patched in');
  steps['edit: 30 MB of JSON, first key'] = { ms: keys[0], block: 0 };
  steps['edit: 30 MB of JSON, next keys'] = { ms: keys.slice(1).sort((a, b) => a - b)[10], block: 0 };
  return { lines: n, mb: Math.round(bytes / 1048576), pass, steps, heapMB, heapEndMB };
}

function report(r) {
  console.log(`${r.mb} MB, ${r.lines.toLocaleString('en')} lines · 1 pass = ${r.pass.toFixed(0)} ms · heap ${r.heapMB} MB, at the end ${r.heapEndMB} MB`);
  const over = [];
  const allowedBlock = Math.max(50, r.pass * BLOCK_LIMIT);
  for (const [name, s] of Object.entries(r.steps)) {
    // A scroll step or a key does not depend on the size of the file: it is compared with the pass of 60 MB.
    const passes = s.ms / (/^(scroll|edit)/.test(name) ? (r.pass * 60) / r.mb : r.pass);
    const slow = passes > LIMITS[name];
    // The browser reports a block only from 50 ms on.
    const stuck = s.block > allowedBlock;
    if (slow || stuck) over.push(name);
    console.log(`  ${name.padEnd(36)} ${s.ms.toFixed(s.ms < 10 ? 1 : 0).padStart(6)} ms ${passes.toFixed(3).padStart(6)} passes${s.block ? `   blocked ${s.block.toFixed(0)} ms` : ''}${check && (slow || stuck) ? '   ✗ over the limit' : ''}`);
  }
  return over;
}

let over = report(await measure());
// A busy computer can make one run slow, not two.
if (check && over.length) {
  console.log(`\nOver the limit: ${over.join(', ')}. Measured again:`);
  const again = report(await measure());
  over = over.filter((x) => again.includes(x));
}
await browser.close();
server.close();
if (check && over.length) {
  console.error(`\nSlower than allowed: ${over.join(', ')}`);
  process.exit(1);
}
