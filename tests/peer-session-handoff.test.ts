import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteSessionHandoff,
  openSqliteHandoffStore,
  openSqliteSessionStore
} from '@keeco/session';
import { LocalSessionHandoff } from '../apps/api/src/local-session-handoff.js';
it('moves the original session ID and authorized history without recreating source identities, inputs or Runs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-session-handoff-'));
  const databases: SqliteDatabase[] = [];
  try {
    const attachment = {
      resourceId: newEntityId(),
      resourceVersion: 1 as const,
      digest: 'sha256:' + 'a'.repeat(64),
      name: 'file.txt',
      mediaType: 'text/plain'
    };
    const boot = async (name: string) => {
      const db = await SqliteDatabase.open(join(root, `${name}.sqlite`));
      databases.push(db);
      const sessions = await openSqliteSessionStore(db);
      const store = await openSqliteHandoffStore(db);
      const owner = {
        ...(await ensureTestLocalOwner(db)),
        pairingId: newEntityId(),
        grantId: newEntityId()
      };
      const nodeId = newEntityId(),
        workspaceId = newEntityId();
      let stopped = true;
      let materialAvailable = false;
      const resource = await openSqliteSessionHandoff(db, sessions, {
        workspaceId,
        nodeId: () => nodeId,
        assertRunsStopped: async () => {
          if (!stopped) throw new Error('session_handoff_runs_unsettled');
        },
        assertMaterials: async (_actor, refs) => {
          if (!materialAvailable || refs[0]?.resourceId !== attachment.resourceId)
            throw new Error('session_handoff_material_unavailable');
        },
        capture: async (actor, id) => ({
          version: 1,
          resourceKind: 'session',
          resourceId: id,
          revision: 1,
          title: (await sessions.getSession(actor, id))!.title,
          contentRefs: [attachment],
          context: [
            {
              role: 'agent',
              text: 'Authorized historical answer',
              inputId: null,
              attachmentVersionIds: [attachment.resourceId]
            }
          ]
        })
      });
      const handoff = new LocalSessionHandoff({
        store,
        sessions: resource,
        nodeId: () => nodeId,
        governance: { verify: async () => ({ allowed: true, policyRevision: 1 }) }
      });
      return {
        db,
        sessions,
        store,
        owner,
        nodeId,
        workspaceId,
        handoff,
        setMaterial: () => {
          materialAvailable = true;
        },
        setStopped: (value: boolean) => {
          stopped = value;
        }
      };
    };
    const a = await boot('a'),
      b = await boot('b');
    const id = newEntityId();
    await a.sessions.createSession({
      sessionId: id,
      tenantId: a.owner.tenantId,
      workspaceId: a.workspaceId,
      ownerType: 'human',
      ownerId: a.owner.userId,
      title: 'History',
      now: new Date()
    });
    a.setStopped(false);
    await expect(a.handoff.prepare(a.owner, id, b.nodeId)).rejects.toThrow('runs_unsettled');
    a.setStopped(true);
    const prepared = await a.handoff.prepare(a.owner, id, b.nodeId);
    await expect(
      a.db.query('UPDATE sessions SET title=? WHERE id=?', ['illegal', id])
    ).rejects.toThrow('frozen_or_sealed');
    expect(prepared.record.manifest?.entries[1]).toMatchObject({
      resourceId: attachment.resourceId,
      disposition: 'external-authority'
    });
    await expect(b.handoff.stage(b.owner, prepared.record, prepared.snapshot)).rejects.toThrow(
      'material_unavailable'
    );
    b.setMaterial();
    await b.handoff.stage(b.owner, prepared.record, prepared.snapshot);
    expect(await b.sessions.getSession(b.owner, id)).toBeNull();
    const sealed = await a.handoff.seal(prepared.record.transferId);
    await b.handoff.activate(b.owner, sealed.record, sealed.proof);
    await a.handoff.complete(sealed.record.transferId, sealed.proof);
    await b.handoff.complete(sealed.record.transferId, sealed.proof);
    const moved = await b.sessions.getSession(b.owner, id);
    expect(moved).toMatchObject({
      id,
      ownerId: b.owner.userId,
      tenantId: b.owner.tenantId,
      workspaceId: b.workspaceId,
      mainRunId: null
    });
    expect(moved?.importOrigin?.context[0]?.text).toBe('Authorized historical answer');
    expect(moved?.importOrigin?.sourceSessionId).toBe(id);
    expect((await b.sessions.listMemberships(b.owner, id)).map((m) => m.principalId)).toEqual([
      b.owner.userId
    ]);
    expect((await b.db.query('SELECT id FROM session_inputs')).rows).toEqual([]);
    await b.db.query('UPDATE sessions SET title=? WHERE id=?', ['New title', id]);
    await expect(
      a.db.query('UPDATE sessions SET title=? WHERE id=?', ['late', id])
    ).rejects.toThrow('frozen_or_sealed');
  } finally {
    for (const db of databases.reverse()) await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
