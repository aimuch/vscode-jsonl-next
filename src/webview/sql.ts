// SQL queries over the records: SELECT [DISTINCT] <expressions and aggregates> [FROM …] [WHERE …] [GROUP BY …]
// [HAVING …] [ORDER BY …] [LIMIT n] [OFFSET n]. One file, so no JOIN, and no subqueries or window functions.
import { compareNumbers, isContainer, isObj, parseNumLiteral, parsePath, plainText, RawNum, type JObj, type JVal } from './json';
import type { JsonPath } from '../shared/protocol';
import { compactJson } from './query';
import { finish, ListRows, RowJob, type Rows } from './rows';
import { DistinctCounter, QuantileSketch } from './sketch';
import { asCount, asNum, compileExpr, compileTest, functionName, parts, replaceIn, type Agg, type AggFn, type CompareOp, type Expr, type MathOp, type Reader } from './sqlExpr';
import { whereOf, type WhereExpr } from './sqlWhere';

export type SelectItem = { kind: 'star'; alias: string } | { kind: 'expr'; expr: Expr; alias: string };

export interface OrderSpec {
  /** An expression, or the number of a column (from 1). */
  by: Expr | number;
  dir: 1 | -1;
}

export interface SqlQuery {
  select: SelectItem[];
  distinct: boolean;
  where: WhereExpr | null;
  groupBy: Expr[];
  having: Expr | null;
  orderBy: OrderSpec[];
  limit: number | null;
  offset: number;
  hasAggregate: boolean;
}

export interface SqlResult {
  rows: JObj[];
  totalMatched: number;
  columns: string[];
  /** The query has more rows than are kept. */
  capped: boolean;
  /** A COUNT(DISTINCT …) or a percentile had too many values to keep them all. */
  estimated: boolean;
}

/** Rows of a result that are kept: each one becomes a record of the view. */
export const MAX_SQL_ROWS = 250_000;
/** COUNT(DISTINCT …) is exact up to this many different values. */
const EXACT_DISTINCT = 100_000;
/** Percentiles are exact while a query keeps no more numbers than this. */
const EXACT_NUMBERS = 1_000_000;

export function isSqlQueryText(q: string): boolean {
  return /^\s*SELECT\s+/i.test(q);
}

// ---------- Lexer ----------

type TokKind = 'ident' | 'str' | 'num' | 'op' | 'punct' | 'eof';
interface Tok {
  kind: TokKind;
  text: string;
  upper: string;
  pos: number;
  end: number;
  /** In "…" or `…`. */
  quoted?: boolean;
}

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const n = src.length;
  const push = (kind: TokKind, text: string, pos: number, quoted?: boolean) => out.push({ kind, text, upper: text.toUpperCase(), pos, end: i, quoted });
  while (i < n) {
    const ch = src[i];
    const start = i;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '-' && src[i + 1] === '-') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i++;
      let s = '';
      for (;;) {
        if (i >= n) throw new Error(`The text that starts at position ${start + 1} has no end`);
        if (src[i] === '\\' && i + 1 < n) {
          s += src[i + 1];
          i += 2;
        } else if (src[i] === ch) {
          if (src[i + 1] !== ch) break;
          s += ch;
          i += 2;
        } else s += src[i++];
      }
      i++;
      push(ch === "'" ? 'str' : 'ident', s, start, ch !== "'");
      if (ch === '"') out[out.length - 1].kind = 'str';
      continue;
    }
    const num = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i, i + 400));
    if (num) {
      i += num[0].length;
      push('num', num[0], start);
      continue;
    }
    const op = /^(?:!=|<>|>=|<=|==|\|\||[=<>+\-/%])/.exec(src.slice(i, i + 2));
    if (op) {
      i += op[0].length;
      push('op', op[0] === '<>' ? '!=' : op[0] === '==' ? '=' : op[0], start);
      continue;
    }
    if ('(),*;'.includes(ch)) {
      i++;
      push('punct', ch, start);
      continue;
    }
    const name = /^[\p{L}_$.@][\p{L}\p{N}_$.@[\]-]*/u.exec(src.slice(i));
    if (name) {
      i += name[0].length;
      push('ident', name[0], start);
      continue;
    }
    throw new Error(`Unexpected character "${ch}" at position ${i + 1}`);
  }
  push('eof', '', n);
  return out;
}

