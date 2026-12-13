import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import {
  InMemoryAgentPlatformStore,
  NativeAgentBuildService,
  readCandidateSourceChain,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import { seedAgentSource } from './helpers/agent-source-evidence.js';
import { candidateSourceContract } from './helpers/agent-candidate-source.js';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
describe('candidate source in memory', () => {
  candidateSourceContract(async () => new InMemoryAgentPlatformStore());
});

it('recovers the immutable candidate source after SQLite close and reopen', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-candidate-reopen-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'data.sqlite');
  let db = await SqliteDatabase.open(path);
  cleanup.push(() => db.close());
  let store = await openSqliteAgentPlatformStore(db);
  const { scope, agent } = await seedAgentSource(store);
  const { candidate } = await new NativeAgentBuildService(store, async () => true).build(scope, {
    agentId: agent.id,
    expectedDraftVersion: 1
  });
  const before = await readCandidateSourceChain(store, scope.tenantId, candidate.id);
  await db.close();
  db = await SqliteDatabase.open(path);
  store = await openSqliteAgentPlatformStore(db);
  expect(await readCandidateSourceChain(store, scope.tenantId, candidate.id)).toEqual(before);
});

it('does not treat a self-consistent snapshot as proof when the referenced creation authority is missing', async () => {
  const store = new InMemoryAgentPlatformStore();
  const { scope, agent } = await seedAgentSource(store);
  const { candidate } = await new NativeAgentBuildService(store, async () => true).build(scope, {
    agentId: agent.id,
    expectedDraftVersion: 1
  });
  const maps = structuredClone(store.snapshot());
  store.restore({ ...maps, creationEvidence: new Map() });
  expect((await store.getCandidate(scope.tenantId, candidate.id))?.sourceEvidence).toEqual(
    candidate.sourceEvidence
  );
  await expect(readCandidateSourceChain(store, scope.tenantId, candidate.id)).rejects.toMatchObject(
    { code: 'agent_source_evidence_invalid' }
  );
});
describe('candidate source in isolated SQLite', () => {
  candidateSourceContract(async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-candidate-source-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
    cleanup.push(() => db.close());
    return openSqliteAgentPlatformStore(db);
  });
});
