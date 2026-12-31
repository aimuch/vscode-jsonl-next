// The text of one large JSON document and its value, kept in step while the text is edited.
// A change parses only the members it touches: the containers around it are copied with the new
// member in place, everything else is shared with the value before. When a change cannot be
// placed for certain, `resolve` says so and the caller parses the whole text.
import { isContainer, parseJson, type JObj, type JVal } from './json';

/** One change: `len` characters at `at` become `text`. */
export interface Splice {
  at: number;
  len: number;
  text: string;
}

/** Text is kept in pieces of about this size: a change copies one of them. */
const PIECE = 1 << 16;
/** A container with less text is parsed again as a whole. */
const LEAF = 1 << 14;
/** More text than this is not parsed for one change. */
const MAX_PART = 1 << 20;
const MAX_ITEMS = 2_000_000;
const MAX_MEMBERS = 200_000;

const isSpace = (c: number) => c === 32 || c === 10 || c === 13 || c === 9;

/** Where the string that opens at `i` ends (after its closing quote). */
function stringEnd(s: string, i: number): number {
  for (let p = i + 1; p < s.length; p++) {
    const c = s.charCodeAt(p);
    if (c === 92) p++;
    else if (c === 34) return p + 1;
  }
  return s.length;
}

/** Where the value that starts at `i` ends. */
function valueEnd(s: string, i: number): number {
  const c = s.charCodeAt(i);
  if (c === 34) return stringEnd(s, i);
  let p = i;
  if (c !== 123 && c !== 91) {
    while (p < s.length) {
      const d = s.charCodeAt(p);
      if (d === 44 || d === 93 || d === 125 || isSpace(d)) break;
      p++;
    }
    return p;
  }
  let depth = 0;
  while (p < s.length) {
    const d = s.charCodeAt(p);
    if (d === 34) {
      p = stringEnd(s, p);
      continue;
    }
    p++;
    if (d === 123 || d === 91) depth++;
    else if ((d === 125 || d === 93) && --depth === 0) break;
  }
  return p;
}

interface Members {
  n: number;
  /** Where each member starts: the item of an array, the key of an object. */
  starts: Int32Array;
  ends: Int32Array;
  /** Objects: where the value starts, and the names in the order of the text. */
  values?: Int32Array;
  keys?: string[];
}

/** The members of the container that is the whole of `s` (valid JSON). Undefined when there are too many. */
function scanMembers(s: string): Members | undefined {
  const obj = s.charCodeAt(0) === 123;
  const max = obj ? MAX_MEMBERS : MAX_ITEMS;
  let cap = 256;
  let starts = new Int32Array(cap);
  let ends = new Int32Array(cap);
  let values = obj ? new Int32Array(cap) : undefined;
  const keys: string[] | undefined = obj ? [] : undefined;
  const grow = (a: Int32Array) => {
    const b = new Int32Array(cap);
    b.set(a);
    return b;
  };
  let n = 0;
  let p = 1;
  for (;;) {
    let c = s.charCodeAt(p);
    while (isSpace(c) || c === 44) c = s.charCodeAt(++p);
    if (c === 93 || c === 125 || p >= s.length) break;
    if (n >= max) return undefined;
    if (n === cap) {
      cap *= 2;
      starts = grow(starts);
      ends = grow(ends);
      if (values) values = grow(values);
    }
    starts[n] = p;
    if (keys && values) {
      const e = stringEnd(s, p);
      const raw = s.slice(p, e);
      keys.push(raw.includes('\\') ? (JSON.parse(raw) as string) : raw.slice(1, -1));
      p = e;
      while (isSpace(s.charCodeAt(p)) || s.charCodeAt(p) === 58) p++;
      values[n] = p;
    }
    p = valueEnd(s, p);
    ends[n++] = p;
  }
  return { n, starts, ends, values, keys };
}

/** A container whose members can be parsed one by one. All offsets count from its opening bracket. */
class Part {
  /** Members that are parts themselves, by index. Made when a change is inside them. */
  readonly parts = new Map<number, Part>();

  constructor(
    public value: JVal[] | JObj,
    public len: number,
    public m: Members,
  ) {}

  /** Undefined when the text has names the value does not show (written twice, or `__proto__`). */
  static of(text: string, value: JVal): Part | undefined {
    if (!isContainer(value)) return undefined;
    const m = scanMembers(text);
    if (!m) return undefined;
    if (m.keys ? new Set(m.keys).size !== m.n || m.keys.includes('__proto__') : m.n !== (value as JVal[]).length) return undefined;
    return new Part(value, text.length, m);
  }

