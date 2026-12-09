import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteHandoffStore } from '@keeco/session';
import type { ScopedMemoryActor } from '@keeco/execution-plane';
import { LocalMemoryHandoff } from '../apps/api/src/local-memory-handoff.js';
import { openSqliteCoreMemory } from './helpers/local-stores.js';

it('moves complete memory versions under the original ID into an independently authorized empty scope', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-memory-handoff-'));
  const databases: SqliteDatabase[] = [];
  try {
    const boot = async (name: string) => {
      const db = await SqliteDatabase.open(join(root, `${name}.sqlite`));
      databases.push(db);
      const owner = {
        ...(await ensureTestLocalOwner(db)),
        pairingId: newEntityId(),
        grantId: newEntityId()
      };
      const scope = { kind: 'personal' as const, id: owner.ownerId };
      const principal = { user: { id: owner.userId, tenantId: owner.tenantId } };
      const core = await openSqliteCoreMemory<ScopedMemoryActor>(db, async (actor) =>
        actor.user?.id === owner.userId ? [{ ...scope, label: 'Personal', writable: true }] : []
      );
      const store = await openSqliteHandoffStore(db);
      const nodeId = newEntityId();
      const handoff = new LocalMemoryHandoff({
        store,
        core: () => core,
        bindAccess: (check) => core.authorityHandoff.bindAccess(check),
        actor: async () => owner,
        nodeId: () => nodeId,
        governance: { verify: async () => ({ allowed: true, policyRevision: 1 }) }
      });
      return { db, owner, scope, principal, core, store, nodeId, handoff };
    };
    const a = await boot('a'),
      b = await boot('b');
    const first = await a.core.save(a.principal, {
      commandId: 'first',
      scope: a.scope,
      title: 'Memory',
      body: 'one',
      enabled: false,
      private: true
    });
    await a.core.save(a.principal, {
      commandId: 'second',
      scope: a.scope,
      id: first.id,
      expectedRevision: 1,
      title: 'Memory',
      body: 'two',
      enabled: false,
      private: true
    });
    const prepared = await a.handoff.prepare(a.owner, first.id, b.nodeId);
    await expect(a.core.forget(a.principal, { commandId: 'late', scope: a.scope })).rejects.toThrow(
      'frozen or sealed'
    );
    await b.handoff.stage(b.owner, prepared.record, prepared.snapshot);
    expect(await b.core.current(b.principal, b.scope)).toBeNull();
    const sealed = await a.handoff.seal(prepared.record.transferId);
    await b.handoff.activate(b.owner, sealed.record, sealed.proof);
    await a.handoff.complete(sealed.record.transferId, sealed.proof);
    await b.handoff.complete(sealed.record.transferId, sealed.proof);
    expect(await b.core.current(b.principal, b.scope)).toMatchObject({
      id: first.id,
      scope: b.scope,
      body: 'two',
      revision: 2,
      private: true
    });
    expect(await b.core.history(b.principal, b.scope)).toHaveLength(2);
    expect((await b.core.history(b.principal, b.scope))[1]?.memory.text).toBe('one');
    await expect(
      a.core.forget(a.principal, { commandId: 'later', scope: a.scope })
    ).rejects.toThrow();
    const changed = await b.core.save(b.principal, {
      commandId: 'target-write',
      scope: b.scope,
      id: first.id,
      expectedRevision: 2,
      title: 'Memory',
      body: 'three',
      enabled: false,
      private: true
    });
    expect(changed.id).toBe(first.id);
    expect(changed.revision).toBe(3);
    const conflict = await a.core.scopes(a.principal);
    expect(conflict[0]?.id).toBe(a.owner.ownerId);
  } finally {
    for (const db of databases.reverse()) await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
