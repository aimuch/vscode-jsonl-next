/** The rows a container shows now: the HTML each element was made from, and how its rows were marked. */
interface Shown {
  variant: string;
  byHtml: Map<string, HTMLElement>;
}
const shown = new WeakMap<HTMLElement, Shown>();

/**
 * Shows `html` (one element each) in `box` and keeps the elements whose HTML did not change, so
 * scrolling only makes the rows that come into view. The HTML itself is the key: a kept row can not
 * be out of date. `variant` names what is done to new rows afterwards (search marks): when it
 * changes, all rows are made again. Returns the new elements.
 */
export function syncRows(box: HTMLElement, html: readonly string[], variant = ''): HTMLElement[] {
  const before = shown.get(box);
  const old = before && before.variant === variant ? before.byHtml : new Map<string, HTMLElement>();
  const next = new Map<string, HTMLElement>();
  const fresh: string[] = [];
  for (const h of html) {
    const el = old.get(h);
    // An empty note or another view may have replaced the content since.
    if (el && el.parentNode === box) next.set(h, el);
    else fresh.push(h);
  }
  const holder = document.createElement('template');
  holder.innerHTML = fresh.join('');
  const made = Array.from(holder.content.children) as HTMLElement[];
  fresh.forEach((h, i) => next.set(h, made[i]));
  const keep = new Set<Node>(next.values());
  for (const n of Array.from(box.childNodes)) if (!keep.has(n)) n.remove();
  let at = box.firstChild;
  for (const h of html) {
    const el = next.get(h) as HTMLElement;
    if (el === at) at = at.nextSibling;
    else box.insertBefore(el, at);
  }
  shown.set(box, { variant, byHtml: next });
  return made;
}