const AGG_FNS = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'MEDIAN', 'PERCENTILE', 'PERCENTILE_CONT', 'QUANTILE', 'QUANTILE_CONT']);
const KEYWORDS = new Set(
  'SELECT FROM WHERE GROUP BY HAVING ORDER LIMIT OFFSET AS ASC DESC AND OR NOT IN IS NULL LIKE BETWEEN DISTINCT TRUE FALSE CASE WHEN THEN ELSE END FILTER JOIN INNER LEFT RIGHT FULL CROSS UNION OVER'.split(' '),
);
const TYPES: Record<string, string> = {
  INT: 'integer', INTEGER: 'integer', BIGINT: 'integer', REAL: 'real', FLOAT: 'real', DOUBLE: 'real', NUMERIC: 'real', DECIMAL: 'real',
  TEXT: 'text', VARCHAR: 'text', CHAR: 'text', STRING: 'text', BOOLEAN: 'boolean', BOOL: 'boolean',
};

// ---------- Parser ----------

const toPath = (raw: string): JsonPath => {
  const clean = raw.startsWith('$.') ? raw.slice(2) : raw.startsWith('.') ? raw.slice(1) : raw;
  return parsePath(clean) ?? [clean];
};
const wordOf = (s: string) => s.replace(/[^\p{L}\p{N}_]+/gu, '_').replace(/^_|_$/g, '');
const hasAgg = (e: Expr): boolean => e.k === 'agg' || parts(e).some(hasAgg);
const not = (e: Expr, yes: boolean): Expr => (yes ? { k: 'not', a: e } : e);

class SqlParser {
  private p = 0;
  private readonly toks: Tok[];

  constructor(private readonly src: string) {
    this.toks = tokenize(src);
  }

  private get tok(): Tok {
    return this.toks[this.p];
  }

  private next(): Tok {
    return this.toks[Math.min(this.p++, this.toks.length - 1)];
  }

  private near(what: string): never {
    throw new Error(`${what} near "${this.tok.text || 'end'}"`);
  }

  private kw(word: string): boolean {
    if (this.tok.kind !== 'ident' || this.tok.quoted || this.tok.upper !== word) return false;
    this.p++;
    return true;
  }

  private expectKw(word: string): void {
    if (!this.kw(word)) this.near(`Expected ${word}`);
  }

  private sym(...texts: string[]): string | undefined {
    const { kind, text } = this.tok;
    if ((kind !== 'op' && kind !== 'punct') || !texts.includes(text)) return undefined;
    this.p++;
    return text;
  }

  private expect(text: string, where: string): void {
    if (!this.sym(text)) this.near(`Expected "${text}" ${where}`);
  }

  private list<T>(one: () => T): T[] {
    const out = [one()];
    while (this.sym(',')) out.push(one());
    return out;
  }

  // ---------- expressions ----------

  private or(): Expr {
    let e = this.and();
    while (this.kw('OR')) e = { k: 'or', a: e, b: this.and() };
    return e;
  }

  private and(): Expr {
    let e = this.not();
    while (this.kw('AND')) e = { k: 'and', a: e, b: this.not() };
    return e;
  }

  private not(): Expr {
    return this.kw('NOT') ? { k: 'not', a: this.not() } : this.comparison();
  }

  /** The right side of a comparison: "text" is text there. `word`: so is a word that is no field (level = error). */
  private value(word = false): Expr {
    const quoted = this.tok.kind === 'str';
    const e = this.sum();
    if (e.k !== 'col') return e;
    return quoted ? { k: 'lit', v: e.raw } : word ? { ...e, text: true } : e;
  }

