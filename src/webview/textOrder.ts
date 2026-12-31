// Sorts many texts in the order of a collator without asking the collator for most of them.
//
// In most languages, printable ASCII has one weight per character: two texts are in the order of the
// first characters that differ (case and nothing else decides between texts that are equal in that way).
// So eight characters at a time become a number, and numbers are sorted without comparing. The collator
// decides the rest: texts that are equal so far, and texts with other characters. For a language where
// pairs of letters have a place of their own (Czech "ch"), it decides everything, as before.

/** Texts that are sorted with the collator directly. */
const FEW = 512;
const BASE = 70;

const known = new WeakMap<Intl.Collator, Uint8Array | null>();

/** The weight (1 to 69) of each printable ASCII character; null: this language does not work like that. */
export function asciiWeights(collator: Intl.Collator): Uint8Array | null {
  let out = known.get(collator);
  if (out !== undefined) return out;
  const { compare } = collator;
  const weights = new Uint8Array(128);
  const chars = Array.from({ length: 95 }, (_, k) => String.fromCharCode(32 + k)).sort(compare);
  let w = 0;
  chars.forEach((c, k) => {
    if (!k || chars[k - 1].toLowerCase() !== c.toLowerCase()) w++;
    weights[c.charCodeAt(0)] = w;
  });
  const at = (s: string, k: number) => weights[s.charCodeAt(k)];
  const single = chars.filter((c) => c === c.toLowerCase());
  const pairs = single.flatMap((a) => single.map((b) => a + b)).sort((a, b) => at(a, 0) - at(b, 0) || at(a, 1) - at(b, 1));
  out = w < BASE && single.length === w && pairs.every((p, k) => !k || compare(pairs[k - 1], p) < 0) ? weights : null;
  known.set(collator, out);
  return out;
}

/** Sorts in steps: parts with the built-in sort, then merges. Stable. */
export function* sortSteps<T>(items: T[], cmp: (a: T, b: T) => number): Generator<number, T[]> {
  const n = items.length;
  const PART = 1024;
  let from = new Array<T>(n);
  for (let i = 0; i < n; i += PART) {
    const part = items.slice(i, i + PART).sort(cmp);
    for (let k = 0; k < part.length; k++) from[i + k] = part[k];
    yield 0;
  }
  let to = new Array<T>(n);
  for (let size = PART; size < n; size *= 2) {
    for (let lo = 0; lo < n; lo += size * 2) {
      const mid = Math.min(lo + size, n);
      const hi = Math.min(lo + size * 2, n);
      let a = lo;
      let b = mid;
      for (let k = lo; k < hi; k++) {
        to[k] = b >= hi || (a < mid && cmp(from[a], from[b]) <= 0) ? from[a++] : from[b++];
        if ((k & 1023) === 1023) yield 0;
      }
    }
    [from, to] = [to, from];
  }
  return from;
}

