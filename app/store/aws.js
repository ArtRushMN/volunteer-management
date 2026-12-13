// DynamoDB adapter (ARCHITECTURE.md §3 "Data access"). Exposes the same API
// as store/local.js: get/put/update/del/transactWrite/query/scan/count.
// Structured condition/update specs are translated into real DynamoDB
// expressions so the repository layer is identical in dev and production.
//
// NOTE (per ARCHITECTURE.md §15): this adapter is exercised against the real
// service only in the pre-phase "real DynamoDB" run; CI and local dev use
// the local engine. Keep expression translation narrow and review any new
// spec shape that flows through here.

import {
  DynamoDBClient,
  TransactWriteItemsCommand,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import { TABLES } from './tables.js';

// --- expression builders ---------------------------------------------------
// Condition spec -> ConditionExpression.
function conditionParts(spec, names, values, counter) {
  if (spec.op === 'and') {
    return '(' + spec.parts.map((p) => conditionParts(p, names, values, counter)).join(' AND ') + ')';
  }
  if (spec.op === 'not_exists') {
    const ph = `#c${counter.n++}`;
    names[ph] = spec.attr;
    return `attribute_not_exists(${ph})`;
  }
  if (spec.op === 'exists') {
    const ph = `#c${counter.n++}`;
    names[ph] = spec.attr;
    return `attribute_exists(${ph})`;
  }
  const left = `#c${counter.n++}`;
  names[left] = spec.left;
  let right;
  if (spec.right && typeof spec.right === 'object' && 'val' in spec.right) {
    right = `:c${counter.v++}`;
    values[right] = spec.right.val;
  } else {
    right = `#c${counter.n++}`;
    names[right] = spec.right;
  }
  return `${left} ${spec.op} ${right}`;
}

function buildCondition(spec) {
  if (!spec) return {};
  const names = {};
  const values = {};
  const counter = { n: 0, v: 0 };
  const Expression = conditionParts(spec, names, values, counter);
  return {
    ConditionExpression: Expression,
    ExpressionAttributeNames: names,
    ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
  };
}

// Update spec -> UpdateExpression merged with condition attributes.
function buildUpdateAndCondition(spec, cond) {
  const names = {};
  const values = {};
  const parts = [];
  const counter = { n: 0, v: 0 };
  if (spec.set && Object.keys(spec.set).length) {
    parts.push(
      'SET ' +
        Object.entries(spec.set)
          .map(([a, val]) => {
            const ph = `#u${counter.n++}`;
            names[ph] = a;
            const vh = `:u${counter.v++}`;
            values[vh] = val;
            return `${ph} = ${vh}`;
          })
          .join(', '),
    );
  }
  if (spec.add && Object.keys(spec.add).length) {
    parts.push(
      'ADD ' +
        Object.entries(spec.add)
          .map(([a, val]) => {
            const ph = `#u${counter.n++}`;
            names[ph] = a;
            const vh = `:u${counter.v++}`;
            values[vh] = val;
            return `${ph} ${vh}`;
          })
          .join(', '),
    );
  }
  if (spec.sub && Object.keys(spec.sub).length) {
    parts.push(
      'ADD ' +
        Object.entries(spec.sub)
          .map(([a, val]) => {
            const ph = `#u${counter.n++}`;
            names[ph] = a;
            const vh = `:u${counter.v++}`;
            values[vh] = -Math.abs(val);
            return `${ph} ${vh}`;
          })
          .join(', '),
    );
  }
  if (spec.remove?.length) {
    parts.push(
      'REMOVE ' +
        spec.remove
          .map((a) => {
            const ph = `#u${counter.n++}`;
            names[ph] = a;
            return ph;
          })
          .join(', '),
    );
  }
  const out = {
    UpdateExpression: parts.join(' '),
    ExpressionAttributeNames: names,
    ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
  };
  if (cond) {
    const c = buildCondition(cond);
    out.ConditionExpression = c.ConditionExpression;
    Object.assign(out.ExpressionAttributeNames, c.ExpressionAttributeNames);
    if (c.ExpressionAttributeValues) {
      out.ExpressionAttributeValues = { ...(out.ExpressionAttributeValues ?? {}), ...c.ExpressionAttributeValues };
    }
  }
  return out;
}

export async function createDynamoStore({ endpoint, region = process.env.AWS_REGION || 'us-east-1', prefix = '' } = {}) {
  const client = new DynamoDBClient({
    region,
    ...(endpoint ? { endpoint, credentials: { accessKeyId: 'local', secretAccessKey: 'local' } } : {}),
  });
  const doc = DynamoDBDocumentClient.from(client, {
    marshallOptions: { removeUndefinedValues: true },
  });

  // CloudFormation names tables `${Stage}-<LogicalName>`; the app code keeps
  // using logical names and the adapter applies the deployed prefix.
  const TableName = (table) => `${prefix}${table}`;

  function keyObj(table, key) {
    const t = TABLES[table];
    const o = { [t.pk]: key[t.pk] };
    if (t.sk) o[t.sk] = key[t.sk];
    return o;
  }

  async function get(table, key) {
    const res = await doc.send(new GetCommand({ TableName: TableName(table), Key: keyObj(table, key), ConsistentRead: true }));
    return res.Item ?? null;
  }

  async function put(table, item, spec) {
    await doc.send(new PutCommand({ TableName: TableName(table), Item: item, ...buildCondition(spec) }));
    return item;
  }

  async function update(table, key, spec, cond) {
    await doc.send(
      new UpdateCommand({
        TableName: TableName(table),
        Key: keyObj(table, key),
        ...buildUpdateAndCondition(spec, cond),
      }),
    );
  }

  async function del(table, key, cond) {
    await doc.send(new DeleteCommand({ TableName: TableName(table), Key: keyObj(table, key), ...buildCondition(cond) }));
  }

  function transactOp(op) {
    if (op.type === 'put') return { Put: { TableName: TableName(op.table), Item: op.item, ...buildCondition(op.condition) } };
    if (op.type === 'delete')
      return { Delete: { TableName: TableName(op.table), Key: keyObj(op.table, op.key), ...buildCondition(op.condition) } };
    return {
      Update: { TableName: TableName(op.table), Key: keyObj(op.table, op.key), ...buildUpdateAndCondition(op.spec, op.condition) },
    };
  }

  async function transactWrite(ops) {
    try {
      await doc.send(new TransactWriteItemsCommand({ TransactItems: ops.map(transactOp) }));
    } catch (err) {
      if (err.name === 'TransactionCanceledException') {
        const e = new Error('Transaction cancelled');
        e.name = 'TransactionCanceledException';
        e.CancellationReasons = err.CancellationReasons ?? [];
        throw e;
      }
      throw err;
    }
  }

  async function query(table, { index, pk, pkBegins, skBegins, skGt, skGte, skLt, skLte, filter, limit } = {}) {
    const t = TABLES[table];
    const idx = index ? t.gsIs?.[index] : { pk: t.pk, sk: t.sk };
    if (!idx) throw new Error(`unknown index ${index} on ${table}`);
    const names = {};
    const values = {};
    const keyConds = [];
    if (pk !== undefined) {
      names['#pk'] = idx.pk;
      values[':pk'] = pk;
      keyConds.push('#pk = :pk');
    } else if (pkBegins !== undefined) {
      names['#pk'] = idx.pk;
      values[':pk'] = pkBegins;
      keyConds.push('begins_with(#pk, :pk)');
    }
    if (idx.sk) {
      if (skBegins !== undefined) {
        names['#sk'] = idx.sk;
        values[':skb'] = skBegins;
        keyConds.push('begins_with(#sk, :skb)');
      }
      if (skGte !== undefined) {
        names['#sk'] = idx.sk;
        values[':skGte'] = skGte;
        keyConds.push('#sk >= :skGte');
      }
      if (skGt !== undefined) {
        names['#sk'] = idx.sk;
        values[':skGt'] = skGt;
        keyConds.push('#sk > :skGt');
      }
      if (skLte !== undefined) {
        names['#sk'] = idx.sk;
        values[':skLte'] = skLte;
        keyConds.push('#sk <= :skLte');
      }
      if (skLt !== undefined) {
        names['#sk'] = idx.sk;
        values[':skLt'] = skLt;
        keyConds.push('#sk < :skLt');
      }
    }
    const cmd = {
      TableName: TableName(table),
      KeyConditionExpression: keyConds.join(' AND '),
      ExpressionAttributeNames: names,
      ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
      ...(index ? { IndexName: index } : {}),
      ...(limit ? { Limit: limit } : {}),
    };
    if (filter) {
      const f = buildCondition(filter);
      cmd.FilterExpression = f.ConditionExpression;
      cmd.ExpressionAttributeNames = { ...names, ...f.ExpressionAttributeNames };
      if (f.ExpressionAttributeValues) {
        cmd.ExpressionAttributeValues = { ...(cmd.ExpressionAttributeValues ?? {}), ...f.ExpressionAttributeValues };
      }
    }
    const out = [];
    let res;
    do {
      res = await doc.send(new QueryCommand(cmd));
      out.push(...(res.Items ?? []));
      cmd.ExclusiveStartKey = res.LastEvaluatedKey;
    } while (res.LastEvaluatedKey && !limit);
    return out;
  }

  async function scan(table, { filter } = {}) {
    const cmd = { TableName: TableName(table) };
    if (filter) {
      const f = buildCondition(filter);
      cmd.FilterExpression = f.ConditionExpression;
      cmd.ExpressionAttributeNames = f.ExpressionAttributeNames;
      if (f.ExpressionAttributeValues) cmd.ExpressionAttributeValues = f.ExpressionAttributeValues;
    }
    const out = [];
    let res;
    do {
      res = await doc.send(new ScanCommand(cmd));
      out.push(...(res.Items ?? []));
      cmd.ExclusiveStartKey = res.LastEvaluatedKey;
    } while (res.LastEvaluatedKey);
    return out;
  }

  function count() {
    throw new Error('count() is only available on the local engine (used by seed/tests)');
  }
  function flushSync() {}

  return { get, put, update, del, transactWrite, query, scan, count, flushSync };
}
