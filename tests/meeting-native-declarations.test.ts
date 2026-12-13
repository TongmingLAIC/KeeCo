import { hostPluginBinding, hostPluginScope, setHostPluginEnabled } from './helpers/host-plugin.js';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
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
import { SessionService } from '@keeco/plugins/sessions';
import {
  createMeetingService,
  createMeetingTaskPort,
  createSessionMeetingTaskTools,
  createSessionMeetingEvidenceReader,
  meetingToolContributions
} from '@keeco/plugins/meeting';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { SqliteApplicationPermissionDeclarations } from '../packages/execution-plane/src/application-permission-declarations.js';
import { createRunToolApprovalPolicyCore } from '../packages/execution-plane/src/harness/approval-core.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';
import { createSqliteMeetingStore } from './helpers/local-stores.js';
import { permissionControl } from './helpers/permission-policy.js';

it.each(['organizer', 'research'])(
  'checks original %s producer, Session admission, declaration, native dispatch and meeting policy',
  async (lane) => {
    const capability = lane === 'organizer' ? 'meeting.notes.update' : 'meeting.transcript.read';
    const root = await mkdtemp(join(tmpdir(), 'keeco-meetings-dispatch-'));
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
        meetingOrganizeBatchMs: 0,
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
        source: 'automation' as const,
        delegatedBy: null,
        localOwnerAuthentication: proof.facts.localOwnerAuthentication
      };
      const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 };
      const component = await hostPluginBinding(host, 'meeting');
      const binding = buildExecutionBinding({
        principal,
        agent: null,
        model: null,
        skills: [],
        budget,
        tools: [capability].map((capability) => ({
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
      const scope = { tenantId: owner.tenantId, workspaceId: 'personal' };
      const actor = { ownerId: owner.ownerId, userId: owner.userId, tenantId: owner.tenantId };
      const sessionId = newEntityId();
      const original = host.runtime.context.personalLocalSessions;
      await original.store.createSession({
        ...scope,
        sessionId,
        ownerType: 'human',
        ownerId: owner.userId,
        title: '协议边界测试',
        now: new Date()
      });
      // This is a non-model protocol queue adapter. Actual producer/admission/storage remain original.
      const sessions = new SessionService({
        store: original.store,
        admission: original.admission,
        execution: {
          preflight: async () => ({ ok: true, executionBinding: binding }),
          submitRun: async () => ({ outcome: 'deferred', reason: 'session_busy' }),
          cancelRun: async () => true
        }
      });
      const meetingStore = await createSqliteMeetingStore(db);
      const meeting = await createMeetingService({
        store: meetingStore,
        sessions: original.store,
        verifyAudio: async () => {},
        tasks: createMeetingTaskPort({
          service: () => sessions,
          admission: original.admission,
          runs: () => store,
          workspaceId: 'personal',
          ledger: () => localRunLedger(db),
          ceiling: async () => ({ ...proof.facts })
        })
      });
      await meeting.command(actor, sessionId, { action: 'start' });
      await meeting.command(actor, sessionId, {
        action: 'append',
        position: 1,
        elapsedMs: 1,
        text: '范围仍有一个未决问题'
      });
      const digest = {
        overview: [],
        notes: [],
        decisions: [],
        requirements: [],
        issues: [],
        risks: [],
        actions: [],
        questions: [{ text: '范围如何确认？', sources: [1] }],
        currentDiscussion: []
      };
      if (lane === 'organizer')
        await meeting.command(actor, sessionId, {
          action: 'analyze',
          modelId: 'protocol-only-not-called'
        });
      else {
        await meeting.command(actor, sessionId, {
          action: 'state',
          status: 'ended',
          durationMs: 1
        });
        await meeting.update(
          actor,
          sessionId,
          { expectedRevision: 0, through: 1, final: true, digest },
          {
            runId: newEntityId(),
            callId: 'fixture-finalized-record',
            modelId: 'protocol-only-not-called'
          }
        );
        await meeting.command(actor, sessionId, {
          action: 'research',
          enabled: true,
          modelId: 'protocol-only-not-called'
        });
      }
      const recorded = (await meetingStore.read(sessionId))!.meeting;
      const task = lane === 'organizer' ? recorded.task! : recorded.research!.task!;
      expect(task.inputId, JSON.stringify(recorded)).toBeTruthy();
      const input = (await original.admission.getInput(scope, sessionId, task.inputId!))!;
      expect(input.actorType).toBe('service');
      expect(input.actorId).toBe(lane === 'organizer' ? 'meeting-organizer' : 'meeting-research');
      const session = { sessionId, inputId: input.id, inputSeq: input.inputSeq };
      const sections: never[] = [];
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
                answeringInputSeq: session.inputSeq,
                executionOptions: { taskMode: lane === 'organizer' ? 'execute' : 'ask' },
                policyRevision: 0,
                digest: createHash('sha256').update(JSON.stringify(sections)).digest('hex'),
                sections
              }
            }
          : {}),
        runId,
        taskId: newEntityId(),
        tenantId: owner.tenantId,
        workspaceId: 'personal',
        authority: 'isolated',
        idempotencyKey: `session-input:${session.inputId}`,
        idempotencyDigest: runId,
        prompt: '',
        tools: [capability],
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
        callId: 'tool:meeting-native',
        generation: run.leaseGeneration,
        bindingDigest: binding.closureDigest
      };
      const pluginScope = hostPluginScope(host, 'meeting', '本机会议记录');
      const definition = host.runtime.harness.capabilityCatalog
        .list()
        .find((item) => item.id === capability)!;
      expect(definition.registered).toBe(true);
      const declarations = await SqliteApplicationPermissionDeclarations.open(
        db,
        store,
        (_run, operation, retained) => pluginScope.current(owner.ownerId, operation, retained),
        { ownerId: owner.ownerId, itemId: component.installationId, domain: 'meeting' }
      );
      declarations.bindInstallationPredicates(pluginScope.predicates);
      const args = lane === 'organizer' ? { expectedRevision: 0, through: 1, digest } : {};
      const permissions = new CapabilityPermissions(
        await SqliteCapabilityPermissionStorage.open(db, store),
        () => [
          ...host.runtime.harness.capabilityCatalog.list(),
          ...['read', 'capture', 'organize', 'research'].map((operation) => ({
            id: `meeting.${operation}`,
            capability: `meeting.${operation}`,
            title: operation,
            description: operation,
            domain: '会议',
            sideEffect: operation === 'read' ? ('none' as const) : ('idempotent' as const),
            schema: { type: 'object', properties: {} },
            registered: true
          }))
        ]
      );
      permissions.attachApplications(declarations);
      const offer = (await permissions.offer(run, capability, args))!;
      expect(offer).toBeTruthy();
      const approve = createRunToolApprovalPolicyCore(
        store,
        { waiver: async () => null },
        permissions,
        undefined,
        permissionControl
      );
      expect(
        await approve({
          preparation: reference,
          runId,
          tenantId: owner.tenantId,
          callId: reference.callId.slice(5),
          capabilityId: capability,
          toolName: capability,
          toolSchema: definition.schema,
          arguments: args,
          sideEffect: definition.sideEffect,
          signal: new AbortController().signal
        })
      ).toMatchObject({ kind: 'allow' });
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
            const owner = await host.owners.current();
            return (
              principal.localOwnerAuthentication?.ownerId === owner?.ownerId &&
              principal.localOwnerAuthentication?.deviceId === owner?.deviceId
            );
          }
        })
      );
      const tool = meetingToolContributions(() => ({
        meetingTask: createSessionMeetingTaskTools(
          permissions,
          () => host.runtime.context.meeting,
          async (run, capability, input, native) =>
            (await invocation.invocation(run, capability, input, native)).invocation
        ),
        meetingEvidence: createSessionMeetingEvidenceReader(
          permissions,
          (actor, sessionId, query) =>
            host.runtime.context.meeting.evidence(actor, sessionId, query)
        )
      })).find((t) => t.id === capability)!;
      const dispatch = { callId: reference.callId.slice(5), native };
      const signal = new AbortController().signal;
      if (lane === 'organizer') {
        await expect(tool.run(args, run, signal, { callId: dispatch.callId })).rejects.toThrow();
        await expect(
          tool.run(args, run, signal, { ...dispatch, native: { ...native, writerFence: 'wrong' } })
        ).rejects.toThrow();
        await expect(tool.run({ ...args, through: 0 }, run, signal, dispatch)).rejects.toThrow();
      }
      const result = await tool.run(args, run, signal, dispatch);
      expect(result).toBeTruthy();
      expect(await tool.run(args, run, signal, dispatch)).toEqual(result);
      if (lane === 'organizer')
        expect((await meetingStore.read(sessionId))?.meeting.revision).toBe(1);
      if (lane === 'organizer') {
        await db.query(
          "UPDATE session_meetings SET body=json_remove(body,'$.task.inputId') WHERE session_id=?",
          [sessionId]
        );
        expect(await tool.run(args, run, signal, dispatch)).toEqual(result);
        await db.query(
          "UPDATE session_meetings SET body=json_set(body,'$.task.inputId',?) WHERE session_id=?",
          [session.inputId, sessionId]
        );
        const originalBody = (
          await db.query('SELECT body FROM session_meetings WHERE session_id=?', [sessionId])
        ).rows[0]!.body!;
        await db.query(
          "UPDATE session_meetings SET body=json_set(body,'$.task.submissionToken',?) WHERE session_id=?",
          [newEntityId(), sessionId]
        );
        await expect(tool.run(args, run, signal, dispatch)).rejects.toThrow();
        await db.query('UPDATE session_meetings SET body=? WHERE session_id=?', [
          originalBody,
          sessionId
        ]);
      } else {
        await meeting.command(actor, sessionId, { action: 'research', enabled: false });
        await expect(tool.run(args, run, signal, dispatch)).rejects.toThrow();
      }
      await setHostPluginEnabled(host, component.installationId, false);
      await expect(tool.run(args, run, signal, dispatch)).rejects.toThrow();
      await setHostPluginEnabled(host, component.installationId, true);
      await expect(tool.run(args, run, signal, dispatch)).rejects.toThrow();
      await original.store.bumpStopEpoch(scope, sessionId, 0, new Date(), true);
      await expect(tool.run(args, run, signal, dispatch)).rejects.toThrow();
      await meeting.dispose();
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120000
);