  child(i: number): JVal {
    return this.m.keys ? (this.value as JObj)[this.m.keys[i]] : (this.value as JVal[])[i];
  }

  /** The last member that ends before `at`, or -1. */
  before(at: number): number {
    let lo = 0;
    let hi = this.m.n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.m.ends[mid] < at) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }

  /** The first member that starts after `at`, or n. */
  after(at: number): number {
    let lo = 0;
    let hi = this.m.n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.m.starts[mid] > at) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  /** The text of member `i` grew by `by`: it ends later, and the members after it move. */
  grew(i: number, by: number): void {
    if (i >= 0) this.m.ends[i] += by;
    this.move(i + 1, by);
  }

  move(from: number, by: number): void {
    const { n, starts, ends, values } = this.m;
    for (let i = from; i < n; i++) {
      starts[i] += by;
      ends[i] += by;
    }
    if (values) for (let i = from; i < n; i++) values[i] += by;
  }

  /** The members between `a` and `b` become `part` (its offsets count from the bracket already). False when a name is there twice. */
  replace(a: number, b: number, part: Members, get: (i: number) => JVal): boolean {
    const { m } = this;
    const dn = part.n - (b - a - 1);
    const same = dn === 0;
    if (m.keys && part.keys) {
      const old = this.value as JObj;
      const gone = new Set(m.keys.slice(a + 1, b));
      const seen = new Set<string>();
      for (const k of part.keys) {
        if (k === '__proto__' || seen.has(k) || (!gone.has(k) && Object.prototype.hasOwnProperty.call(old, k))) return false;
        seen.add(k);
      }
      const names = same && part.keys.every((k, i) => k === m.keys?.[a + 1 + i]);
      if (names) {
        const next = { ...old };
        part.keys.forEach((k, i) => (next[k] = get(i)));
        this.value = next;
      } else {
        const next: JObj = {};
        for (let i = 0; i <= a; i++) next[m.keys[i]] = old[m.keys[i]];
        part.keys.forEach((k, i) => (next[k] = get(i)));
        for (let i = b; i < m.n; i++) next[m.keys[i]] = old[m.keys[i]];
        this.value = next;
        m.keys = [...m.keys.slice(0, a + 1), ...part.keys, ...m.keys.slice(b)];
      }
    } else {
      const old = this.value as JVal[];
      const next = same ? old.slice() : old.slice(0, a + 1);
      for (let i = 0; i < part.n; i++) next[a + 1 + i] = get(i);
      if (!same) for (let i = b; i < old.length; i++) next.push(old[i]);
      this.value = next;
    }
    const put = (to: Int32Array, from: Int32Array): Int32Array => {
      let out = to;
      if (m.n + dn > to.length) {
        out = new Int32Array((m.n + dn) * 2);
        out.set(to.subarray(0, a + 1));
      }
      if (!same || out !== to) out.set(to.slice(b, m.n), b + dn);
      out.set(from.subarray(0, part.n), a + 1);
      return out;
    };
    m.starts = put(m.starts, part.starts);
    m.ends = put(m.ends, part.ends);
    if (m.values && part.values) m.values = put(m.values, part.values);
    m.n += dn;
    const parts = [...this.parts];
    this.parts.clear();
    for (const [i, p] of parts) if (i <= a || i >= b) this.parts.set(i <= a ? i : i + dn, p);
    return true;
  }

  setChild(i: number, v: JVal): void {
    if (this.m.keys) this.value = { ...(this.value as JObj), [this.m.keys[i]]: v };
    else {
      const next = (this.value as JVal[]).slice();
      next[i] = v;
      this.value = next;
    }
  }
}

interface Dirty {
  /** From the root to the container of the change, with the index of each one in the one before. */
  chain: { part: Part; index: number }[];
  /** The members next to the change that are as they were (-1 and n: the brackets). */
  a: number;
  b: number;
}

export class JsonDoc {
  private pieces: string[] = [];
  length = 0;
  /** Undefined: not indexed yet, or no index is possible for the text. */
  private root: Part | undefined;
  /** Where the root starts. */
  private lead = 0;
  private dirty: Dirty | undefined;
  private value: JVal | undefined;