  private comparison(): Expr {
    let e = this.sum();
    for (;;) {
      const op = this.sym('=', '!=', '<', '<=', '>', '>=') as CompareOp | undefined;
      if (op) {
        e = { k: 'cmp', op, a: e, b: this.value(e.k === 'col' && (op === '=' || op === '!=')) };
        continue;
      }
      if (this.kw('IS')) {
        const no = this.kw('NOT');
        if (this.kw('NULL')) e = not({ k: 'null', a: e }, no);
        else if (this.kw('TRUE')) e = not({ k: 'cmp', op: '=', a: e, b: { k: 'lit', v: true } }, no);
        else if (this.kw('FALSE')) e = not({ k: 'cmp', op: '=', a: e, b: { k: 'lit', v: false } }, no);
        else this.near('Expected NULL');
        continue;
      }
      const no = this.kw('NOT');
      if (this.kw('IN')) {
        this.expect('(', 'after IN');
        if (this.tok.upper === 'SELECT') throw new Error('Subqueries are not supported');
        const list = this.sym(')') ? [] : this.list(() => this.value(true));
        if (list.length) this.expect(')', 'after IN list');
        e = not({ k: 'in', a: e, list }, no);
      } else if (this.kw('LIKE') || this.kw('ILIKE')) e = not({ k: 'cmp', op: 'LIKE', a: e, b: this.value(true) }, no);
      else if (this.kw('BETWEEN')) {
        const lo = this.value();
        this.expectKw('AND');
        e = not({ k: 'and', a: { k: 'cmp', op: '>=', a: e, b: lo }, b: { k: 'cmp', op: '<=', a: e, b: this.value() } }, no);
      } else if (no) this.near('Expected IN, LIKE or BETWEEN after NOT');
      else return e;
    }
  }

  private sum(): Expr {
    let e = this.product();
    for (let op = this.sym('+', '-'); op; op = this.sym('+', '-')) e = { k: 'math', op: op as MathOp, a: e, b: this.product() };
    return e;
  }

  private product(): Expr {
    let e = this.joined();
    for (let op = this.sym('*', '/', '%'); op; op = this.sym('*', '/', '%')) e = { k: 'math', op: op as MathOp, a: e, b: this.joined() };
    return e;
  }

  private joined(): Expr {
    let e = this.unary();
    while (this.sym('||')) e = { k: 'math', op: '||', a: e, b: this.unary() };
    return e;
  }

  private unary(): Expr {
    if (this.sym('+')) return this.unary();
    if (!this.sym('-')) return this.primary();
    if (this.tok.kind === 'num') return { k: 'lit', v: this.number(`-${this.next().text}`) };
    return { k: 'neg', a: this.unary() };
  }

  /** Long numbers keep all their digits. */
  private number(text: string): JVal {
    return parseNumLiteral(text.replace(/^(-?)0+(?=\d)/, '$1').replace(/^(-?)\./, '$10.').replace(/\.(?!\d)/, ''));
  }

  private primary(): Expr {
    const t = this.tok;
    if (this.sym('(')) {
      if (this.tok.upper === 'SELECT') throw new Error('Subqueries are not supported');
      const e = this.or();
      this.expect(')', 'to close "("');
      return e;
    }
    if (t.kind === 'num') return { k: 'lit', v: this.number(this.next().text) };
    if (t.kind === 'str') {
      this.next();
      // "name" is a field, or that text where there is none.
      return t.quoted ? { k: 'col', path: toPath(t.text), raw: t.text, text: true } : { k: 'lit', v: t.text };
    }
    if (t.kind !== 'ident') this.near('Expected a column or a value');
    this.next();
    if (!t.quoted) {
      if (this.sym('(')) return this.call(t.upper);
      if (t.upper === 'TRUE' || t.upper === 'FALSE') return { k: 'lit', v: t.upper === 'TRUE' };
      if (t.upper === 'NULL') return { k: 'lit', v: null };
      if (t.upper === 'CASE') return this.caseWhen();
      if (KEYWORDS.has(t.upper)) {
        this.p--;
        this.near('Expected a column or a value');
      }
    }
    return { k: 'col', path: toPath(t.text), raw: t.text };
  }

  private caseWhen(): Expr {
    const base = this.tok.upper === 'WHEN' ? null : this.sum();
    const whens: [Expr, Expr][] = [];
    while (this.kw('WHEN')) {
      const when: Expr = base ? { k: 'cmp', op: '=', a: base, b: this.value() } : this.or();
      this.expectKw('THEN');
      whens.push([when, this.or()]);
    }
    if (!whens.length) this.near('Expected WHEN');
    const other: Expr = this.kw('ELSE') ? this.or() : { k: 'lit', v: null };
    this.expectKw('END');
    return { k: 'case', whens, other };
  }

