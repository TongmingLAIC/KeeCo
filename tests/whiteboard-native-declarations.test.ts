import { hostPluginBinding, hostPluginScope } from './helpers/host-plugin.js';
import { whiteboardTools } from '@keeco/plugins/whiteboard';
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

it.each([true])(
  'validates genuine whiteboard tool consumers and native declarations with Session binding=%s',
  async (sessionBound) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-whiteboard-declarations-'));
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
      const capability = 'whiteboard.scopes';
      const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 120_000 };
      const component = await hostPluginBinding(host, 'whiteboard');
      const binding = buildExecutionBinding({
        principal,
        agent: null,
        model: null,
        skills: [],
        budget,
        tools: [capability, 'whiteboard.apply'].map((capability) => ({
          capability,
          capabilityVersion: '1.0.0',
          plugin: null,
          component,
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
          payloadDigest: 'isolated-whiteboard-tool-input',
          kind: 'queue',
          content: { text: '管理我的白板' },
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
                digest: 'isolated-whiteboard-snapshot',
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
        tools: [capability, 'whiteboard.apply'],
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
      const scope = hostPluginScope(host, 'whiteboard', '本机白板');
      const definition = host.runtime.harness.capabilityCatalog
        .list()
        .find((item) => item.id === capability)!;
      expect(definition.registered).toBe(true);
      const declarations = await SqliteApplicationPermissionDeclarations.open(
        db,
        store,
        (_run, operation, retained) => scope.current(owner.ownerId, operation, retained),
        { ownerId: owner.ownerId, itemId: component.installationId, domain: 'whiteboard' }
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
      // The installed provider already permits this operation; its exact
      // application declaration is recorded without a second full-access grant.
      expect((await basis()).rows).toEqual([]);
      await permissions.recordDelegation(run, offer, 'agenda-bridge', args);
      await permissions.recordDelegation(run, offer, 'undeclared', args);
      await permissions.recordDelegation(run, offer, 'agenda-bridge', {
        ...args,
        cursor: newEntityId()
      });
      expect((await basis()).rows).toEqual([]);
      const display = applicationDeclarationOf(bridgeReference);
      expect(display).toMatchObject({ capability, destination: '本机白板' });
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
      const tools = whiteboardTools(
        () => host.runtime.context.whiteboard,
        async (live, capability, args, _call, native) =>
          invocation.invocation(live, capability, args, native)
      );
      const tool = tools.find((tool) => tool.id === capability)!;
      expect(
        await tool.run(args, run, undefined, { callId: reference.callId.slice(5), native })
      ).toMatchObject({ scopes: [] });
      await expect(
        tool.run(args, run, undefined, { callId: 'wrong-call', native })
      ).rejects.toThrow();
      await expect(
        tool.run(args, run, undefined, { callId: reference.callId.slice(5) })
      ).rejects.toThrow();
      const human = { ownerId: owner.ownerId, source: 'human' as const };
      const board = await host.runtime.context.whiteboard.create(human, 'Native selected board');
      const seeded = await host.runtime.context.whiteboard.command(human, board.id, {
        action: 'apply',
        batch: {
          key: 'seed',
          creates: [
            { ref: 'a', body: { kind: 'rect', x: 0, y: 0, width: 120, height: 80, text: 'Human' } }
          ]
        }
      });
      const shared = await host.runtime.context.whiteboard.command(human, board.id, {
        action: 'scope',
        version: seeded.version,
        ids: seeded.objects.map((object) => object.id),
        sessionId: session!.sessionId
      });
      const scopeId = shared.scopes[0]!.id;
      const prepareApply = async (callId: string, input: Record<string, unknown>) => {
        const capability = 'whiteboard.apply';
        const definition = host.runtime.harness.capabilityCatalog
          .list()
          .find((row) => row.id === capability)!;
        const preparation = { ...reference, callId: `tool:${callId}` };
        const offer = (await permissions.offer(run, capability, input))!;
        await declarations.declare(preparation, run, definition, input, offer);
        const native = { ...preparation, kind: 'native-tool' as const, attemptId: newEntityId() };
        await ledger.beginDispatch({
          ownership,
          callId: native.callId,
          attemptId: native.attemptId,
          providerOrTool: capability,
          kind: 'tool',
          intent: {
            executionPin: { capability },
            arguments: input,
            sideEffect: definition.sideEffect,
            schemaDigest:
              'sha256:' +
              createHash('sha256').update(JSON.stringify(definition.schema)).digest('hex')
          }
        });
        return native;
      };
      const input = {
        boardId: board.id,
        scopeId,
        batch: {
          reads: shared.objects.map(({ id, version }) => ({ id, version })),
          creates: [
            {
              ref: 'next',
              body: { kind: 'rect', x: 200, y: 0, width: 100, height: 80, text: 'Agent' }
            }
          ]
        }
      };
      const apply = tools.find((row) => row.id === 'whiteboard.apply')!;
      const applyNative = await prepareApply('apply-one', input);
      const receipt = await apply.run(input, run, undefined, {
        callId: 'apply-one',
        native: applyNative
      });
      expect(receipt.boardId).toBe(board.id);
      expect((await host.runtime.context.whiteboard.read(human, board.id)).objects).toHaveLength(2);
      await apply.run(input, run, undefined, { callId: 'apply-one', native: applyNative });
      expect((await host.runtime.context.whiteboard.read(human, board.id)).objects).toHaveLength(2);
      const fresh = await host.runtime.context.whiteboard.read(human, board.id);
      const lateInput = {
        ...input,
        batch: { ...input.batch, reads: fresh.objects.map(({ id, version }) => ({ id, version })) }
      };
      const lateNative = await prepareApply('apply-late', lateInput);
      let arrived!: () => void, release!: () => void;
      const reached = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const query = db.query.bind(db);
      let pause = true;
      const spy = vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
        const value = await query(sql, params);
        if (
          pause &&
          sql === 'SELECT body FROM whiteboards WHERE id = ?' &&
          params?.[0] === board.id
        ) {
          pause = false;
          arrived();
          await gate;
        }
        return value;
      });
      const late = apply
        .run(lateInput, run, undefined, { callId: 'apply-late', native: lateNative })
        .then(
          (value) => ({ value }),
          (error) => ({ error })
        );
      await reached;
      await query("UPDATE agent_runs SET status='cancelled' WHERE id=?", [runId]);
      release();
      expect(await late).toHaveProperty('error');
      spy.mockRestore();
      expect((await host.runtime.context.whiteboard.read(human, board.id)).version).toBe(
        fresh.version
      );
      await db.query("UPDATE agent_runs SET status='cancelled' WHERE id=?", [runId]);
      await expect(
        tool.run(args, run, undefined, { callId: reference.callId.slice(5), native })
      ).rejects.toThrow();
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000
);