  /** `value`: what the text is, when it is strict JSON. */
  constructor(
    text: string,
    value: JVal | undefined,
    public bytes: number,
    public version: number,
  ) {
    this.setText(text);
    this.accept(value);
  }

  private setText(text: string): void {
    this.length = text.length;
    this.pieces = [];
    for (let i = 0; i < text.length; i += PIECE) this.pieces.push(text.slice(i, i + PIECE));
  }

  /** The whole text was parsed. */
  accept(value: JVal | undefined): void {
    this.value = value;
    this.root = undefined;
    this.dirty = undefined;
  }

  /** The text can become valid again without a full parse. */
  get indexed(): boolean {
    return this.root !== undefined;
  }

  text(): string {
    if (this.pieces.length > 1) {
      const all = this.pieces.join('');
      // One copy of the text in memory: the pieces are parts of it.
      this.setText(all);
      return all;
    }
    return this.pieces[0] ?? '';
  }

  slice(from: number, to: number): string {
    const out: string[] = [];
    let at = 0;
    for (const p of this.pieces) {
      if (at >= to) break;
      if (at + p.length > from) out.push(p.slice(Math.max(0, from - at), to - at));
      at += p.length;
    }
    return out.join('');
  }

  private write({ at, len, text }: Splice): void {
    let i = 0;
    let start = 0;
    while (i < this.pieces.length - 1 && start + this.pieces[i].length < at) start += this.pieces[i++].length;
    let j = i;
    let end = start + (this.pieces[i]?.length ?? 0);
    while (end < at + len) end += this.pieces[++j].length;
    const last = this.pieces[j] ?? '';
    const joined = (this.pieces[i] ?? '').slice(0, at - start) + text + last.slice(last.length - (end - at - len));
    const cut: string[] = [];
    for (let k = 0; k < joined.length; k += PIECE * 2) cut.push(joined.slice(k, k + PIECE * 2));
    this.pieces.splice(i, j - i + 1, ...cut);
    this.length += text.length - len;
  }

  /** Changes the text. False when the change is outside the text. */
  splice(c: Splice): boolean {
    if (c.at < 0 || c.len < 0 || c.at + c.len > this.length) return false;
    if (!this.root && this.value !== undefined) this.index();
    const gone = this.slice(c.at, c.at + c.len);
    this.bytes += utf8Length(c.text) - utf8Length(gone);
    this.write(c);
    if (this.root) this.mark(c, gone);
    return true;
  }

  private index(): void {
    const text = this.text();
    this.lead = 0;
    while (isSpace(text.charCodeAt(this.lead))) this.lead++;
    const end = valueEnd(text, this.lead);
    this.root = Part.of(text.slice(this.lead, end), this.value as JVal);
    this.value = undefined;
  }

  /** Finds the members a change touches, and moves what is behind it. */
  private mark(c: Splice, gone: string): void {
    const root = this.root as Part;
    const by = c.text.length - c.len;
    const from = c.at - this.lead;
    if (from <= 0 || from + c.len >= root.len) {
      // Outside the root only white space is still the same document.
      if (/[^ \t\r\n]/.test(c.text) || /[^ \t\r\n]/.test(gone)) this.root = this.dirty = undefined;
      else if (from <= 0) this.lead += by;
      return;
    }
    let d = this.dirty;
    let at = from;
    if (d) {
      // The new change can be outside the container of the ones before: go up to one that holds both.
      const offsets = this.offsets(d);
      while (at - offsets[d.chain.length - 1] <= 0 || at - offsets[d.chain.length - 1] + c.len >= d.chain[d.chain.length - 1].part.len) d = up(d);
      at -= offsets[d.chain.length - 1];
      const { part } = d.chain[d.chain.length - 1];
      d = { chain: d.chain, a: Math.min(d.a, beforeIn(part, at, d.a)), b: Math.max(d.b, afterIn(part, at + c.len, d.b)) };
    } else {
      const chain = [{ part: root, index: -1 }];
      let part = root;
      let base = this.lead;
      for (;;) {
        const i = part.after(at) - 1;
        if (i < 0) break;
        const start = (part.m.values ?? part.m.starts)[i];
        const end = part.m.ends[i];
        if (at <= start || at + c.len >= end || end - start < LEAF || !isContainer(part.child(i))) break;
        let next = part.parts.get(i);
        if (!next) {
          // The text has the change already: undo it in the copy that is read.
          const now = this.slice(base + start, base + end + by);
          next = Part.of(now.slice(0, at - start) + gone + now.slice(at - start + c.text.length), part.child(i));
          if (!next) break;
          part.parts.set(i, next);
        }
        chain.push({ part: next, index: i });
        part = next;
        base += start;
        at -= start;
      }
      d = { chain, a: part.before(at), b: part.after(at + c.len) };
    }
    this.dirty = d;
    const { chain } = d;
    chain[chain.length - 1].part.move(d.b, by);
    for (let i = chain.length - 1; i >= 0; i--) {
      chain[i].part.len += by;
      if (i > 0) chain[i - 1].part.grew(chain[i].index, by);
    }
  }