  /** After the name of a function and "(". */
  private call(name: string): Expr {
    if (name === 'CAST') {
      const a = this.or();
      this.expectKw('AS');
      const type = TYPES[this.next().upper];
      if (!type) throw new Error(`CAST: the type is one of ${Object.keys(TYPES).join(', ')}`);
      this.expect(')', 'after CAST');
      return { k: 'fn', name, args: [a, { k: 'lit', v: type }] };
    }
    if (name === 'IIF' || name === 'IF') {
      const args = this.list(() => this.or());
      this.expect(')', `after ${name}(...)`);
      if (args.length < 2 || args.length > 3) throw new Error(`${name}() takes 2 to 3 values, not ${args.length}`);
      return { k: 'case', whens: [[args[0], args[1]]], other: args[2] ?? { k: 'lit', v: null } };
    }
    const short = /^P(\d{1,2}|9\d+)$/.exec(name);
    if (!AGG_FNS.has(name) && !short) {
      const args = this.tok.text === ')' ? [] : this.list(() => this.or());
      this.expect(')', `after ${name}(...)`);
      return { k: 'fn', name: functionName(name, args.length), args };
    }
    const distinct = this.kw('DISTINCT');
    const star = !distinct && !!this.sym('*');
    const args = star ? [] : this.list(() => this.or());
    this.expect(')', `after ${name}(...)`);
    if ((name === 'MIN' || name === 'MAX') && args.length > 1) return { k: 'fn', name: name === 'MIN' ? 'LEAST' : 'GREATEST', args };
    const arg = args[0] ?? null;
    if (star && name !== 'COUNT') throw new Error(`Expected a column inside ${name}(...)`);
    if (args.some(hasAgg)) throw new Error(`${name}() cannot hold another aggregate`);
    let q: number | undefined;
    let fn = name;
    if (short) q = Number(short[1]) / 10 ** Math.max(2, short[1].length);
    else if (name === 'MEDIAN') q = 0.5;
    else if (/^(?:PERCENTILE|QUANTILE)/.test(name)) {
      const at = args[1]?.k === 'lit' ? asNum(args[1].v) : null;
      if (args.length !== 2 || at === null || at < 0 || at > 100) throw new Error(`${name}(column, p): p is a number like 0.95 or 95`);
      q = at > 1 || (name === 'PERCENTILE' && at === 1) ? at / 100 : at;
    }
    if (q !== undefined) fn = 'PERCENTILE';
    if (args.length > (/^(?:PERCENTILE|QUANTILE)/.test(name) ? 2 : 1)) throw new Error(`${name}() takes one value`);
    let filter: Expr | null = null;
    if (this.kw('FILTER')) {
      this.expect('(', 'after FILTER');
      this.expectKw('WHERE');
      filter = this.or();
      this.expect(')', 'after FILTER (WHERE ...');
    }
    if (this.tok.upper === 'OVER') throw new Error('Window functions (OVER) are not supported');
    return { k: 'agg', fn: fn as AggFn, distinct, arg, ...(q === undefined ? {} : { q }), filter };
  }

  // ---------- the query ----------

  /** An expression of a list: "name" is a field there, never text. */
  private column(): Expr {
    const e = this.or();
    return e.k === 'col' ? { k: 'col', path: e.path, raw: e.raw } : e;
  }

  private item(): SelectItem {
    if (this.sym('*')) return { kind: 'star', alias: '*' };
    const first = this.tok;
    const expr = this.column();
    const source = this.src.slice(first.pos, this.toks[this.p - 1].end);
    let alias = expr.k === 'col' ? expr.raw : source.replace(/\s+/g, ' ');
    if (expr.k === 'agg' && !expr.filter && this.toks[this.p - 1].text === ')') {
      alias = expr.arg ? `${first.text.toLowerCase()}_${wordOf(expr.arg.k === 'col' && !/^(?:PERCENTILE|QUANTILE)/.test(first.upper) ? expr.arg.raw : source.slice(first.text.length))}` : 'count_all';
    }
    if (this.kw('AS')) {
      if (this.tok.kind !== 'ident' && this.tok.kind !== 'str') this.near('Expected a name after AS');
      alias = this.next().text;
    } else if ((this.tok.kind === 'ident' && (this.tok.quoted || !KEYWORDS.has(this.tok.upper))) || (this.tok.kind === 'str' && this.tok.quoted)) alias = this.next().text;
    return { kind: 'expr', expr, alias };
  }

