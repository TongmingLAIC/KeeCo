import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ArtifactService, FsBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { PgCoreMemoryProvider } from '@keeco/execution-plane';
import { SqlHandoffStore } from '@keeco/session';
import { LocalArtifactHandoff } from '../apps/api/src/local-artifact-handoff.js';
import { LocalMemoryHandoff } from '../apps/api/src/local-memory-handoff.js';
import { pgResourceHost } from './helpers/pg-resource-host.js';

it('moves original artifact and memory IDs between independently registered cloud accounts using their original owners', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-pg-handoff-'));
  const hosts: Awaited<ReturnType<typeof pgResourceHost>>[] = [];
  const memoryProviders: PgCoreMemoryProvider[] = [];
  try {
    const boot = async (name: string) => {
      const host = await pgResourceHost();
      hosts.push(host);
      const store = new SqlHandoffStore(postgresEngine(host.pool), { owner: 'account' });
      const governance = {
        verify: async ({ tenantId }: { tenantId: string }) => ({
          allowed: tenantId === host.owner.tenantId,
          policyRevision: 1
        })
      };
      const artifacts = new ArtifactService(
        new SqlArtifactMetaStore(postgresEngine(host.pool), postgresIsolatedEngine(host.pool)),
        new FsBlobStore(join(root, name))
      );
      const artifactHandoff = new LocalArtifactHandoff({
        store,
        artifacts,
        governance,
        nodeId: () => host.nodeId
      });
      const memory = new PgCoreMemoryProvider(host.pool);
      memoryProviders.push(memory);
      const memoryHandoff = new LocalMemoryHandoff({
        store,
        core: () => memory.core,
        bindAccess: (check) => memory.bindHandoffAccess(check),
        actor: async (actor) =>
          !actor || (actor.userId === host.owner.userId && actor.tenantId === host.owner.tenantId)
            ? host.owner
            : null,
        nodeId: () => host.nodeId,
        governance
      });
      return {
        ...host,
        store,
        artifacts,
        artifactHandoff,
        memory,
        memoryHandoff,
        scope: { kind: 'personal' as const, id: host.owner.accountId }
      };
    };
    const a = await boot('a'),
      b = await boot('b');
    const bytes = Buffer.from('original artifact body');
    const content = async function* () {
      yield bytes;
    };
    const original = (
      await a.artifacts.put({
        tenantId: a.owner.tenantId,
        createdBy: a.owner.userId,
        name: 'body.txt',
        mediaType: 'text/plain',
        content: content()
      })
    ).record;
    const artifact = await a.artifactHandoff.prepare(a.owner, original.id, b.nodeId);
    await expect(a.artifacts.remove(a.owner.tenantId, original.id)).rejects.toThrow(
      'frozen or sealed'
    );
    await b.artifactHandoff.stage(b.owner, artifact.record, artifact.snapshot);
    await b.artifactHandoff.stage(b.owner, artifact.record, artifact.snapshot);
    await expect(b.artifacts.get(b.owner.tenantId, original.id)).rejects.toThrow('not found');
    const sealed = await a.artifactHandoff.seal(artifact.record.transferId);
    await b.artifactHandoff.activate(b.owner, sealed.record, sealed.proof);
    await a.artifactHandoff.complete(sealed.record.transferId, sealed.proof);
    await b.artifactHandoff.complete(sealed.record.transferId, sealed.proof);
    const opened = await b.artifacts.open(b.owner.tenantId, original.id);
    const chunks: Buffer[] = [];
    for await (const chunk of opened.stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks)).toEqual(bytes);
    expect(opened.record.createdBy).toBe(b.owner.userId);
    expect(
      (
        await b.pool.query(
          "SELECT count(*) FROM artifacts WHERE status='available' AND created_by=$1",
          [b.owner.userId]
        )
      ).rows[0].count
    ).toBe('1');
    expect((await b.pool.query('SELECT * FROM artifact_handoff_staging')).rowCount).toBe(0);

    const first = await a.memory.core.save(a.principal, {
      commandId: 'first',
      scope: a.scope,
      title: 'Memory',
      body: 'one',
      enabled: false,
      private: true
    });
    await a.memory.core.save(a.principal, {
      commandId: 'second',
      scope: a.scope,
      id: first.id,
      expectedRevision: 1,
      title: 'Memory',
      body: 'two',
      enabled: false,
      private: true
    });
    const prepared = await a.memoryHandoff.prepare(a.owner, first.id, b.nodeId);
    await expect(
      a.memory.core.forget(a.principal, { commandId: 'late', scope: a.scope })
    ).rejects.toThrow('frozen or sealed');
    await b.memoryHandoff.stage(b.owner, prepared.record, prepared.snapshot);
    expect(await b.memory.core.current(b.principal, b.scope)).toBeNull();
    const memorySealed = await a.memoryHandoff.seal(prepared.record.transferId);
    await b.memoryHandoff.activate(b.owner, memorySealed.record, memorySealed.proof);
    await a.memoryHandoff.complete(memorySealed.record.transferId, memorySealed.proof);
    await b.memoryHandoff.complete(memorySealed.record.transferId, memorySealed.proof);
    expect(await b.memory.core.current(b.principal, b.scope)).toMatchObject({
      id: first.id,
      scope: b.scope,
      body: 'two',
      revision: 2,
      private: true
    });
    expect(await b.memory.core.history(b.principal, b.scope)).toHaveLength(2);
    expect((await b.memory.core.history(b.principal, b.scope))[1]?.memory.text).toBe('one');
    await expect(b.memory.core.current(a.principal, b.scope)).rejects.toThrow('memory_denied');
    a.memory.close();
    await a.memory.drain();
    a.memory.reopen();
    await expect(
      a.memory.core.forget(a.principal, { commandId: 'after-restart', scope: a.scope })
    ).rejects.toThrow('frozen or sealed');
    expect(
      (
        await b.memory.core.save(b.principal, {
          commandId: 'target',
          scope: b.scope,
          id: first.id,
          expectedRevision: 2,
          title: 'Memory',
          body: 'three',
          enabled: false,
          private: true
        })
      ).id
    ).toBe(first.id);
    expect(
      (await b.pool.query('SELECT owner_account_id FROM memory_records WHERE id=$1', [first.id]))
        .rows[0].owner_account_id
    ).toBe(b.owner.accountId);
    expect((await b.pool.query('SELECT * FROM memory_handoff_staging')).rowCount).toBe(0);
  } finally {
    for (const provider of memoryProviders) {
      provider.close();
      await provider.drain();
    }
    for (const host of hosts.reverse()) await host.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120000);
