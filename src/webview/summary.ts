import { esc, isArr, isContainer, isObj, plainText, summary, type JObj, type JVal } from './json';
import { parseTimestampMs } from './inspect';

/**
 * One line per record that a person can read: time, level, source and message in columns, then the
 * other fields. The JSON text of a record begins with its keys, so in a narrow view all lines of a
 * log look the same; this shows what differs.
 */
export interface SummaryPlan {
  time?: string;
  level?: string;
  source?: string;
  message?: string;
  /** Show the day / the milliseconds of the time: only when they are not the same everywhere. */
  day: boolean;
  ms: boolean;
  /** Characters of the level and source columns. */
  levelCols: number;
  sourceCols: number;
}

const LEVEL_KEYS = ['level', 'severity', 'lvl', 'loglevel', 'log_level', 'levelname'];
const SOURCE_KEYS = ['service', 'logger', 'component', 'module', 'source', 'app', 'subsystem', 'host', 'role'];
const MESSAGE_KEYS = ['msg', 'message', 'text', 'event', 'title', 'content', 'summary', 'description', 'question', 'prompt', 'instruction', 'body', 'error', 'name'];
const TURN_KEYS = ['messages', 'conversations', 'conversation', 'contents'];
const MAX_LEVEL_COLS = 8;
const MAX_SOURCE_COLS = 14;
const MESSAGE_CHARS = 300;
const VALUE_CHARS = 60;
const REST_CHARS = 240;
const LEVEL_TONES: [RegExp, string][] = [
  [/^(?:e|err|error|fatal|crit|critical|alert|emerg|emergency|panic)$/i, 'bad'],
  [/^(?:w|warn|warning)$/i, 'warn'],
];

const own = (o: JObj, k: string | undefined): JVal | undefined => (k !== undefined && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);

/** The first text of a list of chat turns: that of the user when there is one. */
function firstTurn(v: JVal | undefined): string | undefined {
  if (!v || !isArr(v)) return undefined;
  let first: string | undefined;
  for (const turn of v.slice(0, 6)) {
    if (!isObj(turn)) return undefined;
    const role = own(turn, 'role') ?? own(turn, 'from');
    if (typeof role !== 'string') return undefined;
    const c = own(turn, 'content') ?? own(turn, 'value') ?? own(turn, 'parts');
    const text = typeof c === 'string' ? c : c && isArr(c) ? c.map((p) => (typeof p === 'string' ? p : isObj(p) ? own(p, 'text') : undefined)).find((x) => typeof x === 'string') : undefined;
    if (typeof text !== 'string' || !text) continue;
    if (role === 'user' || role === 'human') return text;
    first ??= text;
  }
  return first;
}

/** The time stamp as "2026-09-21T14:13:57.123": the text of the file itself when it is an ISO time. */
function timeParts(v: JVal | undefined): { day: string; clock: string; ms: string } | undefined {
  if (v === undefined) return undefined;
  const parsed = parseTimestampMs(v);
  if (!parsed) return undefined;
  const re = /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:[.,](\d+))?/;
  const m = (typeof v === 'string' ? re.exec(v) : null) ?? (Number.isFinite(parsed.epochMs) && Math.abs(parsed.epochMs) < 8.64e15 ? re.exec(new Date(parsed.epochMs).toISOString()) : null);
  return m ? { day: m[1], clock: m[2], ms: (m[3] ?? '').padEnd(3, '0').slice(0, 3) } : undefined;
}