  private count(what: string): number {
    const t = this.next();
    const n = Number(t.text);
    if (t.kind !== 'num' || !Number.isFinite(n)) throw new Error(`Expected non-negative integer after ${what}`);
    return Math.floor(n);
  }

  query(): SqlQuery {
    this.expectKw('SELECT');
    const distinct = this.kw('DISTINCT');
    if (!distinct) this.kw('ALL');
    const select = this.list(() => this.item());
    // Every column needs a name of its own.
    const names = new Set<string>();
    for (const item of select) {
      const base = item.alias;
      for (let k = 2; names.has(item.alias); k++) item.alias = `${base}_${k}`;
      names.add(item.alias);
    }

    if (this.kw('FROM')) {
      if (this.sym('(')) throw new Error('Subqueries are not supported');
      // The name of the table does not matter: there is one file.
      if (this.tok.kind === 'ident' || this.tok.kind === 'str') this.next();
      if (this.kw('AS')) this.next();
      else if (this.tok.kind === 'ident' && !KEYWORDS.has(this.tok.upper)) this.next();
      if (this.tok.text === ',' || ['JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS'].includes(this.tok.upper)) throw new Error('JOIN is not supported: a query reads one file');
    }

    const condition = this.kw('WHERE') ? this.or() : null;
    if (condition && hasAgg(condition)) throw new Error('Aggregates go in HAVING, not in WHERE');

    // GROUP BY, HAVING and ORDER BY can name the columns of the result.
    const named = (e: Expr): Expr =>
      replaceIn(e, (x) => {
        if (x.k !== 'col') return undefined;
        const item = select.find((s) => s.kind === 'expr' && s.alias === x.raw);
        return item?.kind === 'expr' ? item.expr : undefined;
      });
    const groupBy: Expr[] = [];
    if (this.kw('GROUP')) {
      this.expectKw('BY');
      for (const e of this.list(() => this.column())) {
        const at = e.k === 'lit' ? asNum(e.v) : null;
        const item = at === null ? undefined : select[at - 1];
        if (at !== null && item?.kind !== 'expr') throw new Error(`GROUP BY ${at}: there is no such column`);
        const by = item?.kind === 'expr' ? item.expr : named(e);
        if (hasAgg(by)) throw new Error('GROUP BY cannot use an aggregate');
        groupBy.push(by);
      }
    }
    const having = this.kw('HAVING') ? named(this.or()) : null;

    const orderBy: OrderSpec[] = [];
    if (this.kw('ORDER')) {
      this.expectKw('BY');
      this.list(() => {
        const e = this.column();
        const at = e.k === 'lit' ? asNum(e.v) : null;
        const item = at === null ? undefined : select[Math.max(1, Math.floor(at)) - 1];
        const by = item?.kind === 'expr' ? item.expr : at !== null ? Math.max(1, Math.floor(at)) : named(e);
        const dir = this.kw('DESC') ? -1 : 1;
        if (dir > 0) this.kw('ASC');
        orderBy.push({ by, dir });
      });
    }

    let limit: number | null = null;
    let offset = 0;
    if (this.kw('LIMIT')) limit = this.count('LIMIT');
    if (this.kw('OFFSET')) offset = this.count('OFFSET');
    if (limit === null && this.kw('LIMIT')) limit = this.count('LIMIT');

    this.sym(';');
    if (this.tok.kind !== 'eof') throw new Error(`Unexpected token "${this.tok.text}"`);
    const hasAggregate = select.some((s) => s.kind === 'expr' && hasAgg(s.expr)) || (!!having && hasAgg(having)) || orderBy.some((o) => typeof o.by === 'object' && hasAgg(o.by));
    if (having && !groupBy.length && !hasAggregate) throw new Error('HAVING needs GROUP BY or an aggregate');
    return { select, distinct, where: condition && whereOf(condition), groupBy, having, orderBy, limit, offset, hasAggregate };
  }
}

