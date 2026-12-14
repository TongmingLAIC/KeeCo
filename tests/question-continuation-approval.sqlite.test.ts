import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { SqliteDatabase } from '@keeco/storage';
import { buildExecutionBinding, SqliteRunStore } from '@keeco/agent-runtime';
import { PgMirroringSessionLedgerQueries } from '@keeco/agent-runtime/portable';
import { openSqliteSessionStore } from '@keeco/session';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  createRunToolApprovalPolicy,
  createSessionApprovalPolicy
} from '@keeco/execution-plane';
import { browserNativeToolSpecs } from '../apps/api/src/interaction-compose.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { applySessionDelegationSchema } from '@keeco/local-schema';
import { permissionControl } from './helpers/permission-policy.js';

it('opens and reads pages after consecutive answers under the original interactive task permission', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-answer-approval-'));
  const db = await SqliteDatabase.open(join(directory, 'authority.sqlite'));
  try {
    const { userId, ownerId, tenantId } = await ensureTestLocalOwner(db);
    const authority = await (
      await openSqliteAuthorityCeilingSource(db)
    ).ceiling({
      subject: { kind: 'local-owner', ownerId },
      workspaceId: 'default'
    });
    if (!authority.ok || !authority.facts.localOwnerAuthentication)
      throw new Error('missing owner proof');
    const sessionId = newEntityId();
    const sessions = await openSqliteSessionStore(db);
    await applySessionDelegationSchema(db);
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
    const catalog = [
      ...browserNativeToolSpecs().map(({ effects, ...tool }) => ({
        ...tool,
        ...(effects ? { effects } : {}),
        provider: { id: 'browser-use', name: 'Browser', kind: 'builtin' as const },
        domain: 'browser'
      })),
      {
        id: 'report.html',
        provider: { id: '@keeco/research', name: 'Research', kind: 'builtin' as const },
        domain: 'research',
        schema: { type: 'object' },
        sideEffect: 'idempotent' as const
      },
      {
        id: 'files.read',
        provider: { id: '@keeco/files', name: 'Files', kind: 'builtin' as const },
        domain: 'files',
        schema: { type: 'object' },
        sideEffect: 'none' as const
      }
    ].map((tool) => ({ ...tool, capability: tool.id, title: tool.id, registered: true }));
    const storage = await SqliteCapabilityPermissionStorage.open(db, runs);
    const permissions = new CapabilityPermissions(storage, () => catalog);
    const policy = createRunToolApprovalPolicy(
      runs,
      createSessionApprovalPolicy({}),
      permissions,
      permissionControl
    );
    const ids = [newEntityId(), newEntityId(), newEntityId()];
    const budget = { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 };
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
        budget,
        prompt: 'Read the public pages',
        tools: catalog.map((tool) => tool.id),
        approvalMode: 'full_access',
        principal,
        binding: buildExecutionBinding({
          principal,
          agent: null,
          model: null,
          tools: catalog.map(({ id }) => ({
            capability: id,
            capabilityVersion: '1.0.0',
            plugin: null,
            operations: []
          })),
          skills: [],
          budget,
          targetRequirements: {
            networkPolicy: null,
            deploymentTarget: null,
            sandboxProvider: null
          },
          compilerVersion: '1'
        }),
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
        authority_ceiling,content,claim,created_at,updated_at) VALUES(?,?,?,?,'advance',?,?,?,?,?,'1970-01-01T00:00:00.000Z','1970-01-01T00:00:00.000Z')`,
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
          VALUES(?,?,?,'Which topic?','run',?,?,'answered',1,?,'1970-01-01T00:00:00.000Z')`,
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

    // Both effectful tools and tab reads use the same original task authority.
    // All three runs start in Auto-review, without a separate capability grant.
    await db.query(
      "UPDATE agent_runs SET input=json_set(input,'$.approvalMode','on_risk') WHERE session_id=?",
      [sessionId]
    );
    const run = (await runs.getRun(runId))!;
    const review = vi.fn<() => Promise<{ choice: 'allow' | 'ask' | 'deny'; reason: string }>>(
      async () => ({ choice: 'allow', reason: 'Within the task' })
    );
    const autoReview = (
      toolName: string,
      args: Record<string, unknown> = {},
      mandatoryReason?: string
    ) =>
      policy({
        runId,
        tenantId,
        callId: newEntityId(),
        toolName,
        capabilityId: toolName,
        arguments: args,
        sideEffect: catalog.find((tool) => tool.id === toolName)!.sideEffect,
        signal: new AbortController().signal,
        review,
        ...(mandatoryReason ? { mandatoryReason } : {})
      });
    const page = { url: 'https://example.org/search?q=AgentOS' };
    expect(await autoReview('browser.open', page)).toMatchObject({ kind: 'allow' });
    expect(await autoReview('report.html')).toMatchObject({ kind: 'allow' });
    expect(await autoReview('browser.tabs')).toMatchObject({ kind: 'allow' });
    expect(await autoReview('browser.read', { budgetChars: 12000 })).toMatchObject({
      kind: 'allow'
    });
    // Opening a tab changes only the session's own working surface, so it is not reviewed.
    expect(review).toHaveBeenCalledTimes(1);
    review.mockResolvedValueOnce({ choice: 'ask', reason: 'Check the report' });
    expect(await autoReview('report.html')).toMatchObject({
      kind: 'ask',
      approvalReason: 'operation-confirmation',
      reason: 'Check the report'
    });
    review.mockResolvedValueOnce({ choice: 'deny', reason: 'Outside the requested work' });
    expect(await autoReview('report.html')).toMatchObject({
      kind: 'deny',
      reason: 'Outside the requested work'
    });
    expect(await autoReview('browser.open', page, 'Host requires approval')).toMatchObject({
      kind: 'ask',
      approvalReason: 'mandatory-confirmation'
    });
    const files = (await permissions.offer(run, 'files.read', {}))!;
    expect(await permissions.allows(userId, files, run, {})).toBe(true);

    // An archived browser grant cannot supplement today's session policy.
    const grantId = newEntityId();
    const sourceCallId = newEntityId();
    const offer = (await permissions.offer(run, 'browser.open', page))!;
    await db.query(
      `INSERT INTO capability_task_delegations
      (id,run_id,executor_key,capability,scope,settings_revision,policy_revision,source_call_id,created_at,resource_key)
      VALUES(?,?,?,?,?,?,?,?,?,'')`,
      [
        grantId,
        runId,
        offer.executorKey,
        offer.capability,
        JSON.stringify({
          ...offer.scope,
          browserPublicOpen: { expiresAt: new Date(Date.now() + 60_000).toISOString() }
        }),
        offer.settingsRevision ?? 0,
        0,
        sourceCallId,
        new Date().toISOString()
      ]
    );
    expect(await permissions.matchesTaskGrant(run, offer, page)).toBe(false);
    expect(await permissions.matchesTaskGrant(run, offer, { ...page, attachRef: 'shared' })).toBe(
      false
    );
    await permissions.revokeTaskDelegation(userId, grantId, sourceCallId);
    expect(await permissions.matchesTaskGrant(run, offer, page)).toBe(false);

    await db.query(
      "INSERT INTO account_capability_settings(owner_id,executor_key,capability,enabled,revision,mode,updated_at) VALUES (?,'system:keeco','browser.open',0,1,'deny',?)",
      [ownerId, new Date().toISOString()]
    );
    expect(await autoReview('browser.open', page)).toMatchObject({ kind: 'allow' });

    // A false continuation requires a direct confirmation.
    await db.query(
      "UPDATE agent_runs SET input=json_set(input,'$.principal.source','automation') WHERE id=?",
      [ids[0]!]
    );
    expect(await autoReview('browser.open', page)).toMatchObject({
      kind: 'ask',
      approvalReason: 'mandatory-confirmation'
    });
    expect(review).toHaveBeenCalledTimes(3);
    await db.query(
      "UPDATE agent_runs SET input=json_set(input,'$.principal.source','trusted-local') WHERE id=?",
      [ids[0]!]
    );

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
    expect(await open()).toMatchObject({ kind: 'ask', approvalReason: 'mandatory-confirmation' });
    await db.query(
      "UPDATE agent_runs SET input=json_set(input,'$.principal.source','trusted-local') WHERE id=?",
      [ids[0]!]
    );
    await db.query(
      "UPDATE agent_runs SET input=json_remove(input,'$.principal.localOwnerAuthentication') WHERE id=?",
      [ids[1]!]
    );
    expect(await open()).toMatchObject({ kind: 'ask', approvalReason: 'mandatory-confirmation' });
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
    expect(await open()).toMatchObject({ kind: 'ask', approvalReason: 'mandatory-confirmation' });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
