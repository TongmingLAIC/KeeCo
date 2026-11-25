import { SYSTEM_PERMISSION_KEY } from '../packages/execution-plane/src/capability-permissions-core.js';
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
  builtinCapabilityProvider,
  createRunToolApprovalPolicy,
  SqliteCapabilityPermissionStorage,
  permissionDigest
} from '@keeco/execution-plane';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { permissionControl } from './helpers/permission-policy.js';

it.each(['on_demand', 'on_risk'] as const)(
  'reuses and refuses task grants only within their current folder or consultation scope in %s',
  async (mode) => {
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
      const ids = [
        'workspace.files.list',
        'workspace.files.read',
        'workspace.files.write',
        'catalog.consult'
      ];
      const catalog = ids.map((id, index) => ({
        id,
        capability: id,
        title: id,
        domain: 'files',
        registered: true,
        provider: builtinCapabilityProvider({ name: id })!,
        ...(index < 2 ? { taskReadScope: 'session-folder' as const } : {}),
        ...(index === 2 ? { effects: { network: 'hosts' } } : {}),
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
        tools: ids.map((capability) => ({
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
      await db.query(
        "UPDATE agent_runs SET status='running',input=?,approval_policy=? WHERE id=?",
        [
          JSON.stringify({
            ...row.input,
            sessionContext: { sessionId, sourceInputSeq: 1, answeringInputSeq: 1 }
          }),
          JSON.stringify({
            mode,
            revision: 1,
            updatedAt: new Date().toISOString(),
            updatedBy: owner.userId
          }),
          runId
        ]
      );
      const run = (await store.getRun(runId))!;
      const policy = createRunToolApprovalPolicy(
        { getRun: (id) => store.getRun(id), revalidateSessionRun: async () => ({ ok: true }) },
        { waiver: async () => null },
        {
          offer: permissions.offer.bind(permissions),
          allows: permissions.allows.bind(permissions),
          definition: permissions.definition.bind(permissions),
          taskCoversOperation: permissions.taskCoversOperation.bind(permissions)
        },
        permissionControl
      );
      const nextCall = (
        capabilityId: string,
        args: Record<string, unknown> = {},
        sideEffect: 'none' | 'idempotent' = 'none'
      ) =>
        policy({
          runId,
          tenantId: run.tenantId,
          capabilityId,
          toolName: capabilityId,
          arguments: args,
          sideEffect,
          signal: new AbortController().signal
        });
      const offer = async (id: string, args = {}) => (await permissions.offer(run, id, args))!;
      const initial = await offer(ids[0]!);
      expect(initial.scope).toMatchObject({ taskRead: { resourceId: folder } });
      expect(await permissions.allows(owner.userId, initial, run, {})).toBe(true);
      expect(await nextCall(ids[0]!)).toMatchObject({ kind: 'allow' });
      const approvals = new SqlRunToolApprovalPort(sqliteEngine(db));
      const digest = 'a'.repeat(64);
      const pending = (callId: string, toolName: string, args: Record<string, unknown> = {}) =>
        approvals.recordPendingApproval({
          runId,
          runtimeSessionId: sessionId,
          callId,
          toolName,
          argumentsDigest: digest,
          argumentsJson: JSON.stringify(args),
          reason: 'delegation-required',
          writerFence: 'test',
          expiresAt: new Date(Date.now() + 600000)
        });
      const callId = 'folder-list';
      await pending(callId, ids[0]!);
      await permissions.approveTask(run, callId, digest, principal, permissionDigest(initial));
      const read = await offer(ids[1]!, { path: 'b.json' });
      expect(await permissions.allows(owner.userId, read, run, { path: 'b.json' })).toBe(true);
      expect(await permissions.matchesTaskGrant(run, read)).toBe(true);
      const changedMode = {
        ...run,
        approvalPolicy: {
          mode: 'on_risk' as const,
          revision: (run.approvalPolicy?.revision ?? 0) + 1,
          updatedBy: owner.userId,
          updatedAt: new Date().toISOString()
        }
      };
      expect(await permissions.allows(owner.userId, read, changedMode, { path: 'b.json' })).toBe(
        true
      );
      expect(await nextCall(ids[1]!, { path: 'b.json' })).toMatchObject({ kind: 'allow' });
      const write = await offer(ids[2]!);
      expect(await permissions.matchesTaskGrant(run, write)).toBe(false);
      expect(await nextCall(ids[2]!, {}, 'idempotent')).toMatchObject({ kind: 'ask' });
      const previousFolder = folder;
      folder = newEntityId();
      expect(await permissions.allows(owner.userId, read, run, { path: 'b.json' })).toBe(false);
      await expect(permissions.assertCall(run, ids[0]!, {}, callId)).rejects.toThrow(
        'application_call_declaration_required'
      );
      folder = previousFolder;
      catalog[1]!.schema.description = 'new contract';
      expect(await permissions.allows(owner.userId, read, run, {})).toBe(false);
      expect(await permissions.matchesTaskGrant(run, await offer(ids[1]!))).toBe(false);

      await pending('folder-reject', ids[0]!);
      await permissions.reject(run, 'folder-reject', digest, principal);
      expect(await permissions.offer(changedMode, ids[1]!, { path: 'b.json' })).toBeNull();
      expect(await permissions.offer(run, ids[1]!, { path: 'b.json' })).toBeNull();
      expect(await nextCall(ids[1]!, { path: 'b.json' })).toMatchObject({ kind: 'deny' });
      expect(await permissions.offer(run, ids[2]!, {})).not.toBeNull();
      // A capability declares which argument asks for network access; authorization confirms it.
      expect((await permissions.offer(run, ids[2]!, {}))?.requiresConfirmation).toBe(false);
      expect(
        (await permissions.offer(run, ids[2]!, { hosts: ['example.com'] }))?.requiresConfirmation
      ).toBe(true);
      folder = newEntityId();
      expect(await permissions.offer(run, ids[1]!, { path: 'b.json' })).not.toBeNull();

      const consultation = { kind: 'skill', id: 'one', task: 'Summarize these figures.' };
      const consultOffer = await offer('catalog.consult', consultation);
      expect(consultOffer.scope).toMatchObject({
        recipient: { kind: 'skill', id: 'one', revision: '1'.repeat(64) }
      });
      expect(await permissions.allows(owner.userId, consultOffer, run, consultation)).toBe(false);
      await pending('consult-first', 'catalog.consult', consultation);
      await permissions.approveTask(
        run,
        'consult-first',
        digest,
        principal,
        permissionDigest(consultOffer)
      );
      const consult = (args: Record<string, unknown>) =>
        nextCall('catalog.consult', args, 'idempotent');
      expect(await consult(consultation)).toMatchObject({ kind: 'allow' });
      const changedInput = { ...consultation, task: 'Summarize these other figures.' };
      expect(await consult(changedInput)).toMatchObject({
        kind: 'ask',
        requiresAuthorization: true
      });
      expect(await consult({ ...consultation, id: 'two' })).toMatchObject({
        kind: 'ask',
        requiresAuthorization: true
      });
      expect(await permissions.allows(owner.userId, consultOffer, run, changedInput)).toBe(false);
      await pending('consult-reject', 'catalog.consult', changedInput);
      await permissions.reject(run, 'consult-reject', digest, principal);
      expect(await permissions.offer(run, 'catalog.consult', changedInput)).toBeNull();
      expect(await consult(changedInput)).toMatchObject({ kind: 'deny' });
      expect(await consult(consultation)).toMatchObject({ kind: 'allow' });

      const grant = (
        await permissions.snapshot(owner.userId, SYSTEM_PERMISSION_KEY)
      ).taskDelegations.find((item) => item.sourceCallId === 'consult-first');
      expect(grant).toBeDefined();
      await expect(
        permissions.revokeTaskDelegation(owner.userId, grant!.id, 'different-call')
      ).rejects.toThrow();
      await permissions.revokeTaskDelegation(owner.userId, grant!.id, grant!.sourceCallId);
      expect(await consult(consultation)).toMatchObject({
        kind: 'ask',
        requiresAuthorization: true
      });
      // The original approved card issued the grant. It is not an additional one-time consent.
      await expect(
        permissions.assertCall(run, 'catalog.consult', consultation, 'consult-first')
      ).rejects.toThrow('capability_permission_denied');
      await pending('consult-once', 'catalog.consult', consultation);
      await approvals.decideApproval({
        runId,
        callId: 'consult-once',
        decision: 'approved',
        requestDigest: digest,
        decidedBy: owner.userId,
        now: new Date()
      });
      expect(
        await permissions.allows(
          owner.userId,
          consultOffer,
          run,
          consultation,
          undefined,
          'consult-once'
        )
      ).toBe(true);
    } finally {
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
