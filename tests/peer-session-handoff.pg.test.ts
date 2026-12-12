import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { PgRunStore } from '@keeco/agent-runtime';
import { SqlHandoffStore, SqlSessionHandoff, pgSessionStore } from '@keeco/session';
import { LocalSessionHandoff } from '../apps/api/src/local-session-handoff.js';
import { postgresEngine } from '@keeco/storage';
import { pgResourceHost } from './helpers/pg-resource-host.js';

it('publishes original-ID session history atomically and fences all original PostgreSQL session writers', async () => {
  const hosts: Awaited<ReturnType<typeof pgResourceHost>>[] = [];
  try {
    const boot = async () => {
      const host = await pgResourceHost();
      hosts.push(host);
      const sessions = pgSessionStore(host.pool);
      const store = new SqlHandoffStore(postgresEngine(host.pool), { owner: 'account' });
      const runs = new PgRunStore(host.pool);
      const resources = new SqlSessionHandoff(postgresEngine(host.pool), sessions, {
        workspaceId: 'default',
        nodeId: () => host.nodeId,
        assertRunsStopped: (actor, id) =>
          runs.assertSessionAuthorityHandoffReady(actor.tenantId, id),
        assertMaterials: async (_actor, refs) => {
          if (refs.length) throw new Error('session_handoff_material_unavailable');
        },
        capture: async (actor, id) => ({
          version: 1,
          resourceKind: 'session',
          resourceId: id,
          revision: 1,
          title: (await sessions.getSession(actor, id))!.title,
          contentRefs: [],
          context: [
            {
              role: 'agent',
              text: 'Authorized historical answer',
              inputId: null,
              attachmentVersionIds: []
            }
          ]
        })
      });
      const handoff = new LocalSessionHandoff({
        store,
        sessions: resources,
        nodeId: () => host.nodeId,
        governance: { verify: async () => ({ allowed: true, policyRevision: 1 }) }
      });
      return {
        ...host,
        sessions,
        store,
        handoff
      };
    };
    const a = await boot(),
      b = await boot();
    const id = newEntityId();
    await a.sessions.createSession({
      sessionId: id,
      tenantId: a.owner.tenantId,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: a.owner.userId,
      title: 'Original',
      now: new Date()
    });
    const runId = newEntityId(),
      callId = newEntityId(),
      taskId = newEntityId();
    await a.pool.query(
      `INSERT INTO agent_runs
      (id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id)
      VALUES($1,$2,'default','isolated-test',$1,$1,'running','{}','{}','{}',1,'{"active":false}','{}',now(),now(),$3)`,
      [runId, a.owner.tenantId, id]
    );
    await expect(a.handoff.prepare(a.owner, id, b.nodeId)).rejects.toThrow('runs_unsettled');
    await a.pool.query("UPDATE agent_runs SET status='succeeded' WHERE id=$1", [runId]);
    await a.pool.query(
      `INSERT INTO agent_calls
      (id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,attempt_count,side_effect,created_at,updated_at)
      VALUES($1,$2,$3,'tool','unknown','isolated-tool','1','{}',$1,1,1,'external',now(),now())`,
      [callId, runId, taskId]
    );
    await expect(a.handoff.prepare(a.owner, id, b.nodeId)).rejects.toThrow(
      'reconciliation_required'
    );
    await a.pool.query("UPDATE agent_calls SET status='succeeded' WHERE id=$1", [callId]);
    const prepared = await a.handoff.prepare(a.owner, id, b.nodeId);
    await expect(
      a.pool.query("UPDATE agent_runs SET status='running' WHERE id=$1", [runId])
    ).rejects.toThrow('authority_frozen_or_sealed');
    await expect(
      a.pool.query("UPDATE agent_calls SET status='unknown' WHERE id=$1", [callId])
    ).rejects.toThrow('authority_frozen_or_sealed');
    await expect(
      a.pool.query('UPDATE sessions SET title=$1 WHERE id=$2', ['stale', id])
    ).rejects.toThrow('authority_frozen_or_sealed');
    await expect(
      a.pool.query('DELETE FROM session_memberships WHERE session_id=$1', [id])
    ).rejects.toThrow('authority_frozen_or_sealed');
    await b.handoff.stage(b.owner, prepared.record, prepared.snapshot);
    expect(await b.sessions.getSession(b.owner, id)).toBeNull();
    // Even an internal writer cannot publish the target identity before activation.
    await expect(
      b.sessions.createSession({
        sessionId: id,
        tenantId: b.owner.tenantId,
        workspaceId: 'default',
        ownerType: 'human',
        ownerId: b.owner.userId,
        title: 'Premature',
        now: new Date()
      })
    ).rejects.toThrow('authority_frozen_or_sealed');
    const sealed = await a.handoff.seal(prepared.record.transferId);
    await b.pool
      .query(`CREATE FUNCTION isolated_session_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated session activation failure'; END $$;
      CREATE TRIGGER isolated_session_failure BEFORE INSERT ON session_memberships FOR EACH ROW EXECUTE FUNCTION isolated_session_failure()`);
    await expect(b.handoff.activate(b.owner, sealed.record, sealed.proof)).rejects.toThrow(
      'isolated session activation failure'
    );
    expect(await b.sessions.getSession(b.owner, id)).toBeNull();
    expect((await b.store.read(sealed.record.transferId))?.phase).toBe('source-sealed');
    await b.pool.query('DROP TRIGGER isolated_session_failure ON session_memberships');
    await b.handoff.activate(b.owner, sealed.record, sealed.proof);
    await a.handoff.complete(sealed.record.transferId, sealed.proof);
    await b.handoff.complete(sealed.record.transferId, sealed.proof);
    const target = await b.sessions.getSession(b.owner, id);
    expect(target).toMatchObject({
      id,
      ownerId: b.owner.userId,
      title: 'Original',
      importOrigin: {
        sourceDeviceId: a.nodeId,
        sourceSessionId: id,
        context: [{ text: 'Authorized historical answer' }]
      }
    });
    expect((await b.sessions.listMemberships(b.owner, id)).map((m) => m.principalId)).toEqual([
      b.owner.userId
    ]);
    for (const table of ['session_inputs', 'agent_runs', 'session_goals', 'session_questions'])
      expect(
        (await b.pool.query(`SELECT count(*) FROM ${table} WHERE session_id=$1`, [id])).rows[0]
          .count
      ).toBe('0');
    await b.pool.query('UPDATE sessions SET title=$1 WHERE id=$2', ['Continued', id]);
    expect((await b.sessions.getSession(b.owner, id))?.title).toBe('Continued');
    await expect(
      a.pool.query('UPDATE sessions SET title=$1 WHERE id=$2', ['late', id])
    ).rejects.toThrow('authority_frozen_or_sealed');
    expect((await b.pool.query('SELECT * FROM session_handoff_staging')).rowCount).toBe(0);
  } finally {
    for (const host of hosts.reverse()) await host.close();
  }
}, 120000);
