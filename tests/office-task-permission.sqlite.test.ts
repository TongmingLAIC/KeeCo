import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  buildExecutionBinding,
  SqliteRunStore,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import { openSqliteLocalOwnerStore } from '@keeco/identity';
import { SecretsAccess } from '@keeco/secrets';
import { DOCUMENT_TASK_OPERATIONS } from '@keeco/office/task-policy';
import { newEntityId } from '@keeco/ids';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  permissionDigest
} from '@keeco/execution-plane';
import { SecretsAccessOutboundSealer } from '../apps/api/src/outbound-enrollment.js';

it('retains independent document decisions across SQLite close and reopen and selective revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-document-task-sqlite-'));
  const key = randomBytes(32);
  const options = {
    admissionRuns: true,
    hostKey: {
      id: 'isolated-document-scope',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated-document-scope', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let db: SqliteDatabase | undefined;
  try {
    db = await SqliteDatabase.open(join(root, 'authority.sqlite'));
    const owners = await openSqliteLocalOwnerStore(db, {
      sessionTtlMs: 600000,
      deviceName: 'isolated test',
      sealer: new SecretsAccessOutboundSealer(new SecretsAccess(options.hostKey))
    });
    const owner = await owners.ensure();
    const catalog = DOCUMENT_TASK_OPERATIONS.map((operation) => ({
      id: `office.${operation}`,
      title: operation,
      domain: '办公文档',
      capability: `office.${operation}`,
      schema: { type: 'object' },
      registered: true,
      sideEffect: 'idempotent' as const
    }));
    const runId = newEntityId(),
      sessionId = newEntityId();
    const principal: ExecutionPrincipal = {
      tenantId: owner.tenantId,
      workspaceId: 'default',
      subject: { kind: 'user', id: owner.userId },
      source: 'http-session',
      delegatedBy: null
    };
    const budget = { maxCalls: 30, maxAttemptsPerCall: 1, runDeadlineMs: 600000 };
    let runs = await SqliteRunStore.open(db);
    await runs.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: owner.tenantId,
      workspaceId: 'default',
      authority: 'isolated-permission-ledger',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: 'Permission transaction test without a model',
      tools: ['office.create'],
      budget,
      binding: buildExecutionBinding({
        principal,
        agent: null,
        model: null,
        tools: [
          { capability: 'office.create', capabilityVersion: '1.0.0', plugin: null, operations: [] }
        ],
        skills: [],
        budget,
        targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
        compilerVersion: '1'
      }),
      principal,
      history: null,
      now: new Date()
    });
    let run = (await runs.getRun(runId))!;
    run.input.sessionContext = {
      sessionId,
      sourceInputSeq: 1,
      answeringInputSeq: 1
    } as NonNullable<typeof run.input.sessionContext>;
    await db.query("UPDATE agent_runs SET status='running',input=?,approval_policy=? WHERE id=?", [
      JSON.stringify(run.input),
      JSON.stringify({
        mode: 'on_demand',
        revision: 1,
        updatedAt: new Date().toISOString(),
        updatedBy: owner.userId
      }),
      runId
    ]);
    run = (await runs.getRun(runId))!;
    // Apply the actual historical migrations, stopping before the new resource key.
    const beforeUpgrade = db;
    await expect(
      SqliteCapabilityPermissionStorage.open(
        {
          query: db.query.bind(db),
          transaction: db.transaction.bind(db),
          transact: db.transact.bind(db),
          coordinate: db.coordinate.bind(db),
          migrate: async (domain, version, statements) => {
            if (domain === 'capability-permissions' && version === 7)
              throw new Error('stop-before-resource-migration');
            return beforeUpgrade.migrate(
              domain,
              version,
              statements.map(({ params, ...statement }) => ({
                ...statement,
                ...(params ? { params: [...params] } : {})
              }))
            );
          }
        },
        runs
      )
    ).rejects.toThrow('stop-before-resource-migration');
    const legacyId = newEntityId();
    await db.query('INSERT INTO capability_task_delegations VALUES(?,?,?,?,?,?,?,?,?)', [
      legacyId,
      runId,
      'builtin:assistant',
      'files.read',
      JSON.stringify({ kind: 'resources', contextIds: [owner.userId] }),
      0,
      1,
      'legacy-read',
      new Date().toISOString()
    ]);
    let storage = await SqliteCapabilityPermissionStorage.open(db, runs);
    expect(
      (await db.query('SELECT id,resource_key FROM capability_task_delegations')).rows
    ).toEqual([{ id: legacyId, resource_key: '' }]);
    expect(await storage.taskGrant(runId, 'builtin:assistant', 'files.read')).not.toBeNull();
    let permissions = new CapabilityPermissions(storage, () => catalog);
    const approvals = new SqlRunToolApprovalPort(sqliteEngine(db));
    const saved: {
      id: string;
      callId: string;
      offerDigest: string;
      args: { arguments: { format: string; title: string } };
    }[] = [];
    for (const format of ['docx', 'xlsx', 'pptx', 'markdown', 'text', 'code']) {
      const callId = `create-${format}`;
      const args = { arguments: { format, title: 'Isolated document' } };
      const offer = (await permissions.offer(run, 'office.create', args))!;
      expect(offer.taskScope).toBeDefined();
      await approvals.recordPendingApproval({
        runId,
        runtimeSessionId: sessionId,
        callId,
        toolName: 'office.create',
        argumentsDigest: 'a'.repeat(64),
        argumentsJson: JSON.stringify(args),
        reason: 'delegation-required',
        writerFence: 'isolated',
        expiresAt: new Date(Date.now() + 600000)
      });
      await expect(
        permissions.approveTask(run, callId, 'a'.repeat(64), run.input.principal!, 'b'.repeat(64))
      ).rejects.toThrow();
      const decisions = await Promise.all(
        [1, 2, 3].map(() =>
          permissions.approveTask(
            run,
            callId,
            'a'.repeat(64),
            run.input.principal!,
            permissionDigest(offer)
          )
        )
      );
      expect(decisions.every((decision) => decision.id === decisions[0]!.id)).toBe(true);
      await expect(
        permissions.assertCall(run, 'office.create', args, callId)
      ).resolves.toBeDefined();
      await expect(
        permissions.assertCall(
          run,
          'office.create',
          { arguments: { format, title: 'Changed' } },
          callId
        )
      ).rejects.toThrow('capability_permission_denied');
      saved.push({ id: decisions[0]!.id, callId, offerDigest: permissionDigest(offer), args });
    }
    expect(new Set(saved.map((decision) => decision.id)).size).toBe(6);
    expect(
      (await db.query("SELECT * FROM capability_task_delegations WHERE capability='office.create'"))
        .rows
    ).toHaveLength(6);
    expect(await storage.taskGrant(runId, 'builtin:assistant', 'office.create')).toBeNull();
    await db.close();
    db = await SqliteDatabase.open(join(root, 'authority.sqlite'));
    runs = await SqliteRunStore.open(db);
    storage = await SqliteCapabilityPermissionStorage.open(db, runs);
    permissions = new CapabilityPermissions(storage, () => catalog);
    run = (await runs.getRun(runId))!;
    const grants = await storage.officeTasks.grants(runId, 'builtin:assistant');
    expect(grants.map((grant) => grant.id).sort()).toEqual(
      saved.map((decision) => decision.id).sort()
    );
    for (const decision of saved) {
      expect(
        (
          await permissions.approveTask(
            run,
            decision.callId,
            'a'.repeat(64),
            run.input.principal!,
            decision.offerDigest
          )
        ).id
      ).toBe(decision.id);
    }
    const first = saved[0]!;
    await storage.officeTasks.revoke(first.id, (await permissions.identity(owner.userId)).contexts);
    await permissions.approveTask(
      run,
      first.callId,
      'a'.repeat(64),
      run.input.principal!,
      first.offerDigest
    );
    const remaining = await storage.officeTasks.grants(runId, 'builtin:assistant');
    expect(
      remaining.find((grant) => grant.id === first.id)!.scope.officeTask!.revokedAt
    ).toBeTruthy();
    expect(remaining.filter((grant) => !grant.scope.officeTask!.revokedAt)).toHaveLength(5);
    await expect(
      permissions.assertCall(run, 'office.create', first.args, first.callId)
    ).rejects.toThrow('capability_permission_denied');
  } finally {
    await db?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120000);
