// Store factory: picks the emulated local engine by default so the app runs
// with zero AWS credentials (REQUIREMENTS §13 local-dev rule). Set
// STORE=dynamodb to use the real service (or DynamoDB Local via
// DDB_ENDPOINT_URL).

import { createStore as createLocalStore } from './local.js';
import { createDynamoStore } from './aws.js';

export async function createStoreFromEnv(env = process.env) {
  if (env.STORE === 'dynamodb') {
    return createDynamoStore({
      endpoint: env.DDB_ENDPOINT_URL || undefined,
      prefix: env.DDB_TABLE_PREFIX || '',
    });
  }
  return createLocalStore({ dir: env.DATA_DIR || '.data' });
}