  /** Where each container of the chain starts, from the start of the root. */
  private offsets(d: Dirty): number[] {
    const out = [0];
    for (let i = 1; i < d.chain.length; i++) {
      const { m } = d.chain[i - 1].part;
      out.push(out[i - 1] + (m.values ?? m.starts)[d.chain[i].index]);
    }
    return out;
  }

  /**
   * The value of the text after the changes. Undefined when only a parse of the whole text can
   * tell: it is not valid now, or the change is too large.
   */
  resolve(): JVal | undefined {
    const root = this.root;
    if (!root) return undefined;
    let d = this.dirty;
    if (!d) return root.value;
    const offsets = this.offsets(d);
    for (; ; d = up(d)) {
      const { part } = d.chain[d.chain.length - 1];
      const base = this.lead + offsets[d.chain.length - 1];
      const from = d.a >= 0 ? part.m.ends[d.a] : 1;
      const to = d.b < part.m.n ? part.m.starts[d.b] : part.len - 1;
      if (to - from > MAX_PART) return undefined;
      const found = parsePart(this.slice(base + from, base + to), !!part.m.keys, d.a >= 0, d.b < part.m.n);
      if (found) {
        const { members, get } = found;
        for (const list of [members.starts, members.ends, members.values]) if (list) for (let i = 0; i < members.n; i++) list[i] += from;
        if (!part.replace(d.a, d.b, members, get)) {
          this.root = this.dirty = undefined;
          return undefined;
        }
        for (let i = d.chain.length - 1; i > 0; i--) d.chain[i - 1].part.setChild(d.chain[i].index, d.chain[i].part.value);
        this.dirty = undefined;
        return root.value;
      }
      if (d.chain.length === 1) return undefined;
    }
  }
}

/** The change belongs to the container around: all of the inner one is parsed again. */
function up(d: Dirty): Dirty {
  const { index } = d.chain[d.chain.length - 1];
  return { chain: d.chain.slice(0, -1), a: index - 1, b: index + 1 };
}

/** `before` and `after` among the members that did not change. The offsets of the others are not valid. */
function beforeIn(part: Part, at: number, a: number): number {
  while (a >= 0 && part.m.ends[a] >= at) a--;
  return a;
}
function afterIn(part: Part, at: number, b: number): number {
  while (b < part.m.n && part.m.starts[b] <= at) b++;
  return b;
}

const HOLD = '"\\u0000held"';
const HELD = '\0held';

/**
 * Parses the text between two members of a container, with a value in the place of each of them:
 * when that is valid, the container is, whatever the members are. The offsets count from `text`.
 */
function parsePart(text: string, obj: boolean, left: boolean, right: boolean): { members: Members; get: (i: number) => JVal } | undefined {
  const open = (obj ? '{' : '[') + (left ? (obj ? `${HOLD}:null` : 'null') : '');
  const all = `${open}${text}${right ? (obj ? `${HOLD}:null` : 'null') : ''}${obj ? '}' : ']'}`;
  let value: JVal;
  try {
    value = parseJson(all);
  } catch {
    return undefined;
  }
  const m = scanMembers(all);
  if (!m) return undefined;
  const skip = left ? 1 : 0;
  const n = m.n - skip - (right ? 1 : 0);
  const keys = m.keys?.slice(skip, skip + n);
  if (keys?.includes(HELD)) return undefined;
  const cut = (a: Int32Array) => a.slice(skip, skip + n).map((x) => x - open.length);
  return {
    members: { n, starts: cut(m.starts), ends: cut(m.ends), values: m.values && cut(m.values), keys },
    get: (i) => (keys ? (value as JObj)[keys[i]] : (value as JVal[])[skip + i]),
  };
}

export function utf8Length(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 0x7f) n += c > 0x7ff && (c < 0xd800 || c > 0xdfff) ? 2 : 1;
  }
  return n;
}
