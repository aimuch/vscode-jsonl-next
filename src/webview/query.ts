// Queries in the search box: JSONPath (RFC 9535) and a subset of jq.
// Both read parsed values. Results keep their place in the document when they have one,
// so the Formatted view can go to them.
import { splitJsonValues } from '../shared/jsonText';
import { breakDown, localZone, strftime, strptime, toSeconds } from './jqTime';
import { compareNumbers, isContainer, isObj, nativeStringify, parseJson, parseNumLiteral, RawNum, type JObj, type JVal } from './json';

/** A step of a path: a key, an index, or a part of an array ({"start":1,"end":null}, as jq writes it). */
export type PathKey = string | number | JObj;
/** The place of a value: a chain from the value up to the root (null). */
export type PathLink = { readonly up: PathLink; readonly k: PathKey } | null;

/** One result. `p` is undefined for a value that is computed (it has no place in the document). */
export interface Out {
  v: JVal;
  p: PathLink | undefined;
}

export interface Program {
  readonly kind: 'jq' | 'jsonpath';
  /** jq that reads `input` / `inputs`: it runs once (with null as input) over the whole file, as `jq -n`. */
  readonly usesInputs?: boolean;
  /** Runs with `inputs` as the stream that input / inputs read. */
  runWith?(root: JVal, inputs: Iterable<Out>): { outs: Out[]; capped: boolean };
  /** JSON Lines: true when the record matches. Errors count as "no match". */
  matches(record: JVal): boolean;
  /** One document: every result. Throws a QueryError for an error at run time. */
  run(root: JVal): { outs: Out[]; capped: boolean };
}

export class QueryError extends Error {}
class LimitError extends Error {}

/** Results (and steps) one query may make. More than this stops it: "too many results". */
const MAX_OUT = 200_000;
const MAX_INPUTS_OUT = 20_000_000;
const MAX_RECORD = 20_000;
const MAX_DEPTH = 300;

interface ExecState {
  budget: number;
  inputs: Iterator<Out> | null;
  depth: number;
}

let activeExec: ExecState = { budget: MAX_OUT, inputs: null, depth: 0 };

function withExec<T>(limit: number, inputs: Iterator<Out> | null, fn: () => T): T {
  const prev = activeExec;
  activeExec = { budget: limit, inputs, depth: 0 };
  try {
    return fn();
  } finally {
    activeExec = prev;
  }
}

function spend(n = 1): void {
  activeExec.budget -= n;
  if (activeExec.budget < 0) throw new LimitError();
}

function pathOf(p: PathLink): PathKey[] {
  const out: PathKey[] = [];
  for (let x = p; x; x = x.up) out.push(x.k);
  return out.reverse();
}

/** Where a result is in the document; undefined for a computed value and for a part of an array. */
export function placeOf(o: Out): (string | number)[] | undefined {
  if (o.p === undefined) return undefined;
  const path = pathOf(o.p);
  return path.some((k) => typeof k === 'object') ? undefined : (path as (string | number)[]);
}

const val = (v: JVal): Out => {
  spend();
  return { v, p: undefined };
};

const child = (o: Out, k: PathKey, v: JVal): Out => {
  spend();
  return { v, p: o.p === undefined ? undefined : { up: o.p, k } };
};

export const truthy = (v: JVal): boolean => v !== null && v !== false;

export function typeName(v: JVal): 'null' | 'boolean' | 'number' | 'string' | 'array' | 'object' {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'number' || v instanceof RawNum) return 'number';
  if (typeof v === 'string') return 'string';
  return Array.isArray(v) ? 'array' : 'object';
}

const num = (v: JVal): number => (typeof v === 'number' ? v : v instanceof RawNum ? Number(v.src) : Number.NaN);
const ORDER = { null: 0, boolean: 1, number: 2, string: 3, array: 4, object: 5 };

