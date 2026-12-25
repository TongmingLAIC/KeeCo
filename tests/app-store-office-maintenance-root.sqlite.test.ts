import { sqliteEngine } from '@keeco/storage';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setHostPluginEnabled, hostPluginBinding, hostPluginScope } from './helpers/host-plugin.js';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import { configSchema } from '@keeco/config';
import { SqliteDocumentStore } from '@keeco/document';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import {
  SqliteRunStore,
  PgMirroringSessionLedgerQueries,
  buildExecutionBinding,
  sessionToolEvidence
} from '@keeco/agent-runtime';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  SqliteApplicationInvocation,
  createRunPrincipalReader,
  SessionEvidenceReader,
  SessionModelMessages,
  SqlSessionMessageEvidenceSource,
  nativeSessionHistoryContext,
  officeRunEvidenceAuthorizer,
  officeEvidenceAuthorizer
} from '@keeco/execution-plane';
import { createLocalOfficeUseTool, officeUseAuthorizer } from '@keeco/plugins/documents';
import { officeBuiltinTools, OFFICE_DEPLOYMENT_INSTALLATION } from '@keeco/plugins/documents';
import { agentRuntimeTools } from '@keeco/plugins/sessions';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { SqliteApplicationPermissionDeclarations } from '../packages/execution-plane/src/application-permission-declarations.js';
import { createRunToolApprovalPolicyCore } from '../packages/execution-plane/src/harness/approval-core.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';
import { permissionControl } from './helpers/permission-policy.js';

