import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  InMemoryAgentPlatformStore,
  ConstructionService,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import { agentSourceContract, seedAgentSource } from './helpers/agent-source-evidence.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
describe('source evidence in memory', () => {
  agentSourceContract(async () => new InMemoryAgentPlatformStore());
});
describe('source evidence in isolated SQLite', () => {
  agentSourceContract(async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-source-evidence-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
    cleanup.push(() => db.close());
    return openSqliteAgentPlatformStore(db);
  });
});

it('reopens exact source history and rejects corrupted persisted evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-source-reopen-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'data.sqlite');
  let db = await SqliteDatabase.open(path);
  cleanup.push(() => db.close());
  let store = await openSqliteAgentPlatformStore(db);
  const { agent, scope } = await seedAgentSource(store);
  const before = (await store.getDraft(scope.tenantId, agent.id))!;
  await db.close();
  db = await SqliteDatabase.open(path);
  store = await openSqliteAgentPlatformStore(db);
  expect(await store.getDraft(scope.tenantId, agent.id)).toEqual(before);
  expect(await store.getDraft(newEntityId(), agent.id)).toBeNull();
  const state = new InMemoryAgentPlatformStore();
  const seeded = await seedAgentSource(state);
  const draft = (await state.getDraft(seeded.scope.tenantId, seeded.agent.id))!;
  const maps = structuredClone(state.snapshot());
  const corrupt = new Map(maps.drafts!);
  corrupt.set(`${draft.tenantId}${draft.agentId}`, {
    ...draft,
    sourceEvidence: { ...draft.sourceEvidence, creation: null }
  });
  state.restore({ ...maps, drafts: corrupt });
  await expect(
    Promise.resolve().then(() => state.getDraft(draft.tenantId, draft.agentId))
  ).rejects.toThrow();
  await expect(
    state.commitNativeBuild({
      tenantId: draft.tenantId,
      agentId: draft.agentId,
      expectedDraftVersion: draft.version,
      actor: draft.createdBy,
      now: new Date()
    })
  ).rejects.toThrow();
  expect(await state.listCandidates(draft.tenantId, draft.agentId)).toEqual([]);
});

it('keeps legacy history incomplete after a new import even when a creation root exists', async () => {
  const store = new InMemoryAgentPlatformStore();
  const { agent, scope } = await seedAgentSource(store);
  const draft = (await store.getDraft(scope.tenantId, agent.id))!;
  const { sourceEvidence: _ignored, ...legacy } = draft;
  const maps = structuredClone(store.snapshot());
  const drafts = new Map(maps.drafts!);
  drafts.set(`${scope.tenantId}${agent.id}`, legacy);
  store.restore({ ...maps, drafts });
  const construction = new ConstructionService(store, { coordinator: { dispatch() {} } });
  const { run } = await construction.startConstruction(scope, {
    agentId: agent.id,
    expectedDraftVersion: draft.version,
    idempotencyKey: 'legacy-import',
    source: {
      kind: 'git',
      version: 'git/v2',
      git: {
        repositoryUrl: 'https://example.org/agent.git',
        commitSha: 'd'.repeat(40),
        subdirectory: '',
        manifest: draft.spec
      }
    }
  });
  await construction.executeConstruction(scope.tenantId, run.id);
  expect((await store.getConstructionRun(scope.tenantId, run.id))?.status).toBe('succeeded');
  const result = (await store.getDraft(scope.tenantId, agent.id))!;
  expect(result.sourceEvidence).toMatchObject({
    history: 'legacy-incomplete',
    creation: null,
    constructions: [{ kind: 'git', runId: run.id }]
  });
  expect(await store.getCreationEvidence(scope.tenantId, agent.id)).not.toBeNull();
});
