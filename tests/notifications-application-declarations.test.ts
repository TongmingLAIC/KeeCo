import { NotificationService } from '@keeco/plugins/notifications';
import { notificationTools } from '@keeco/plugins/notifications';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createRunToolApprovalPolicyCore } from '../packages/execution-plane/src/harness/approval-core.js';
import { applicationDeclarationOf } from '../packages/execution-plane/dist/application-permission-port.js';
import { newEntityId } from '@keeco/ids';
import { configSchema } from '@keeco/config';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import {
  SqliteRunStore,
  PgMirroringSessionLedgerQueries,
  buildExecutionBinding
} from '@keeco/agent-runtime';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  SqliteApplicationInvocation,
  createRunPrincipalReader
} from '@keeco/execution-plane';
import { hostPluginBinding, hostPluginScope, setHostPluginEnabled } from './helpers/host-plugin.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { SqliteApplicationPermissionDeclarations } from '../packages/execution-plane/src/application-permission-declarations.js';
import { openSqliteNotificationStore } from './helpers/local-stores.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';
import { permissionControl } from './helpers/permission-policy.js';

it.each([false, true])(
  'validates genuine notifications tool consumers and native declarations with Session binding=%s',
  async (sessionBound) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-notifications-declarations-'));
    const key = randomBytes(32);
    const host = await startPersonalLocal(
      configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_declarations'
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        admissionRuns: true,
        userTerminalHome: join(root, 'home'),
        hostKey: {
          id: 'isolated',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
    try {
      const owner = (await host.owners.current())!;
      const db = host.runtime.context.sqliteDatabase;
      const sessionQueries = new PgMirroringSessionLedgerQueries(db);
      const store = await SqliteRunStore.open(db, { sessions: sessionQueries });
      const proof = await (
        await openSqliteAuthorityCeilingSource(db)
      ).ceiling({
        subject: { kind: 'local-owner', ownerId: owner.ownerId },
        workspaceId: 'personal'
      });
      if (!proof.ok || !proof.facts.localOwnerAuthentication)
        throw new Error('owner proof missing');
      const principal = {
        tenantId: owner.tenantId,
        workspaceId: 'personal',
        subject: { kind: 'user' as const, id: owner.userId },
        source: 'trusted-local' as const,
        delegatedBy: null,
        localOwnerAuthentication: proof.facts.localOwnerAuthentication
      };
      const capability = 'notifications.read';
      const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 120_000 };
      const component = await hostPluginBinding(host, 'notifications');
      const binding = buildExecutionBinding({
        principal,
        agent: null,
        model: null,
        skills: [],
        budget,
        tools: [capability, 'notifications.markRead'].map((capability) => ({
          capability,
          capabilityVersion: '1.0.0',
          plugin: null,
          ...(capability !== 'agent.result' ? { component } : {}),
          operations: []
        })),
        targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
        compilerVersion: 'execution-binding-compiler/v1'
      });
      const runId = newEntityId();
      let session: { sessionId: string; inputId: string; inputSeq: number } | undefined;
      if (sessionBound) {
        const admission = host.runtime.context.personalLocalSessions.admission;
        const draft = await admission.createDraft(owner.tenantId, owner.userId, 60000, new Date());
        const accepted = await admission.accept({
          tenantId: owner.tenantId,
          workspaceId: 'personal',
          actor: { type: 'human', id: owner.userId },
          submissionToken: draft.submissionToken,
          payloadDigest: 'isolated-notifications-tool-input',
          kind: 'queue',
          content: { text: '管理我的通知' },
          now: new Date()
        });
        if (accepted.outcome !== 'accepted')
          throw new Error(`session admission: ${accepted.outcome}`);
        session = accepted;
      }
      await store.submitRun({
        ...(session
          ? {
              sessionAdmission: {
                sessionId: session.sessionId,
                inputId: session.inputId,
                stopEpoch: 0,
                role: 'root' as const
              },
              sessionContext: {
                sessionId: session.sessionId,
                sourceInputSeq: session.inputSeq,
                policyRevision: 0,
                digest: 'isolated-notifications-snapshot',
                sections: []
              }
            }
          : {}),
        runId,
        taskId: newEntityId(),
        tenantId: owner.tenantId,
        workspaceId: 'personal',
        authority: 'isolated',
        idempotencyKey: runId,
        idempotencyDigest: runId,
        prompt: '',
        tools: [capability, 'notifications.markRead'],
        budget,
        binding,
        principal,
        history: null,
        executionKind: 'harness',
        approvalMode: 'full_access',
        now: new Date()
      });
      const ledger = localRunLedger(db, { leaseMs: budget.runDeadlineMs }),
        runtimeSessionId = newEntityId();
      expect(
        (
          await ledger.claimQueuedRun({
            runId,
            runtimeSessionId,
            tenantId: owner.tenantId,
            workspaceId: 'personal',
            conversationId: newEntityId(),
            publicationId: 'isolated',
            generationId: 'isolated',
            createdAt: new Date().toISOString()
          })
        ).claimed
      ).toBe(true);
      const ownership = (await ledger.resolveRunForSession(runtimeSessionId))!;
      const run = (await store.getRun(runId))!;
      const reference = {
        kind: 'native-tool-preparation' as const,
        runId,
        runtimeSessionId,
        writerFence: ownership.writerFence,
        callId: 'tool:agenda-read',
        generation: run.leaseGeneration,
        bindingDigest: binding.closureDigest
      };
      const scope = hostPluginScope(host, 'notifications', '本机通知');
      const setNotificationsEnabled = (enabled: boolean) =>
        setHostPluginEnabled(host, component.installationId, enabled);
      const definition = host.runtime.harness.capabilityCatalog
        .list()
        .find((item) => item.id === capability)!;
      expect(definition.registered).toBe(true);
      const declarations = await SqliteApplicationPermissionDeclarations.open(
        db,
        store,
        (_run, operation, retained) => scope.current(owner.ownerId, operation, retained),
        { ownerId: owner.ownerId, itemId: component.installationId, domain: 'notifications' }
      );
      declarations.bindInstallationPredicates(scope.predicates);
      const args = {};
      const permissions = new CapabilityPermissions(
        await SqliteCapabilityPermissionStorage.open(db, store),
        () => host.runtime.harness.capabilityCatalog.list()
      );
      permissions.attachApplications(declarations);
      const offer = (await permissions.offer(run, capability, args))!;
      expect(offer).toBeTruthy();
      expect(await permissions.allowsTaskDelegation(run, offer, args)).toBe(false);
      await expect(
        declarations.declare({ ...reference, writerFence: 'wrong' }, run, definition, args, offer)
      ).rejects.toThrow();
      expect(await declarations.list(owner.ownerId, 'builtin:assistant')).toEqual([]);
      const unguarded = await SqliteApplicationPermissionDeclarations.open(
        db,
        store,
        (_run, operation, retained) => scope.current(owner.ownerId, operation, retained),
        { ownerId: owner.ownerId, itemId: component.installationId, domain: 'notifications' }
      );
      await expect(unguarded.declare(reference, run, definition, args, offer)).rejects.toThrow(
        'application_installation_guard_unavailable'
      );
      unguarded.bindInstallationPredicates(async () => []);
      await expect(unguarded.declare(reference, run, definition, args, offer)).rejects.toThrow(
        'application_installation_guard_unavailable'
      );
      expect(() => unguarded.bindInstallationPredicates(scope.predicates)).toThrow(
        'application_installation_guard_already_bound'
      );
      expect(await declarations.list(owner.ownerId, 'builtin:assistant')).toEqual([]);
      const bridgeReference = { ...reference, callId: 'tool:agenda-bridge' };
      const approve = createRunToolApprovalPolicyCore(
        store,
        { waiver: async () => null },
        permissions,
        undefined,
        permissionControl
      );
      expect(
        await approve({
          preparation: bridgeReference,
          runId,
          tenantId: owner.tenantId,
          callId: 'agenda-bridge',
          capabilityId: capability,
          toolName: capability,
          toolSchema: definition.schema,
          arguments: args,
          sideEffect: definition.sideEffect,
          signal: new AbortController().signal
        })
      ).toMatchObject({ kind: 'allow' });
      const basis = () =>
        db.query(
          'SELECT run_id,call_id,executor_key,basis FROM capability_authorization_records WHERE run_id=?',
          [runId]
        );
      // Installed plugin authority does not mint a duplicate task-level grant.
      expect(offer.providerEnabled).toBe(true);
      expect((await basis()).rows).toEqual([]);
      await permissions.recordDelegation(run, offer, 'agenda-bridge', args);
      await permissions.recordDelegation(run, offer, 'undeclared', args);
      await permissions.recordDelegation(run, offer, 'agenda-bridge', {
        ...args,
        cursor: newEntityId()
      });
      expect((await basis()).rows).toEqual([]);
      const display = applicationDeclarationOf(bridgeReference);
      expect(display).toMatchObject({ capability, destination: '本机通知' });
      const saved = await declarations.declare(reference, run, definition, args, offer);
      expect(
        (await declarations.list(owner.ownerId, 'builtin:assistant')).some(
          (row) => row.id === display?.id
        )
      ).toBe(true);
      expect((await declarations.declare(reference, run, definition, args, offer)).id).toBe(
        saved.id
      );
      expect(await declarations.matches(run, capability, args, offer, reference.callId)).toBe(true);
      expect(
        await declarations.matches(
          run,
          capability,
          { ...args, cursor: newEntityId() },
          offer,
          reference.callId
        )
      ).toBe(false);
      await expect(
        declarations.declare(reference, run, definition, { ...args, cursor: newEntityId() }, offer)
      ).rejects.toThrow();
      expect(await permissions.allowsTaskDelegation(run, offer, args)).toBe(true);
      const native = { ...reference, kind: 'native-tool' as const, attemptId: newEntityId() };
      expect(
        await ledger.beginDispatch({
          ownership,
          callId: native.callId,
          attemptId: native.attemptId,
          providerOrTool: capability,
          kind: 'tool',
          intent: {
            executionPin: { capability },
            arguments: args,
            sideEffect: definition.sideEffect,
            schemaDigest:
              'sha256:' +
              createHash('sha256').update(JSON.stringify(definition.schema)).digest('hex')
          }
        })
      ).toMatchObject({ state: 'new' });
      const invocation = new SqliteApplicationInvocation(
        db,
        store,
        permissions,
        createRunPrincipalReader({
          store,
          hostAuthority: 'device',
          proofActive: async (principal) => {
            const actual = await host.owners.current();
            return (
              principal.localOwnerAuthentication?.ownerId === actual?.ownerId &&
              principal.localOwnerAuthentication?.deviceId === actual?.deviceId
            );
          }
        })
      );
      await expect(
        invocation.invocation(run, capability, args, { ...native, writerFence: 'wrong' })
      ).rejects.toThrow();
      await expect(
        invocation.invocation(run, capability, { ...args, cursor: newEntityId() }, native)
      ).rejects.toThrow();
      const tools = notificationTools(
        () => host.runtime.context.notifications,
        async (live, capability, args, native) => ({
          ...(await invocation.invocation(live, capability, args, native)),
          tenantId: owner.tenantId,
          userId: owner.userId
        })
      );
      const diagnostic = await invocation.invocation(run, capability, args, native);
      const decision = await host.runtime.context.authorization.authorize({
        principal: diagnostic.invocation.principal,
        action: 'application.invoke',
        resource: {
          type: 'notifications',
          id: owner.ownerId,
          scope: diagnostic.invocation.principal.scope
        },
        context: diagnostic.invocation.context
      });
      expect(decision.effect, JSON.stringify(decision)).toBe('allow');
      expect(
        await tools
          .find((tool) => tool.id === 'notifications.read')!
          .run(args, run, undefined, { callId: reference.callId.slice(5), native })
      ).toMatchObject({ data: [] });
      await expect(
        tools
          .find((tool) => tool.id === 'notifications.read')!
          .run(args, run, undefined, { callId: 'mismatch', native })
      ).rejects.toThrow('application_native_dispatch_required');
      await expect(
        tools
          .find((tool) => tool.id === 'notifications.read')!
          .run(args, run, undefined, {
            callId: reference.callId.slice(5),
            native: { ...native, runId: newEntityId() }
          })
      ).rejects.toThrow('application_native_dispatch_required');
      await expect(
        tools
          .find((tool) => tool.id === 'notifications.read')!
          .run(args, run, undefined, {
            callId: reference.callId.slice(5),
            native: { ...native, attemptId: newEntityId() }
          })
      ).rejects.toThrow();
      await expect(
        tools
          .find((tool) => tool.id === 'notifications.read')!
          .run(args, run, undefined, { callId: reference.callId.slice(5) })
      ).rejects.toThrow('application_native_dispatch_required');
      const access = await invocation.invocation(run, capability, args, native);
      expect(
        (
          await host.runtime.context.notifications
            .forInvocation(access.invocation)
            .list(owner.tenantId, owner.userId)
        ).data
      ).toEqual([]);
      // Mutate only the caller-owned envelope after a real host readiness await.
      // The original Run, dispatch, declaration and SQLite authorization remain real.
      for (const field of ['kind', 'principal', 'context', 'guard'] as const) {
        const changing = await invocation.invocation(run, capability, args, native);
        const notificationStore = host.pluginPlatform!.store;
        const admitted = notificationStore.resolveUserComponent.bind(notificationStore);
        const intercepted = vi
          .spyOn(notificationStore, 'resolveUserComponent')
          .mockImplementationOnce(async (...args) => {
            const result = await admitted(...args);
            if (field === 'kind') Object.assign(changing.invocation, { kind: 'human' });
            if (field === 'principal')
              Object.assign(changing.invocation.principal.scope, { userId: newEntityId() });
            if (field === 'context')
              changing.invocation.context.capabilityId = 'notifications.markRead';
            if (field === 'guard') changing.invocation.withCommitGuard = async (action) => action();
            return result;
          });
        try {
          await expect
            .soft(
              host.runtime.context.notifications
                .forInvocation(changing.invocation)
                .list(owner.tenantId, owner.userId),
              `changed notification ${field} must not release data`
            )
            .rejects.toThrow();
          expect(intercepted).toHaveBeenCalled();
        } finally {
          intercepted.mockRestore();
        }
      }
      const capturedNotifications = host.runtime.context.notifications.forInvocation(
        access.invocation
      );
      // Real isolated store fixture; production exposes no public creation endpoint.
      const seed = new NotificationService(await openSqliteNotificationStore(db));
      const event = await seed.create({
        tenantId: owner.tenantId,
        userId: owner.userId,
        sourceKey: 'native-notice',
        title: 'private title',
        body: 'private body',
        level: 'info',
        actionLabel: 'open',
        actionRoute: '/notifications'
      });
      const next = await seed.create({
        tenantId: owner.tenantId,
        userId: owner.userId,
        sourceKey: 'late-notice',
        title: 'later',
        body: 'private',
        level: 'info',
        actionLabel: '',
        actionRoute: ''
      });
      const markCapability = 'notifications.markRead';
      const prepareMark = async (call: string, id: string, declared = true) => {
        const definition = host.runtime.harness.capabilityCatalog
          .list()
          .find((item) => item.id === markCapability)!;
        const input = { id };
        const preparation = { ...reference, callId: `tool:${call}` };
        if (declared) {
          const offer = (await permissions.offer(run, markCapability, input))!;
          await declarations.declare(preparation, run, definition, input, offer);
        }
        const native = { ...preparation, kind: 'native-tool' as const, attemptId: newEntityId() };
        await ledger.beginDispatch({
          ownership,
          callId: native.callId,
          attemptId: native.attemptId,
          providerOrTool: markCapability,
          kind: 'tool',
          intent: {
            executionPin: { capability: markCapability },
            arguments: input,
            sideEffect: definition.sideEffect,
            schemaDigest:
              'sha256:' +
              createHash('sha256').update(JSON.stringify(definition.schema)).digest('hex')
          }
        });
        return native;
      };
      const undeclared = await prepareMark('undeclared-mark', event.id, false);
      const mark = tools.find((t) => t.id === markCapability)!;
      await expect(
        mark.run({ id: event.id }, run, undefined, {
          callId: 'undeclared-mark',
          native: undeclared
        })
      ).rejects.toThrow();
      const markNative = await prepareMark('mark', event.id);
      const result = await mark.run({ id: event.id }, run, undefined, {
        callId: 'mark',
        native: markNative
      });
      expect(Object.keys(result.receipt as object).sort()).toEqual(['id', 'readAt', 'updatedAt']);
      expect(result.receipt).toMatchObject({ id: event.id, readAt: expect.any(Date) });
      const markAccess = await invocation.invocation(
        run,
        markCapability,
        { id: event.id },
        markNative
      );
      await expect(
        host.runtime.context.notifications
          .forInvocation(markAccess.invocation)
          .markRead(owner.tenantId, newEntityId(), event.id)
      ).rejects.toThrow();
      await expect(
        host.runtime.context.notifications
          .forInvocation(markAccess.invocation)
          .markRead(owner.tenantId, owner.userId, next.id)
      ).rejects.toThrow();
      await expect(
        mark.run({ id: event.id, userId: owner.userId }, run, undefined, {
          callId: 'mark',
          native: markNative
        })
      ).rejects.toThrow();
      const boundaryEvent = await seed.create({ ...next, sourceKey: 'mutation-boundary' });
      const changingMark = await prepareMark('changing-mark', boundaryEvent.id);
      const changingAccess = await invocation.invocation(
        run,
        markCapability,
        { id: boundaryEvent.id },
        changingMark
      );
      const notificationStore = host.pluginPlatform!.store;
      const readyBeforeWrite = notificationStore.resolveUserComponent.bind(notificationStore);
      const beforeWrite = vi
        .spyOn(notificationStore, 'resolveUserComponent')
        .mockImplementationOnce(async (...args) => {
          const result = await readyBeforeWrite(...args);
          Object.assign(changingAccess.invocation, { kind: 'human' });
          return result;
        });
      try {
        await expect(
          host.runtime.context.notifications
            .forInvocation(changingAccess.invocation)
            .markRead(owner.tenantId, owner.userId, boundaryEvent.id)
        ).rejects.toThrow();
        expect(beforeWrite).toHaveBeenCalled();
        expect(
          (await db.query('SELECT read_at FROM app_notifications WHERE id=?', [boundaryEvent.id]))
            .rows[0]!.read_at
        ).toBeNull();
      } finally {
        beforeWrite.mockRestore();
      }
      const committedAccess = await invocation.invocation(
        run,
        markCapability,
        { id: boundaryEvent.id },
        changingMark
      );
      const originalQuery = db.query.bind(db);
      let changedDuringWrite = false;
      const changingWrite = vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
        const result = await originalQuery(sql, params);
        if (sql.startsWith('UPDATE app_notifications SET read_at')) {
          changedDuringWrite = true;
          Object.assign(committedAccess.invocation, { kind: 'human' });
        }
        return result;
      });
      try {
        await expect(
          host.runtime.context.notifications
            .forInvocation(committedAccess.invocation)
            .markRead(owner.tenantId, owner.userId, boundaryEvent.id)
        ).rejects.toThrow();
        expect(changedDuringWrite).toBe(true);
        expect(
          (
            await originalQuery('SELECT read_at FROM app_notifications WHERE id=?', [
              boundaryEvent.id
            ])
          ).rows[0]!.read_at
          // The original guarded SQLite write committed before this injection.
          // Refusing its receipt does not undo an already authorized commit.
        ).not.toBeNull();
      } finally {
        changingWrite.mockRestore();
      }
      const late = await prepareMark('late-mark', next.id);
      let resume!: () => void;
      let paused = false;
      const wait = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const query = db.query.bind(db);
      const intercepted = vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
        if (sql.startsWith('UPDATE app_notifications SET read_at')) {
          paused = true;
          await wait;
        }
        return query(sql, params);
      });
      try {
        const pending = mark
          .run({ id: next.id }, run, undefined, { callId: 'late-mark', native: late })
          .then(
            (value) => ({ value }),
            (error) => ({ error })
          );
        await expect.poll(() => paused, { timeout: 10_000 }).toBe(true);
        if (session) {
          expect(
            await host.runtime.context.personalLocalSessions.store.bumpStopEpoch(
              { tenantId: owner.tenantId },
              session.sessionId,
              0,
              new Date(),
              true
            )
          ).toMatchObject({ outcome: 'bumped' });
        } else {
          await setNotificationsEnabled(false);
        }
        resume();
        expect(await pending).toHaveProperty('error');
        expect(
          (await query('SELECT read_at FROM app_notifications WHERE id=?', [next.id])).rows[0]!
            .read_at
        ).toBeNull();
      } finally {
        resume();
        intercepted.mockRestore();
      }
      await setNotificationsEnabled(false);
      expect(host.runtime.context.notifications).toBeUndefined();
      await expect(capturedNotifications.list(owner.tenantId, owner.userId)).rejects.toThrow();
      expect(await declarations.matches(run, capability, args, offer, reference.callId)).toBe(
        false
      );
      expect(
        (await declarations.list(owner.ownerId, 'builtin:assistant')).find(
          (record) => record.id === saved.id
        )
      ).toMatchObject({ id: saved.id, capability });
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000
);