/** jq order: null < false < true < numbers < strings < arrays < objects. */
export function compareValues(a: JVal, b: JVal): number {
  const ta = typeName(a);
  const tb = typeName(b);
  if (ta !== tb) return ORDER[ta] - ORDER[tb];
  switch (ta) {
    case 'null':
      return 0;
    case 'boolean':
      return (a ? 1 : 0) - (b ? 1 : 0);
    case 'number':
      // nan is less than every number, itself included (so nan == nan is false).
      if (Number.isNaN(a)) return -1;
      return Number.isNaN(b) ? 1 : compareNumbers(a as number | RawNum, b as number | RawNum);
    case 'string':
      return (a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0;
    case 'array': {
      const x = a as JVal[];
      const y = b as JVal[];
      for (let i = 0; i < x.length && i < y.length; i++) {
        const c = compareValues(x[i], y[i]);
        if (c) return c;
      }
      return x.length - y.length;
    }
    default: {
      const x = a as JObj;
      const y = b as JObj;
      const ka = Object.keys(x).sort();
      const kb = Object.keys(y).sort();
      const c = compareValues(ka, kb);
      if (c) return c;
      for (const k of ka) {
        const d = compareValues(x[k], y[k]);
        if (d) return d;
      }
      return 0;
    }
  }
}

/** Compact JSON text. Numbers that JavaScript cannot hold keep their source text. */
export function compactJson(v: JVal, depth = 0): string {
  if (v instanceof RawNum) return v.src;
  if (v === null || typeof v !== 'object') return v === Infinity ? '1.7976931348623157e+308' : v === -Infinity ? '-1.7976931348623157e+308' : JSON.stringify(v);
  if (nativeStringify && depth === 0) {
    try {
      return JSON.stringify(v);
    } catch {
      // Nested too deeply for the engine: the loop below stops at a depth.
    }
  }
  if (depth > 200) return '…';
  if (Array.isArray(v)) return `[${v.map((x) => compactJson(x, depth + 1)).join(',')}]`;
  return `{${Object.keys(v)
    .map((k) => `${JSON.stringify(k)}:${compactJson(v[k], depth + 1)}`)
    .join(',')}}`;
}

/** The value and every value inside it, in document order. */
function descend(o: Out): Out[] {
  const out: Out[] = [];
  const stack: Out[] = [o];
  while (stack.length) {
    const x = stack.pop() as Out;
    out.push(x);
    spend();
    const v = x.v;
    if (!isContainer(v)) continue;
    const kids: Out[] = [];
    if (Array.isArray(v)) v.forEach((c, i) => kids.push(child(x, i, c)));
    else for (const k of Object.keys(v)) kids.push(child(x, k, v[k]));
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  return out;
}

function children(o: Out): Out[] {
  const v = o.v;
  if (Array.isArray(v)) return v.map((c, i) => child(o, i, c));
  if (isContainer(v)) return Object.keys(v).map((k) => child(o, k, (v as JObj)[k]));
  return [];
}

// ---------- JSONPath ----------

const NOTHING = Symbol('nothing');
type Maybe = JVal | typeof NOTHING;
type Sel = (node: Out, root: Out) => Out[];
type Seg = (nodes: Out[], root: Out) => Out[];
type Test = (node: Out, root: Out) => boolean;
interface Operand {
  value(node: Out, root: Out): Maybe;
  test(node: Out, root: Out): boolean;
  /** A query: its nodes (count() and value() need them). */
  nodes?: (node: Out, root: Out) => Out[];
}

function jpCompare(a: Maybe, op: string, b: Maybe): boolean {
  const eq = () => (a === NOTHING || b === NOTHING ? a === b : typeName(a) === typeName(b) && compareValues(a, b) === 0);
  const lt = (x: Maybe, y: Maybe) => {
    if (x === NOTHING || y === NOTHING) return false;
    const t = typeName(x);
    return t === typeName(y) && (t === 'number' || t === 'string') && compareValues(x, y) < 0;
  };
  switch (op) {
    case '==':
      return eq();
    case '!=':
      return !eq();
    case '<':
      return lt(a, b);
    case '<=':
      return lt(a, b) || eq();
    case '>':
      return lt(b, a);
    default:
      return lt(b, a) || eq();
  }
}

function slice(len: number, start: number | null, end: number | null, step: number): number[] {
  const out: number[] = [];
  if (step === 0) return out;
  const norm = (i: number) => (i >= 0 ? i : len + i);
  if (step > 0) {
    const lo = Math.min(Math.max(norm(start ?? 0), 0), len);
    const hi = Math.min(Math.max(norm(end ?? len), 0), len);
    for (let i = lo; i < hi; i += step) out.push(i);
  } else {
    const hi = Math.min(Math.max(norm(start ?? len - 1), -1), len - 1);
    const lo = Math.min(Math.max(end === null ? -1 : norm(end), -1), len - 1);
    for (let i = hi; lo < i; i += step) out.push(i);
  }
  return out;
}

class JsonPathParser {
  i = 0;
  constructor(private readonly s: string) {}

  fail(msg: string): never {
    throw new QueryError(`${msg} (column ${this.i + 1})`);
  }

  ws(): void {
    while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++;
  }

  eat(t: string): boolean {
    this.ws();
    if (!this.s.startsWith(t, this.i)) return false;
    this.i += t.length;
    return true;
  }

  get done(): boolean {
    this.ws();
    return this.i >= this.s.length;
  }

  segments(): Seg[] {
    const segs: Seg[] = [];
    for (;;) {
      const save = this.i;
      this.ws();
      if (this.s.startsWith('..', this.i)) {
        this.i += 2;
        const sels = this.s[this.i] === '[' ? (this.i++, this.selectors()) : [this.nameOrWild()];
        segs.push((nodes, root) => nodes.flatMap((n) => descend(n).flatMap((d) => sels.flatMap((s) => s(d, root)))));
      } else if (this.s[this.i] === '.') {
        this.i++;
        const sel = this.nameOrWild();
        segs.push((nodes, root) => nodes.flatMap((n) => sel(n, root)));
      } else if (this.s[this.i] === '[') {
        this.i++;
        const sels = this.selectors();
        segs.push((nodes, root) => nodes.flatMap((n) => sels.flatMap((s) => s(n, root))));
      } else {
        this.i = save;
        return segs;
      }
    }
  }

  private nameOrWild(): Sel {
    if (this.s[this.i] === '*') {
      this.i++;
      return (n) => children(n);
    }
    const m = /^[^\s.[\]()=!<>&|,'"*?@$]+/.exec(this.s.slice(this.i));
    if (!m) this.fail('a member name or * is expected');
    this.i += m[0].length;
    return nameSel(m[0]);
  }

  private selectors(): Sel[] {
    const out: Sel[] = [];
    do out.push(this.selector());
    while (this.eat(','));
    if (!this.eat(']')) this.fail("']' is expected");
    return out;
  }

  private selector(): Sel {
    this.ws();
    const c = this.s[this.i];
    if (c === "'" || c === '"') return nameSel(this.str());
    if (c === '*') {
      this.i++;
      return (n) => children(n);
    }
    if (c === '?') {
      this.i++;
      const test = this.or();
      return (n, root) => children(n).filter((x) => test(x, root));
    }
    const m = /^(-?\d+)?\s*(:)?\s*(-?\d+)?\s*(:)?\s*(-?\d+)?/.exec(this.s.slice(this.i));
    if (!m || !m[0].trim()) this.fail('a selector is expected');
    this.i += m[0].length;
    if (!m[2]) {
      if (m[1] === undefined || m[3] !== undefined) this.fail('an index is expected');
      const k = Number(m[1]);
      return (n) => {
        const v = n.v;
        if (!Array.isArray(v)) return [];
        const i = k < 0 ? v.length + k : k;
        return i >= 0 && i < v.length ? [child(n, i, v[i])] : [];
      };
    }
    const start = m[1] === undefined ? null : Number(m[1]);
    const end = m[3] === undefined ? null : Number(m[3]);
    const step = m[5] === undefined ? 1 : Number(m[5]);
    return (n) => (Array.isArray(n.v) ? slice(n.v.length, start, end, step).map((i) => child(n, i, (n.v as JVal[])[i])) : []);
  }

  private str(): string {
    const q = this.s[this.i++];
    let out = '';
    while (this.i < this.s.length && this.s[this.i] !== q) {
      let c = this.s[this.i++];
      if (c === '\\') {
        const e = this.s[this.i++];
        if (e === 'u') {
          c = String.fromCharCode(parseInt(this.s.slice(this.i, this.i + 4), 16));
          this.i += 4;
        } else c = ({ b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' } as Record<string, string>)[e] ?? e;
      }
      out += c;
    }
    if (this.s[this.i] !== q) this.fail('the string has no end');
    this.i++;
    return out;
  }

  or(): Test {
    let t = this.and();
    while (this.eat('||')) {
      const a = t;
      const b = this.and();
      t = (n, r) => a(n, r) || b(n, r);
    }
    return t;
  }

  private and(): Test {
    let t = this.unary();
    while (this.eat('&&')) {
      const a = t;
      const b = this.unary();
      t = (n, r) => a(n, r) && b(n, r);
    }
    return t;
  }

  private unary(): Test {
    if (this.eat('!')) {
      const t = this.unary();
      return (n, r) => !t(n, r);
    }
    if (this.eat('(')) {
      const t = this.or();
      if (!this.eat(')')) this.fail("')' is expected");
      return t;
    }
    const left = this.operand();
    this.ws();
    const op = ['==', '!=', '<=', '>=', '<', '>'].find((o) => this.s.startsWith(o, this.i));
    if (!op) return (n, r) => left.test(n, r);
    this.i += op.length;
    const right = this.operand();
    return (n, r) => jpCompare(left.value(n, r), op, right.value(n, r));
  }

  private operand(): Operand {
    this.ws();
    const rest = this.s.slice(this.i);
    const constant = (v: JVal): Operand => ({ value: () => v, test: () => truthy(v) });
    const n = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(rest);
    if (n) {
      this.i += n[0].length;
      return constant(parseNumLiteral(n[0]));
    }
    if (rest[0] === "'" || rest[0] === '"') return constant(this.str());
    const lit = /^(true|false|null)\b/.exec(rest);
    if (lit) {
      this.i += lit[0].length;
      return constant(lit[1] === 'true' ? true : lit[1] === 'false' ? false : null);
    }
    if (rest[0] === '@' || rest[0] === '$') {
      const fromRoot = rest[0] === '$';
      this.i++;
      const segs = this.segments();
      const nodes = (node: Out, root: Out) => segs.reduce((acc, s) => s(acc, root), [fromRoot ? root : node]);
      return {
        nodes,
        value: (node, root) => {
          const got = nodes(node, root);
          return got.length === 1 ? got[0].v : NOTHING;
        },
        test: (node, root) => nodes(node, root).length > 0,
      };
    }
    const f = /^([a-z][a-z0-9_]*)\s*\(/.exec(rest);
    if (f) {
      this.i += f[0].length;
      const args: Operand[] = [];
      if (!this.eat(')')) {
        do args.push(this.operand());
        while (this.eat(','));
        if (!this.eat(')')) this.fail("')' is expected");
      }
      return this.func(f[1], args);
    }
    this.fail('a value, @, $ or a function is expected');
  }

  private func(name: string, args: Operand[]): Operand {
    const arity = (n: number) => {
      if (args.length !== n) this.fail(`${name}() takes ${n} argument(s)`);
    };
    const regex = (whole: boolean): Operand => {
      arity(2);
      const cache = new Map<string, RegExp | null>();
      const run = (node: Out, root: Out) => {
        const s = args[0].value(node, root);
        const re = args[1].value(node, root);
        if (typeof s !== 'string' || typeof re !== 'string') return false;
        let r = cache.get(re);
        if (r === undefined) {
          try {
            r = new RegExp(whole ? `^(?:${re})$` : re, 'u');
          } catch {
            r = null;
          }
          cache.set(re, r);
        }
        return !!r && r.test(s);
      };
      return { value: (n, r) => run(n, r), test: run };
    };
    switch (name) {
      case 'length': {
        arity(1);
        const value = (n: Out, r: Out): Maybe => {
          const v = args[0].value(n, r);
          if (typeof v === 'string') return [...v].length;
          if (Array.isArray(v)) return v.length;
          if (v !== NOTHING && isContainer(v)) return Object.keys(v).length;
          return NOTHING;
        };
        return { value, test: (n, r) => value(n, r) !== NOTHING };
      }
      case 'count': {
        arity(1);
        const q = args[0].nodes;
        if (!q) this.fail('count() takes a query');
        return { value: (n, r) => q(n, r).length, test: () => true };
      }
      case 'value': {
        arity(1);
        return { value: (n, r) => args[0].value(n, r), test: (n, r) => args[0].value(n, r) !== NOTHING };
      }
      case 'match':
        return regex(true);
      case 'search':
        return regex(false);
    }
    this.fail(`unknown function ${name}()`);
  }
}

function nameSel(name: string): Sel {
  return (n) => {
    const v = n.v;
    return isContainer(v) && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, name) ? [child(n, name, (v as JObj)[name])] : [];
  };
}

export function compileJsonPath(src: string): Program {
  const p = new JsonPathParser(src);
  if (!p.eat('$')) p.fail('a JSONPath starts with $');
  const segs = p.segments();
  if (!p.done) p.fail('unexpected text');
  const run = (root: JVal) => {
    const r: Out = { v: root, p: null };
    return segs.reduce((acc, s) => s(acc, r), [r]);
  };
  // "$[?…]" on JSON Lines: the records are the root array, so the filter tests the record itself.
  const filterFirst = /^\$\s*\[\s*\?/.test(src);
  return {
    kind: 'jsonpath',
    matches(record) {
      try {
        return withExec(MAX_RECORD, null, () => run(record).length > 0 || (filterFirst && run([record]).length > 0));
      } catch {
        return false;
      }
    },
    run(root) {
      try {
        return { outs: withExec(MAX_OUT, null, () => run(root)), capped: false };
      } catch (e) {
        if (e instanceof LimitError) return { outs: [], capped: true };
        throw e;
      }
    },
  };
}

// ---------- jq ----------

/** A part of a string with `\(…)`: literal text, or the source of an expression. */
type StrPart = string | { src: string; pos: number };
type Tok = { t: 'num' | 'str' | 'istr' | 'fmt' | 'id' | 'field' | 'op' | 'var' | 'eof'; v: string | number | RawNum; pos: number; parts?: StrPart[]; line?: number };

/** Variables and functions a filter can see (lexical scope: a linked list from the innermost). */
interface Env {
  vars: VarScope;
  funcs: FuncScope;
}
type VarScope = { readonly name: string; readonly v: JVal; readonly up: VarScope } | null;
type FuncScope = { readonly key: string; fn: FuncDef; readonly up: FuncScope } | null;
/** A function from `def`, or a filter argument (a closure over the caller's scope). */
type FuncDef = { params: string[]; body: F; env: Env } | { closure: F; env: Env };
type Emit = (o: Out) => void;
type Stream = (inp: Out, env: Env, emit: Emit) => void;
/**
 * A compiled filter: all its outputs at once. `s` gives them one at a time instead, for the filters that
 * can make many (or endless) ones: limit, first, label … break and `inputs` stop as soon as they have enough.
 */
interface F {
  (inp: Out, env: Env): Out[];
  s?: Stream;
}

/** A filter from its streaming form. */
function gen(s: Stream): F {
  const f: F = (inp, env) => {
    const out: Out[] = [];
    s(inp, env, (o) => {
      out.push(o);
    });
    return out;
  };
  f.s = s;
  return f;
}

function run(f: F, inp: Out, env: Env, emit: Emit): void {
  if (f.s) f.s(inp, env, emit);
  else for (const o of f(inp, env)) emit(o);
}

/** `base`, then `step` for each of its outputs. */
function chain(base: F, step: (o: Out) => Out[]): F {
  const f: F = (inp, env) => base(inp, env).flatMap(step);
  if (base.s)
    f.s = (inp, env, emit) =>
      run(base, inp, env, (o) => {
        for (const x of step(o)) emit(x);
      });
  return f;
}

/** Thrown to leave a filter that has given enough. */
class Stop {}

/** The outputs of `f` until `take` returns false. */
function pull(f: F, inp: Out, env: Env, take: (o: Out) => boolean): void {
  const stop = new Stop();
  try {
    run(f, inp, env, (o) => {
      if (!take(o)) throw stop;
    });
  } catch (e) {
    if (e !== stop) throw e;
  }
}

/** The outputs of `f`; an error that `f` itself makes goes to `failed`, one from what comes after it does not. */
function guarded(f: F, inp: Out, env: Env, emit: Emit, failed: (e: QueryError) => void): void {
  let after: unknown;
  try {
    run(f, inp, env, (o) => {
      try {
        emit(o);
      } catch (e) {
        after = e;
        throw e;
      }
    });
  } catch (e) {
    if (e === after || !(e instanceof QueryError)) throw e;
    failed(e);
  }
}

/** Every combination of the outputs of `args`; the first one varies slowest (jq's `$name` parameters). */
function combos(args: F[], inp: Out, env: Env): JVal[][] {
  let out: JVal[][] = [[]];
  for (const a of args) {
    const vs = a(inp, env);
    out = out.flatMap((head) => vs.map((o) => [...head, o.v]));
  }
  return out;
}

const EMPTY_ENV: Env = { vars: { name: 'ENV', v: {}, up: null }, funcs: null };

const KEYWORDS = new Set(['and', 'or', 'if', 'then', 'elif', 'else', 'end', 'as', 'reduce', 'foreach', 'def', 'try', 'catch', 'label', 'break']);

/** What a parser and its sub-parsers share. */
interface ParseContext {
  /** Module files read for import / include, by "jq:path" or "json:path" (null: not found). */
  modules: Map<string, string | null>;
  /** Modules the query needs that are not read yet. */
  needs: Set<string>;
  usesInputs: boolean;
}

/** The query imports modules that are not read yet: the caller reads them and compiles again. */
export class NeedModules extends Error {
  constructor(readonly keys: string[]) {
    super('modules');
  }
}

const ASSIGN = ['=', '|=', '+=', '-=', '*=', '/=', '%=', '//='];

/** error(value): `try … catch` gets the value. */
class JqError extends QueryError {
  constructor(readonly value: JVal) {
    super(typeof value === 'string' ? value : compactJson(value));
  }
}

/** break $label. */
class BreakSignal {
  constructor(readonly label: JVal) {}
}

/** halt: the results so far are all there is. */
class HaltSignal {}

function lex(s: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const fail = (msg: string): never => {
    throw new QueryError(`${msg} (column ${i + 1})`);
  };
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '#') {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    const pos = i;
    if (c === '"') {
      // A string; `\(expr)` in it is an interpolation (its source is parsed later, in scope).
      const parts: StrPart[] = [];
      let lit = '"';
      let j = i + 1;
      const literal = () => {
        try {
          return JSON.parse(lit + '"') as string;
        } catch {
          return fail('the string is not valid');
        }
      };
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\' && s[j + 1] === '(') {
          parts.push(literal());
          lit = '"';
          const end = closeParen(s, j + 2);
          if (end < 0) fail('the interpolation \\( has no end');
          parts.push({ src: s.slice(j + 2, end), pos: j + 2 });
          j = end + 1;
        } else if (s[j] === '\\') {
          lit += s.slice(j, j + 2);
          j += 2;
        } else lit += s[j++];
      }
      if (j >= s.length) fail('the string has no end');
      parts.push(literal());
      if (parts.length === 1) out.push({ t: 'str', v: parts[0] as string, pos });
      else out.push({ t: 'istr', v: '', parts, pos });
      i = j + 1;
      continue;
    }
    const n = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(s.slice(i, i + 400));
    if (n) {
      out.push({ t: 'num', v: parseNumLiteral(n[0].replace(/^\./, '0.').replace(/\.(?!\d)/, '')), pos });
      i += n[0].length;
      continue;
    }
    if (c === '.') {
      if (s[i + 1] === '.') {
        out.push({ t: 'op', v: '..', pos });
        i += 2;
        continue;
      }
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i + 1));
      if (m) {
        out.push({ t: 'field', v: m[0], pos });
        i += 1 + m[0].length;
      } else {
        out.push({ t: 'op', v: '.', pos });
        i++;
      }
      continue;
    }
    // Names may be module-qualified: mod::name.
    const id = /^[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*/.exec(s.slice(i));
    if (id) {
      out.push({ t: 'id', v: id[0], pos });
      i += id[0].length;
      continue;
    }
    if (c === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*)/.exec(s.slice(i));
      if (!m) return fail('a variable name is expected');
      out.push({ t: 'var', v: m[1], pos, line: s.slice(0, pos).split('\n').length });
      i += m[0].length;
      continue;
    }
    if (c === '@') {
      const m = /^@([A-Za-z0-9_]+)/.exec(s.slice(i));
      if (!m) return fail('a format name is expected after @');
      out.push({ t: 'fmt', v: m[1], pos });
      i += m[0].length;
      continue;
    }
    const three = s.slice(i, i + 3);
    if (three === '//=' || three === '?//') {
      out.push({ t: 'op', v: three, pos });
      i += 3;
      continue;
    }
    const two = s.slice(i, i + 2);
    if (['//', '==', '!=', '<=', '>=', '|=', '+=', '-=', '*=', '/=', '%='].includes(two)) {
      out.push({ t: 'op', v: two, pos });
      i += 2;
      continue;
    }
    if ('|,()[]{}:;?<>+-*/%='.includes(c)) {
      out.push({ t: 'op', v: c, pos });
      i++;
      continue;
    }
    fail(`unexpected character ${c}`);
  }
  out.push({ t: 'eof', v: '', pos: s.length });
  return out;
}

/** The index of the ')' that closes a '(' opened just before `from` (strings in between are skipped), or -1. */
function closeParen(s: string, from: number): number {
  let depth = 1;
  for (let k = from; k < s.length; k++) {
    const c = s[k];
    if (c === '"') {
      const e = skipString(s, k);
      if (e < 0) return -1;
      k = e - 1;
    } else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return k;
  }
  return -1;
}

/** The index after the string that starts at `from` (it may hold interpolations), or -1. */
function skipString(s: string, from: number): number {
  for (let k = from + 1; k < s.length; k++) {
    if (s[k] === '\\') {
      if (s[k + 1] === '(') {
        const e = closeParen(s, k + 2);
        if (e < 0) return -1;
        k = e;
      } else k++;
    } else if (s[k] === '"') return k + 1;
  }
  return -1;
}

// ---------- formats: @text, @json, @csv, @tsv, @html, @uri, @sh, @base64, @base64d, @base32, @base32d ----------

const FORMATS = new Set(['text', 'json', 'csv', 'tsv', 'html', 'uri', 'urid', 'sh', 'base64', 'base64d', 'base32', 'base32d']);
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function bytesToBinary(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return out;
}

export function formatValue(name: string, v: JVal): string {
  const text = typeof v === 'string' ? v : compactJson(v);
  const scalar = (x: JVal, what: string): string => {
    if (x === null) return '';
    if (typeof x === 'string') return x;
    if (isContainer(x)) return jqFail(`${typeName(x)} is not valid in a ${what} row`);
    return compactJson(x);
  };
  switch (name) {
    case 'text':
      return text;
    case 'json':
      return compactJson(v);
    case 'html':
      return text.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&#39;', '"': '&quot;' })[c] as string);
    case 'uri':
      return Array.from(new TextEncoder().encode(text))
        .map((b) => (/[A-Za-z0-9\-_.~]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`))
        .join('');
    case 'urid':
      try {
        return decodeURIComponent(text);
      } catch {
        return jqFail(`${compactJson(v)} is not a valid uri encoding`);
      }
    case 'csv':
      if (!Array.isArray(v)) return jqFail(`${typeName(v)} cannot be csv-formatted, only an array can be`);
      return v.map((x) => (typeof x === 'string' ? `"${x.replace(/"/g, '""')}"` : scalar(x, 'csv'))).join(',');
    case 'tsv':
      if (!Array.isArray(v)) return jqFail(`${typeName(v)} cannot be tsv-formatted, only an array can be`);
      return v.map((x) => scalar(x, 'tsv').replace(/[\\\t\n\r]/g, (c) => ({ '\\': '\\\\', '\t': '\\t', '\n': '\\n', '\r': '\\r' })[c] as string)).join('\t');
    case 'sh': {
      const one = (x: JVal) => (typeof x === 'string' ? `'${x.replace(/'/g, "'\\''")}'` : isContainer(x) ? jqFail(`${typeName(x)} cannot be escaped for shell`) : compactJson(x));
      return Array.isArray(v) ? v.map(one).join(' ') : one(v);
    }
    case 'base64':
      return btoa(bytesToBinary(new TextEncoder().encode(text)));
    case 'base64d': {
      let bin: string;
      try {
        bin = atob(text.replace(/=+$/, ''));
      } catch {
        return jqFail(`${compactJson(v)} is not valid base64 data`);
      }
      return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    }
    case 'base32': {
      const bytes = new TextEncoder().encode(text);
      let out = '';
      let bits = 0;
      let acc = 0;
      for (const b of bytes) {
        acc = (acc << 8) | b;
        bits += 8;
        while (bits >= 5) {
          out += B32[(acc >>> (bits - 5)) & 31];
          bits -= 5;
        }
      }
      if (bits) out += B32[(acc << (5 - bits)) & 31];
      return out + '='.repeat((8 - (out.length % 8)) % 8);
    }
    case 'base32d': {
      const bytes: number[] = [];
      let bits = 0;
      let acc = 0;
      for (const c of text.replace(/=+$/, '')) {
        const k = B32.indexOf(c.toUpperCase());
        if (k < 0) return jqFail(`${compactJson(v)} is not valid base32 data`);
        acc = ((acc << 5) | k) & 0xffff;
        bits += 5;
        if (bits >= 8) {
          bytes.push((acc >>> (bits - 8)) & 255);
          bits -= 8;
        }
      }
      return new TextDecoder().decode(Uint8Array.from(bytes));
    }
  }
  return jqFail(`${name} is not a valid format`);
}

const jqFail = (msg: string): never => {
  throw new QueryError(msg);
};

function field(name: string): (o: Out) => Out[] {
  return (o) => {
    const v = o.v;
    if (v === null) return [child(o, name, null)];
    if (isContainer(v) && !Array.isArray(v)) return [child(o, name, Object.prototype.hasOwnProperty.call(v, name) ? (v as JObj)[name] : null)];
    return jqFail(`cannot index ${typeName(v)} with "${name}"`);
  };
}

/** The bounds of a part of a list with `len` items. */
function sliceRange(len: number, start: JVal, end: JVal): [number, number] {
  const at = (x: JVal, none: number, round: (n: number) => number) => {
    if (x === null) return none;
    if (typeName(x) !== 'number') return jqFail('the start and end of a slice must be numbers');
    const n = num(x);
    return Math.max(0, Math.min(len, round(n < 0 ? len + n : n)));
  };
  const s = at(start, 0, Math.floor);
  return [s, Math.max(s, at(end, len, Math.ceil))];
}

function sliceOf(v: JVal, start: JVal, end: JVal): JVal {
  if (v === null) return null;
  if (typeof v === 'string') {
    const cps = Array.from(v);
    return cps.slice(...sliceRange(cps.length, start, end)).join('');
  }
  if (!Array.isArray(v)) return jqFail(`cannot slice ${typeName(v)}`);
  return v.slice(...sliceRange(v.length, start, end));
}

function indexBy(o: Out, k: JVal): Out[] {
  const v = o.v;
  if (Array.isArray(k) && Array.isArray(v)) return [val(findIndices(v, k))];
  if (isObj(k)) return [child(o, k, sliceOf(v, k.start ?? null, k.end ?? null))];
  if (typeof k === 'string') return field(k)(o);
  if (typeof k === 'number' || k instanceof RawNum) {
    const n = Math.floor(num(k));
    if (v === null) return [child(o, n, null)];
    if (!Array.isArray(v)) return jqFail(`cannot index ${typeName(v)} with a number`);
    const i = n < 0 ? v.length + n : n;
    return [i >= 0 && i < v.length ? child(o, i, v[i]) : child(o, i, null)];
  }
  return jqFail(`cannot index ${typeName(v)} with ${typeName(k)}`);
}

function iterate(o: Out): Out[] {
  if (!isContainer(o.v)) return jqFail(`cannot iterate over ${typeName(o.v)}`);
  return children(o);
}

function length(v: JVal): number {
  if (v === null) return 0;
  if (typeof v === 'boolean') return jqFail('boolean has no length');
  if (typeof v === 'number' || v instanceof RawNum) return Math.abs(num(v));
  if (typeof v === 'string') return [...v].length;
  return Array.isArray(v) ? v.length : Object.keys(v).length;
}

function contains(a: JVal, b: JVal): boolean {
  const t = typeName(a);
  if (t !== typeName(b)) return jqFail(`${t} and ${typeName(b)} cannot have their containment checked`);
  if (t === 'string') return (a as string).includes(b as string);
  if (t === 'array') return (b as JVal[]).every((y) => (a as JVal[]).some((x) => typeName(x) === typeName(y) && contains(x, y)));
  if (t === 'object') {
    const x = a as JObj;
    const y = b as JObj;
    return Object.keys(y).every((k) => Object.prototype.hasOwnProperty.call(x, k) && typeName(x[k]) === typeName(y[k]) && contains(x[k], y[k]));
  }
  return compareValues(a, b) === 0;
}

function arith(op: string, a: JVal, b: JVal): JVal {
  const ta = typeName(a);
  const tb = typeName(b);
  if (op === '+') {
    if (ta === 'null') return b;
    if (tb === 'null') return a;
    if (ta === 'number' && tb === 'number') return num(a) + num(b);
    if (ta === 'string' && tb === 'string') return (a as string) + (b as string);
    if (ta === 'array' && tb === 'array') return [...(a as JVal[]), ...(b as JVal[])];
    if (ta === 'object' && tb === 'object') return { ...(a as JObj), ...(b as JObj) };
  } else if (op === '-') {
    if (ta === 'number' && tb === 'number') return num(a) - num(b);
    if (ta === 'array' && tb === 'array') return (a as JVal[]).filter((x) => !(b as JVal[]).some((y) => compareValues(x, y) === 0));
  } else if (op === '*') {
    if (ta === 'number' && tb === 'number') return num(a) * num(b);
    const [s, n] = ta === 'string' && tb === 'number' ? [a as string, num(b)] : tb === 'string' && ta === 'number' ? [b as string, num(a)] : [null, 0];
    if (s !== null) {
      if (Number.isNaN(n) || n < 0) return null;
      const k = Math.floor(n);
      if (k === 0 || !s.length) return '';
      if (!Number.isFinite(k) || s.length * k > 1_000_000) return jqFail('repeated string is too long');
      return s.repeat(k);
    }
    if (ta === 'object' && tb === 'object') return mergeObjects(a as JObj, b as JObj);
  } else if (op === '/') {
    if (ta === 'number' && tb === 'number') return num(b) === 0 ? jqFail('division by zero') : num(a) / num(b);
    if (ta === 'string' && tb === 'string') return (a as string).split(b as string);
  } else if (op === '%') {
    if (ta === 'number' && tb === 'number') {
      const d = Math.trunc(num(b));
      return d === 0 ? jqFail('modulo by zero') : Math.trunc(num(a)) % d;
    }
  }
  return jqFail(`${ta} and ${tb} cannot be used with ${op}`);
}

function cmpOp(op: string, a: JVal, b: JVal): boolean {
  const c = compareValues(a, b);
  return op === '==' ? c === 0 : op === '!=' ? c !== 0 : op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c >= 0;
}

/** Every pair of a and b outputs; a varies fastest (as in jq). */
function product(a: F, b: F, inp: Out, env: Env, fn: (x: JVal, y: JVal) => JVal): Out[] {
  const L = a(inp, env);
  const R = b(inp, env);
  const out: Out[] = [];
  for (const r of R) for (const l of L) out.push(val(fn(l.v, r.v)));
  return out;
}

function stringArg(v: JVal, name: string): string {
  return typeof v === 'string' ? v : jqFail(`${name} needs a string`);
}

// ---------- paths for assignment ----------

const setKey = (o: JObj, k: string, v: JVal) => {
  if (k === '__proto__') Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  else o[k] = v;
};

function mergeObjects(a: JObj, b: JObj, depth = 0): JObj {
  if (depth > 200) return jqFail('objects are nested too deeply');
  const out: JObj = {};
  for (const k of Object.keys(a)) setKey(out, k, a[k]);
  for (const k of Object.keys(b)) {
    const av = Object.prototype.hasOwnProperty.call(out, k) ? out[k] : undefined;
    const bv = b[k];
    if (av !== undefined && isContainer(av) && !Array.isArray(av) && isContainer(bv) && !Array.isArray(bv)) {
      setKey(out, k, mergeObjects(av as JObj, bv as JObj, depth + 1));
    } else {
      setKey(out, k, bv);
    }
  }
  return out;
}

function getPath(v: JVal, path: PathKey[]): JVal {
  for (const k of path) {
    if (v === null) return null;
    if (typeof k === 'number') {
      if (!Array.isArray(v)) return jqFail(`cannot index ${typeName(v)} with a number`);
      const at = Math.floor(k);
      v = v[at < 0 ? v.length + at : at] ?? null;
    } else if (typeof k === 'object') {
      v = sliceOf(v, k.start ?? null, k.end ?? null);
    } else {
      if (!isContainer(v) || Array.isArray(v)) return jqFail(`cannot index ${typeName(v)} with "${k}"`);
      v = Object.prototype.hasOwnProperty.call(v, k) ? (v as JObj)[k] : null;
    }
  }
  return v;
}

/** A copy of `v` with `x` at `path` (containers on the way are copied; null becomes one). */
function setPath(v: JVal, path: PathKey[], x: JVal, i = 0): JVal {
  if (i === path.length) return x;
  const k = path[i];
  if (typeof k === 'object') {
    if (v !== null && !Array.isArray(v)) return jqFail(`cannot update a slice of ${typeName(v)}`);
    const list = (v ?? []) as JVal[];
    const [s, e] = sliceRange(list.length, k.start ?? null, k.end ?? null);
    const part = setPath(v === null ? null : list.slice(s, e), path, x, i + 1);
    if (!Array.isArray(part)) return jqFail('a slice of an array can only be assigned another array');
    return [...list.slice(0, s), ...part, ...list.slice(e)];
  }
  if (typeof k === 'number') {
    if (v !== null && !Array.isArray(v)) return jqFail(`cannot index ${typeName(v)} with a number`);
    const arr = v === null ? [] : (v as JVal[]).slice();
    const at = k < 0 ? arr.length + Math.floor(k) : Math.floor(k);
    if (at < 0) return jqFail('out of bounds negative array index');
    while (arr.length < at) arr.push(null);
    arr[at] = setPath(at < arr.length ? arr[at] : null, path, x, i + 1);
    return arr;
  }
  if (v !== null && (!isContainer(v) || Array.isArray(v))) return jqFail(`cannot index ${typeName(v)} with "${k}"`);
  const obj: JObj = {};
  if (v !== null) for (const key of Object.keys(v)) setKey(obj, key, (v as JObj)[key]);
  setKey(obj, k, setPath(Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : null, path, x, i + 1));
  return obj;
}

/** A copy of `v` without the values at `paths` (grouped by parent, deepest first, deduplicated). */
function delPaths(v: JVal, paths: PathKey[][]): JVal {
  if (!paths.length) return v;
  const groups = new Map<string, { parentPath: PathKey[]; keys: PathKey[] }>();
  for (const p of paths) {
    if (!p.length) return null;
    const parentPath = p.slice(0, -1);
    const id = JSON.stringify(parentPath);
    let g = groups.get(id);
    if (!g) {
      g = { parentPath, keys: [] };
      groups.set(id, g);
    }
    g.keys.push(p[p.length - 1]);
  }
  const ordered = [...groups.values()].sort((a, b) => b.parentPath.length - a.parentPath.length || compareValues(b.parentPath, a.parentPath));
  for (const g of ordered) {
    const parent = getPath(v, g.parentPath);
    if (parent === null) continue;
    let next: JVal;
    if (Array.isArray(parent)) {
      const drop = new Set<number>();
      for (const k of g.keys) {
        if (typeof k === 'object') {
          const [s, e] = sliceRange(parent.length, k.start ?? null, k.end ?? null);
          for (let at = s; at < e; at++) drop.add(at);
          continue;
        }
        if (typeof k !== 'number') return jqFail('cannot delete a string key from an array');
        const at = k < 0 ? parent.length + k : k;
        if (at >= 0 && at < parent.length) drop.add(at);
      }
      next = parent.filter((_, i) => !drop.has(i));
    } else if (isContainer(parent)) {
      const drop = new Set<string>();
      for (const k of g.keys) {
        if (typeof k !== 'string') return jqFail('cannot delete a number index from an object');
        drop.add(k);
      }
      const o: JObj = {};
      for (const key of Object.keys(parent)) if (!drop.has(key)) setKey(o, key, (parent as JObj)[key]);
      next = o;
    } else return jqFail(`cannot delete from ${typeName(parent)}`);
    v = setPath(v, g.parentPath, next);
  }
  return v;
}

/** The paths a filter points at, relative to its input. A computed value has none: an error. */
function pathsOf(f: F, inp: Out, env: Env): PathKey[][] {
  return f({ v: inp.v, p: null }, env).map((o) => (o.p === undefined ? jqFail('invalid path expression') : pathOf(o.p)));
}

/** A path that a query gives as a value: ["a", 0, {"start":1,"end":null}]. */
function pathArg(v: JVal): PathKey[] {
  if (!Array.isArray(v)) return jqFail('a path must be an array');
  return v.map((k) => (typeof k === 'string' ? k : typeName(k) === 'number' ? num(k) : isObj(k) ? k : jqFail(`${typeName(k)} cannot be in a path`)));
}

function lookupVar(env: Env, name: string): JVal {
  for (let s = env.vars; s; s = s.up) if (s.name === name) return s.v;
  return jqFail(`$${name} is not defined`);
}

function lookupFunc(env: Env, key: string): FuncDef {
  for (let s = env.funcs; s; s = s.up) if (s.key === key) return s.fn;
  return jqFail(`${key} is not defined`);
}

function callUser(def: FuncDef, args: F[], inp: Out, caller: Env, emit: Emit): void {
  spend();
  if (activeExec.depth >= MAX_DEPTH) throw new LimitError();
  activeExec.depth++;
  try {
    if ('closure' in def) {
      run(def.closure, inp, def.env, emit);
      return;
    }
    // Each argument: a filter (a closure over the caller's scope), or $name: one call per value.
    let envs: Env[] = [def.env];
    def.params.forEach((p, i) => {
      const a = args[i];
      if (p.startsWith('$')) {
        const name = p.slice(1);
        const values = a(inp, caller);
        envs = envs.flatMap((e) =>
          values.map((o) => ({
            vars: { name, v: o.v, up: e.vars },
            funcs: { key: `${name}/0`, fn: { closure: () => [val(o.v)], env: e }, up: e.funcs },
          })),
        );
      } else envs = envs.map((e) => ({ vars: e.vars, funcs: { key: `${p}/0`, fn: { closure: a, env: caller }, up: e.funcs } }));
    });
    for (const e of envs) run(def.body, inp, e, emit);
  } finally {
    activeExec.depth--;
  }
}

type Pattern = (v: JVal, vars: VarScope) => VarScope;

class JqParser {
  i = 0;
  /** Names the query defines, innermost last: functions ("name/arity") and variables. */
  funcs: string[] = [];
  vars: string[] = ['ENV'];
  /** Modules (import / include) and whether the query reads input / inputs. Shared with sub-parsers. */
  ctx: ParseContext = { modules: new Map(), needs: new Set(), usesInputs: false };

  constructor(private readonly toks: Tok[]) {}

  peek(o = 0): Tok {
    return this.toks[Math.min(this.i + o, this.toks.length - 1)];
  }

  is(t: Tok['t'], v?: string): boolean {
    const k = this.peek();
    return k.t === t && (v === undefined || k.v === v);
  }

  op(v: string): boolean {
    return this.is('op', v);
  }

  fail(msg: string): never {
    throw new QueryError(`${msg} (column ${this.peek().pos + 1})`);
  }

  expect(v: string): void {
    if (!this.op(v)) this.fail(`'${v}' is expected`);
    this.i++;
  }

  private keyword(v: string): void {
    if (!this.is('id', v)) this.fail(`'${v}' is expected`);
    this.i++;
  }

  /** Runs `parse` with more names in scope. */
  private scoped<T>(vars: string[], funcs: string[], parse: () => T): T {
    const nv = this.vars.length;
    const nf = this.funcs.length;
    this.vars.push(...vars);
    this.funcs.push(...funcs);
    try {
      return parse();
    } finally {
      this.vars.length = nv;
      this.funcs.length = nf;
    }
  }

  pipe(): F {
    if (this.is('id', 'def')) return this.def();
    if (this.is('id', 'label')) {
      this.i++;
      if (!this.is('var')) this.fail('a label name ($name) is expected');
      const name = `*label*${this.peek().v}`;
      this.i++;
      this.expect('|');
      const body = this.scoped([name], [], () => this.pipe());
      return gen((inp, env, emit) => {
        const id = [name]; // its identity is the label
        try {
          run(body, inp, { vars: { name, v: id, up: env.vars }, funcs: env.funcs }, emit);
        } catch (e) {
          if (!(e instanceof BreakSignal) || e.label !== id) throw e;
        }
      });
    }
    const l = this.comma();
    if (!this.op('|')) return l;
    this.i++;
    const r = this.pipe();
    return gen((inp, env, emit) => run(l, inp, env, (x) => run(r, x, env, emit)));
  }

  /** def name: body;  def name(f; $x): body;  — then the rest of the pipe sees it. */
  private def(): F {
    const { key, params, body } = this.defItem();
    const rest = this.scoped([], [key], () => this.pipe());
    return gen((inp, env, emit) => {
      const scope: { key: string; fn: FuncDef; up: FuncScope } = { key, fn: { closure: () => [], env }, up: env.funcs };
      const inner: Env = { vars: env.vars, funcs: scope };
      scope.fn = { params, body, env: inner };
      run(rest, inp, inner, emit);
    });
  }

  /** The definitions of a module: `def …;` to the end. Each one sees the ones before it and itself. */
  defList(): { keys: string[]; install: (env: Env) => Env } {
    const items: { key: string; params: string[]; body: F }[] = [];
    while (this.is('id', 'def')) {
      const d = this.defItem();
      items.push(d);
      this.funcs.push(d.key);
    }
    if (!this.is('eof')) this.fail('a module holds only definitions (def …;)');
    return {
      keys: items.map((d) => d.key),
      install: (env) =>
        items.reduce((e, d) => {
          const scope: { key: string; fn: FuncDef; up: FuncScope } = { key: d.key, fn: { closure: () => [], env: e }, up: e.funcs };
          const inner: Env = { vars: e.vars, funcs: scope };
          scope.fn = { params: d.params, body: d.body, env: inner };
          return inner;
        }, env),
    };
  }

  /**
   * import "path" as name;  import "path" as $data;  include "path";  (and module {…};)
   * Module files come from the context; missing ones are noted in ctx.needs.
   */
  directives(): ((env: Env) => Env)[] {
    const installs: ((env: Env) => Env)[] = [];
    for (;;) {
      if (this.is('id', 'module')) {
        this.i++;
        this.object();
        this.expect(';');
        continue;
      }
      const kind = this.is('id', 'import') ? 'import' : this.is('id', 'include') ? 'include' : null;
      if (!kind) return installs;
      this.i++;
      if (!this.is('str')) this.fail('a module path ("…") is expected');
      const path = this.peek().v as string;
      this.i++;
      let alias: string | null = null;
      let data = false;
      if (kind === 'import') {
        this.keyword('as');
        if (this.is('var')) data = true;
        else if (!this.is('id')) this.fail('a module name is expected');
        alias = this.peek().v as string;
        this.i++;
      }
      if (this.op('{')) this.object();
      this.expect(';');
      const key = `${data ? 'json' : 'jq'}:${path}`;
      if (!this.ctx.modules.has(key)) {
        this.ctx.needs.add(key);
        continue;
      }
      const text = this.ctx.modules.get(key);
      if (text === null || text === undefined) this.fail(`module not found: ${path}`);
      if (data) {
        // Data: every JSON value in the file, as an array (as jq does).
        let value: JVal;
        try {
          value = splitJsonValues(text).map((sp) => parseJson(text.slice(sp.start, sp.end)));
        } catch (e) {
          this.fail(`${path} is not valid JSON: ${(e as Error).message}`);
        }
        const name = alias as string;
        this.vars.push(name, `${name}::${name}`);
        installs.push((env) => ({ vars: { name: `${name}::${name}`, v: value, up: { name, v: value, up: env.vars } }, funcs: env.funcs }));
        continue;
      }
      const sub = new JqParser(lex(text));
      sub.ctx = this.ctx;
      let defs: { keys: string[]; install: (env: Env) => Env };
      let subInstalls: ((env: Env) => Env)[];
      try {
        subInstalls = sub.directives();
        if (this.ctx.needs.size) continue;
        defs = sub.defList();
      } catch (e) {
        if (e instanceof QueryError) this.fail(`in module ${path}: ${e.message}`);
        throw e;
      }
      const load = (env: Env) => defs.install(subInstalls.reduce((e, f) => f(e), env));
      if (kind === 'include') {
        this.funcs.push(...defs.keys);
        installs.push(load);
      } else {
        const prefix = alias as string;
        this.funcs.push(...defs.keys.map((k) => `${prefix}::${k}`));
        installs.push((env) => {
          const inner = load(env);
          let funcs = env.funcs;
          for (const k of defs.keys) funcs = { key: `${prefix}::${k}`, fn: lookupFunc(inner, k), up: funcs };
          return { vars: env.vars, funcs };
        });
      }
    }
  }

  defItem(): { key: string; params: string[]; body: F } {
    this.i++;
    if (!this.is('id')) this.fail('a function name is expected');
    const name = this.peek().v as string;
    this.i++;
    const params: string[] = [];
    if (this.op('(')) {
      this.i++;
      for (;;) {
        if (this.is('id')) params.push(this.peek().v as string);
        else if (this.is('var')) params.push(`$${this.peek().v}`);
        else this.fail('a parameter name is expected');
        this.i++;
        if (!this.op(';')) break;
        this.i++;
      }
      this.expect(')');
    }
    this.expect(':');
    const key = `${name}/${params.length}`;
    const paramFuncs = params.map((p) => `${p.replace(/^\$/, '')}/0`);
    const paramVars = params.filter((p) => p.startsWith('$')).map((p) => p.slice(1));
    const body = this.scoped(paramVars, [key, ...paramFuncs], () => this.pipe());
    this.expect(';');
    return { key, params, body };
  }

  private comma(): F {
    let f = this.alt();
    while (this.op(',')) {
      this.i++;
      const a = f;
      const b = this.alt();
      f = gen((inp, env, emit) => {
        run(a, inp, env, emit);
        run(b, inp, env, emit);
      });
    }
    return f;
  }

  alt(): F {
    let f = this.assign();
    while (this.op('//')) {
      this.i++;
      const a = f;
      const b = this.assign();
      f = gen((inp, env, emit) => {
        let any = false;
        const some: Emit = (o) => {
          if (!truthy(o.v)) return;
          any = true;
          emit(o);
        };
        guarded(a, inp, env, some, (e) => {
          if (any) throw e;
        });
        if (!any) run(b, inp, env, emit);
      });
    }
    return f;
  }

  /** lhs = rhs, lhs |= f, lhs += rhs, …  (not associative). */
  private assign(): F {
    const lhs = this.or();
    const op = ASSIGN.find((o) => this.op(o));
    if (!op) return lhs;
    this.i++;
    const rhs = this.or();
    if (op === '|=') {
      return (inp, env) => {
        let v = inp.v;
        const drop: PathKey[][] = [];
        for (const p of pathsOf(lhs, inp, env)) {
          const outs = rhs(val(getPath(v, p)), env);
          if (outs.length) v = setPath(v, p, outs[0].v);
          else drop.push(p);
        }
        if (drop.length) v = delPaths(v, drop);
        return [val(v)];
      };
    }
    return (inp, env) =>
      rhs(inp, env).map((r) => {
        let v = inp.v;
        for (const p of pathsOf(lhs, inp, env)) {
          const cur = getPath(v, p);
          const next = op === '=' ? r.v : op === '//=' ? (truthy(cur) ? cur : r.v) : arith(op.slice(0, -1), cur, r.v);
          v = setPath(v, p, next);
        }
        return val(v);
      });
  }

  private or(): F {
    let f = this.and();
    while (this.is('id', 'or')) {
      this.i++;
      const a = f;
      const b = this.and();
      f = (inp, env) => a(inp, env).flatMap((x) => (truthy(x.v) ? [val(true)] : b(inp, env).map((y) => val(truthy(y.v)))));
    }
    return f;
  }

  private and(): F {
    let f = this.cmp();
    while (this.is('id', 'and')) {
      this.i++;
      const a = f;
      const b = this.cmp();
      f = (inp, env) => a(inp, env).flatMap((x) => (!truthy(x.v) ? [val(false)] : b(inp, env).map((y) => val(truthy(y.v)))));
    }
    return f;
  }

  private cmp(): F {
    const l = this.add();
    const op = ['==', '!=', '<=', '>=', '<', '>'].find((o) => this.op(o));
    if (!op) return l;
    this.i++;
    const r = this.add();
    return (inp, env) => product(l, r, inp, env, (a, b) => cmpOp(op, a, b));
  }

  private add(): F {
    let f = this.mul();
    while (this.op('+') || this.op('-')) {
      const op = this.peek().v as string;
      this.i++;
      const a = f;
      const b = this.mul();
      f = (inp, env) => product(a, b, inp, env, (x, y) => arith(op, x, y));
    }
    return f;
  }

  private mul(): F {
    let f = this.unary();
    while (this.op('*') || this.op('/') || this.op('%')) {
      const op = this.peek().v as string;
      this.i++;
      const a = f;
      const b = this.unary();
      f = (inp, env) => product(a, b, inp, env, (x, y) => arith(op, x, y));
    }
    return f;
  }

  private unary(): F {
    if (!this.op('-')) return this.postfix();
    this.i++;
    const f = this.postfix();
    return (inp, env) =>
      f(inp, env).map((o) => {
        if (o.v instanceof RawNum) return val(parseNumLiteral(o.v.src.startsWith('-') ? o.v.src.slice(1) : '-' + o.v.src));
        return typeName(o.v) === 'number' ? val(-num(o.v)) : jqFail(`${typeName(o.v)} cannot be negated`);
      });
  }

  /** A term with its suffixes. `allowAs`: `Term as $x | body` binds here (not after reduce/foreach sources). */
  private postfix(allowAs = true): F {
    let f = this.term();
    for (;;) {
      if (this.is('field')) {
        const g = field(this.peek().v as string);
        this.i++;
        const base = f;
        f = chain(base, g);
      } else if (this.op('.') && this.peek(1).t === 'str') {
        this.i++;
        const g = field(this.peek().v as string);
        this.i++;
        const base = f;
        f = chain(base, g);
      } else if (this.op('[')) {
        f = this.bracket(f);
      } else if (this.op('?')) {
        this.i++;
        const g = f;
        f = gen((inp, env, emit) => guarded(g, inp, env, emit, () => undefined));
      } else if (allowAs && this.is('id', 'as')) {
        this.i++;
        const names: string[] = [];
        const patterns = this.patterns(names);
        this.expect('|');
        const body = this.scoped(names, [], () => this.pipe());
        const source = f;
        if (patterns.length === 1)
          return gen((inp, env, emit) => run(source, inp, env, (o) => run(body, inp, { vars: patterns[0](o.v, env.vars), funcs: env.funcs }, emit)));
        // `?//`: every variable of every pattern exists (null when its pattern did not set it). An error
        // in a pattern or in the body moves on to the next pattern; the last one's error stays.
        const unset = (vars: VarScope) => names.reduce<VarScope>((acc, name) => ({ name, v: null, up: acc }), vars);
        return gen((inp, env, emit) =>
          run(source, inp, env, (o) => {
            const attempt = (k: number): void => {
              const bound: F = gen((_i, _e, give) => run(body, inp, { vars: patterns[k](o.v, unset(env.vars)), funcs: env.funcs }, give));
              guarded(bound, inp, env, emit, (e) => {
                if (k === patterns.length - 1) throw e;
                attempt(k + 1);
              });
            };
            attempt(0);
          }),
        );
      } else return f;
    }
  }

  /** One pattern, or several joined by `?//` (destructuring alternatives). */
  private patterns(names: string[]): Pattern[] {
    const out = [this.pattern(names)];
    while (this.op('?//')) {
      this.i++;
      out.push(this.pattern(names));
    }
    return out;
  }

  /** $x, [$a, $b], {a: $x, $b, "c": [$d]} */
  private pattern(names: string[]): Pattern {
    if (this.is('var')) {
      const name = this.peek().v as string;
      this.i++;
      names.push(name);
      return (v, vars) => ({ name, v, up: vars });
    }
    if (this.op('[')) {
      this.i++;
      const items: Pattern[] = [];
      for (;;) {
        items.push(this.pattern(names));
        if (!this.op(',')) break;
        this.i++;
      }
      this.expect(']');
      return (v, vars) => {
        if (v !== null && !Array.isArray(v)) return jqFail(`cannot index ${typeName(v)} with a number`);
        return items.reduce<VarScope>((acc, p, k) => p(v === null ? null : ((v as JVal[])[k] ?? null), acc), vars);
      };
    }
    if (this.op('{')) {
      this.i++;
      const entries: { key: string; p: Pattern }[] = [];
      for (;;) {
        const k = this.peek();
        if (k.t === 'var') {
          // {$name} or {$name: pattern}: $name gets the value of "name" (and the pattern matches it too).
          this.i++;
          const name = k.v as string;
          names.push(name);
          const own: Pattern = (v, vars) => ({ name, v, up: vars });
          if (this.op(':')) {
            this.i++;
            const inner = this.pattern(names);
            entries.push({ key: name, p: (v, vars) => inner(v, own(v, vars)) });
          } else entries.push({ key: name, p: own });
        } else if (k.t === 'id' || k.t === 'str') {
          this.i++;
          this.expect(':');
          entries.push({ key: k.v as string, p: this.pattern(names) });
        } else this.fail('an object key is expected in the pattern');
        if (!this.op(',')) break;
        this.i++;
      }
      this.expect('}');
      return (v, vars) => {
        if (v !== null && (!isContainer(v) || Array.isArray(v))) return jqFail(`cannot index ${typeName(v)} with a key`);
        return entries.reduce<VarScope>((acc, e) => e.p(v === null || !Object.prototype.hasOwnProperty.call(v, e.key) ? null : (v as JObj)[e.key], acc), vars);
      };
    }
    this.fail('a pattern ($name, [...] or {...}) is expected');
  }

  /** `[]`, `[e]`, `[a:b]` after a term. The index is computed from the same input as the term. */
  private bracket(base: F): F {
    this.expect('[');
    if (this.op(']')) {
      this.i++;
      return chain(base, iterate);
    }
    const lo = this.op(':') ? null : this.pipe();
    if (this.op(':')) {
      this.i++;
      const hi = this.op(']') ? null : this.pipe();
      this.expect(']');
      const bound = (g: F | null, inp: Out, env: Env): JVal[] => (g ? g(inp, env).map((o) => o.v) : [null]);
      return (inp, env) =>
        base(inp, env).flatMap((b) =>
          bound(hi, inp, env).flatMap((end) =>
            bound(lo, inp, env).map((start) => {
              const v = sliceOf(b.v, start, end);
              return typeof b.v === 'string' ? val(v) : child(b, { start, end }, v);
            }),
          ),
        );
    }
    this.expect(']');
    const key = lo as F;
    return (inp, env) => {
      const bases = base(inp, env);
      return key(inp, env).flatMap((k) => bases.flatMap((b) => indexBy(b, k.v)));
    };
  }

  private term(): F {
    const k = this.peek();
    if (k.t === 'num' || k.t === 'str') {
      this.i++;
      return () => [val(k.v)];
    }
    if (k.t === 'istr') {
      this.i++;
      return this.interpolate(k.parts as StrPart[], 'text');
    }
    if (k.t === 'fmt') {
      this.i++;
      const name = k.v as string;
      if (!FORMATS.has(name)) this.fail(`@${name} is not a valid format`);
      // @fmt "…\(x)…": the format is applied to each interpolated value.
      if (this.is('str')) {
        const text = this.peek().v as string;
        this.i++;
        return () => [val(text)];
      }
      if (this.is('istr')) {
        const parts = this.peek().parts as StrPart[];
        this.i++;
        return this.interpolate(parts, name);
      }
      return (inp) => [val(formatValue(name, inp.v))];
    }
    if (k.t === 'field') {
      this.i++;
      return field(k.v as string);
    }
    if (k.t === 'var') {
      this.i++;
      const name = k.v as string;
      if (name === '__loc__') return () => [val({ file: '<top-level>', line: k.line ?? 1 })];
      if (!this.vars.includes(name)) this.fail(`$${name} is not defined`);
      return (_inp, env) => [val(lookupVar(env, name))];
    }
    if (k.t === 'op') {
      switch (k.v) {
        case '.':
          this.i++;
          if (this.is('str')) {
            const g = field(this.peek().v as string);
            this.i++;
            return g;
          }
          return (inp) => [inp];
        case '..':
          this.i++;
          return descend;
        case '(': {
          this.i++;
          const f = this.pipe();
          this.expect(')');
          return f;
        }
        case '[': {
          this.i++;
          if (this.op(']')) {
            this.i++;
            return () => [val([])];
          }
          const f = this.pipe();
          this.expect(']');
          return (inp, env) => {
            const out: JVal[] = [];
            run(f, inp, env, (o) => {
              out.push(o.v);
            });
            return [val(out)];
          };
        }
        case '{':
          return this.object();
      }
    }
    if (k.t === 'id') {
      const name = k.v as string;
      if (name === 'true' || name === 'false' || name === 'null') {
        this.i++;
        const v = name === 'true' ? true : name === 'false' ? false : null;
        return () => [val(v)];
      }
      if (name === 'if') return this.ifThen();
      if (name === 'reduce' || name === 'foreach') return this.fold(name);
      if (name === 'try') return this.tryCatch();
      if (name === 'def') return this.def();
      if (name === 'break') {
        this.i++;
        const label = `*label*${this.peek().v}`;
        if (!this.is('var') || !this.vars.includes(label)) this.fail('break needs a $label in scope');
        this.i++;
        return (_inp, env) => {
          throw new BreakSignal(lookupVar(env, label));
        };
      }
      if (name === 'import' || name === 'include' || name === 'module') this.fail(`${name} must come first in the query`);
      if (name === 'input' || name === 'inputs') this.ctx.usesInputs = true;
      if (KEYWORDS.has(name)) this.fail(`unexpected '${name}'`);
      this.i++;
      const args: F[] = [];
      if (this.op('(')) {
        this.i++;
        args.push(this.pipe());
        while (this.op(';')) {
          this.i++;
          args.push(this.pipe());
        }
        this.expect(')');
      }
      const key = `${name}/${args.length}`;
      // A function the query defined (or a filter parameter) wins over a builtin.
      if (this.funcs.includes(key)) return gen((inp, env, emit) => callUser(lookupFunc(env, key), args, inp, env, emit));
      return builtin(name, args, (msg) => this.fail(msg));
    }
    this.fail(k.t === 'eof' ? 'the query ends too soon' : `unexpected '${k.v}'`);
  }

  /** "a \(x) b": every combination of the outputs of the expressions (the first varies fastest). */
  private interpolate(parts: StrPart[], format: string): F {
    const pieces = parts.map((p) => (typeof p === 'string' ? p : this.sub(p.src, p.pos)));
    return (inp, env) => {
      let acc = [''];
      for (const piece of pieces) {
        if (typeof piece === 'string') acc = acc.map((a) => a + piece);
        else {
          const outs = piece(inp, env);
          acc = outs.flatMap((o) => acc.map((a) => a + formatValue(format, o.v)));
        }
      }
      return acc.map((x) => val(x));
    };
  }

  /** Parses the source of an interpolation with the names in scope here. */
  private sub(src: string, pos: number): F {
    const p = new JqParser(lex(src));
    p.vars = [...this.vars];
    p.funcs = [...this.funcs];
    p.ctx = this.ctx;
    let f: F;
    try {
      f = p.pipe();
      if (!p.is('eof')) p.fail(`unexpected '${p.peek().v}'`);
    } catch (e) {
      throw new QueryError(`${(e as Error).message.replace(/\(column (\d+)\)$/, (_m, c: string) => `(column ${pos + Number(c)})`)}`);
    }
    return f;
  }

  /** reduce SOURCE as $x (INIT; UPDATE)  ·  foreach SOURCE as $x (INIT; UPDATE; EXTRACT) */
  private fold(kind: 'reduce' | 'foreach'): F {
    this.i++;
    const source = this.postfix(false);
    this.keyword('as');
    const names: string[] = [];
    const alts = this.patterns(names);
    // `?//` here: the first pattern that matches without an error.
    const pattern: Pattern =
      alts.length === 1
        ? alts[0]
        : (v, vars) => {
            const base = names.reduce<VarScope>((acc, name) => ({ name, v: null, up: acc }), vars);
            for (let k = 0; ; k++) {
              try {
                return alts[k](v, base);
              } catch (e) {
                if (k === alts.length - 1 || !(e instanceof QueryError)) throw e;
              }
            }
          };
    this.expect('(');
    const init = this.pipe();
    this.expect(';');
    const update = this.scoped(names, [], () => this.pipe());
    let extract: F | null = null;
    if (kind === 'foreach' && this.op(';')) {
      this.i++;
      extract = this.scoped(names, [], () => this.pipe());
    }
    this.expect(')');
    if (kind === 'reduce') {
      return (inp, env) =>
        init(inp, env).map((start) => {
          let acc: JVal = start.v;
          run(source, inp, env, (x) => {
            const outs = update(val(acc), { vars: pattern(x.v, env.vars), funcs: env.funcs });
            acc = outs.length ? outs[outs.length - 1].v : null;
          });
          return val(acc);
        });
    }
    return gen((inp, env, emit) =>
      run(init, inp, env, (start) => {
        let state: JVal = start.v;
        run(source, inp, env, (x) => {
          const e2: Env = { vars: pattern(x.v, env.vars), funcs: env.funcs };
          run(update, val(state), e2, (u) => {
            state = u.v;
            if (extract) run(extract, val(state), e2, emit);
            else emit(val(state));
          });
        });
      }),
    );
  }

  /** try E  ·  try E catch F  (F gets the error message, or the value given to error) */
  private tryCatch(): F {
    this.i++;
    const body = this.postfix();
    let handler: F | null = null;
    if (this.is('id', 'catch')) {
      this.i++;
      handler = this.postfix();
    }
    return gen((inp, env, emit) =>
      guarded(body, inp, env, emit, (e) => {
        if (handler) run(handler, val(e instanceof JqError ? e.value : e.message), env, emit);
      }),
    );
  }

  private ifThen(): F {
    this.i++;
    const cond = this.pipe();
    this.keyword('then');
    const yes = this.pipe();
    let no: F = (inp) => [inp];
    const branch = (other: F) => gen((inp, env, emit) => run(cond, inp, env, (c) => run(truthy(c.v) ? yes : other, inp, env, emit)));
    if (this.is('id', 'elif')) {
      this.toks[this.i] = { ...this.peek(), v: 'if' };
      no = this.ifThen();
      return branch(no);
    }
    if (this.is('id', 'else')) {
      this.i++;
      no = this.pipe();
    }
    this.keyword('end');
    return branch(no);
  }

  private object(): F {
    this.expect('{');
    const entries: { key: F; value: F }[] = [];
    while (!this.op('}')) {
      const k = this.peek();
      let key: F;
      let value: F | null = null;
      if (k.t === 'var') {
        // {$x}: the key "x" with the value of $x
        this.i++;
        const name = k.v as string;
        if (!this.vars.includes(name)) this.fail(`$${name} is not defined`);
        key = () => [val(name)];
        value = (_inp, env) => [val(lookupVar(env, name))];
      } else if (k.t === 'id' || k.t === 'str') {
        this.i++;
        const name = k.v as string;
        key = () => [val(name)];
        value = field(name);
      } else if (this.op('(')) {
        this.i++;
        key = this.pipe();
        this.expect(')');
      } else this.fail('an object key is expected');
      if (this.op(':')) {
        this.i++;
        value = this.alt();
      } else if (!value) this.fail("':' is expected");
      entries.push({ key, value: value as F });
      if (!this.op(',')) break;
      this.i++;
    }
    this.expect('}');
    return (inp, env) => {
      let acc: JObj[] = [{}];
      for (const e of entries) {
        const next: JObj[] = [];
        const keys = e.key(inp, env);
        const values = e.value(inp, env);
        for (const o of acc) {
          for (const kk of keys) {
            const key = typeof kk.v === 'string' ? kk.v : jqFail('an object key must be a string');
            for (const vv of values) {
              const copy: JObj = {};
              for (const ok of Object.keys(o)) setKey(copy, ok, o[ok]);
              setKey(copy, key, vv.v);
              next.push(copy);
            }
          }
        }
        spend(next.length);
        acc = next;
      }
      return acc.map((o) => val(o));
    };
  }
}

/** The number of items for limit, skip and nth. */
function count(v: JVal, name: string): number {
  if (typeName(v) !== 'number') return jqFail(`${name} needs a number`);
  return num(v) < 0 ? jqFail(`${name} doesn't support negative count`) : Math.floor(num(v));
}

/** The first `left` outputs; the filter is not asked for more. */
function take(f: F, inp: Out, env: Env, left: number, emit: Emit): void {
  const stop = new Stop();
  try {
    run(f, inp, env, (o) => {
      emit(o);
      if (--left <= 0) throw stop;
    });
  } catch (e) {
    if (e !== stop) throw e;
  }
}

/** Visits a value and what `push` adds for it, depth first, without using the call stack. */
function walkOut(start: Out, visit: (x: Out, push: (next: Out[]) => void) => void): void {
  const stack: Out[] = [start];
  while (stack.length) {
    spend();
    visit(stack.pop() as Out, (next) => {
      for (let i = next.length - 1; i >= 0; i--) stack.push(next[i]);
    });
  }
}

function timeArg(v: JVal, name: string): number[] {
  if (!Array.isArray(v) || !v.length || v.some((x) => typeName(x) !== 'number')) return jqFail(`${name} needs a time: a number, or an array as gmtime makes it`);
  return v.map(num);
}

/** The exponent of a number: 2^e <= |x| < 2^(e+1). */
function exponent(x: number): number {
  const a = Math.abs(x);
  let e = Math.floor(Math.log2(a));
  if (2 ** e > a) e--;
  else if (2 ** (e + 1) <= a) e++;
  return e;
}

const special = (x: number) => x === 0 || !Number.isFinite(x);
const halfEven = (x: number) => (Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : Math.round(x));
const scale = (x: number, e: number) => x * 2 ** e;
const remainder = (x: number, y: number) => x - y * halfEven(x / y);

/** The functions on numbers. */
const MATH = new Map<string, (...x: number[]) => JVal>([
  ...(['floor', 'ceil', 'sqrt', 'cbrt', 'trunc', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'sinh', 'cosh', 'tanh', 'asinh', 'acosh', 'atanh', 'exp', 'expm1', 'log', 'log2', 'log10', 'log1p'] as const).map(
    (k): [string, (x: number) => number] => [`${k}/0`, Math[k]],
  ),
  ['fabs/0', Math.abs],
  ['round/0', (x) => Math.sign(x) * Math.round(Math.abs(x))],
  ['rint/0', halfEven],
  ['nearbyint/0', halfEven],
  ['exp2/0', (x) => 2 ** x],
  ['exp10/0', (x) => 10 ** x],
  ['pow10/0', (x) => 10 ** x],
  ['significand/0', (x) => (special(x) ? x : x / 2 ** exponent(x))],
  ['logb/0', (x) => (x === 0 ? -Infinity : special(x) ? Math.abs(x) : exponent(x))],
  ['frexp/0', (x) => (special(x) ? [x, 0] : [x / 2 ** (exponent(x) + 1), exponent(x) + 1])],
  ['modf/0', (x) => [Math.abs(x) === Infinity ? 0 : x % 1, Math.trunc(x)]],
  ['pow/2', Math.pow],
  ['atan2/2', Math.atan2],
  ['hypot/2', Math.hypot],
  ['fmin/2', Math.min],
  ['fmax/2', Math.max],
  ['fmod/2', (x, y) => x % y],
  ['fdim/2', (x, y) => Math.max(0, x - y)],
  ['copysign/2', (x, y) => (y < 0 || Object.is(y, -0) ? -Math.abs(x) : Math.abs(x))],
  ['drem/2', remainder],
  ['remainder/2', remainder],
  ['ldexp/2', scale],
  ['scalb/2', scale],
  ['scalbln/2', scale],
  ['fma/3', (x, y, z) => x * y + z],
]);

/** Functions written in jq itself, compiled when a query first uses them. */
const LIBRARY = `
def todate: strftime("%Y-%m-%dT%H:%M:%SZ");
def todateiso8601: todate;
def fromdateiso8601: strptime("%Y-%m-%dT%H:%M:%SZ") | mktime;
def fromdate: fromdateiso8601;
def walk(f): def w: if type == "object" then map_values(w) elif type == "array" then map(w) else . end | f; w;
def pick(paths): . as $top | reduce path(paths) as $p (null; setpath($p; $top | getpath($p)));
def IN(s): any(s == .; .);
def IN(source; s): any(source == s; .);
def JOIN($index; key): [.[] | [., $index[key]]];
def JOIN($index; source; key): source | [., $index[key]];
def JOIN($index; source; key; join): source | [., $index[key]] | join;
def combinations: def c: if length == 0 then [] else .[0][] as $x | (.[1:] | c) as $rest | [$x] + $rest end; c;
def combinations(n): . as $set | [range(n)] | map($set) | combinations;
def truncate_stream(stream): . as $n | null | stream | if (.[0] | length) > $n then setpath([0]; .[0][$n:]) else empty end;
def finites: select(isfinite);
def normals: select(isnormal);
def toarray: if type == "array" then . else [.] end;
def halt_error: error;
def halt_error($code): error;
`;
let libraryDefs: Map<string, FuncDef> | null = null;

function library(key: string): FuncDef | undefined {
  if (!libraryDefs) {
    const defs = (libraryDefs = new Map<string, FuncDef>());
    const p = new JqParser(lex(LIBRARY));
    while (!p.is('eof')) {
      const d = p.defItem();
      defs.set(d.key, { params: d.params, body: d.body, env: EMPTY_ENV });
    }
  }
  return libraryDefs.get(key);
}

function builtin(name: string, args: F[], fail: (msg: string) => never): F {
  const n = args.length;
  const want = (k: number) => {
    if (n !== k) fail(`unknown function ${name}/${n}`);
  };
  const map1 = (fn: (v: JVal) => JVal): F => {
    want(0);
    return (inp, env) => [val(fn(inp.v))];
  };
  const withArg = (fn: (v: JVal, a: JVal) => JVal): F => {
    want(1);
    return (inp, env) => args[0](inp, env).map((a) => val(fn(inp.v, a.v)));
  };
  const arr = (v: JVal, what: string): JVal[] => (Array.isArray(v) ? v : jqFail(`${what} needs an array`));
  const byType = (t: string | string[]): F => {
    want(0);
    const ts = Array.isArray(t) ? t : [t];
    return (inp, env) => (ts.includes(typeName(inp.v)) ? [inp] : []);
  };
  switch (name) {
    case 'empty':
      want(0);
      return () => [];
    case 'not':
      return map1((v) => !truthy(v));
    case 'length':
      return map1(length);
    case 'type':
      return map1(typeName);
    case 'keys':
    case 'keys_unsorted':
      return map1((v) => {
        if (Array.isArray(v)) return v.map((_, i) => i);
        if (!isContainer(v)) return jqFail(`${typeName(v)} has no keys`);
        const ks = Object.keys(v);
        return name === 'keys' ? ks.sort() : ks;
      });
    case 'has':
      return withArg((v, k) => {
        if (Array.isArray(v) && typeName(k) === 'number') return num(k) >= 0 && num(k) < v.length;
        if (isContainer(v) && !Array.isArray(v) && typeof k === 'string') return Object.prototype.hasOwnProperty.call(v, k);
        return jqFail(`cannot check whether ${typeName(v)} has a ${typeName(k)} key`);
      });
    case 'select':
      want(1);
      return (inp, env) => args[0](inp, env).filter((o) => truthy(o.v)).map(() => inp);
    case 'values':
      want(0);
      return (inp, env) => (inp.v === null ? [] : [inp]);
    case 'nulls':
      return byType('null');
    case 'booleans':
      return byType('boolean');
    case 'numbers':
      return byType('number');
    case 'strings':
      return byType('string');
    case 'arrays':
      return byType('array');
    case 'objects':
      return byType('object');
    case 'iterables':
      return byType(['array', 'object']);
    case 'scalars':
      return byType(['null', 'boolean', 'number', 'string']);
    case 'map':
      want(1);
      return (inp, env) => [val(iterate(inp).flatMap((c) => args[0](c, env)).map((o) => o.v))];
    case 'map_values':
      want(1);
      return (inp, env) => {
        const v = inp.v;
        if (Array.isArray(v)) return [val(v.flatMap((x) => args[0](val(x), env).slice(0, 1).map((o) => o.v)))];
        if (!isContainer(v)) return jqFail(`cannot iterate over ${typeName(v)}`);
        const out: JObj = {};
        for (const k of Object.keys(v)) {
          const r = args[0](val((v as JObj)[k]), env);
          if (r.length) out[k] = r[0].v;
        }
        return [val(out)];
      };
    case 'add':
      if (n === 1)
        return (inp, env) => {
          let acc: JVal = null;
          run(args[0], inp, env, (o) => {
            acc = arith('+', acc, o.v);
          });
          return [val(acc)];
        };
      return map1((v) => {
        const xs = isContainer(v) ? (Array.isArray(v) ? v : Object.values(v)) : v === null ? [] : jqFail(`cannot add up ${typeName(v)}`);
        return xs.length ? xs.reduce((a, b) => arith('+', a, b)) : null;
      });
    case 'any':
    case 'all': {
      // any(source; condition): stops at the first output that settles it.
      const every = name === 'all';
      const items: F = n === 2 ? args[0] : iterate;
      const cond: F = n === 0 ? (o) => [o] : args[n - 1];
      if (n > 2) want(2);
      return (inp, env) => {
        let settled = false;
        const test: F = gen((_i, _e, emit) => run(items, inp, env, (x) => run(cond, x, env, emit)));
        pull(test, inp, env, (o) => !(settled = truthy(o.v) !== every));
        return [val(settled !== every)];
      };
    }
    case 'min':
    case 'max':
      return map1((v) => {
        const xs = arr(v, name);
        if (!xs.length) return null;
        return xs.reduce((a, b) => ((name === 'min' ? compareValues(b, a) < 0 : compareValues(b, a) >= 0) ? b : a));
      });
    case 'sort':
      return map1((v) => [...arr(v, 'sort')].sort(compareValues));
    case 'sort_by':
    case 'group_by':
    case 'unique_by':
    case 'min_by':
    case 'max_by': {
      want(1);
      return (inp, env) => {
        const xs = iterate(inp);
        const keyed = xs.map((x) => ({ x: x.v, k: args[0](x, env).map((o) => o.v) as JVal }));
        keyed.sort((a, b) => compareValues(a.k, b.k));
        if (name === 'sort_by') return [val(keyed.map((e) => e.x))];
        if (name === 'min_by') return [val(keyed.length ? keyed[0].x : null)];
        if (name === 'max_by') return [val(keyed.length ? keyed[keyed.length - 1].x : null)];
        const groups: { k: JVal; xs: JVal[] }[] = [];
        for (const e of keyed) {
          const last = groups[groups.length - 1];
          if (last && compareValues(last.k, e.k) === 0) last.xs.push(e.x);
          else groups.push({ k: e.k, xs: [e.x] });
        }
        return [val(name === 'group_by' ? groups.map((g) => g.xs) : groups.map((g) => g.xs[0]))];
      };
    }
    case 'unique':
      return map1((v) => [...arr(v, 'unique')].sort(compareValues).filter((x, i, all) => i === 0 || compareValues(all[i - 1], x) !== 0));
    case 'reverse':
      return map1((v) => (typeof v === 'string' ? [...v].reverse().join('') : v === null ? [] : [...arr(v, 'reverse')].reverse()));
    case 'first':
    case 'last':
      if (n === 0) {
        return (inp, env) => {
          const v = inp.v;
          if (v === null) return [val(null)];
          const xs = arr(v, name);
          return indexBy(inp, name === 'first' ? 0 : xs.length - 1);
        };
      }
      want(1);
      return (inp, env) => {
        const outs = args[0](inp, env);
        return outs.length ? [name === 'first' ? outs[0] : outs[outs.length - 1]] : [];
      };
    case 'limit':
    case 'skip':
      want(2);
      return gen((inp, env, emit) =>
        run(args[0], inp, env, (k) => {
          let left = count(k.v, name);
          if (name === 'skip') return run(args[1], inp, env, (o) => (left > 0 ? void left-- : emit(o)));
          if (left > 0) take(args[1], inp, env, left, emit);
        }),
      );
    case 'nth':
      if (n === 1) return (inp, env) => args[0](inp, env).flatMap((k) => indexBy(inp, k.v));
      want(2);
      return gen((inp, env, emit) =>
        run(args[0], inp, env, (k) => {
          const at = count(k.v, name);
          let i = 0;
          take(args[1], inp, env, at + 1, (o) => (i++ === at ? emit(o) : undefined));
        }),
      );
    case 'isempty':
      want(1);
      return (inp, env) => {
        let none = true;
        pull(args[0], inp, env, () => (none = false));
        return [val(none)];
      };
    case 'range':
      if (n < 1 || n > 3) fail(`unknown function range/${n}`);
      return gen((inp, env, emit) => {
        for (const bounds of combos(args, inp, env)) {
          if (bounds.some((b) => typeName(b) !== 'number')) jqFail('range needs numbers');
          const [lo, hi, by] = n === 1 ? [0, num(bounds[0]), 1] : [num(bounds[0]), num(bounds[1]), n === 3 ? num(bounds[2]) : 1];
          for (let i = lo; by > 0 ? i < hi : by < 0 && i > hi; i += by) emit(val(i));
        }
      });
    case 'repeat':
      // As both jq 1.7 and 1.8 do: f of the same input, again and again.
      want(1);
      return gen((inp, env, emit) => {
        for (;;) {
          spend();
          run(args[0], inp, env, emit);
        }
      });
    case 'while':
    case 'until':
      want(2);
      return gen((inp, env, emit) =>
        walkOut(inp, (x, push) => {
          for (const c of args[0](x, env)) {
            if (truthy(c.v) === (name === 'while')) {
              if (name === 'while') emit(x);
              push(args[1](x, env));
            } else if (name === 'until') emit(x);
          }
        }),
      );
    case 'tostring':
      return map1((v) => (typeof v === 'string' ? v : compactJson(v)));
    case 'tojson':
      return map1((v) => compactJson(v));
    case 'fromjson':
      return map1((v) => {
        try {
          return parseJson(stringArg(v, 'fromjson'));
        } catch (e) {
          return jqFail(`${(e as Error).message}`);
        }
      });
    case 'tonumber':
      return map1((v) => {
        if (typeName(v) === 'number') return v;
        const text = stringArg(v, 'tonumber');
        if (text === 'nan') return Number.NaN;
        const m = /^([+-]?)(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.exec(text);
        if (!m) return jqFail(`cannot parse ${JSON.stringify(text)} as a number`);
        const digits = m[2].replace(/^0+(?=\d)/, '').replace(/^\./, '0.').replace(/\.$/, '');
        return parseNumLiteral(`${m[1] === '-' ? '-' : ''}${digits}${m[3] ?? ''}`);
      });
    case 'toboolean':
      return map1((v) => (typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : jqFail(`${compactJson(v)} cannot be parsed as a boolean`)));
    case 'ascii_downcase':
    case 'ascii_upcase':
      return map1((v) => {
        const s = stringArg(v, name);
        return name === 'ascii_downcase' ? s.replace(/[A-Z]/g, (c) => c.toLowerCase()) : s.replace(/[a-z]/g, (c) => c.toUpperCase());
      });
    case 'trim':
    case 'ltrim':
    case 'rtrim':
      return map1((v) => {
        const s = stringArg(v, name);
        return name === 'trim' ? s.trim() : name === 'ltrim' ? s.trimStart() : s.trimEnd();
      });
    case 'startswith':
    case 'endswith':
      return withArg((v, a) => {
        const s = stringArg(v, name);
        const p = stringArg(a, name);
        return name === 'startswith' ? s.startsWith(p) : s.endsWith(p);
      });
    case 'ltrimstr':
    case 'rtrimstr':
    case 'trimstr':
      return withArg((v, a) => {
        const p = stringArg(a, name);
        let s = stringArg(v, name);
        if (name !== 'rtrimstr' && s.startsWith(p)) s = s.slice(p.length);
        return p && name !== 'ltrimstr' && s.endsWith(p) ? s.slice(0, s.length - p.length) : s;
      });
    case 'split':
      if (n === 1)
        return withArg((v, a) => {
          const text = stringArg(v, 'split');
          return text ? text.split(stringArg(a, 'split')) : [];
        });
      want(2);
      return (inp, env) => combos(args, inp, env).map(([re, flags]) => val(splitBy(stringArg(inp.v, 'split'), regex(re, flags))));
    case 'splits':
      if (n !== 1) want(2);
      return (inp, env) => combos(args, inp, env).flatMap(([re, flags]) => splitBy(stringArg(inp.v, 'splits'), regex(re, flags ?? null)).map(val));
    case 'join':
      return withArg((v, a) => {
        const sep = stringArg(a, 'join');
        return arr(v, 'join')
          .map((x) => (x === null ? '' : typeof x === 'string' ? x : typeName(x) === 'object' || typeName(x) === 'array' ? jqFail('cannot join an object or array') : compactJson(x)))
          .join(sep);
      });
    case 'test':
      if (n !== 1) want(2);
      return (inp, env) => {
        const s = stringArg(inp.v, 'test');
        return combos(args, inp, env).map(([re, flags]) => {
          const r = regex(re, flags ?? null);
          return val(r.skipEmpty ? matchAll(s, r, true).length > 0 : r.test.test(s));
        });
      };
    case 'match':
    case 'capture':
    case 'scan':
      if (n !== 1) want(2);
      return (inp, env) => {
        const s = stringArg(inp.v, name);
        return combos(args, inp, env).flatMap(([re, flags]) => {
          const r = regex(re, flags ?? null);
          const found = matchAll(s, r, r.global || name === 'scan', name === 'match');
          if (name === 'capture') return found.map((m) => val(namedGroups(m)));
          if (name === 'scan') return found.map((m) => val(m.length > 1 ? m.slice(1).map((x) => x ?? null) : m[0]));
          return matchObjects(s, found, r.names).map(val);
        });
      };
    case 'sub':
    case 'gsub':
      if (n !== 2) want(3);
      return (inp, env) => {
        const s = stringArg(inp.v, name);
        return combos([args[0], ...args.slice(2)], inp, env).flatMap(([re, flags]) => {
          const r = regex(re, flags ?? null);
          // One result for each output of the replacement: the first outputs make the first one, and so on.
          const out: string[] = [];
          let from = 0;
          for (const m of matchAll(s, r, r.global || name === 'gsub')) {
            const gap = s.slice(from, m.index);
            args[1](val(namedGroups(m)), env).forEach((o, i) => {
              out[i] = (out[i] ?? '') + gap + stringArg(o.v, name);
            });
            from = m.index + m[0].length;
          }
          return out.length ? out.map((x) => val(x + s.slice(from))) : [val(s)];
        });
      };
    case 'explode':
      return map1((v) => Array.from(stringArg(v, name), (c) => c.codePointAt(0) as number));
    case 'implode':
      return map1((v) =>
        arr(v, name)
          .map((x) => {
            const c = typeName(x) === 'number' ? num(x) : -1;
            return Number.isInteger(c) && c >= 0 && c <= 0x10ffff ? String.fromCodePoint(c >= 0xd800 && c < 0xe000 ? 0xfffd : c) : jqFail('implode needs an array of codepoints');
          })
          .join(''),
      );
    case 'utf8bytelength':
      return map1((v) => new TextEncoder().encode(stringArg(v, name)).length);
    case 'contains':
      return withArg((v, a) => contains(v, a));
    case 'inside':
      return withArg((v, a) => contains(a, v));
    case 'indices':
    case 'index':
    case 'rindex':
      want(1);
      return (inp, env) =>
        args[0](inp, env).map((needle) => {
          const pos = findIndices(inp.v, needle.v);
          if (name === 'indices') return val(pos);
          if (!pos.length) return val(null);
          return val(name === 'index' ? pos[0] : pos[pos.length - 1]);
        });
    case 'in':
      want(1);
      return (inp, env) => args[0](inp, env).flatMap((o) => builtin('has', [() => [inp]], fail)(o, env));
    case 'to_entries':
      return map1((v) => {
        if (Array.isArray(v)) return v.map((value, key) => ({ key, value }));
        if (!isContainer(v)) return jqFail(`${typeName(v)} has no entries`);
        return Object.keys(v).map((k) => ({ key: k, value: v[k] }));
      });
    case 'from_entries':
      return map1((v) => {
        const out: JObj = {};
        for (const e of arr(v, 'from_entries')) {
          if (!isContainer(e) || Array.isArray(e)) return jqFail('from_entries needs objects');
          const o = e as JObj;
          const k = o.key ?? o.k ?? o.name ?? o.Name ?? o.Key ?? o.K;
          setKey(out, typeof k === 'string' ? k : compactJson(k ?? null), (o.value ?? o.v ?? o.Value ?? o.V ?? null) as JVal);
        }
        return out;
      });
    case 'del':
      want(1);
      return (inp, env) => [val(delPaths(inp.v, pathsOf(args[0], inp, env)))];
    case 'delpaths':
      want(1);
      return (inp, env) => args[0](inp, env).map((ps) => val(delPaths(inp.v, arr(ps.v, 'delpaths').map(pathArg))));
    case 'getpath':
      want(1);
      return (inp, env) =>
        args[0](inp, env).map((p) => {
          const keys = pathArg(p.v);
          spend();
          return { v: getPath(inp.v, keys), p: inp.p === undefined ? undefined : keys.reduce<PathLink>((up, k) => ({ up, k }), inp.p) };
        });
    case 'setpath':
      want(2);
      return (inp, env) => args[1](inp, env).flatMap((x) => args[0](inp, env).map((p) => val(setPath(inp.v, pathArg(p.v), x.v))));
    case 'with_entries':
      want(1);
      return (inp, env) => {
        const v = inp.v;
        if (!isContainer(v) || Array.isArray(v)) return jqFail(`${typeName(v)} has no entries`);
        const out: JObj = {};
        for (const k of Object.keys(v)) {
          for (const e of args[0](val({ key: k, value: (v as JObj)[k] }), env)) {
            const o = e.v as JObj;
            if (!isContainer(o) || Array.isArray(o)) return jqFail('with_entries needs objects');
            const key = o.key ?? o.k ?? o.name ?? null;
            setKey(out, typeof key === 'string' ? key : compactJson(key), (o.value ?? o.v ?? null) as JVal);
          }
        }
        return [val(out)];
      };
    case 'leaf_paths':
      want(0);
      return (inp) => descend({ v: inp.v, p: null }).filter((o) => o.p !== null && !isContainer(o.v)).map((o) => val(pathOf(o.p as PathLink)));
    case 'paths':
      if (n === 1)
        return (inp, env) =>
          descend({ v: inp.v, p: null })
            .slice(1)
            .filter((o) => args[0](val(o.v), env).some((x) => truthy(x.v)))
            .map((o) => val(pathOf(o.p as PathLink)));
      want(0);
      return (inp, env) => descend({ v: inp.v, p: null }).slice(1).map((o) => val(pathOf(o.p as PathLink)));
    case 'path':
      want(1);
      return (inp, env) => args[0]({ v: inp.v, p: null }, env).map((o) => (o.p === undefined ? jqFail('invalid path expression') : val(pathOf(o.p))));
    case 'recurse':
      if (n === 0) return descend;
      if (n !== 1) want(2);
      return gen((inp, env, emit) =>
        walkOut(inp, (x, push) => {
          emit(x);
          const next = args[0](x, env);
          push(n === 1 ? next : next.filter((o) => args[1](o, env).some((c) => truthy(c.v))));
        }),
      );
    case 'input':
      want(0);
      return () => {
        const n = activeExec.inputs?.next();
        if (!n || n.done) return jqFail('No more inputs');
        spend();
        return [n.value];
      };
    case 'inputs':
      want(0);
      return gen((_inp, _env, emit) => {
        for (;;) {
          const next = activeExec.inputs?.next();
          if (!next || next.done) return;
          spend();
          emit(next.value);
        }
      });
    case 'error':
      want(n === 0 ? 0 : 1);
      return (inp, env) => {
        throw new JqError(n === 0 ? inp.v : (args[0](inp, env)[0]?.v ?? null));
      };
    case 'halt':
      want(0);
      return () => {
        throw new HaltSignal();
      };
    case 'debug':
    case 'stderr':
      if (n > 1) want(1);
      return (inp) => [inp];
    case 'env':
      return map1(() => ({}));
    case 'input_filename':
      return map1(() => null);
    case 'input_line_number':
      return map1(() => 0);
    case 'have_literal_numbers':
    case 'have_decnum':
      return map1(() => true);
    case 'format':
      return withArg((v, f) => (typeof f === 'string' && FORMATS.has(f) ? formatValue(f, v) : jqFail(`${compactJson(f)} is not a valid format`)));
    case 'abs':
      return map1((v) => {
        if (v instanceof RawNum) return v.src.startsWith('-') ? parseNumLiteral(v.src.slice(1)) : v;
        return typeof v === 'number' ? Math.abs(v) : jqFail(`${typeName(v)} has no absolute value`);
      });
    case 'infinite':
      return map1(() => Infinity);
    case 'nan':
      return map1(() => Number.NaN);
    case 'isinfinite':
    case 'isfinite':
    case 'isnan':
    case 'isnormal':
      return map1((v) => {
        if (typeName(v) !== 'number') return jqFail(`${typeName(v)} is not a number`);
        const x = num(v);
        if (name === 'isinfinite') return Math.abs(x) === Infinity;
        if (name === 'isnan') return Number.isNaN(x);
        return Number.isFinite(x) && (name === 'isfinite' || Math.abs(x) >= 2 ** -1022);
      });
    case 'flatten':
      if (n > 1) want(1);
      return (inp, env) =>
        (n ? args[0](inp, env).map((o) => (typeName(o.v) === 'number' ? num(o.v) : jqFail('flatten needs a depth'))) : [Infinity]).map((depth) => {
          if (depth < 0) return jqFail('flatten depth must not be negative');
          const out: JVal[] = [];
          const add = (v: JVal, left: number) => {
            for (const x of Array.isArray(v) ? v : isObj(v) ? Object.values(v) : jqFail(`cannot iterate over ${typeName(v)}`)) {
              if (Array.isArray(x) && left > 0) add(x, left - 1);
              else out.push(x);
            }
          };
          add(inp.v, depth);
          return val(out);
        });
    case 'transpose':
      return map1((v) => {
        const rows = arr(v, name).map((r) => arr(r, name));
        const width = rows.reduce((w, r) => Math.max(w, r.length), 0);
        return Array.from({ length: width }, (_x, k) => rows.map((r) => r[k] ?? null));
      });
    case 'bsearch':
      return withArg((v, x) => {
        const xs = arr(v, name);
        let lo = 0;
        let hi = xs.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const c = compareValues(xs[mid], x);
          if (c === 0) return mid;
          if (c < 0) lo = mid + 1;
          else hi = mid - 1;
        }
        return -1 - lo;
      });
    case 'INDEX':
      if (n !== 1) want(2);
      return (inp, env) => {
        const out: JObj = {};
        run(n === 2 ? args[0] : iterate, inp, env, (row) => {
          for (const k of args[n - 1](row, env)) setKey(out, typeof k.v === 'string' ? k.v : compactJson(k.v), row.v);
        });
        return [val(out)];
      };
    case 'tostream':
      want(0);
      return gen((inp, _env, emit) => {
        const events = (v: JVal, path: JVal[]): void => {
          const keys: (string | number)[] = Array.isArray(v) ? v.map((_x, k) => k) : isObj(v) ? Object.keys(v) : [];
          if (!keys.length) return emit(val([path, v]));
          for (const k of keys) events((v as JObj)[k], [...path, k]);
          emit(val([[...path, keys[keys.length - 1]]]));
        };
        events(inp.v, []);
      });
    case 'fromstream':
      want(1);
      return gen((inp, env, emit) => {
        let whole: JVal = null;
        run(args[0], inp, env, (o) => {
          const event = arr(o.v, name);
          const path = pathArg(event[0]);
          if (event.length > 1) whole = setPath(whole, path, event[1]);
          if (path.length === (event.length > 1 ? 0 : 1)) {
            const done = whole;
            whole = null;
            emit(val(done));
          }
        });
      });
    case 'now':
      return map1(() => Date.now() / 1000);
    case 'gmtime':
    case 'localtime':
      return map1((v) => {
        if (typeName(v) !== 'number') return jqFail(`${name} needs a number`);
        return breakDown(num(v), name === 'localtime') ?? jqFail('the time is out of range');
      });
    case 'mktime':
      return map1((v) => toSeconds(timeArg(v, name)));
    case 'strftime':
    case 'strflocaltime':
      return withArg((v, f) => {
        const local = name === 'strflocaltime';
        const format = typeof f === 'string' ? f : jqFail(`${name} needs a string format`);
        const parts = typeName(v) === 'number' ? (breakDown(num(v), local) ?? jqFail('the time is out of range')) : timeArg(v, name);
        return strftime(parts, format, local ? localZone(typeName(v) === 'number' ? num(v) : toSeconds(parts)) : undefined);
      });
    case 'strptime':
      return withArg((v, f) => {
        const text = stringArg(v, name);
        const format = stringArg(f, name);
        return strptime(text, format) ?? jqFail(`date "${text}" does not match format "${format}"`);
      });
  }
  const numeric = MATH.get(`${name}/${n}`);
  if (numeric) {
    const number = (v: JVal) => (typeName(v) === 'number' ? num(v) : jqFail(`${typeName(v)} is not a number`));
    if (n === 0) return map1((v) => numeric(number(v)));
    // The last argument varies slowest here, as for the functions jq has in C.
    const reversed = [...args].reverse();
    return (inp, env) => combos(reversed, inp, env).map((vs) => val(numeric(...vs.reverse().map(number))));
  }
  const lib = library(`${name}/${n}`);
  if (lib) return gen((inp, env, emit) => callUser(lib, args, inp, env, emit));
  return fail(`unknown function ${name}/${n}`);
}

function findIndices(haystack: JVal, needle: JVal): number[] {
  if (haystack === null) return [];
  if (typeof haystack === 'string') {
    if (typeof needle !== 'string') return jqFail(`cannot search for ${typeName(needle)} in string`);
    if (!needle.length) return [];
    const h = [...haystack];
    const sub = [...needle];
    const out: number[] = [];
    outer: for (let i = 0; i <= h.length - sub.length; i++) {
      for (let k = 0; k < sub.length; k++) if (h[i + k] !== sub[k]) continue outer;
      out.push(i);
    }
    return out;
  }
  if (Array.isArray(haystack)) {
    const out: number[] = [];
    if (Array.isArray(needle)) {
      if (!needle.length) return [];
      outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
        for (let k = 0; k < needle.length; k++) if (compareValues(haystack[i + k], needle[k]) !== 0) continue outer;
        out.push(i);
      }
      return out;
    }
    for (let i = 0; i < haystack.length; i++) if (compareValues(haystack[i], needle) === 0) out.push(i);
    return out;
  }
  return jqFail(`${typeName(haystack)} cannot be searched with index`);
}

const POSIX: Record<string, string> = {
  alpha: '\\p{L}\\p{M}', digit: '\\p{Nd}', alnum: '\\p{L}\\p{M}\\p{Nd}', upper: '\\p{Lu}', lower: '\\p{Ll}', space: '\\s', blank: ' \\t',
  punct: '\\p{P}\\p{S}', cntrl: '\\p{Cc}', xdigit: '0-9A-Fa-f', word: '\\p{L}\\p{M}\\p{Nd}_', print: '\\P{C}', graph: '\\p{L}\\p{M}\\p{N}\\p{P}\\p{S}',
};

/** The regular expression syntax of jq (Oniguruma) as JavaScript has it. `extended`: spaces and # comments do not count. */
function translateRegex(src: string, extended: boolean): string {
  let out = '';
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') {
      const next = src[++i] ?? '';
      if (next === 'A' && !inClass) out += '^';
      else if (next === 'z' && !inClass) out += '$';
      else if (next === 'Z' && !inClass) out += '(?=\\n?$)';
      else if (next === 'h') out += inClass ? '0-9A-Fa-f' : '[0-9A-Fa-f]';
      else if (next === '-' && inClass) out += '\\-';
      // JavaScript refuses a backslash that is not needed.
      else out += /[A-Za-z0-9^$\\.*+?()[\]{}|/]/.test(next) || !next ? `\\${next}` : next;
      continue;
    }
    if (inClass) {
      const posix = c === '[' && /^\[:(\^?)(\w+):\]/.exec(src.slice(i, i + 12));
      if (posix && !posix[1] && Object.prototype.hasOwnProperty.call(POSIX, posix[2])) {
        out += POSIX[posix[2]];
        i += posix[0].length - 1;
        continue;
      }
      if (c === ']') inClass = false;
      out += c === '[' ? '\\[' : c;
      continue;
    }
    if (c === '[') {
      inClass = true;
      out += c;
      if (src[i + 1] === '^') out += src[++i];
      if (src[i + 1] === ']') out += `\\${src[++i]}`;
    } else if (extended && c === '#') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (!extended || !/\s/.test(c)) {
      out += c;
    }
  }
  return out;
}

