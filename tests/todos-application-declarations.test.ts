import { hostPluginBinding, hostPluginScope, setHostPluginEnabled } from './helpers/host-plugin.js';
import { personalTodoTools } from '@keeco/plugins/todos';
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
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { SqliteApplicationPermissionDeclarations } from '../packages/execution-plane/src/application-permission-declarations.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';
import { permissionControl } from './helpers/permission-policy.js';

it.each([false, true])(
  'validates genuine todos tool consumers and native declarations with Session binding=%s',
  async (sessionBound) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-todos-declarations-'));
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
      const capability = 'todos.read';
      const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 };
      const component = await hostPluginBinding(host, 'todos');
      const binding = buildExecutionBinding({
        principal,
        agent: null,
        model: null,
        skills: [],
        budget,
        tools: [capability, 'todos.create', 'todos.update', 'todos.delete'].map((capability) => ({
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
          payloadDigest: 'isolated-todos-tool-input',
          kind: 'queue',
          content: { text: '管理我的待办' },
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
                digest: 'isolated-todos-snapshot',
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
        tools: [capability, 'todos.create', 'todos.update', 'todos.delete'],
        budget,
        binding,
        principal,
        history: null,
        executionKind: 'harness',
        approvalMode: 'full_access',
        now: new Date()
      });
      const ledger = localRunLedger(db),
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
      const scope = hostPluginScope(host, 'todos', '本机个人待办');
      const definition = host.runtime.harness.capabilityCatalog
        .list()
        .find((item) => item.id === capability)!;
      expect(definition.registered).toBe(true);
      const declarations = await SqliteApplicationPermissionDeclarations.open(
        db,
        store,
        (_run, operation, retained) => scope.current(owner.ownerId, operation, retained),
        { ownerId: owner.ownerId, itemId: component.installationId, domain: 'todos' }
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
      expect(await declarations.recordedRunScope(run, capability)).toBeNull();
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
      expect((await basis()).rows).toEqual([]);
      await permissions.recordDelegation(run, offer, 'agenda-bridge', args);
      await permissions.recordDelegation(run, offer, 'undeclared', args);
      await permissions.recordDelegation(run, offer, 'agenda-bridge', {
        ...args,
        cursor: newEntityId()
      });
      expect((await basis()).rows).toEqual([]);
      const display = applicationDeclarationOf(bridgeReference);
      expect(display).toMatchObject({ capability, destination: '本机个人待办' });
      const saved = await declarations.declare(reference, run, definition, args, offer);
      expect(await declarations.recordedRunScope(run, capability)).toEqual(saved.scope);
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
      const tools = personalTodoTools(
        () => host.runtime.context.personalTodos,
        (live, capability, args, native) => invocation.invocation(live, capability, args, native)
      );
      expect(
        await tools
          .find((tool) => tool.id === 'todos.read')!
          .run(args, run, undefined, { callId: reference.callId.slice(5), native })
      ).toMatchObject({ todos: [] });
      await expect(
        tools
          .find((tool) => tool.id === 'todos.read')!
          .run(args, run, undefined, { callId: 'mismatch', native })
      ).rejects.toThrow('application_native_dispatch_required');
      await expect(
        tools
          .find((tool) => tool.id === 'todos.read')!
          .run(args, run, undefined, {
            callId: reference.callId.slice(5),
            native: { ...native, runId: newEntityId() }
          })
      ).rejects.toThrow('application_native_dispatch_required');
      await expect(
        tools
          .find((tool) => tool.id === 'todos.read')!
          .run(args, run, undefined, {
            callId: reference.callId.slice(5),
            native: { ...native, attemptId: newEntityId() }
          })
      ).rejects.toThrow();
      await expect(
        tools
          .find((tool) => tool.id === 'todos.read')!
          .run(args, run, undefined, { callId: reference.callId.slice(5) })
      ).rejects.toThrow('application_native_dispatch_required');
      const access = await invocation.invocation(run, capability, args, native);
      const originalReader = host.runtime.context.personalTodos.forInvocation(access.invocation);
      expect((await originalReader.list(access.ownerId)).todos).toEqual([]);
      const createCapability = 'todos.create';
      const createArgs = {
        title: '真实派发待办'
      };
      const prepareCreate = async (call: string) => {
        const definition = host.runtime.harness.capabilityCatalog
          .list()
          .find((item) => item.id === createCapability)!;
        const offer = (await permissions.offer(run, createCapability, createArgs))!;
        const preparation = { ...reference, callId: `tool:${call}` };
        await declarations.declare(preparation, run, definition, createArgs, offer);
        const dispatch = { ...preparation, kind: 'native-tool' as const, attemptId: newEntityId() };
        expect(
          await ledger.beginDispatch({
            ownership,
            callId: dispatch.callId,
            attemptId: dispatch.attemptId,
            providerOrTool: createCapability,
            kind: 'tool',
            intent: {
              executionPin: { capability: createCapability },
              arguments: createArgs,
              sideEffect: definition.sideEffect,
              schemaDigest:
                'sha256:' +
                createHash('sha256').update(JSON.stringify(definition.schema)).digest('hex')
            }
          })
        ).toMatchObject({ state: 'new' });
        return {
          ...(await invocation.invocation(run, createCapability, createArgs, dispatch)),
          dispatch
        };
      };
      const firstCreate = await prepareCreate('create-agenda');
      const created = await tools
        .find((tool) => tool.id === 'todos.create')!
        .run(createArgs, run, undefined, {
          callId: firstCreate.dispatch.callId.slice(5),
          native: firstCreate.dispatch
        });
      const event = created.todo as import('@keeco/contracts').PersonalTodo;
      await expect(
        host.runtime.context.personalTodos
          .forInvocation(firstCreate.invocation)
          .create(owner.ownerId, { title: '未经派发的变更', commandKey: 'unbound-command' })
      ).rejects.toThrow('application_arguments_changed');
      expect(event.title).toBe(createArgs.title);
      expect(created.readBack).toEqual({ unexpected: [] });
      const updateBody = { title: '原生更新标题', completed: true, expectedRevision: 1 };
      const updateArgs = { updates: [{ id: event.id, ...updateBody }] };
      const updateCapability = 'todos.update';
      const updateDefinition = host.runtime.harness.capabilityCatalog
        .list()
        .find((item) => item.id === updateCapability)!;
      const updateReference = { ...reference, callId: 'tool:update-todo' };
      const updateOffer = (await permissions.offer(run, updateCapability, updateArgs))!;
      await declarations.declare(updateReference, run, updateDefinition, updateArgs, updateOffer);
      const updateNative = {
        ...updateReference,
        kind: 'native-tool' as const,
        attemptId: newEntityId()
      };
      await ledger.beginDispatch({
        ownership,
        callId: updateNative.callId,
        attemptId: updateNative.attemptId,
        providerOrTool: updateCapability,
        kind: 'tool',
        intent: {
          executionPin: { capability: updateCapability },
          arguments: updateArgs,
          sideEffect: updateDefinition.sideEffect,
          schemaDigest:
            'sha256:' +
            createHash('sha256').update(JSON.stringify(updateDefinition.schema)).digest('hex')
        }
      });
      const updateAccess = await invocation.invocation(
        run,
        updateCapability,
        updateArgs,
        updateNative
      );
      expect(
        await tools
          .find((tool) => tool.id === 'todos.update')!
          .run(updateArgs, run, undefined, {
            callId: updateReference.callId.slice(5),
            native: updateNative
          })
      ).toMatchObject({
        todos: [{ title: '原生更新标题', completed: true, revision: 2 }],
        readBack: { unexpected: [] }
      });
      await expect(
        host.runtime.context.personalTodos
          .forInvocation(updateAccess.invocation)
          .update(newEntityId(), event.id, updateBody)
      ).rejects.toThrow();
      await expect(
        invocation.invocation(
          run,
          updateCapability,
          { updates: [{ ...updateArgs.updates[0], completed: false }] },
          updateNative
        )
      ).rejects.toThrow();
      const deleteArgs = { id: event.id, expectedRevision: 2 };
      const deleteDefinition = host.runtime.harness.capabilityCatalog
        .list()
        .find((item) => item.id === 'todos.delete')!;
      const deleteOffer = (await permissions.offer(run, 'todos.delete', deleteArgs))!;
      const deletePreparation = { ...reference, callId: 'tool:delete-todo' };
      await declarations.declare(deletePreparation, run, deleteDefinition, deleteArgs, deleteOffer);
      const deleteNative = {
        ...deletePreparation,
        kind: 'native-tool' as const,
        attemptId: newEntityId()
      };
      await ledger.beginDispatch({
        ownership,
        callId: deleteNative.callId,
        attemptId: deleteNative.attemptId,
        providerOrTool: 'todos.delete',
        kind: 'tool',
        intent: {
          executionPin: { capability: 'todos.delete' },
          arguments: deleteArgs,
          sideEffect: deleteDefinition.sideEffect,
          schemaDigest:
            'sha256:' +
            createHash('sha256').update(JSON.stringify(deleteDefinition.schema)).digest('hex')
        }
      });
      const removeTool = tools.find((tool) => tool.id === 'todos.delete')!;
      await expect(
        removeTool.run({ ...deleteArgs, id: newEntityId() }, run, undefined, {
          callId: 'delete-todo',
          native: deleteNative
        })
      ).rejects.toThrow();
      expect(
        await removeTool.run(deleteArgs, run, undefined, {
          callId: 'delete-todo',
          native: deleteNative
        })
      ).toMatchObject({ deleted: true, id: event.id });
      expect(
        await removeTool.run(deleteArgs, run, undefined, {
          callId: 'delete-todo',
          native: deleteNative
        })
      ).toMatchObject({ deleted: true, id: event.id });
      const lateCreate = await prepareCreate('late-create');
      let resume!: () => void;
      let paused = false;
      const wait = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const transact = db.transact.bind(db);
      const intercepted = vi.spyOn(db, 'transact').mockImplementation(async (work) => {
        // The admission holds the installation's lifetime around the write.
        if (!paused && Reflect.get(db, 'lifecycleFences').getStore()?.length) {
          paused = true;
          await wait;
        }
        return transact(work);
      });
      try {
        const pending = tools
          .find((tool) => tool.id === 'todos.create')!
          .run(createArgs, run, undefined, {
            callId: lateCreate.dispatch.callId.slice(5),
            native: lateCreate.dispatch
          })
          .then(
            (value) => ({ value }),
            (error) => ({ error })
          );
        await expect.poll(() => paused).toBe(true);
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
          await setHostPluginEnabled(host, component.installationId, false);
        }
        resume();
        expect(await pending).toHaveProperty('error');
        expect((await db.query('SELECT id FROM personal_todos')).rows).toHaveLength(1);
      } finally {
        resume();
        intercepted.mockRestore();
      }
      await setHostPluginEnabled(host, component.installationId, false);
      await expect(originalReader.list(access.ownerId)).rejects.toThrow();
      expect(await declarations.matches(run, capability, args, offer, reference.callId)).toBe(
        false
      );
      expect(
        (await declarations.list(owner.ownerId, 'builtin:assistant')).find(
          (record) => record.id === saved.id
        )
      ).toMatchObject({ id: saved.id, destination: '本机个人待办', capability });
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