export function parseSql(src: string): SqlQuery {
  return new SqlParser(src).query();
}

// ---------- Evaluator ----------

function keyOfVal(v: JVal | undefined): string {
  if (v === undefined) return 'u:';
  if (v === null) return 'z:';
  if (isContainer(v)) return 'j:' + compactJson(v);
  return `${typeof v}:${plainText(v)}`;
}

/** The same for `.service` and `service`: they are one field. */
const keyOfExpr = (e: Expr): string => JSON.stringify(e, (k, v: unknown) => (k === 'raw' || k === 'text' ? undefined : v));

function compareCells(a: JVal | undefined, b: JVal | undefined): number {
  if (a === b) return 0;
  if (a === undefined || a === null) return 1;
  if (b === undefined || b === null) return -1;
  if ((typeof a === 'number' || a instanceof RawNum) && (typeof b === 'number' || b instanceof RawNum)) {
    return compareNumbers(a, b);
  }
  const [x, y] = [isContainer(a) ? compactJson(a) : plainText(a), isContainer(b) ? compactJson(b) : plainText(b)];
  return x.localeCompare(y);
}

interface AggState {
  count: number;
  sum: number;
  min: number;
  max: number;
  /** MIN and MAX of text, when there are no numbers. */
  minText?: string;
  maxText?: string;
  distinct?: DistinctCounter;
  /** Values that are in `distinct` already. */
  seen?: Set<JVal>;
  /** PERCENTILE: the numbers, or a sketch of them when there are too many. */
  numbers?: number[] | QuantileSketch;
}

interface AggBucket {
  groupVals: JVal[];
  aggs: AggState[];
}

/** A row of the result and what it is ordered by. */
interface Row {
  out: JObj;
  keys: JVal[];
}

/** The value at `q` of sorted numbers, between two of them when it is not at one. */
function percentileOf(sorted: ArrayLike<number>, q: number): number | null {
  if (!sorted.length) return null;
  const at = q * (sorted.length - 1);
  const lo = Math.floor(at);
  const hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo);
}

/** Runs a query over all records, in slices. */
export class SqlJob extends RowJob {
  private rowsOut: Row[] = [];
  private totalMatched = 0;
  private capped = false;
  private estimated = false;
  private readonly grouped: boolean;
  private readonly star: boolean;
  /** Rows to keep: OFFSET + LIMIT, or as many as fit. */
  private readonly keep: number;
  private readonly wanted: number;
  private readonly fields: (Reader | undefined)[];
  private readonly orderKeys: (Reader | number)[];
  private readonly seenRows: Set<string> | undefined;

  private readonly aggs: Agg[] = [];
  private readonly aggArgs: (Reader | undefined)[];
  private readonly aggFilters: ((() => boolean) | undefined)[];
  private readonly groupFields: Reader[];
  private readonly having: (() => boolean) | undefined;
  private readonly buckets = new Map<string, AggBucket>();
  /** One field to group by: the bucket of a value, without making its key again. */
  private readonly byValue = new Map<JVal, AggBucket>();
  /** The group whose row is being made. */
  private current: AggBucket = { groupVals: [], aggs: [] };
  private numbersKept = 0;

