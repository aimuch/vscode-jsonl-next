// Turns a parsed value into display lines for the Formatted view.
// Iterative on purpose: deep nesting must not overflow the call stack.
import { t } from '../../shared/i18n';
import { tryUnpackJsonString } from '../inspect';
import { childKey, decodeKey, entriesOf, esc, isContainer, primClass, primText, sizeOf, type JObj, type JVal } from '../json';

export interface PLine {
  d: number;
  /** Object member name. Undefined for array items and the root. */
  key?: string;
  kind: 'open' | 'close' | 'prim' | 'folded' | 'empty' | 'mtext';
  /** Bracket for open/close, or the pair for empty/folded containers. */
  br?: string;
  value?: JVal;
  mtext?: string;
  count?: number;
  comma: boolean;
  /** Path key of the value on this line (see json.childKey). */
  path: string;
  /** True when this container was unpacked from a JSON-encoded string. */
  unpackedRoot?: boolean;
  /** True when a multiline string is currently expanded below this line. */
  mlExpanded?: boolean;
}

type Frame =
  | { kind: 'container'; ents: [string | number, JVal][]; i: number; d: number; arr: boolean; path: string; comma: boolean }
  | { kind: 'multiline'; lines: string[]; i: number; d: number; path: string };

/**
 * `folds` holds the containers the user toggled. A container at depth `foldDepth` or deeper
 * starts folded, so a toggle there opens it; above that depth a toggle folds it.
 */
export function isFolded(folds: ReadonlySet<string>, path: string, depth: number, foldDepth: number): boolean {
  return folds.has(path) !== depth >= foldDepth;
}

export function buildLines(
  root: JVal,
  folds: ReadonlySet<string>,
  foldDepth = Infinity,
  unpacked?: ReadonlySet<string>,
  multiline?: ReadonlySet<string>,
  from: { key?: string | number; d: number; path: string; comma: boolean } = { d: 0, path: '', comma: false },
): PLine[] {
  const out: PLine[] = [];
  const stack: Frame[] = [];
  const emit = (v: JVal, key: string | number | undefined, d: number, path: string, comma: boolean) => {
    const k = typeof key === 'string' ? key : undefined;
    if (typeof v === 'string' && unpacked?.has(path)) {
      const parsed = tryUnpackJsonString(v);
      if (parsed !== undefined && isContainer(parsed)) {
        const arr = Array.isArray(parsed);
        const n = sizeOf(parsed);
        if (n === 0) {
          out.push({ d, key: k, kind: 'empty', br: arr ? '[]' : '{}', comma, path, unpackedRoot: true });
        } else if (isFolded(folds, path, d, foldDepth)) {
          out.push({ d, key: k, kind: 'folded', br: arr ? '[]' : '{}', count: n, comma, path, unpackedRoot: true });
        } else {
          out.push({ d, key: k, kind: 'open', br: arr ? '[' : '{', count: n, comma: false, path, unpackedRoot: true });
          stack.push({ kind: 'container', ents: entriesOf(parsed), i: 0, d, arr, path, comma });
        }
        return;
      }
    }
    if (!isContainer(v)) {
      const mlOpen = typeof v === 'string' && v.includes('\n') && !!multiline?.has(path);
      out.push({ d, key: k, kind: 'prim', value: v, comma, path, mlExpanded: mlOpen });
      if (mlOpen) {
        const rawLines = (v as string).replace(/\r\n/g, '\n').split('\n');
        stack.push({ kind: 'multiline', lines: rawLines, i: 0, d: d + 1, path });
      }
      return;
    }
    const arr = Array.isArray(v);
    const n = sizeOf(v);
    if (n === 0) {
      out.push({ d, key: k, kind: 'empty', br: arr ? '[]' : '{}', comma, path });
    } else if (isFolded(folds, path, d, foldDepth)) {
      out.push({ d, key: k, kind: 'folded', br: arr ? '[]' : '{}', count: n, comma, path });
    } else {
      out.push({ d, key: k, kind: 'open', br: arr ? '[' : '{', count: n, comma: false, path });
      stack.push({ kind: 'container', ents: entriesOf(v), i: 0, d, arr, path, comma });
    }
  };
  emit(root, from.key, from.d, from.path, from.comma);
  while (stack.length) {
    const f = stack[stack.length - 1];
    if (f.kind === 'multiline') {
      if (f.i < f.lines.length) {
        out.push({ d: f.d, kind: 'mtext', mtext: f.lines[f.i++], comma: false, path: f.path });
      } else {
        stack.pop();
      }
      continue;
    }
    if (f.i < f.ents.length) {
      const [k, v] = f.ents[f.i++];
      emit(v, k, f.d + 1, childKey(f.path, k), f.i < f.ents.length);
    } else {
      stack.pop();
      out.push({ d: f.d, kind: 'close', br: f.arr ? ']' : '}', comma: f.comma, path: f.path });
    }
  }
  return out;
}