/** Chooses the fields from some records (objects). Undefined without any. */
export function planSummary(records: readonly JObj[], timeKey?: string): SummaryPlan | undefined {
  if (!records.length) return undefined;
  const share = (k: string, ok: (v: JVal) => boolean) => {
    let n = 0;
    for (const r of records) {
      const v = own(r, k);
      if (v !== undefined && ok(v)) n++;
    }
    return n / records.length;
  };
  const byName = new Map<string, string>();
  for (const r of records) for (const k in r) if (!byName.has(k.toLowerCase())) byName.set(k.toLowerCase(), k);
  const pick = (names: readonly string[], ok: (v: JVal) => boolean) => {
    for (const name of names) {
      const k = byName.get(name);
      if (k !== undefined && k !== timeKey && share(k, ok) >= 0.5) return k;
    }
    return undefined;
  };
  const short = (max: number) => (v: JVal) => typeof v === 'string' && v.length > 0 && v.length <= max;
  const level = pick(LEVEL_KEYS, (v) => short(12)(v) || typeof v === 'number');
  const source = pick(SOURCE_KEYS, short(40));
  let message = TURN_KEYS.map((k) => byName.get(k)).find((k) => k !== undefined && share(k, (v) => firstTurn(v) !== undefined) >= 0.5);
  message ??= pick(MESSAGE_KEYS, (v) => typeof v === 'string');
  if (message === undefined) {
    // No known name: the field that reads like a sentence.
    let best = 0;
    for (const k of byName.values()) {
      if (k === timeKey || k === level || k === source) continue;
      let chars = 0;
      if (share(k, (v) => typeof v === 'string' && /\S\s+\S/.test(v)) < 0.5) continue;
      for (const r of records) {
        const v = own(r, k);
        if (typeof v === 'string') chars += Math.min(400, v.length);
      }
      if (chars > best) {
        best = chars;
        message = k;
      }
    }
  }
  const cols = (k: string | undefined, max: number) => (k === undefined ? 0 : Math.min(max, records.reduce((n, r) => Math.max(n, plainText(own(r, k) ?? '').length), 0)));
  const times = timeKey === undefined ? [] : records.map((r) => timeParts(own(r, timeKey))).filter((x) => x !== undefined);
  return {
    time: times.length ? timeKey : undefined,
    level,
    source,
    message,
    day: new Set(times.map((x) => x.day)).size > 1,
    ms: times.some((x) => x.ms !== '000'),
    levelCols: cols(level, MAX_LEVEL_COLS),
    sourceCols: cols(source, MAX_SOURCE_COLS),
  };
}

const oneLine = (s: string, max: number): string => {
  const cut = s.length > max ? `${s.slice(0, /[\ud800-\udbff]/.test(s[max - 1]) ? max - 1 : max)}…` : s;
  return cut.replace(/\s+/g, ' ');
};

/** The line of a record. Fields are parted by spaces, so the text of the row can be searched and copied. */
export function summaryHtml(plan: SummaryPlan, rec: JObj): string {
  const out: string[] = [];
  const col = (cls: string, chars: number, text: string, title: string) => out.push(`<span class="${cls}" style="width:${chars}ch"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</span>`);
  if (plan.time !== undefined) {
    const v = own(rec, plan.time);
    const x = timeParts(v);
    const text = x ? `${plan.day ? `${x.day.slice(5)} ` : ''}${x.clock}${plan.ms ? `.${x.ms}` : ''}` : v === undefined ? '' : oneLine(plainText(v), 8);
    col('sm-c sm-t', 8 + (plan.day ? 6 : 0) + (plan.ms ? 4 : 0), text, v === undefined ? '' : plainText(v).slice(0, 200));
  }
  if (plan.level !== undefined) {
    const text = plainText(own(rec, plan.level) ?? '');
    const tone = LEVEL_TONES.find(([re]) => re.test(text))?.[1];
    col(`sm-c sm-l${tone ? ` ${tone}` : ''}`, plan.levelCols, oneLine(text, 40), text.length > plan.levelCols ? text.slice(0, 200) : '');
  }
  if (plan.source !== undefined) {
    const text = plainText(own(rec, plan.source) ?? '');
    col('sm-c sm-s', plan.sourceCols, oneLine(text, 60), text.length > plan.sourceCols ? text.slice(0, 200) : '');
  }
  if (plan.message !== undefined) {
    const v = own(rec, plan.message);
    const text = v === undefined ? '' : isContainer(v) ? (firstTurn(v) ?? summary(v)) : plainText(v);
    if (text) out.push(`<span class="sm-m">${esc(oneLine(text, MESSAGE_CHARS))}</span>`);
  }
  let chars = 0;
  for (const k in rec) {
    if (k === plan.time || k === plan.level || k === plan.source || k === plan.message) continue;
    if (chars > REST_CHARS) {
      out.push('<span class="sm-k">…</span>');
      break;
    }
    const v = rec[k];
    const text = isContainer(v) ? summary(v) : oneLine(plainText(v), VALUE_CHARS);
    chars += k.length + text.length;
    out.push(`<span class="sm-f"><span class="sm-k">${esc(oneLine(k, 40))}</span> <span class="sm-v">${esc(text)}</span></span>`);
  }
  return out.join(' ');
}