  constructor(
    private readonly query: SqlQuery,
    rows: Rows,
  ) {
    super(rows);
    const { select, groupBy, orderBy } = query;
    if (query.where) rows.where(query.where);
    this.grouped = groupBy.length > 0 || query.hasAggregate;
    this.star = select.length === 1 && select[0].kind === 'star';
    this.wanted = query.limit === null ? Infinity : query.limit + query.offset;
    this.keep = Math.min(this.wanted, MAX_SQL_ROWS + query.offset);
    if (query.distinct) this.seenRows = new Set();

    const field = (e: Expr): Reader | undefined => (e.k === 'col' ? rows.field(e.path) : undefined);
    this.groupFields = groupBy.map((e) => compileExpr(e, field));
    // In the row of a group: what it is grouped by, and the aggregates.
    const groupKeys = groupBy.map(keyOfExpr);
    const aggKeys: string[] = [];
    const ofGroup = (e: Expr): Reader | undefined => {
      const key = keyOfExpr(e);
      const g = groupKeys.indexOf(key);
      if (g >= 0) return () => this.current.groupVals[g];
      if (e.k === 'agg') {
        let a = aggKeys.indexOf(key);
        if (a < 0) {
          a = aggKeys.push(key) - 1;
          this.aggs.push(e);
        }
        return () => this.aggValue(a);
      }
      return e.k === 'col' ? () => null : undefined;
    };
    const leaf = this.grouped ? ofGroup : field;
    this.fields = select.map((s) => (s.kind === 'expr' ? compileExpr(s.expr, leaf) : undefined));
    this.having = query.having ? compileTest(query.having, leaf) : undefined;
    this.orderKeys = orderBy.map((o) => (typeof o.by === 'number' ? o.by : compileExpr(o.by, leaf)));
    this.aggArgs = this.aggs.map((a) => (a.arg ? compileExpr(a.arg, field) : undefined));
    this.aggFilters = this.aggs.map((a) => (a.filter ? compileTest(a.filter, field) : undefined));
  }

  protected add(): boolean | void {
    this.totalMatched++;
    if (this.grouped) {
      this.addToGroup();
      return;
    }
    if (!this.orderKeys.length && this.rowsOut.length >= this.keep) {
      this.capped = this.keep !== this.wanted;
      return false;
    }
    this.addRow();
    // Only the first rows of the order are shown: the others can go as soon as there are enough.
    if (this.orderKeys.length && this.rowsOut.length >= this.keep * 2 + 10_000) this.cut();
  }

  private addRow(): void {
    const out = this.output();
    if (this.seenRows) {
      const key = compactJson(Object.values(out));
      if (this.seenRows.has(key)) return;
      this.seenRows.add(key);
    }
    this.rowsOut.push({ out, keys: this.orderKeys.map((k) => (typeof k === 'number' ? Object.values(out)[k - 1] : k()) ?? null) });
  }

  private output(): JObj {
    const rec = this.grouped || this.fields.every((f) => f) ? undefined : this.rows.record();
    if (this.star && !this.grouped) return isObj(rec as JVal) ? (rec as JObj) : { value: rec as JVal };
    const out: JObj = {};
    this.query.select.forEach((item, k) => {
      const read = this.fields[k];
      if (read) out[item.alias] = read() ?? null;
      else if (!this.grouped) {
        if (isObj(rec as JVal)) Object.assign(out, rec);
        else out.value = rec as JVal;
      }
    });
    return out;
  }

  private newBucket(groupVals: JVal[]): AggBucket {
    return {
      groupVals,
      aggs: this.aggs.map((a) => ({
        count: 0,
        sum: 0,
        min: Infinity,
        max: -Infinity,
        ...(a.distinct && a.fn === 'COUNT' ? { distinct: new DistinctCounter(EXACT_DISTINCT) } : {}),
        ...(a.distinct ? { seen: new Set<JVal>() } : {}),
        ...(a.fn === 'PERCENTILE' ? { numbers: [] } : {}),
      })),
    };
  }

  private bucket(): AggBucket {
    const read = this.groupFields;
    if (read.length === 1) {
      const v = read[0]() ?? null;
      const known = this.byValue.get(v);
      if (known) return known;
      const b = this.bucketOf([v]);
      if (!isContainer(v) && !(v instanceof RawNum)) this.byValue.set(v, b);
      return b;
    }
    return this.bucketOf(read.map((f) => f() ?? null));
  }

  private bucketOf(vals: JVal[]): AggBucket {
    const key = vals.map(keyOfVal).join('\x00');
    let b = this.buckets.get(key);
    if (!b) this.buckets.set(key, (b = this.newBucket(vals)));
    return b;
  }