/** Same count as buildLines(root, folds, foldDepth, unpacked, multiline).length, without building the lines. */
export function countLines(
  root: JVal,
  folds: ReadonlySet<string>,
  foldDepth = Infinity,
  unpacked?: ReadonlySet<string>,
  multiline?: ReadonlySet<string>,
  from = { path: '', d: 0 },
): number {
  let n = 0;
  const hasExtras = (unpacked && unpacked.size > 0) || (multiline && multiline.size > 0);
  if (!hasExtras && folds.size === 0 && foldDepth === Infinity) {
    const stack: JVal[] = [root];
    while (stack.length) {
      const v = stack.pop() as JVal;
      if (!isContainer(v)) {
        n++;
        continue;
      }
      const ents = Array.isArray(v) ? v : Object.values(v);
      if (!ents.length) n++;
      else {
        n += 2;
        for (let i = 0; i < ents.length; i++) stack.push(ents[i]);
      }
    }
    return n;
  }
  const stack: [JVal, string, number][] = [[root, from.path, from.d]];
  while (stack.length) {
    const [v, p, d] = stack.pop() as [JVal, string, number];
    if (typeof v === 'string' && unpacked?.has(p)) {
      const parsed = tryUnpackJsonString(v);
      if (parsed !== undefined && isContainer(parsed)) {
        if (sizeOf(parsed) === 0 || isFolded(folds, p, d, foldDepth)) n++;
        else {
          n += 2;
          for (const [k, c] of entriesOf(parsed)) stack.push([c, childKey(p, k), d + 1]);
        }
        continue;
      }
    }
    if (!isContainer(v)) {
      n++;
      if (typeof v === 'string' && v.includes('\n') && multiline?.has(p)) {
        n += v.replace(/\r\n/g, '\n').split('\n').length;
      }
      continue;
    }
    if (sizeOf(v) === 0 || isFolded(folds, p, d, foldDepth)) n++;
    else {
      n += 2;
      for (const [k, c] of entriesOf(v)) stack.push([c, childKey(p, k), d + 1]);
    }
  }
  return n;
}

/** countLines for a value at depth `d` in which nothing was folded, opened or unpacked by hand: no paths are needed. */
function countPlain(root: JVal, d: number, foldDepth: number): number {
  if (d >= foldDepth || !isContainer(root)) return 1;
  let n = 0;
  const values: JVal[] = [root];
  const depths = [d];
  while (values.length) {
    const v = values.pop() as JVal;
    const at = depths.pop() as number;
    if (at >= foldDepth || !isContainer(v)) {
      n++;
      continue;
    }
    const items = Array.isArray(v) ? v : Object.values(v);
    n += items.length ? 2 : 1;
    for (const x of items) {
      if (at + 1 >= foldDepth || !isContainer(x)) n++;
      else {
        values.push(x);
        depths.push(at + 1);
      }
    }
  }
  return n;
}

/** A root with more members than this gets the lines of a member when they are shown. */
const WIDE = 500;
const KEPT_MEMBERS = 400;

