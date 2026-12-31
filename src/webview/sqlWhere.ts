// The WHERE part of the SQL queries.
import type { JsonPath } from '../shared/protocol';
import { getAt, type JVal } from './json';
import { compileTest, parts, sqlCompare, sqlEqual, type CompareOp, type Expr } from './sqlExpr';

export type WhereExpr =
  | { kind: 'and' | 'or'; left: WhereExpr; right: WhereExpr }
  | { kind: 'not'; expr: WhereExpr }
  | { kind: 'cmp'; path: JsonPath; op: CompareOp; value: JVal }
  | { kind: 'in'; path: JsonPath; values: JVal[] }
  | { kind: 'null'; path: JsonPath }
  /** Any other expression. `paths`: the fields it reads. */
  | { kind: 'expr'; paths: JsonPath[]; test: (rec: JVal) => boolean };

const FLIP: Partial<Record<CompareOp, CompareOp>> = { '=': '=', '!=': '!=', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };

/** Splits a condition into tests of one field, which columns can answer; what is left is run as an expression. */
export function whereOf(e: Expr): WhereExpr {
  switch (e.k) {
    case 'and':
    case 'or':
      return { kind: e.k, left: whereOf(e.a), right: whereOf(e.b) };
    case 'not':
      return { kind: 'not', expr: whereOf(e.a) };
    case 'null':
      if (e.a.k === 'col' && !e.a.text) return { kind: 'null', path: e.a.path };
      break;
    case 'in':
      if (e.a.k === 'col' && !e.a.text && e.list.every((x) => x.k === 'lit')) return { kind: 'in', path: e.a.path, values: e.list.map((x) => (x as { v: JVal }).v) };
      break;
    case 'cmp': {
      if (e.a.k === 'col' && !e.a.text && e.b.k === 'lit') return { kind: 'cmp', path: e.a.path, op: e.op, value: e.b.v };
      const op = FLIP[e.op];
      if (op && e.a.k === 'lit' && e.b.k === 'col' && !e.b.text) return { kind: 'cmp', path: e.b.path, op, value: e.a.v };
      break;
    }
  }
  const paths = new Map<string, JsonPath>();
  const collect = (x: Expr): void => {
    if (x.k === 'col') paths.set(JSON.stringify(x.path), x.path);
    parts(x).forEach(collect);
  };
  collect(e);
  let rec: JVal = null;
  const test = compileTest(e, (x) => (x.k === 'col' ? () => getAt(rec, x.path) : undefined));
  return {
    kind: 'expr',
    paths: [...paths.values()],
    test: (r) => {
      rec = r;
      return test();
    },
  };
}

export function evalWhere(expr: WhereExpr, rec: JVal): boolean {
  switch (expr.kind) {
    case 'and':
      return evalWhere(expr.left, rec) && evalWhere(expr.right, rec);
    case 'or':
      return evalWhere(expr.left, rec) || evalWhere(expr.right, rec);
    case 'not':
      return !evalWhere(expr.expr, rec);
    case 'null':
      return (getAt(rec, expr.path) ?? null) === null;
    case 'in': {
      const v = getAt(rec, expr.path);
      return expr.values.some((x) => sqlEqual(v, x));
    }
    case 'cmp':
      return sqlCompare(expr.op, getAt(rec, expr.path), expr.value);
    default:
      return expr.test(rec);
  }
}