interface Regex {
  /** Finds the first match. */
  test: RegExp;
  /** Finds every match. */
  each: RegExp;
  /** The same, with the places of the groups. */
  placed: () => RegExp;
  names: (string | null)[];
  global: boolean;
  skipEmpty: boolean;
}

const regexCache = new Map<string, Regex>();

/** `re`: the expression, or [expression, flags]. */
function regex(re: JVal, flags: JVal): Regex {
  if (Array.isArray(re)) return regex(re[0] ?? null, re[1] ?? null);
  let src = typeof re === 'string' ? re : jqFail(`${compactJson(re)} cannot be matched, as it is not a string`);
  let fl = flags === null ? '' : typeof flags === 'string' ? flags : jqFail(`${compactJson(flags)} is not a string`);
  if (/[^gimnpslx]/.test(fl)) return jqFail(`${fl} is not a valid modifier string`);
  const key = `${fl}/${src}`;
  let r = regexCache.get(key);
  if (!r) {
    const inline = /^\(\?([imx]+)\)/.exec(src);
    if (inline) {
      src = src.slice(inline[0].length);
      fl += inline[1].replace('m', 'p'); // (?m) in this syntax: the dot matches a line break too
    }
    const js = `u${fl.includes('i') ? 'i' : ''}${fl.includes('p') ? 's' : ''}`;
    try {
      const text = translateRegex(src, fl.includes('x'));
      let placed: RegExp | undefined;
      r = {
        test: new RegExp(text, js),
        each: new RegExp(text, `${js}g`),
        placed: () => (placed ??= new RegExp(text, `${js}gd`)),
        names: groupNames(text),
        global: fl.includes('g'),
        skipEmpty: fl.includes('n'),
      };
    } catch (e) {
      return jqFail(`the regular expression is not valid: ${(e as Error).message}`);
    }
    if (regexCache.size > 100) regexCache.clear();
    regexCache.set(key, r);
  }
  return r;
}