/** The lines of a record. Those of a root with many members are built member by member. */
export class RecordLines {
  readonly length: number;
  private readonly all: PLine[] | undefined;
  private readonly keys: string[] | undefined;
  /** Wide root: the line where each member starts, and after them the closing bracket. */
  private readonly starts: Float64Array | undefined;
  private readonly built = new Map<number, PLine[]>();

  constructor(
    private readonly root: JVal,
    private readonly folds: ReadonlySet<string>,
    private readonly foldDepth = Infinity,
    private readonly unpacked?: ReadonlySet<string>,
    private readonly multiline?: ReadonlySet<string>,
  ) {
    if (!isContainer(root) || isFolded(folds, '', 0, foldDepth) || sizeOf(root) <= WIDE) {
      this.all = buildLines(root, folds, foldDepth, unpacked, multiline);
      this.length = this.all.length;
      return;
    }
    this.keys = Array.isArray(root) ? undefined : Object.keys(root);
    const n = sizeOf(root);
    // The members the user folded, opened or unpacked something in.
    const touched = new Set<string | number>();
    for (const set of [folds, unpacked, multiline]) for (const key of set ?? []) if (key) touched.add(decodeKey(key)[0]);
    const starts = new Float64Array(n + 1);
    let at = 1;
    for (let i = 0; i < n; i++) {
      starts[i] = at;
      const k = this.keys ? this.keys[i] : i;
      const v = (root as JObj)[k];
      at += touched.size && touched.has(k) ? countLines(v, folds, foldDepth, unpacked, multiline, { path: childKey('', k), d: 1 }) : countPlain(v, 1, foldDepth);
    }
    starts[n] = at;
    this.starts = starts;
    this.length = at + 1;
  }

  private member(i: number): PLine[] {
    let lines = this.built.get(i);
    if (!lines) {
      const k = this.keys ? this.keys[i] : i;
      const comma = i < (this.starts as Float64Array).length - 2;
      lines = buildLines((this.root as JObj)[k], this.folds, this.foldDepth, this.unpacked, this.multiline, { key: k, d: 1, path: childKey('', k), comma });
      if (this.built.size >= KEPT_MEMBERS) this.built.delete(this.built.keys().next().value as number);
      this.built.set(i, lines);
    }
    return lines;
  }

  /** `made`: only when the line is there already. */
  at(j: number, made = false): PLine | undefined {
    if (this.all) return this.all[j];
    const starts = this.starts as Float64Array;
    const n = starts.length - 1;
    if (j < 0 || j >= this.length) return undefined;
    const br = this.keys ? '{}' : '[]';
    if (j === 0) return { d: 0, kind: 'open', br: br[0], count: n, comma: false, path: '' };
    if (j === this.length - 1) return { d: 0, kind: 'close', br: br[1], comma: false, path: '' };
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= j) lo = mid;
      else hi = mid - 1;
    }
    return (made ? this.built.get(lo) : this.member(lo))?.[j - starts[lo]];
  }

  /** The line where the value at `path` starts, or -1. */
  find(path: string): number {
    const has = (l: PLine) => l.path === path && l.kind !== 'close';
    if (this.all) return this.all.findIndex(has);
    if (!path) return 0;
    const k = decodeKey(path)[0];
    const i = this.keys ? this.keys.indexOf(String(k)) : Number(k);
    if (!(i >= 0 && i < (this.starts as Float64Array).length - 1)) return -1;
    const at = this.member(i).findIndex(has);
    return at < 0 ? -1 : (this.starts as Float64Array)[i] + at;
  }
}

const MAX_STRING = 10_000;