/** Sorts order[from, to) by the ASCII texts it numbers; `same` marks one that is equal to the one before it. */
function* sortAscii(texts: readonly string[], order: Uint32Array, same: Uint8Array, from: number, to: number, start: number, weights: Uint8Array, cmp: (a: number, b: number) => number): Generator<number, void> {
  const n = to - from;
  // Where the texts start to differ.
  const first = texts[order[from]];
  let skip = first.length;
  let longest = 0;
  for (let i = from; i < to; i++) {
    const s = texts[order[i]];
    if (s.length > longest) longest = s.length;
    let k = start;
    while (k < skip && k < s.length && weights[s.charCodeAt(k)] === weights[first.charCodeAt(k)]) k++;
    if (k < skip) skip = k;
    if (((i - from) & 65535) === 65535) yield 0.75;
  }
  if (longest <= skip) {
    // They differ in case only.
    const sorted = yield* sortSteps(Array.from(order.subarray(from, to)), cmp);
    order.set(sorted, from);
    markSame(order, same, from, to, cmp);
    return;
  }
  const high = new Uint32Array(n);
  const low = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const s = texts[order[from + i]];
    const len = s.length;
    let a = 0;
    let b = 0;
    for (let k = skip; k < skip + 4; k++) a = a * BASE + (k < len ? weights[s.charCodeAt(k)] : 0);
    for (let k = skip + 4; k < skip + 8; k++) b = b * BASE + (k < len ? weights[s.charCodeAt(k)] : 0);
    high[i] = a;
    low[i] = b;
    if ((i & 65535) === 65535) yield 0.77;
  }
  let at = new Uint32Array(n);
  let spare = new Uint32Array(n);
  for (let i = 0; i < n; i++) at[i] = i;
  // 70^4 is less than 2^25: two digits for each half.
  for (const [half, shift] of [[low, 0], [low, 13], [high, 0], [high, 13]] as const) {
    const counts = new Uint32Array(8192);
    for (let i = 0; i < n; i++) counts[(half[i] >>> shift) & 8191]++;
    yield 0.8;
    if (counts[(half[0] >>> shift) & 8191] === n) continue;
    let sum = 0;
    for (let d = 0; d < 8192; d++) {
      const c = counts[d];
      counts[d] = sum;
      sum += c;
    }
    for (let i = 0; i < n; i++) {
      const k = at[i];
      spare[counts[(half[k] >>> shift) & 8191]++] = k;
      if ((i & 65535) === 65535) yield 0.8;
    }
    [at, spare] = [spare, at];
  }
  for (let i = 0; i < n; i++) spare[i] = order[from + at[i]];
  order.set(spare, from);
  // Texts with the same number: by what comes after it.
  for (let i = 0, looked = 0; i < n; ) {
    let j = i + 1;
    while (j < n && high[at[j]] === high[at[i]] && low[at[j]] === low[at[i]]) j++;
    const size = j - i;
    if (size > FEW) yield* sortAscii(texts, order, same, from + i, from + j, skip + 8, weights, cmp);
    else if (size > 1) {
      order.set(Array.from(order.subarray(from + i, from + j)).sort(cmp), from + i);
      markSame(order, same, from + i, from + j, cmp);
      looked += size * 4;
    }
    looked += size;
    if (looked > 4096) {
      looked = 0;
      yield 0.82;
    }
    i = j;
  }
}

function markSame(order: Uint32Array, same: Uint8Array, from: number, to: number, cmp: (a: number, b: number) => number): void {
  for (let i = from + 1; i < to; i++) if (cmp(order[i - 1], order[i]) === 0) same[i] = 1;
}

/** The place of every text in the order of the collator. Texts that are equal in it share a place. */
export function* textPlaces(texts: readonly string[], collator: Intl.Collator): Generator<number, Float64Array> {
  const n = texts.length;
  const cmp = (a: number, b: number) => collator.compare(texts[a], texts[b]);
  const weights = n > FEW ? asciiWeights(collator) : null;
  const ascii: number[] = [];
  const others: number[] = [];
  for (let i = 0; i < n; i++) {
    if (weights && !/[^ -~]/.test(texts[i])) ascii.push(i);
    else others.push(i);
    if ((i & 16383) === 16383) yield 0.72;
  }
  const order = Uint32Array.from(ascii);
  const same = new Uint8Array(order.length);
  if (weights && order.length) yield* sortAscii(texts, order, same, 0, order.length, 0, weights, cmp);
  const rest = yield* sortSteps(others, cmp);

  const out = new Float64Array(n);
  let count = 0;
  let place = 0;
  const put = (k: number, equal: boolean) => {
    if (!equal) place = count;
    out[k] = place;
    count++;
  };
  let at = 0;
  for (let i = 0; i < rest.length; i++) {
    const x = rest[i];
    // The first ASCII text that is not before this one: longer and longer steps, then between the last two.
    let step = 1;
    let lo = at;
    while (lo + step <= order.length && cmp(order[lo + step - 1], x) < 0) {
      lo += step;
      step *= 2;
    }
    let hi = Math.min(order.length, lo + step - 1);
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cmp(order[mid], x) < 0) lo = mid + 1;
      else hi = mid;
    }
    const moved = lo > at;
    for (; at < lo; at++) put(order[at], same[at] === 1);
    put(x, !moved && i > 0 && cmp(rest[i - 1], x) === 0);
    if (at < order.length && cmp(order[at], x) === 0) same[at] = 1;
    if ((i & 1023) === 1023) yield 0.84;
  }
  for (; at < order.length; at++) put(order[at], same[at] === 1);
  return out;
}