  private addToGroup(): void {
    const b = this.bucket();
    for (let i = 0; i < this.aggs.length; i++) {
      const test = this.aggFilters[i];
      if (test && !test()) continue;
      const { fn } = this.aggs[i];
      const st = b.aggs[i];
      const read = this.aggArgs[i];
      if (fn === 'COUNT') {
        if (!read) {
          st.count++;
          continue;
        }
        const v = read();
        if (v === undefined || v === null) continue;
        if (!st.distinct || !st.seen) st.count++;
        else if (!st.seen.has(v)) {
          if (st.seen.size < 4096) st.seen.add(v);
          st.distinct.add(keyOfVal(v));
        }
        continue;
      }
      const v = read ? read() : undefined;
      const n = fn === 'SUM' || fn === 'AVG' ? asCount(v) : asNum(v);
      if (n === null) {
        if (typeof v !== 'string') continue;
        if (fn === 'MIN' && (st.minText === undefined || v < st.minText)) st.minText = v;
        if (fn === 'MAX' && (st.maxText === undefined || v > st.maxText)) st.maxText = v;
        continue;
      }
      if (st.seen) {
        if (st.seen.has(n)) continue;
        st.seen.add(n);
      }
      st.count++;
      st.sum += n;
      if (n < st.min) st.min = n;
      if (n > st.max) st.max = n;
      if (st.numbers instanceof QuantileSketch) st.numbers.add(n);
      else if (st.numbers) {
        st.numbers.push(n);
        if (++this.numbersKept > EXACT_NUMBERS) this.sketchNumbers();
      }
    }
  }

  /** Too many numbers to keep: percentiles are estimated from here on. */
  private sketchNumbers(): void {
    this.estimated = true;
    this.numbersKept = -Infinity;
    for (const b of this.buckets.values())
      for (const st of b.aggs) {
        if (!Array.isArray(st.numbers)) continue;
        const sketch = new QuantileSketch();
        for (const n of st.numbers) sketch.add(n);
        st.numbers = sketch;
      }
  }

  private aggValue(i: number): JVal {
    const { fn, q = 0 } = this.aggs[i];
    const st = this.current.aggs[i];
    if (fn === 'COUNT') {
      if (st.distinct && !st.distinct.isExact) this.estimated = true;
      return st.distinct ? st.distinct.estimate() : st.count;
    }
    if (fn === 'SUM') return st.count ? Number(st.sum.toFixed(6)) : 0;
    if (!st.count) return (fn === 'MIN' ? st.minText : fn === 'MAX' ? st.maxText : null) ?? null;
    if (fn === 'AVG') return Number((st.sum / st.count).toFixed(4));
    if (fn === 'PERCENTILE') return st.numbers instanceof QuantileSketch ? st.numbers.quantile(q) : percentileOf(Float64Array.from(st.numbers ?? []).sort(), q);
    return fn === 'MIN' ? st.min : st.max;
  }

  private columns(): string[] {
    if (!this.star) return this.query.select.map((s) => s.alias);
    return this.rowsOut.length ? Object.keys(this.rowsOut[0].out) : [];
  }

  private cut(): void {
    const { orderBy } = this.query;
    if (orderBy.length && this.rowsOut.length > 1) {
      this.rowsOut.sort((a, b) => {
        for (let k = 0; k < orderBy.length; k++) {
          const cmp = compareCells(a.keys[k], b.keys[k]);
          if (cmp !== 0) return cmp * orderBy[k].dir;
        }
        return 0;
      });
    }
    if (this.rowsOut.length > this.keep) {
      if (this.keep !== this.wanted) this.capped = true;
      this.rowsOut.length = this.keep;
    }
  }

  result(): SqlResult {
    if (this.grouped) {
      // SQL standard: aggregate over 0 rows with no GROUP BY returns 1 summary row.
      if (!this.buckets.size && !this.query.groupBy.length) this.buckets.set('', this.newBucket([]));
      this.rowsOut = [];
      for (const b of this.buckets.values()) {
        this.current = b;
        if (!this.having || this.having()) this.addRow();
      }
    }
    const columns = this.columns();
    this.cut();
    return { rows: this.rowsOut.slice(this.query.offset).map((r) => r.out), totalMatched: this.totalMatched, columns, capped: this.capped, estimated: this.estimated };
  }
}

export function executeSql(query: SqlQuery, records: Iterable<JVal>): SqlResult {
  return finish(new SqlJob(query, new ListRows(records))).result();
}
