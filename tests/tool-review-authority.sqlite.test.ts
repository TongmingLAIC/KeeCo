import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  SqliteRunStore,
  buildExecutionBinding,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  permissionDigest
} from '@keeco/execution-plane';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

it('persists a risk review without granting access to the resource', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-task-scope-'));
  const db = await SqliteDatabase.open(join(directory, 'scope.sqlite'));
  try {
    const owner = await ensureTestLocalOwner(db),
      store = await SqliteRunStore.open(db);
    let folder = newEntityId();
    const storage = await SqliteCapabilityPermissionStorage.open(
      db,
      store,
      undefined,
      async () => folder
    );
    const ids = ['review.files.list', 'review.files.read', 'review.files.write', 'catalog.consult'];
    const catalog = ids.map((id, index) => ({
      id,
      capability: id,
      title: id,
      domain: 'files',
      registered: true,
      provider: { kind: 'builtin' as const, id: '@keeco/project-workspace', name: '工作目录' },
      ...(index < 2 ? { taskReadScope: 'session-folder' as const } : {}),
      sideEffect: index < 2 ? ('none' as const) : ('idempotent' as const),
      schema: { type: 'object', description: id }
    }));
    const permissions = new CapabilityPermissions(storage, () => catalog);
    const principal: ExecutionPrincipal = {
      tenantId: owner.tenantId,
      workspaceId: 'default',
      subject: { kind: 'user', id: owner.userId },
      source: 'http-session',
      delegatedBy: null
    };
    const budget = { maxCalls: 30, maxAttemptsPerCall: 1, runDeadlineMs: 600000 };
    const binding = buildExecutionBinding({
      principal,
      agent: null,
      model: null,
      // The reviewed write is registered but outside this run's sealed tools.
      tools: ids
        .filter((id) => id !== 'review.files.write')
        .map((capability) => ({
          capability,
          capabilityVersion: '1.0.0',
          plugin: null,
          operations: []
        })),
      skills: [],
      catalogCandidates: [
        { kind: 'skill', id: 'one', digest: '1'.repeat(64) },
        { kind: 'skill', id: 'two', digest: '2'.repeat(64) }
      ],
      budget,
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: '1'
    });
    const runId = newEntityId(),
      sessionId = newEntityId();
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: owner.tenantId,
      workspaceId: 'default',
      authority: 'test',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: 'read my folder',
      tools: ids,
      budget,
      binding,
      principal,
      history: null,
      now: new Date()
    });
    const row = (await store.getRun(runId))!;
    await db.query("UPDATE agent_runs SET status='running',input=?,approval_policy=? WHERE id=?", [
      JSON.stringify({
        ...row.input,
        sessionContext: { sessionId, sourceInputSeq: 1, answeringInputSeq: 1 }
      }),
      JSON.stringify({
        mode: 'on_risk',
        revision: 1,
        updatedAt: new Date().toISOString(),
        updatedBy: owner.userId
      }),
      runId
    ]);
    const run = (await store.getRun(runId))!;
    const approvals = new SqlRunToolApprovalPort(sqliteEngine(db));
    const capability = ids[2]!;
    const args = { path: 'src/Controller.java' };
    const offer = (await permissions.offer(run, capability, args))!;
    expect(await permissions.allows(owner.userId, offer, run, args, undefined, 'reviewed')).toBe(
      false
    );
    const record = await approvals.recordPendingApproval({
      runId,
      runtimeSessionId: sessionId,
      callId: 'reviewed',
      toolName: capability,
      argumentsDigest: 'a'.repeat(64),
      argumentsJson: JSON.stringify(args),
      reason: 'operation-confirmation',
      writerFence: 'test',
      policyRevision: 1,
      reviewedDecision: { id: newEntityId(), authorityDigest: permissionDigest(offer) },
      expiresAt: new Date(Date.now() + 60000)
    });
    expect(record.outcome).toBe('recorded');
    if (record.outcome === 'refused') throw new Error('expected reviewed record');
    expect(record.record.status).toBe('approved');
    expect(record.record.decidedBy).toMatch(/^policy:tool-review:/);
    expect(record.record.decidedBy).not.toBe(owner.userId);
    await expect(permissions.assertCall(run, capability, args, 'reviewed')).rejects.toThrow(
      'capability_permission_denied'
    );
    await expect(
      permissions.assertCall(run, capability, { path: 'other.txt' }, 'reviewed')
    ).rejects.toThrow();
    await expect(permissions.assertCall(run, capability, args, 'different-call')).rejects.toThrow();
    folder = newEntityId();
    await expect(permissions.assertCall(run, capability, args, 'reviewed')).rejects.toThrow();
    const manual = await approvals.recordPendingApproval({
      runId,
      runtimeSessionId: sessionId,
      callId: 'missing-grant',
      toolName: capability,
      argumentsDigest: 'b'.repeat(64),
      argumentsJson: JSON.stringify(args),
      reason: 'delegation-required',
      writerFence: 'test',
      policyRevision: 1,
      policySideEffect: 'none',
      expiresAt: new Date(Date.now() + 60000)
    });
    expect(manual.outcome !== 'refused' && manual.record.status).toBe('pending');
    await db.query('UPDATE agent_runs SET approval_policy=? WHERE id=?', [
      JSON.stringify({
        mode: 'always_ask',
        revision: 2,
        updatedAt: new Date().toISOString(),
        updatedBy: owner.userId
      }),
      runId
    ]);
    await expect(permissions.assertCall(run, capability, args, 'reviewed')).rejects.toThrow();
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