// Real isolated local host, Office document, ledger and permissions. No model calls.
it.each([undefined, 'result', 'arguments'] as const)(
  'revalidates original Office revisions through the production maintenance reader (%s)',
  async (copyPart) => {
    const capability = 'office.use';
    const root = await mkdtemp(join(tmpdir(), 'keeco-office-maintenance-root-'));
    const key = randomBytes(32);
    const host = await startPersonalLocal(
      configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_office_maintenance_root'
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' },
        runtime: { workspaceId: 'personal' }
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
      const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 };
      const component = await hostPluginBinding(host, 'documents');
      const binding = buildExecutionBinding({
        principal,
        agent: null,
        model: null,
        skills: [],
        budget,
        tools: [capability, 'agent.result'].map((capability) => ({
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
      {
        const admission = host.runtime.context.personalLocalSessions.admission;
        const draft = await admission.createDraft(owner.tenantId, owner.userId, 60000, new Date());
        const accepted = await admission.accept({
          tenantId: owner.tenantId,
          workspaceId: 'personal',
          actor: { type: 'human', id: owner.userId },
          submissionToken: draft.submissionToken,
          payloadDigest: 'isolated-files-tool-input',
          kind: 'queue',
          content: { text: '管理我的文件' },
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
                digest: 'isolated-files-snapshot',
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
        tools: [capability, 'agent.result'],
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
      const scope = hostPluginScope(host, 'documents', '本机个人文档与模板');
      const definition = host.runtime.harness.capabilityCatalog
        .list()
        .find((item) => item.id === capability)!;
      expect(definition.registered).toBe(true);
      const declarations = await SqliteApplicationPermissionDeclarations.open(
        db,
        store,
        async (_run, capability) => scope.current(owner.ownerId, capability),
        { ownerId: owner.ownerId, itemId: component.installationId, domain: 'documents' }
      );
      declarations.bindInstallationPredicates(scope.predicates);
      const args = {
        ...(capability === 'office.use' ? { operation: 'create' } : {}),
        arguments: { title: 'Native note', format: 'text' }
      };
      const permissions = new CapabilityPermissions(
        await SqliteCapabilityPermissionStorage.open(db, store),
        () => [
          ...host.runtime.harness.capabilityCatalog.list(),
          ...['read', 'create', 'edit', 'review', 'export', 'templates', 'defaults'].map(
            (operation) => ({
              id: `documents.${operation}`,
              capability: `documents.${operation}`,
              title: operation,
              description: operation,
              domain: '文档',
              sideEffect: operation === 'read' ? ('none' as const) : ('idempotent' as const),
              schema: { type: 'object', properties: {} },
              registered: true
            })
          )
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
      const authorize = async (...args: Parameters<SqliteApplicationInvocation['invocation']>) =>
        (await invocation.invocation(...args)).invocation;
      const tool =
        capability === 'office.use'
          ? createLocalOfficeUseTool(
              sqliteEngine(db),
              (context, operation, body, key) =>
                host.runtime.context.office.invokeWithContext(
                  { ...context, installationId: OFFICE_DEPLOYMENT_INSTALLATION },
                  operation,
                  body,
                  key
                ),
              authorize
            )
          : officeBuiltinTools(host.runtime.context.office, authorize).find(
              (t) => t.id === capability
            )!;
      const dispatch = { callId: reference.callId.slice(5), native };
      await expect(tool.run(args, run, undefined, { callId: dispatch.callId })).rejects.toThrow();
      await expect(
        tool.run(args, run, undefined, { ...dispatch, native: { ...native, writerFence: 'wrong' } })
      ).rejects.toThrow();
      await expect(
        tool.run(
          { ...args, arguments: { ...args.arguments, title: 'forged' } },
          run,
          undefined,
          dispatch
        )
      ).rejects.toThrow();
      const created = await tool.run(args, run, undefined, dispatch);
      expect(JSON.stringify(created)).toContain('documentId');
      await ledger.recordReceipt(
        {
          runId,
          callId: native.callId,
          attemptId: native.attemptId,
          providerOrTool: capability,
          kind: 'tool',
          writerFence: ownership.writerFence
        },
        {
          outcome: 'succeeded',
          result: {
            isError: false,
            value: created,
            content: [{ type: 'text', text: JSON.stringify(created) }]
          }
        }
      );
      const version = created as { documentId: string; version: number; digest: string };
      const writeArgs = {
        operation: 'transact',
        arguments: {
          documentId: version.documentId,
          baseVersion: version.version,
          baseDigest: version.digest,
          commands: [
            {
              type: 'patchSourceRange',
              startCharacter: 0,
              endCharacter: 1,
              expectedText: '\n',
              replacement: 'Original Office revision text. '.repeat(30) + '\n'
            }
          ]
        }
      };
      const writeReference = { ...reference, callId: 'tool:office-write' };
      expect(
        await approve({
          preparation: writeReference,
          runId,
          tenantId: owner.tenantId,
          callId: 'office-write',
          capabilityId: capability,
          toolName: capability,
          toolSchema: definition.schema,
          arguments: writeArgs,
          sideEffect: definition.sideEffect,
          signal: new AbortController().signal
        })
      ).toMatchObject({ kind: 'allow' });
      const selectedNative = {
        ...writeReference,
        kind: 'native-tool' as const,
        attemptId: newEntityId()
      };
      expect(
        await ledger.beginDispatch({
          ownership,
          callId: selectedNative.callId,
          attemptId: selectedNative.attemptId,
          providerOrTool: capability,
          kind: 'tool',
          intent: {
            executionPin: { capability },
            arguments: writeArgs,
            sideEffect: definition.sideEffect,
            schemaDigest:
              'sha256:' +
              createHash('sha256').update(JSON.stringify(definition.schema)).digest('hex')
          }
        })
      ).toMatchObject({ state: 'new' });
      const updated = await tool.run(writeArgs, run, undefined, {
        callId: 'office-write',
        native: selectedNative
      });
      expect(updated).toMatchObject({ documentId: version.documentId, version: 2 });
      await ledger.recordReceipt(
        {
          runId,
          callId: selectedNative.callId,
          attemptId: selectedNative.attemptId,
          providerOrTool: capability,
          kind: 'tool',
          writerFence: ownership.writerFence
        },
        {
          outcome: 'succeeded',
          result: {
            isError: false,
            value: updated,
            content: [{ type: 'text', text: JSON.stringify(updated) }]
          }
        }
      );
      const documentStore = new SqliteDocumentStore(db);
      const originalOffice = officeRunEvidenceAuthorizer(
        null,
        documentStore,
        store,
        officeEvidenceAuthorizer(
          null,
          documentStore,
          officeUseAuthorizer(sqliteEngine(db)),
          async (actor, _operation, validate, action) => {
            expect(actor).toEqual({ tenantId: owner.tenantId, userId: owner.userId });
            return permissions.withApplicationPolicy(owner.userId, 'documents.read', async () => {
              await validate();
              const value = await action();
              await validate();
              return value;
            });
          }
        )
      );
      const resultTool = agentRuntimeTools({
        store: {
          listCalls: (id) => store.listCalls(id),
          readToolEvidence: (id, callId) => store.readToolEvidence(id, callId)
        },
        resourceRunEvidence: (_kind, ...args) => originalOffice.authorize(...args),
        catalog: { describeCapability: () => null }
      }).find((tool) => tool.id === 'agent.result')!;
      const indexArgs = resultTool.schema.parse(
        copyPart
          ? { callId: selectedNative.callId, part: copyPart, offset: 1, maxCharacters: 30 }
          : { part: 'index' }
      );
      const indexValue = await resultTool.run(indexArgs, run);
      const indexCall = 'tool:office-index',
        indexAttempt = newEntityId();
      expect(
        await ledger.beginDispatch({
          ownership,
          callId: indexCall,
          attemptId: indexAttempt,
          providerOrTool: 'agent.result',
          kind: 'tool',
          intent: {
            executionPin: { capability: 'agent.result' },
            arguments: indexArgs,
            sideEffect: 'none',
            schemaDigest:
              'sha256:' +
              createHash('sha256')
                .update(JSON.stringify(z.toJSONSchema(resultTool.schema)))
                .digest('hex')
          }
        })
      ).toMatchObject({ state: 'new' });
      await ledger.recordReceipt(
        {
          runId,
          callId: indexCall,
          attemptId: indexAttempt,
          providerOrTool: 'agent.result',
          kind: 'tool',
          writerFence: ownership.writerFence
        },
        {
          outcome: 'succeeded',
          result: {
            isError: false,
            value: indexValue,
            content: [{ type: 'text', text: JSON.stringify(indexValue) }]
          }
        }
      );
      expect(
        (
          await ledger.settleBridgedRun(runId, {
            output: 'Created original document',
            writerFence: ownership.writerFence
          })
        ).settled
      ).toBe(true);
      const sessions = host.runtime.context.personalLocalSessions;
      const messages = new SessionModelMessages(
        new SqlSessionMessageEvidenceSource(sqliteEngine(db)),
        ledger,
        sessions.store
      );
      const referenceId = `native-call:${runId}:${selectedNative.callId}`;
      await sessions.store.foldItemEvent({ tenantId: owner.tenantId }, session!.sessionId, {
        itemId: referenceId,
        kind: 'call',
        parentItemId: null,
        audience: 'members',
        throughSeq: 1,
        payload: {
          kind: 'tool',
          runId,
          callId: selectedNative.callId,
          tool: capability,
          sourceInputSeq: 1
        },
        now: new Date()
      });
      const trace = await messages.getCall(
        owner.tenantId,
        session!.sessionId,
        runId,
        selectedNative.callId
      );
      expect(trace).toBeTruthy();
      const section = {
        role: 'notice' as const,
        inputId: null,
        text: JSON.stringify({ traceReference: referenceId, trace, truncated: false })
      };
      const indexReference = `native-call:${runId}:${indexCall}`;
      await sessions.store.foldItemEvent({ tenantId: owner.tenantId }, session!.sessionId, {
        itemId: indexReference,
        kind: 'call',
        parentItemId: null,
        audience: 'members',
        throughSeq: 2,
        payload: {
          kind: 'tool',
          runId,
          callId: indexCall,
          tool: 'agent.result',
          sourceInputSeq: 1
        },
        now: new Date()
      });
      const indexTrace = await messages.getCall(
        owner.tenantId,
        session!.sessionId,
        runId,
        indexCall
      );
      expect(indexTrace).toBeTruthy();
      const indexSection = {
        role: 'notice' as const,
        inputId: null,
        text: JSON.stringify({
          traceReference: indexReference,
          trace: indexTrace,
          truncated: false
        })
      };
      const draft = await sessions.admission.createDraft(
        owner.tenantId,
        owner.userId,
        60000,
        new Date()
      );
      const accepted = await sessions.admission.accept({
        tenantId: owner.tenantId,
        workspaceId: 'personal',
        actor: { type: 'human', id: owner.userId },
        submissionToken: draft.submissionToken,
        payloadDigest: draft.submissionToken,
        sessionId: session!.sessionId,
        kind: 'queue',
        content: { text: 'Read original document' },
        now: new Date()
      });
      if (accepted.outcome !== 'accepted')
        throw new Error(`session admission: ${accepted.outcome}`);
      const nextId = newEntityId(),
        nextSession = newEntityId();
      await store.submitRun({
        runId: nextId,
        taskId: newEntityId(),
        tenantId: owner.tenantId,
        workspaceId: 'personal',
        authority: 'isolated',
        idempotencyKey: nextId,
        idempotencyDigest: nextId,
        prompt: '',
        tools: [capability, 'agent.result'],
        budget,
        binding,
        principal,
        history: null,
        executionKind: 'harness',
        approvalMode: 'full_access',
        now: new Date(),
        sessionAdmission: {
          sessionId: accepted.sessionId,
          inputId: accepted.inputId,
          stopEpoch: 0,
          role: 'root'
        },
        sessionContext: {
          sessionId: accepted.sessionId,
          sourceInputSeq: session!.inputSeq,
          answeringInputSeq: accepted.inputSeq,
          policyRevision: 0,
          digest: 'original-office-history',
          sections: copyPart ? [indexSection] : [section, indexSection]
        }
      });
      expect(
        (
          await ledger.claimQueuedRun({
            runId: nextId,
            runtimeSessionId: nextSession,
            tenantId: owner.tenantId,
            workspaceId: 'personal',
            conversationId: newEntityId(),
            publicationId: 'isolated',
            generationId: 'isolated',
            createdAt: new Date().toISOString()
          })
        ).claimed
      ).toBe(true);
      const next = (await store.getRun(nextId))!;
      const observed = new Set<SessionEvidenceReader>();
      const originalRead = SessionEvidenceReader.prototype.readMany;
      const spy = vi
        .spyOn(SessionEvidenceReader.prototype, 'readMany')
        .mockImplementation(function (this: SessionEvidenceReader, ...args) {
          observed.add(this);
          return originalRead.apply(this, args);
        });
      const assemble = () =>
        nativeSessionHistoryContext(store, host.runtime.agentContext).assemble({
          runId: next.id,
          snapshot: next.input.sessionContext!,
          tools: []
        });
      let assembled!: Awaited<ReturnType<typeof assemble>>;
      try {
        assembled = await assemble();
      } finally {
        spy.mockRestore();
      }
      expect(observed.size).toBe(1);
      const reader = [...observed][0]!;
      const grant = (enabled: boolean) =>
        setHostPluginEnabled(host, component.installationId, enabled);
      const request = {
        purpose: 'session-compaction' as const,
        principal,
        sessionId: accepted.sessionId,
        audience: 'members' as const,
        snapshotDigest: 'original-office-history',
        sections: copyPart ? [indexSection] : [section, indexSection]
      };
      const count = (await db.query('SELECT COUNT(*) AS n FROM agent_runs')).rows[0]!.n;
      await grant(true);
      await reader.validateMaintenance(request);
      await grant(false);
      await expect(reader.validateMaintenance(request)).rejects.toThrow();
      await expect(assembled.validate()).rejects.toThrow();
      await expect(assemble()).rejects.toThrow();
      await grant(true);
      await reader.validateMaintenance(request);
      await assembled.validate();
      expect((await assemble()).text).toBe(assembled.text);
      if (!copyPart) {
        // Revoke the real domain grant after source authorization, while the
        // production reader awaits its final Session membership read.
        const originalMemberships = sessions.store.listMemberships.bind(sessions.store);
        // The scheduler also reads memberships for this Session while reconciling Office artifacts.
        const evidenceRead = new AsyncLocalStorage<boolean>();
        let membershipReads = 0;
        let atFinalMembership!: () => void;
        const finalMembership = new Promise<void>((resolve) => {
          atFinalMembership = resolve;
        });
        let releaseMembership!: () => void;
        const membershipGate = new Promise<void>((resolve) => {
          releaseMembership = resolve;
        });
        const membershipSpy = vi
          .spyOn(sessions.store, 'listMemberships')
          .mockImplementation(async (...args) => {
            if (evidenceRead.getStore() && ++membershipReads === 2) {
              atFinalMembership();
              await membershipGate;
            }
            return originalMemberships(...args);
          });
        const source = sessionToolEvidence([section])[0]!;
        const reading = evidenceRead
          .run(true, () =>
            reader.readMany(next, [{ reference: source.reference, digest: source.digest }])
          )
          .then(
            () => 'disclosed',
            (error: unknown) => error
          );
        try {
          await Promise.race([
            finalMembership,
            reading.then((outcome) => {
              throw new Error('Evidence read ended before the final membership boundary', {
                cause: outcome
              });
            })
          ]);
          // Revoke from the owner operation, outside the reader's inherited SQL
          // guards. The suspended read must still reject when it resumes.
          expect((await grant(false)).desiredState).toBe('disabled');
          releaseMembership();
          expect(await reading).toBeInstanceOf(Error);
        } finally {
          releaseMembership();
          await reading;
          membershipSpy.mockRestore();
        }
        await grant(true);
        expect((await assemble()).text).toBe(assembled.text);
      }
      expect((await store.getRun(runId))!.binding).toEqual(binding);
      expect((await store.getRun(runId))!.status).toBe('succeeded');
      expect((await db.query('SELECT COUNT(*) AS n FROM agent_runs')).rows[0]!.n).toBe(count);
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