function matchAll(s: string, r: Regex, global: boolean, places = false): (RegExpMatchArray & { index: number })[] {
  const out: (RegExpMatchArray & { index: number })[] = [];
  for (const m of s.matchAll(places ? r.placed() : r.each)) {
    spend();
    if (r.skipEmpty && !m[0]) continue;
    out.push(m as RegExpMatchArray & { index: number });
    if (!global) break;
  }
  return out;
}

function splitBy(s: string, r: Regex): string[] {
  const out: string[] = [];
  let from = 0;
  for (const m of matchAll(s, r, true)) {
    out.push(s.slice(from, m.index));
    from = m.index + m[0].length;
  }
  return [...out, s.slice(from)];
}

/** The named groups of a match, as an object. */
function namedGroups(m: RegExpMatchArray): JObj {
  const out: JObj = {};
  for (const k of Object.keys(m.groups ?? {})) setKey(out, k, m.groups?.[k] ?? null);
  return out;
}

/** What `match` gives: offsets count characters, not UTF-16 units. */
function matchObjects(s: string, found: RegExpMatchArray[], names: (string | null)[]): JVal[] {
  const wide = /[\ud800-\udbff]/.test(s);
  const chars = (from: number, to: number) => (wide ? Array.from(s.slice(from, to)).length : to - from);
  const place = ([from, to]: [number, number]) => ({ offset: chars(0, from), length: chars(from, to), string: s.slice(from, to) });
  return found.map((m) => {
    const [whole, ...groups] = m.indices as [number, number][];
    return {
      ...place(whole),
      captures: groups.map((g, k) => (g ? { ...place(g), name: names[k] } : { offset: -1, string: null, length: 0, name: names[k] })),
    };
  });
}

