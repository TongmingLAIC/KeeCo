import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { SqliteRunLedgerPort } from '@keeco/plugin-platform';
import { openSqliteAgentPlatformStore } from '@keeco/agent-platform';
import { openSqliteCreatorStore } from '../apps/api/src/local-creator-store.js';
import {
  nativeDerivationContract,
  creatorDerivationContract
} from './helpers/agent-derivation-entrypoints.js';

it.each([false, true])(
  'keeps upstream source in actual SQLite tool dispatch and restart (legacy=%s)',
  async (legacy) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-derivation-entry-'));
    const path = join(root, 'data.sqlite');
    let db = await SqliteDatabase.open(path);
    try {
      const runs = await SqliteRunStore.open(db);
      await db.query(
        'CREATE TABLE session_aliases (session_id TEXT NOT NULL,source_kind TEXT NOT NULL)'
      );
      const result = await nativeDerivationContract(
        runs,
        new SqliteRunLedgerPort(db),
        await openSqliteAgentPlatformStore(db),
        legacy
      );
      await db.close();
      db = await SqliteDatabase.open(path);
      const store = await openSqliteAgentPlatformStore(db);
      expect(
        (await store.getDraft(result.tenantId, result.agentId))?.sourceEvidence?.derivations?.[0]
          ?.candidateId
      ).toBe(result.source.id);
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
it('preserves Creator upstream sources through draft, revision and SQLite restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-creator-derivation-'));
  const path = join(root, 'data.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    const result = await creatorDerivationContract(
      (await openSqliteCreatorStore(db)).jobs,
      await openSqliteAgentPlatformStore(db)
    );
    await db.close();
    db = await SqliteDatabase.open(path);
    expect(
      (
        await (
          await openSqliteAgentPlatformStore(db)
        ).getDraft(result.actor.tenantId, result.agentId)
      )?.sourceEvidence?.derivations?.[0]?.candidateId
    ).toBe(result.source.id);
    expect(
      (await (await openSqliteCreatorStore(db)).jobs.get(result.actor, result.jobId))?.artifacts[0]
        ?.content?.['sourceCandidate']
    ).toEqual(result.source);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