/** HTML for one line. With `indentText` false the caller indents the line (hanging indent when wrapping). */
export function lineHtml(l: PLine, indent: number, indentText = true): string {
  if (l.kind === 'mtext') {
    return (indentText ? ' '.repeat(l.d * indent) : '') + `<span class="ml-line">${esc(l.mtext ?? '')}</span>`;
  }
  const parts: string[] = [indentText ? ' '.repeat(l.d * indent) : ''];
  if (l.key !== undefined) parts.push(`<span class="tk">${esc(JSON.stringify(l.key))}</span><span class="tp">: </span>`);
  switch (l.kind) {
    case 'prim': {
      const val = l.value as JVal;
      let txt = primText(val);
      if (txt.length > MAX_STRING) txt = txt.slice(0, MAX_STRING) + '…';
      parts.push(`<span class="${primClass(val)}">${esc(txt)}</span>`);
      if (typeof val === 'string') {
        const inner = val.length <= 262_144 ? tryUnpackJsonString(val) : undefined;
        if (inner !== undefined && isContainer(inner)) {
          const badge = Array.isArray(inner) ? `JSON [${inner.length}]` : `JSON {${Object.keys(inner).length}}`;
          parts.push(` <button class="pill unpack-btn" data-unpack="${esc(l.path)}" aria-expanded="false" title="${esc(t('Unpack JSON'))}">${badge}</button>`);
        } else if (val.includes('\n')) {
          const lc = val.replace(/\r\n/g, '\n').split('\n').length;
          const label = l.mlExpanded ? t('Collapse') : `↵ ${t('{0} lines text', lc)}`;
          parts.push(
            ` <button class="pill ml-btn${l.mlExpanded ? ' on' : ''}" data-ml="${esc(l.path)}" aria-expanded="${!!l.mlExpanded}" title="${esc(t(l.mlExpanded ? 'Collapse multiline text' : 'Show multiline text'))}">${esc(label)}</button>`,
          );
        }
      }
      break;
    }
    case 'open':
    case 'close':
    case 'empty':
      parts.push(`<span class="tp">${l.br}</span>`);
      if (l.unpackedRoot && l.kind !== 'close') {
        parts.push(` <button class="pill unpack-btn on" data-unpack="${esc(l.path)}" aria-expanded="true" title="${esc(t('Fold unpacked JSON'))}">JSON ↩</button>`);
      }
      if (l.kind === 'open' && l.br === '[' && (l.key === 'messages' || l.key === 'conversations' || l.key === 'contents') && (l.count ?? 0) > 0) {
        parts.push(` <button class="pill chat-btn" data-chat="${esc(l.path)}" title="${esc(t('Open conversation view'))}">${esc(t('Chat'))} (${l.count})</button>`);
      }
      break;
    case 'folded': {
      const what = l.br === '[]' ? t(l.count === 1 ? '{0} item' : '{0} items', l.count as number) : t(l.count === 1 ? '{0} key' : '{0} keys', l.count as number);
      parts.push(
        `<span class="tp">${l.br![0]}</span><button class="ph" data-k="${esc(l.path)}" aria-expanded="false" title="${t('Expand')}">… ${what}</button><span class="tp">${l.br![1]}</span>`,
      );
      if (l.unpackedRoot) {
        parts.push(` <button class="pill unpack-btn on" data-unpack="${esc(l.path)}" aria-expanded="true" title="${esc(t('Fold unpacked JSON'))}">JSON ↩</button>`);
      }
      if (l.br === '[]' && (l.key === 'messages' || l.key === 'conversations' || l.key === 'contents') && (l.count ?? 0) > 0) {
        parts.push(` <button class="pill chat-btn" data-chat="${esc(l.path)}" title="${esc(t('Open conversation view'))}">${esc(t('Chat'))} (${l.count})</button>`);
      }
      break;
    }
  }
  if (l.comma) parts.push('<span class="tp">,</span>');
  return parts.join('');
}

/** Plain text of a line, for search in single JSON documents. */
export function lineText(l: PLine): string {
  if (l.kind === 'mtext') return l.mtext ?? '';
  let s = l.key !== undefined ? JSON.stringify(l.key) + ': ' : '';
  if (l.kind === 'prim') s += primText(l.value as JVal);
  else s += l.br ?? '';
  return s;
}
