import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  AgentAuthoringService,
  AgentAdmissionService,
  AgentLifecycleService,
  NativeAgentBuildService,
  CandidateConfigurationService,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import { newEntityId } from '@keeco/ids';
import { openSqliteAppStoreCatalog } from '@keeco/plugin-platform/resources';
import { AgentPublicationSource } from '@keeco/plugins/composition/bindings/agent.publication';
import { seedAgentSource } from './helpers/agent-source-evidence.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agent-source-guard-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'isolated.sqlite');
  const db = await SqliteDatabase.open(path);
  cleanup.push(() => db.close());
  const store = await openSqliteAgentPlatformStore(db);
  const seeded = await seedAgentSource(store);
  const writer = await openSqliteAgentPlatformStore(db);
  await db.query('CREATE TABLE test_consumer_receipts(value TEXT NOT NULL)');
  return {
    ...seeded,
    db,
    store,
    async publish() {
      const owner = { kind: 'account' as const, id: seeded.scope.userId };
      const catalog = await openSqliteAppStoreCatalog(db);
      const source = new AgentPublicationSource(catalog, store, {
        authorize: async () => true,
        owner: async (creation) => creation.creator
      });
      const built = await new NativeAgentBuildService(store, async () => true).build(seeded.scope, {
        agentId: seeded.agent.id,
        expectedDraftVersion: 1
      });
      const admitted = await new AgentAdmissionService(
        store,
        new CandidateConfigurationService(store),
        async () => true
      ).requestAdmission(seeded.scope, {
        agentId: seeded.agent.id,
        candidateId: built.candidate.id
      });
      const lifecycle = new AgentLifecycleService(store);
      const { release } = await lifecycle.publishRelease({
        tenantId: seeded.scope.tenantId,
        agentId: seeded.agent.id,
        revisionId: admitted.revision!.id,
        channel: 'stable',
        actor: seeded.scope.userId
      });
      const publication = await source.publish({
        owner,
        principal: {
          kind: 'account',
          accountId: owner.id,
          scope: seeded.scope,
          proof: { kind: 'session', sessionId: newEntityId() }
        },
        release,
        visibility: 'owner'
      });
      return {
        owner,
        source,
        publication,
        release,
        revoke: () =>
          new AgentLifecycleService(writer).revokeRelease({
            tenantId: seeded.scope.tenantId,
            releaseId: release.id,
            actor: seeded.scope.userId,
            reasonCode: 'consumer-revoked'
          })
      };
    },
    async change() {
      const draft = (await writer.getDraft(seeded.scope.tenantId, seeded.agent.id))!;
      await new AgentAuthoringService(writer).updateDraft({
        ...seeded.scope,
        agentId: seeded.agent.id,
        actor: seeded.scope.userId,
        expectedVersion: draft.version,
        spec: { ...draft.spec, instructions: { system: 'Changed independently.' } }
      });
    }
  };
}

it('retains the original Agent source through a consumer receipt without creating an installation', async () => {
  const w = await fixture();
  const agent = await w.store.getAgent(w.scope.tenantId, w.agent.id);
  expect(agent).toMatchObject({ id: w.agent.id, name: w.agent.name });
  await w.store.withReadCommitGuard!(w.scope.tenantId, async () => {
    expect(await w.store.getAgent(w.scope.tenantId, w.agent.id)).toEqual(agent);
    await w.db.query("INSERT INTO test_consumer_receipts VALUES ('accepted')");
  });
  expect((await w.db.query('SELECT * FROM test_consumer_receipts')).rows).toEqual([
    { value: 'accepted' }
  ]);
  expect(await w.store.listInstallations(w.scope.tenantId)).toEqual([]);
});

it.each([false, true])(
  'consumes the exact store publication without an old installation, retaining revocation at commit (%s)',
  async (revoke) => {
    const w = await fixture();
    const p = await w.publish();
    let release!: () => void;
    const changed = new Promise<void>((resolve) => {
      release = resolve;
    }).then(() => p.revoke());
    const consume = () =>
      p.source.withInstalledSource(
        p.owner,
        p.publication.item.id,
        p.publication.version.id,
        async (facts) => {
          expect(facts.release.id).toBe(p.release.id);
          expect(facts.revision.id).toBe(p.release.revisionId);
          expect(facts.decision.id).toBe(facts.revision.decisionId);
          expect(facts).not.toHaveProperty('installation');
          if (revoke) {
            release();
            await changed;
          }
          await w.db.query("INSERT INTO test_consumer_receipts VALUES ('prepared')");
        }
      );
    if (revoke) {
      await expect(consume()).rejects.toMatchObject({ code: 'sqlite_compare_and_swap_failed' });
      expect((await w.db.query('SELECT * FROM test_consumer_receipts')).rows).toEqual([]);
      await expect(
        p.source.resolveInstalled(p.owner, p.publication.item.id, p.publication.version.id)
      ).rejects.toMatchObject({ code: 'app_store_admission_denied' });
    } else {
      await consume();
      expect((await w.db.query('SELECT * FROM test_consumer_receipts')).rows).toEqual([
        { value: 'prepared' }
      ]);
    }
    expect(await w.store.listInstallations(w.scope.tenantId)).toEqual([]);
  }
);

it.each(['read', 'receipt'] as const)(
  'refuses a %s consumer after an independent Agent source change',
  async (mode) => {
    const w = await fixture();
    let change!: () => void;
    const changed = new Promise<void>((resolve) => {
      change = resolve;
    }).then(() => w.change());
    await expect(
      w.store.withReadCommitGuard!(w.scope.tenantId, async () => {
        const original = await w.store.getDraft(w.scope.tenantId, w.agent.id);
        change();
        await changed;
        if (mode === 'receipt')
          await w.db.query("INSERT INTO test_consumer_receipts VALUES ('stale')");
        return original;
      })
    ).rejects.toMatchObject({ code: 'sqlite_compare_and_swap_failed' });
    expect((await w.db.query('SELECT * FROM test_consumer_receipts')).rows).toEqual([]);
    expect((await w.store.getDraft(w.scope.tenantId, w.agent.id))?.spec.instructions.system).toBe(
      'Changed independently.'
    );
  }
);

it('rejects a source change in the consumer transaction and rolls its receipt back', async () => {
  const w = await fixture();
  const revision = 'SELECT revision FROM agent_publication_revisions WHERE tenant_id=?';
  const before = (await w.db.query(revision, [w.scope.tenantId])).rows;
  await expect(
    w.store.withReadCommitGuard!(w.scope.tenantId, () =>
      w.db.transaction([
        { sql: "INSERT INTO test_consumer_receipts VALUES ('stale')" },
        {
          sql: 'UPDATE agent_publication_revisions SET revision=revision+1 WHERE tenant_id=?',
          params: [w.scope.tenantId]
        }
      ])
    )
  ).rejects.toMatchObject({ code: 'sqlite_compare_and_swap_failed' });
  expect((await w.db.query('SELECT * FROM test_consumer_receipts')).rows).toEqual([]);
  expect((await w.db.query(revision, [w.scope.tenantId])).rows).toEqual(before);
});
