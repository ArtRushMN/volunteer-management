// NFR-12 restore helper: load a monthly export snapshot (the JSON files
// written by app/jobs/index.js#monthlyExport) back into a DynamoDB-backed
// store. Puts are idempotent (same primary keys), so a partial run can be
// re-run safely.
//
// Usage:
//   STORE=dynamodb DDB_TABLE_PREFIX=prod- \
//     node scripts/load-snapshot.js path/to/export-dir/
//
// The directory must contain <Table>.json files (array of items per table).
// Unknown files are skipped with a warning. DevMail is ignored.

import { readdirSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createStoreFromEnv } from '../app/store/index.js';
import { TABLE_NAMES } from '../app/store/tables.js';
import { log } from '../app/lib/logging.js';

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node scripts/load-snapshot.js <export-dir>');
  process.exit(1);
}

const store = await createStoreFromEnv();
let totalItems = 0;
let totalTables = 0;

for (const file of readdirSync(dir)) {
  if (!file.endsWith('.json')) continue;
  const table = basename(file, '.json');
  if (!TABLE_NAMES.includes(table)) {
    log.warn('skipping unknown table file', { file });
    continue;
  }
  if (table === 'DevMail') continue;
  const items = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  if (!Array.isArray(items)) {
    log.warn('skipping malformed file', { file });
    continue;
  }
  for (const item of items) {
    await store.put(table, item); // idempotent put on original keys
  }
  log.info('loaded table', { table, items: items.length });
  totalItems += items.length;
  totalTables++;
}

log.info('snapshot load complete', { tables: totalTables, items: totalItems });
if (typeof store.flushSync === 'function') store.flushSync();
