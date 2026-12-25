import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase, createTableSql } from '@keeco/storage';
import { modelInputPartsTable } from '../packages/local-schema/src/run-ledger.js';
import {
  loadModelInputs,
  storeModelInput
} from '../packages/agent-runtime/src/store/model-input-parts.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it('stores each message of a run once and restores every request exactly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-input-parts-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite3'));
  cleanup.push(() => db.close());
  for (const sql of createTableSql(modelInputPartsTable, () => 'TEXT')) await db.query(sql);
  const user = { role: 'user', content: 'Hello' };
  const answer = { role: 'assistant', content: 'Hi' };
  const tools = [{ name: 'read' }];
  const first = { request: { model: 'm', messages: [user], tools } };
  const second = {
    request: { model: 'm', messages: [user, answer, user], tools },
    entry: { revisions: [{ input: first }] }
  };
  const stored = [
    await storeModelInput(db as never, 'run', first),
    await storeModelInput(db as never, 'run', second)
  ];
  const { rows } = await db.query('SELECT count(*) AS n FROM agent_model_input_parts');
  expect(rows[0]?.['n']).toBe(3);
  expect(JSON.stringify(stored)).not.toContain('Hello');
  expect(await loadModelInputs(db as never, 'run', [...stored, first])).toEqual([
    first,
    second,
    first
  ]);
  await expect(loadModelInputs(db as never, 'other-run', stored)).rejects.toThrow(
    'native_model_input_part_missing'
  );
});