/** The name of each group of an expression, in order (null: it has none). */
function groupNames(src: string): (string | null)[] {
  return [...src.matchAll(/\\.|\[(?:\\.|[^\]\\])*\]|\((?:\?<([A-Za-z_]\w*)>|(?!\?))/g)].filter((m) => m[0][0] === '(').map((m) => m[1] ?? null);
}

export function compileJq(src: string, modules: Map<string, string | null> = new Map()): Program {
  const p = new JqParser(lex(src));
  p.ctx.modules = modules;
  const installs = p.directives();
  if (p.ctx.needs.size) throw new NeedModules([...p.ctx.needs]);
  const body = p.pipe();
  if (!p.is('eof')) p.fail(`unexpected '${p.peek().v}'`);
  const start = (env: Env) => installs.reduce((e, ins) => ins(e), env);
  const exec = (root: JVal, inputs: Iterator<Out> | null, limit: number, take: (o: Out) => boolean) =>
    withExec(limit, inputs, () => {
      try {
        pull(body, { v: root, p: null }, start(EMPTY_ENV), take);
      } catch (e) {
        if (!(e instanceof HaltSignal)) throw e;
      }
    });
  const all = (root: JVal, inputs: Iterator<Out> | null, limit: number) => {
    const outs: Out[] = [];
    try {
      exec(root, inputs, limit, (o) => outs.push(o) > 0);
    } catch (e) {
      if (e instanceof LimitError) return { outs: [], capped: true };
      throw e;
    }
    return { outs, capped: false };
  };
  return {
    kind: 'jq',
    usesInputs: p.ctx.usesInputs,
    matches(record) {
      let hit = false;
      try {
        exec(record, null, MAX_RECORD, (o) => !(hit = truthy(o.v)));
      } catch {
        return false;
      }
      return hit;
    },
    run: (root) => all(root, null, MAX_OUT),
    runWith: (root, inputs) => all(root, inputs[Symbol.iterator](), MAX_INPUTS_OUT),
  };
}

