// The expressions of the SQL queries: what one is, and how it is computed.
// NULL and a missing field are the same. A comparison with NULL is false, so NOT makes it true.
import type { JsonPath } from '../shared/protocol';
import { parseTimestampMs } from './inspect';
import { strftime, breakDown } from './jqTime';
import { compareNumbers, isContainer, parseNumLiteral, plainText, RawNum, type JVal } from './json';
import { compactJson } from './query';

export type CompareOp = '=' | '!=' | '>' | '>=' | '<' | '<=' | 'LIKE';
export type MathOp = '+' | '-' | '*' | '/' | '%' | '||';
export type AggFn = 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX' | 'PERCENTILE';

export interface Agg {
  k: 'agg';
  fn: AggFn;
  distinct: boolean;
  /** Null: COUNT(*). */
  arg: Expr | null;
  /** PERCENTILE: which one, 0 to 1. */
  q?: number;
  /** FILTER (WHERE …) */
  filter: Expr | null;
}

export type Expr =
  | { k: 'lit'; v: JVal }
  /** `text`: the name itself is the value where there is no such field (level = error). */
  | { k: 'col'; path: JsonPath; raw: string; text?: boolean }
  | { k: 'not' | 'neg'; a: Expr }
  | { k: 'and' | 'or'; a: Expr; b: Expr }
  | { k: 'cmp'; op: CompareOp; a: Expr; b: Expr }
  | { k: 'math'; op: MathOp; a: Expr; b: Expr }
  | { k: 'in'; a: Expr; list: Expr[] }
  | { k: 'null'; a: Expr }
  | { k: 'case'; whens: [Expr, Expr][]; other: Expr }
  | { k: 'fn'; name: string; args: Expr[] }
  | Agg;

/** The expressions right inside an expression. */
export function parts(e: Expr): Expr[] {
  switch (e.k) {
    case 'not':
    case 'neg':
    case 'null':
      return [e.a];
    case 'and':
    case 'or':
    case 'cmp':
    case 'math':
      return [e.a, e.b];
    case 'in':
      return [e.a, ...e.list];
    case 'case':
      return [...e.whens.flat(), e.other];
    case 'fn':
      return e.args;
    case 'agg':
      return [e.arg, e.filter].filter((x) => x !== null);
    default:
      return [];
  }
}

/** A copy of an expression with some parts replaced; `change` returns undefined to go on inside a part. */
export function replaceIn(e: Expr, change: (e: Expr) => Expr | undefined): Expr {
  const to = change(e);
  if (to) return to;
  const go = (x: Expr) => replaceIn(x, change);
  switch (e.k) {
    case 'not':
    case 'neg':
    case 'null':
      return { ...e, a: go(e.a) };
    case 'and':
    case 'or':
    case 'cmp':
    case 'math':
      return { ...e, a: go(e.a), b: go(e.b) };
    case 'in':
      return { ...e, a: go(e.a), list: e.list.map(go) };
    case 'case':
      return { ...e, whens: e.whens.map(([w, t]) => [go(w), go(t)]), other: go(e.other) };
    case 'fn':
      return { ...e, args: e.args.map(go) };
    default:
      // The inside of an aggregate is about the records, not about the results.
      return e;
  }
}

// ---------- values ----------

