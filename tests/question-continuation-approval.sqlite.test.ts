import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteAuthorityCeilingSource } from '@keeco/identity';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { PgMirroringSessionLedgerQueries } from '@keeco/agent-runtime/portable';
import { SqliteSessionStore } from '@keeco/session';
import { SqliteSessionDelegationStore } from '@keeco/session/portable';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  createRunToolApprovalPolicy,
  createSessionApprovalPolicy
} from '@keeco/execution-plane';
import { browserNativeToolSpecs } from '../apps/api/src/interaction-compose.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

it('opens and reads pages after consecutive answers under the original interactive task permission', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-answer-approval-'));
  const db = await SqliteDatabase.open(join(directory, 'authority.sqlite'));
  try {
    const { userId, ownerId, tenantId } = await ensureTestLocalOwner(db);
    const authority = await (
      await SqliteAuthorityCeilingSource.open(db)
    ).ceiling({
      subject: { kind: 'local-owner', ownerId },
      workspaceId: 'default'
    });
    if (!authority.ok || !authority.facts.localOwnerAuthentication)
      throw new Error('missing owner proof');
    const sessionId = newEntityId();
    const sessions = new SqliteSessionStore(db, {
      bindSessionRun: async () => ({ outcome: 'bound' })
    });
    await sessions.initialize();
    await new SqliteSessionDelegationStore(db).initialize();
    await sessions.createSession({
      sessionId,
      tenantId,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: userId,
      title: 'Browser research',
      now: new Date()
    });
    const runs = await SqliteRunStore.open(db, {
      sessions: new PgMirroringSessionLedgerQueries(db)
    });
    const catalog = browserNativeToolSpecs().map((tool) => ({
      ...tool,
      capability: tool.id,
      domain: 'browser',
      title: tool.id,
      registered: true
    }));
    const storage = await SqliteCapabilityPermissionStorage.open(db, runs);
    const permissions = new CapabilityPermissions(storage, () => catalog);
    const policy = createRunToolApprovalPolicy(runs, createSessionApprovalPolicy({}), permissions);
    const ids = [newEntityId(), newEntityId(), newEntityId()];
    for (const [index, runId] of ids.entries()) {
      const prior = ids[index - 1];
      const questionId = newEntityId(),
        inputId = newEntityId();
      const principal = {
        tenantId,
        workspaceId: 'default',
        subject: { kind: 'user' as const, id: userId },
        source: prior ? ('automation' as const) : ('trusted-local' as const),
        localOwnerAuthentication: authority.facts.localOwnerAuthentication,
        delegatedBy: null
      };
      const sessionContext = {
        sessionId,
        sourceInputSeq: 1,
        answeringInputSeq: index + 1,
        policyRevision: 0,
        digest: 'test',
        sections: [],
        ...(prior ? { continuationRunId: prior, questionResponseMode: 'continue' as const } : {})
      };
      await runs.submitRun({
        runId,
        taskId: newEntityId(),
        tenantId,
        workspaceId: 'default',
        authority: 'test',
        idempotencyKey: `session-input:${inputId}`,
        idempotencyDigest: inputId,
        budget: { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
        prompt: 'Read the public pages',
        tools: catalog.map((tool) => tool.id),
        approvalMode: 'full_access',
        principal,
        binding: null,
        history: null,
        now: new Date()
      });
      await db.query(
        `UPDATE agent_runs SET input=json_set(input,'$.sessionContext',json(?)),
        session_id=?,session_stop_epoch=0,run_role=?,status=? WHERE id=?`,
        [
          JSON.stringify(sessionContext),
          sessionId,
          prior ? 'continuation' : 'root',
          index === ids.length - 1 ? 'running' : 'succeeded',
          runId
        ]
      );
      await db.query(
        `INSERT INTO session_inputs(id,tenant_id,session_id,input_seq,kind,actor_type,actor_id,
        authority_ceiling,content,claim,created_at,updated_at) VALUES(?,?,?,?,'advance',?,?,?,?,?,0,0)`,
        [
          inputId,
          tenantId,
          sessionId,
          index + 1,
          prior ? 'service' : 'human',
          prior ? 'delegation' : userId,
          JSON.stringify(prior ? { continuationRunId: prior } : {}),
          JSON.stringify(prior ? { questionId } : {}),
          JSON.stringify({ claimedByRun: runId })
        ]
      );
      if (prior)
        await db.query(
          `INSERT INTO session_questions(tenant_id,session_id,question_id,question,blocking,
          asked_by_run,source_input_seq,status,follow_up_requested,follow_up_input_id,created_at)
          VALUES(?,?,?,'Which topic?','run',?,?,'answered',1,?,0)`,
          [tenantId, sessionId, questionId, index === 1 ? null : prior, index, inputId]
        );
    }

    const runId = ids[2]!;
    const checkCall = (toolName: string, args: Record<string, unknown>) =>
      policy({
        runId,
        tenantId,
        callId: newEntityId(),
        capabilityId: toolName,
        toolName,
        arguments: args,
        sideEffect: catalog.find((tool) => tool.id === toolName)!.sideEffect,
        signal: new AbortController().signal
      });
    const open = () => checkCall('browser.open', { url: 'https://example.org/search?q=AgentOS' });
    expect(await open()).toMatchObject({ kind: 'allow' });
    expect(await checkCall('browser.read', { budgetChars: 12000 })).toMatchObject({
      kind: 'allow'
    });
    expect(await checkCall('browser.open', { url: 'https://example.com/' })).toMatchObject({
      kind: 'allow'
    });
    expect(await permissions.records(userId)).toHaveLength(3);

    await db.query(
      "UPDATE agent_runs SET input=json_set(input,'$.approvalMode','on_demand') WHERE id=?",
      [runId]
    );
    expect(await open()).toMatchObject({ kind: 'ask' });
    await db.query(
      "UPDATE agent_runs SET input=json_set(input,'$.approvalMode','on_demand') WHERE id=?",
      [ids[0]!]
    );
    await runs.changeApprovalMode!({
      runId,
      mode: 'full_access',
      expectedRevision: 0,
      principal: {
        tenantId,
        workspaceId: 'default',
        subject: { kind: 'user', id: userId },
        source: 'trusted-local',
        delegatedBy: null
      },
      now: new Date()
    });
    expect(await open()).toMatchObject({ kind: 'allow' });
    // An automated task asking a question cannot acquire interactive full access.
    await db.query(
      "UPDATE agent_runs SET input=json_set(input,'$.principal.source','automation') WHERE id=?",
      [ids[0]!]
    );
    expect(await open()).toMatchObject({ kind: 'ask', approvalReason: 'delegation-required' });
    await db.query(
      "UPDATE agent_runs SET input=json_set(input,'$.principal.source','trusted-local') WHERE id=?",
      [ids[0]!]
    );
    await db.query(
      "UPDATE agent_runs SET input=json_remove(input,'$.principal.localOwnerAuthentication') WHERE id=?",
      [ids[1]!]
    );
    expect(await open()).toMatchObject({ kind: 'ask', approvalReason: 'delegation-required' });
    await db.query(
      "UPDATE agent_runs SET input=json_set(input,'$.principal.localOwnerAuthentication',json(?)) WHERE id=?",
      [JSON.stringify(authority.facts.localOwnerAuthentication), ids[1]!]
    );
    expect(await open()).toMatchObject({ kind: 'allow' });
    // Keep the claimed run and the original question bound to the same answer.
    await db.query('UPDATE session_questions SET follow_up_input_id=? WHERE asked_by_run=?', [
      newEntityId(),
      ids[1]!
    ]);
    expect(await open()).toMatchObject({ kind: 'ask', approvalReason: 'delegation-required' });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
