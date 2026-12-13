// In-process engine implementing the subset of the DynamoDB API the
// repository layer uses: conditional put/update/delete, transactions,
// GSI queries, scans. Condition/update expressions are real DynamoDB
// expression strings so the same repository code runs unchanged against
// the real service via the thin aws.js adapter (ARCHITECTURE.md §5, §10.4).
//
// Persistence: a JSON snapshot file under DATA_DIR (default .data) so the
// app, the seed script, and the test suites all share the same emulated
// store. Writes are debounced; call flushSync() on shutdown.
//
// Atomicity model: JS is single-threaded, so a transactWrite that checks
// every condition before applying any change is a faithful model of
// DynamoDB's serialize-and-check per item. A failed condition aborts the
// whole transaction, which is what the capacity/waitlist invariants rely on.

import fs from 'node:fs';
import path from 'node:path';
import { TABLES } from './tables.js';

export class TransactionCanceled extends Error {
  constructor(reasons) {
    super('Transaction cancelled: ' + reasons.map((r) => r.code).join(','));
    this.name = 'TransactionCanceledException';
    this.CancellationReasons = reasons;
  }
}
export class ConditionalCheckFailed extends Error {
  constructor() {
    super('The conditional request failed');
    this.name = 'ConditionalCheckFailedException';
  }
}

// --- condition specs -------------------------------------------------------
// The repository layer describes conditions as structured specs which this
// engine evaluates directly, and which the DynamoDB adapter translates into
// real ConditionExpressions (app/store/aws.js). Spec shapes:
//   { op:'not_exists'|'exists', attr }
//   { op:'='|'<'|'<='|'>'|'>=', left:attrName, right:attrName | {val:v} }
//   { op:'and', parts:[specs] }

export function evalConditionSpec(spec, item) {
  // spec: { op:'not_exists'|'exists', attr } |
  //       { op:'='|'<'|'<='|'>'|'>=', left:attrName, right:attrName|{val:v} } |
  //       { op:'and', parts:[specs] }
  if (!spec) return true;
  if (spec.op === 'and') return spec.parts.every((p) => evalConditionSpec(p, item));
  if (spec.op === 'not_exists') return item?.[spec.attr] === undefined;
  if (spec.op === 'exists') return item?.[spec.attr] !== undefined;
  const l = item?.[spec.left];
  const r = spec.right && typeof spec.right === 'object' && 'val' in spec.right ? spec.right.val : item?.[spec.right];
  if (l === undefined || r === undefined) return false;
  switch (spec.op) {
    case '=': return l === r;
    case '<': return l < r;
    case '<=': return l <= r;
    case '>': return l > r;
    case '>=': return l >= r;
    default: throw new Error('unknown op ' + spec.op);
  }
}

// --- store -----------------------------------------------------------------