/** A finite number, or null. */
export function asNum(v: JVal | undefined): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v instanceof RawNum) {
    const n = Number(v.src);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** As asNum, with true as 1 and false as 0: SUM(status >= 500) counts. */
export const asCount = (v: JVal | undefined): number | null => (typeof v === 'boolean' ? Number(v) : asNum(v));

const isTrue = (v: JVal | undefined): boolean => v === true || (v !== false && !!asNum(v));

export function sqlEqual(a: JVal | undefined, b: JVal): boolean {
  if (a === undefined) return b === null;
  if (a === null || b === null) return a === b;
  if ((typeof a === 'number' || a instanceof RawNum) && (typeof b === 'number' || b instanceof RawNum)) {
    return compareNumbers(a, b) === 0;
  }
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b;
  return plainText(a) === plainText(b);
}

const patterns = new Map<string, RegExp>();

function sqlLike(val: JVal | undefined, pattern: JVal): boolean {
  if (val === undefined || val === null || pattern === null) return false;
  const p = plainText(pattern);
  let re = patterns.get(p);
  if (!re) {
    const body = p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
    re = new RegExp(`^${body}$`, 'isu');
    if (patterns.size > 100) patterns.clear();
    patterns.set(p, re);
  }
  return re.test(plainText(val));
}

export function sqlCompare(op: CompareOp, a: JVal | undefined, b: JVal): boolean {
  if (op === '=') return sqlEqual(a, b);
  if (op === '!=') return !sqlEqual(a, b);
  if (op === 'LIKE') return sqlLike(a, b);
  if (a === undefined || a === null) return false;
  if (asNum(a) !== null && asNum(b) !== null) {
    const cmp = compareNumbers(a as number | RawNum, b as number | RawNum);
    return op === '>' ? cmp > 0 : op === '>=' ? cmp >= 0 : op === '<' ? cmp < 0 : cmp <= 0;
  }
  const sa = plainText(a);
  const sb = plainText(b);
  return op === '>' ? sa > sb : op === '>=' ? sa >= sb : op === '<' ? sa < sb : sa <= sb;
}

const textOf = (v: JVal): string => (isContainer(v) ? compactJson(v) : plainText(v));
const finite = (n: number): JVal => (Number.isFinite(n) ? n : null);

function math(op: MathOp, a: JVal, b: JVal): JVal {
  if (a === null || b === null) return null;
  if (op === '||') return textOf(a) + textOf(b);
  const x = asCount(a);
  const y = asCount(b);
  if (x === null || y === null) return null;
  return finite(op === '+' ? x + y : op === '-' ? x - y : op === '*' ? x * y : op === '/' ? x / y : x % y);
}

// ---------- functions ----------

interface Fn {
  min: number;
  max: number;
  /** Called with values that are not NULL, unless `nulls` is set. */
  run: (...a: JVal[]) => JVal;
  nulls?: boolean;
}

const numeric = (f: (x: number, y: number) => number, min = 1, max = min): Fn => ({
  min,
  max,
  run: (...a) => {
    const n = a.map(asCount);
    return n.includes(null) ? null : finite(f(n[0] as number, (n[1] ?? 0) as number));
  },
});
const text = (f: (s: string) => JVal): Fn => ({ min: 1, max: 1, run: (v) => f(textOf(v)) });
const trimmer = (start: boolean, end: boolean): Fn => ({
  min: 1,
  max: 2,
  run: (v, chars = ' ') => {
    const set = new Set(textOf(chars));
    const s = Array.from(textOf(v));
    let [i, j] = [0, s.length];
    while (start && i < j && set.has(s[i])) i++;
    while (end && j > i && set.has(s[j - 1])) j--;
    return s.slice(i, j).join('');
  },
});
const extreme = (sign: 1 | -1): Fn => ({ min: 2, max: 99, run: (...a) => a.reduce((x, y) => (sqlCompare(sign > 0 ? '>' : '<', y, x) ? y : x)) });

const UNITS = ['second', 'minute', 'hour', 'day', 'week', 'month', 'quarter', 'year'];

/** The start (UTC) of the second … year that a time is in, as ISO 8601 text. */
function dateTrunc(unit: JVal, v: JVal): JVal {
  const u = textOf(unit).toLowerCase().replace(/s$/, '');
  if (!UNITS.includes(u)) throw new Error(`DATE_TRUNC: the unit is one of ${UNITS.join(', ')}`);
  const ms = parseTimestampMs(v)?.epochMs;
  if (ms === undefined) return null;
  const d = new Date(ms);
  d.setUTCMilliseconds(0);
  const at = UNITS.indexOf(u);
  if (at >= 1) d.setUTCSeconds(0);
  if (at >= 2) d.setUTCMinutes(0);
  if (at >= 3) d.setUTCHours(0);
  if (u === 'week') d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  if (at >= 5) d.setUTCDate(1);
  if (u === 'quarter') d.setUTCMonth(d.getUTCMonth() - (d.getUTCMonth() % 3));
  if (u === 'year') d.setUTCMonth(0);
  return d.toISOString().replace('.000Z', 'Z');
}

function formatTime(format: JVal, v: JVal): JVal {
  const ms = parseTimestampMs(v)?.epochMs;
  const at = ms === undefined ? null : breakDown(ms / 1000);
  return at && strftime(at, textOf(format));
}

function cast(v: JVal, type: JVal): JVal {
  if (type === 'text') return textOf(v);
  if (type === 'boolean') return typeof v === 'boolean' ? v : typeof v === 'string' ? (/^(?:true|t|1)$/i.test(v) ? true : /^(?:false|f|0)$/i.test(v) ? false : null) : isTrue(v);
  if (type === 'integer' && v instanceof RawNum && /^-?\d+$/.test(v.src)) return v;
  const s = typeof v === 'string' ? v.trim() : '';
  if (/^-?\d+$/.test(s)) return parseNumLiteral(s.replace(/^(-?)0+(?=\d)/, '$1'));
  const n = typeof v === 'string' ? (s && Number.isFinite(Number(s)) ? Number(s) : null) : asCount(v);
  return n === null ? null : type === 'integer' ? Math.trunc(n) : n;
}

const FUNCTIONS = new Map<string, Fn>([
  ['LOWER', text((s) => s.toLowerCase())],
  ['UPPER', text((s) => s.toUpperCase())],
  ['LENGTH', { min: 1, max: 1, run: (v) => (Array.isArray(v) ? v.length : Array.from(textOf(v)).length) }],
  ['TRIM', trimmer(true, true)],
  ['LTRIM', trimmer(true, false)],
  ['RTRIM', trimmer(false, true)],
  [
    'SUBSTR',
    {
      min: 2,
      max: 3,
      run: (v, start, len) => {
        const s = Array.from(textOf(v));
        const from = asNum(start);
        const n = len === undefined ? Infinity : asNum(len);
        if (from === null || n === null || n < 0) return null;
        // Positions count from 1; a negative one counts from the end.
        const at = from > 0 ? from - 1 : from < 0 ? s.length + from : 0;
        return s.slice(Math.max(0, at), Math.max(0, at + n)).join('');
      },
    },
  ],
  ['REPLACE', { min: 3, max: 3, run: (v, from, to) => (textOf(from) ? textOf(v).split(textOf(from)).join(textOf(to)) : textOf(v)) }],
  [
    'INSTR',
    {
      min: 2,
      max: 2,
      run: (v, x) => {
        const at = textOf(v).indexOf(textOf(x));
        return at < 0 ? 0 : Array.from(textOf(v).slice(0, at)).length + 1;
      },
    },
  ],
  ['CONCAT', { min: 1, max: 99, nulls: true, run: (...a) => a.map((x) => (x === null ? '' : textOf(x))).join('') }],
  ['ABS', numeric(Math.abs)],
  ['CEIL', numeric(Math.ceil)],
  ['FLOOR', numeric(Math.floor)],
  ['SQRT', numeric(Math.sqrt)],
  ['LN', numeric(Math.log)],
  ['LOG', numeric(Math.log10)],
  ['POWER', numeric(Math.pow, 2)],
  ['MOD', numeric((x, y) => x % y, 2)],
  ['ROUND', numeric((x, digits) => Number(x.toFixed(Math.min(20, Math.max(0, Math.trunc(digits))))), 1, 2)],
  ['COALESCE', { min: 1, max: 99, nulls: true, run: (...a) => a.find((x) => x !== null) ?? null }],
  ['NULLIF', { min: 2, max: 2, nulls: true, run: (a, b) => (sqlEqual(a, b) ? null : a) }],
  ['GREATEST', extreme(1)],
  ['LEAST', extreme(-1)],
  ['DATE_TRUNC', { min: 2, max: 2, run: dateTrunc }],
  ['DATE', { min: 1, max: 1, run: (v) => formatTime('%Y-%m-%d', v) }],
  ['STRFTIME', { min: 2, max: 2, run: formatTime }],
  ['CAST', { min: 2, max: 2, run: cast }],
]);
const OTHER_NAMES: Record<string, string> = { CHAR_LENGTH: 'LENGTH', SUBSTRING: 'SUBSTR', CEILING: 'CEIL', POW: 'POWER', IFNULL: 'COALESCE', LOG10: 'LOG' };

/** The name a function goes by here, checked against the number of values it is given. */
export function functionName(name: string, count: number): string {
  const upper = name.toUpperCase();
  const known = Object.prototype.hasOwnProperty.call(OTHER_NAMES, upper) ? OTHER_NAMES[upper] : upper;
  const fn = FUNCTIONS.get(known);
  if (!fn) throw new Error(`Unknown function ${upper}()`);
  if (count < fn.min || count > fn.max) throw new Error(`${upper}() takes ${fn.min === fn.max ? fn.min : `${fn.min} to ${fn.max}`} values, not ${count}`);
  return known;
}

// ---------- running ----------

export type Reader = () => JVal | undefined;

/**
 * Makes a function that computes `e`. `leaf` gives the readers of fields and aggregates, and may give
 * one for any other part that is known already (what a query groups by).
 */
export function compileExpr(e: Expr, leaf: (e: Expr) => Reader | undefined): Reader {
  const known = leaf(e);
  if (known) {
    if (e.k !== 'col' || !e.text) return known;
    const { raw } = e;
    return () => {
      const v = known();
      return v === undefined ? raw : v;
    };
  }
  const go = (x: Expr) => compileExpr(x, leaf);
  switch (e.k) {
    case 'lit': {
      const { v } = e;
      return () => v;
    }
    case 'not': {
      const a = go(e.a);
      return () => !isTrue(a());
    }
    case 'neg': {
      const a = go(e.a);
      return () => {
        const v = a();
        if (v instanceof RawNum) return parseNumLiteral(v.src.startsWith('-') ? v.src.slice(1) : `-${v.src}`);
        const n = asCount(v);
        return n === null ? null : 0 - n;
      };
    }
    case 'and': {
      const [a, b] = [go(e.a), go(e.b)];
      return () => isTrue(a()) && isTrue(b());
    }
    case 'or': {
      const [a, b] = [go(e.a), go(e.b)];
      return () => isTrue(a()) || isTrue(b());
    }
    case 'cmp': {
      const [a, b, op] = [go(e.a), go(e.b), e.op];
      return () => sqlCompare(op, a(), b() ?? null);
    }
    case 'math': {
      const [a, b, op] = [go(e.a), go(e.b), e.op];
      return () => math(op, a() ?? null, b() ?? null);
    }
    case 'in': {
      const a = go(e.a);
      const list = e.list.map(go);
      return () => {
        const v = a();
        return list.some((x) => sqlEqual(v, x() ?? null));
      };
    }
    case 'null': {
      const a = go(e.a);
      return () => (a() ?? null) === null;
    }
    case 'case': {
      const whens = e.whens.map(([w, t]) => [go(w), go(t)] as const);
      const other = go(e.other);
      return () => {
        for (const [when, then] of whens) if (isTrue(when())) return then();
        return other();
      };
    }
    case 'fn': {
      const fn = FUNCTIONS.get(e.name) as Fn;
      const args = e.args.map(go);
      return () => {
        const values = args.map((a) => a() ?? null);
        return !fn.nulls && values.includes(null) ? null : fn.run(...values);
      };
    }
    default:
      throw new Error(e.k === 'agg' ? `${e.fn}() cannot be used here` : `Unknown column ${e.raw}`);
  }
}

/** A test: what WHERE, HAVING and FILTER do with a value. */
export function compileTest(e: Expr, leaf: (e: Expr) => Reader | undefined): () => boolean {
  const read = compileExpr(e, leaf);
  return () => isTrue(read());
}
