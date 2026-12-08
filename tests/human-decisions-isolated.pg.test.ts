import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { PgRunStore } from '@keeco/agent-runtime';
import { HumanDecisions } from '@keeco/plugin-platform';
import { postgresEngine } from '@keeco/storage';
import { AGENT_COMPLETION_DECISION } from '@keeco/harness';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';

it('shares historical preferences and durable decision authority across PostgreSQL hosts', async () => {
  const world = await cloudCredentialWorld();
  try {
    const registered = await world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'decisions@example.test', password: 'decision-password-123' }
    });
    expect(registered.statusCode, registered.body).toBe(201);
    const cookie = world.cookieOf(registered);
    const accountId = registered.json().accountId as string;
    const owner = (
      await world.pool.query(
        'SELECT u.id,u.tenant_id FROM identity_users u JOIN identity_accounts a ON a.owner_user_id=u.id WHERE a.id=$1',
        [accountId]
      )
    ).rows[0]!;
    const actor = { accountId, userId: String(owner.id), tenantId: String(owner.tenant_id) };
    const store = new PgRunStore(world.pool);
    const first = new HumanDecisions(postgresEngine(world.pool), store, undefined, 'account');
    const second = new HumanDecisions(postgresEngine(world.pool), store, undefined, 'account');
    expect(
      (
        await world.app.inject({
          url: '/api/v1/account/decision-preferences',
          headers: { cookie }
        })
      ).statusCode
    ).toBe(404);
    const initial = await first.readAccountPreferences(actor);
    const saved = await first.setAccountPreferences(actor, { ...initial, completion: 'human' });
    const writes = await Promise.allSettled(
      [first, second].map((host) =>
        host.setAccountPreferences(actor, { ...saved, recovery: 'human' })
      )
    );
    expect(writes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(writes.filter((result) => result.status === 'rejected')).toHaveLength(1);
    await expect(
      first.readAccountPreferences({ ...actor, accountId: newEntityId() })
    ).rejects.toThrow('decision_not_found');

    const sessionId = newEntityId(),
      runId = newEntityId(),
      runtimeId = newEntityId(),
      workspaceId = newEntityId();
    await world.pool.query(
      'INSERT INTO sessions(id,tenant_id,workspace_id,owner_id) VALUES($1,$2,$3,$4)',
      [sessionId, actor.tenantId, workspaceId, actor.userId]
    );
    await world.pool.query(
      "INSERT INTO session_memberships(id,session_id,tenant_id,principal_type,principal_id,role,history_grant) VALUES($1,$2,$3,'human',$4,'owner',true)",
      [newEntityId(), sessionId, actor.tenantId, actor.userId]
    );
    expect(await second.preferences(sessionId)).toMatchObject({
      completion: 'human',
      recovery: 'human',
      revision: 2
    });
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: actor.tenantId,
      workspaceId,
      authority: 'local',
      idempotencyKey: 'decision-conformance',
      idempotencyDigest: 'decision-conformance',
      prompt: 'Decision storage conformance',
      tools: [],
      budget: { maxCalls: 20, maxAttemptsPerCall: 3, runDeadlineMs: 3600_000 },
      binding: null,
      principal: {
        tenantId: actor.tenantId,
        workspaceId,
        subject: { kind: 'user', id: actor.userId },
        source: 'http-session',
        delegatedBy: null
      },
      history: null,
      now: new Date()
    });
    await world.pool.query(
      "UPDATE agent_runs SET input=input || jsonb_build_object('sessionContext',jsonb_build_object('sessionId',$2::text,'sourceInputSeq',0)),session_id=$2,session_stop_epoch=0,status='running' WHERE id=$1",
      [runId, sessionId]
    );
    await world.pool.query(
      'INSERT INTO agent_session_mappings(run_id,runtime_session_id,tenant_id,conversation_id,publication_id,generation_id,writer_fence) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [runId, runtimeId, actor.tenantId, sessionId, newEntityId(), 'test-generation', 'test-fence']
    );
    const input = {
      decisionId: newEntityId(),
      sessionId: runtimeId,
      request: {
        point: AGENT_COMPLETION_DECISION,
        occurrence: 'completion:1',
        turn: 1,
        step: 1,
        state: {},
        candidates: ['complete', 'continue', 'block']
      },
      binding: {
        point: {
          id: AGENT_COMPLETION_DECISION,
          version: '1',
          choices: ['complete', 'continue', 'block']
        },
        policy: {
          version: 'human-2',
          provider: { id: first.provider.id, version: '1' },
          mode: 'enforce' as const,
          timeoutMs: 5000,
          maxContinuations: 10
        }
      },
      signal: new AbortController().signal
    };
    expect(await first.provider.evaluate(input)).toMatchObject({ status: 'pending' });
    const pending = (await second.list(sessionId, actor))[0]!;
    const path = `/api/v1/sessions/${sessionId}/human-decisions`;
    expect((await world.app.inject({ url: path })).statusCode).toBe(401);
    const visible = await world.app.inject({ url: path, headers: { cookie } });
    expect(visible.statusCode, visible.body).toBe(200);
    expect(visible.json()).toMatchObject({ items: [{ id: pending.id, status: 'pending' }] });
    await expect(
      second.answer(
        sessionId,
        pending.id,
        { ...actor, accountId: newEntityId() },
        { digest: pending.digest, choice: 'complete' }
      )
    ).rejects.toThrow('decision_not_found');
    const answers = await Promise.all(
      [first, second].map((host) =>
        host.answer(sessionId, pending.id, actor, { digest: pending.digest, choice: 'complete' })
      )
    );
    expect(answers.map((answer) => answer.duplicate).sort()).toEqual([false, true]);
    expect(await second.provider.evaluate(input)).toMatchObject({
      status: 'resolved',
      choice: 'complete',
      respondent: { accountId }
    });
    await expect(
      first.answer(sessionId, pending.id, actor, { digest: pending.digest, choice: 'continue' })
    ).rejects.toThrow('decision_answer_conflict');
    await world.pool.query("UPDATE identity_accounts SET status='disabled' WHERE id=$1", [
      accountId
    ]);
    await expect(second.list(sessionId, actor)).rejects.toThrow('decision_owner_unavailable');
  } finally {
    await world.close();
  }
}, 60_000);