/** A search that starts with `.` or `(.` (or one of these functions) is a jq filter. */
const JQ_START =
  /^(?:\.|\([\s(]*\.|(?:select|map|map_values|has|any|all|test|to_entries|from_entries|with_entries|paths|recurse|keys|length|type|index|rindex|indices|del|delpaths|getpath|setpath|limit|first|last|nth|skip|walk|pick|sort_by|group_by|unique_by|min_by|max_by|isempty)\s*\(|(?:if|def|reduce|foreach|import|include|label)\s|try\s|\[\s*inputs\b|inputs?\s*\||@(?:text|json|csv|tsv|html|uri|sh|base64d?|base32d?)\b)/;

/**
 * Reads the search text as a query when it looks like one: `$…` is JSONPath, `.…` is jq.
 * Returns an error message when it looks like a query but is not a valid one, and the module
 * files to read first (`needs`) when a jq query imports some that `modules` does not have.
 */
export function compileQuery(raw: string, modules?: Map<string, string | null>, forceJq = false): { program?: Program; error?: string; needs?: string[] } {
  const s = raw.trim();
  if (!s) return {};
  const jsonPath = s.startsWith('$') && !forceJq;
  if (!jsonPath && !forceJq && !JQ_START.test(s)) return {};
  try {
    return { program: jsonPath ? compileJsonPath(s) : compileJq(s, modules) };
  } catch (e) {
    if (e instanceof NeedModules) return { needs: e.keys };
    return { error: `${jsonPath ? 'JSONPath' : 'jq'}: ${(e as Error).message}` };
  }
}