export function createStore({ dir = '.data' } = {}) {
  const tables = new Map(); // name -> Map<keyStr, item>
  for (const name of Object.keys(TABLES)) tables.set(name, new Map());

  let file = null;
  if (dir !== ':memory:') {
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, 'store.json');
    if (fs.existsSync(file)) {
      try {
        const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const [name, items] of Object.entries(snap)) {
          if (!tables.has(name)) continue;
          for (const item of items) putRaw(name, item, true);
        }
      } catch {
        // Corrupt snapshot: start empty rather than crash. (Documented in
        // docs/decisions.md; the monthly export is the recovery path.)
      }
    }
  }

  let saveTimer = null;
  function scheduleSave() {
    if (!file) return;
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flushSync();
    }, 25);
    saveTimer.unref?.();
  }
  function flushSync() {
    if (!file) return;
    const snap = {};
    for (const [name, items] of tables.entries()) snap[name] = [...items.values()];
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(snap));
    fs.renameSync(tmp, file);
  }

  function keyOf(name, key) {
    const t = TABLES[name];
    if (!t) throw new Error('unknown table ' + name);
    const parts = [key[t.pk]];
    if (t.sk) parts.push(key[t.sk]);
    return JSON.stringify(parts);
  }
  function putRaw(name, item, load = false) {
    tables.get(name).set(keyOf(name, item), structuredClone(item));
    if (!load) scheduleSave();
  }

  function get(name, key) {
    const it = tables.get(name).get(keyOf(name, key));
    return it ? structuredClone(it) : null;
  }

  function put(name, item, condition) {
    const k = keyOf(name, item);
    const cur = tables.get(name).get(k);
    if (condition && !evalConditionSpec(condition, cur)) throw new ConditionalCheckFailed();
    putRaw(name, item);
    return structuredClone(item);
  }

  function applyUpdate(item, spec) {
    // spec: {set:{attr:val}, add:{attr:number}, append:{attr:[...]}, sub:{attr:number}}
    const out = structuredClone(item ?? {});
    for (const [a, v] of Object.entries(spec.set ?? {})) out[a] = v;
    for (const [a, v] of Object.entries(spec.add ?? {})) out[a] = (out[a] ?? 0) + v;
    for (const [a, v] of Object.entries(spec.sub ?? {})) out[a] = (out[a] ?? 0) - v;
    for (const [a, v] of Object.entries(spec.append ?? {})) {
      const list = Array.isArray(out[a]) ? out[a] : [];
      out[a] = [...list, ...v];
    }
    for (const a of spec.remove ?? []) delete out[a];
    return out;
  }

  function update(name, key, spec, condition) {
    const k = keyOf(name, key);
    const cur = tables.get(name).get(k);
    if (condition && !evalConditionSpec(condition, cur)) throw new ConditionalCheckFailed();
    const next = applyUpdate(cur, spec);
    // Key attrs are immutable
    const t = TABLES[name];
    next[t.pk] = key[t.pk];
    if (t.sk) next[t.sk] = key[t.sk];
    tables.get(name).set(k, next);
    scheduleSave();
    return structuredClone(next);
  }

  function del(name, key, condition) {
    const k = keyOf(name, key);
    const cur = tables.get(name).get(k);
    if (condition && !evalConditionSpec(condition, cur)) throw new ConditionalCheckFailed();
    tables.get(name).delete(k);
    scheduleSave();
  }

  // ops: [{type:'put', table, item, condition} | {type:'update', table, key, spec, condition}
  //      | {type:'delete', table, key, condition}]
  // All-or-nothing. DynamoDB's 4-item ceiling is enforced as a guard rail.
  function transactWrite(ops) {
    if (ops.length > 4) {
      throw new Error('transactWrite supports at most 4 items (ARCHITECTURE.md §6.2)');
    }
    const reasons = [];
    const resolved = [];
    for (const op of ops) {
      const k = keyOf(op.table, op.key ?? op.item);
      const cur = tables.get(op.table).get(k);
      if (op.condition && !evalConditionSpec(op.condition, cur)) {
        reasons.push({ code: 'ConditionalCheckFailed' });
        resolved.push(null);
      } else {
        reasons.push({ code: 'None' });
        resolved.push(cur);
      }
    }
    if (reasons.some((r) => r.code !== 'None')) {
      throw new TransactionCanceled(reasons);
    }
    // Conditions all pass — apply everything.
    for (const op of ops) {
      if (op.type === 'put') putRaw(op.table, op.item);
      else if (op.type === 'update') update(op.table, op.key, op.spec);
      else if (op.type === 'delete') del(op.table, op.key);
    }
    scheduleSave();
  }

  // index: undefined for base table, else GSI name from TABLES[name].gsIs
  function query(name, { index, pk, pkBegins, skBegins, skGt, skLt, skGte, skLte, limit }) {
    const t = TABLES[name];
    const idx = index ? t.gsIs?.[index] : { pk: t.pk, sk: t.sk };
    if (!idx) throw new Error(`unknown index ${index} on ${name}`);
    let items = [...tables.get(name).values()].filter((it) => {
      if (it[idx.pk] === undefined) return false;
      if (pk !== undefined && it[idx.pk] !== pk) return false;
      if (pkBegins !== undefined && !String(it[idx.pk]).startsWith(pkBegins)) return false;
      const sk = it[idx.sk];
      if (sk === undefined) return false;
      if (skBegins !== undefined && !String(sk).startsWith(skBegins)) return false;
      if (skGt !== undefined && !(sk > skGt)) return false;
      if (skGte !== undefined && !(sk >= skGte)) return false;
      if (skLt !== undefined && !(sk < skLt)) return false;
      if (skLte !== undefined && !(sk <= skLte)) return false;
      return true;
    });
    if (idx.sk) items.sort((a, b) => (a[idx.sk] < b[idx.sk] ? -1 : a[idx.sk] > b[idx.sk] ? 1 : 0));
    if (limit) items = items.slice(0, limit);
    return items.map((i) => structuredClone(i));
  }

  function scan(name, { filter } = {}) {
    let items = [...tables.get(name).values()];
    if (filter) items = items.filter((it) => evalConditionSpec(filter, it));
    return items.map((i) => structuredClone(i));
  }

  function count(name) {
    return tables.get(name).size;
  }

  return { get, put, update, del, transactWrite, query, scan, count, flushSync, _tables: tables };
}
