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
import { createLocalOfficeUseTool } from '@keeco/plugins/documents';
import { officeBuiltinTools, OFFICE_DEPLOYMENT_INSTALLATION } from '@keeco/plugins/documents';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { SqliteApplicationPermissionDeclarations } from '../packages/execution-plane/src/application-permission-declarations.js';
import { createRunToolApprovalPolicyCore } from '../packages/execution-plane/src/harness/approval-core.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';
import { sqliteEngine } from '@keeco/storage/driver';
import { permissionControl } from './helpers/permission-policy.js';

it.each(['office.create', 'office.use', 'office.startgeneration', 'office.listthemes'])(
  'checks original %s native dispatch, declaration, args and current document policy',
  async (capability) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-documents-dispatch-'));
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
      const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 };
      const component = await hostPluginBinding(host, 'documents');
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
      let arguments_: Record<string, unknown> = { title: 'Native note', format: 'text' };
      if (capability === 'office.startgeneration') {
        const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
        const seeded = await host.app.inject({
          method: 'POST',
          url: '/api/v1/plugins/deployment:keeco.office.office/tools/create',
          headers: {
            host: '127.0.0.1',
            origin: 'http://127.0.0.1',
            cookie: `isolated_declarations=${boot.token}`,
            'idempotency-key': 'seed-document'
          },
          payload: { input: { title: 'Native slides', format: 'pptx' } }
        });
        expect(seeded.statusCode, seeded.body).toBe(200);
        arguments_ = {
          documentId: seeded.json().documentId,
          outline: {
            title: 'Draft',
            designMode: 'newTheme',
            theme: 'tech',
            pages: [{ title: 'One', purpose: 'Summary', layout: 'bullets' }]
          }
        };
      }
      if (capability === 'office.listthemes') arguments_ = { format: 'pptx' };
      const args = {
        ...(capability === 'office.use' ? { operation: 'create' } : {}),
        arguments: arguments_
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
      expect(JSON.stringify(created)).toContain(
        capability === 'office.listthemes' ? 'templates' : 'documentId'
      );
      expect(await tool.run(args, run, undefined, dispatch)).toEqual(created);
      await setHostPluginEnabled(host, component.installationId, false);
      await expect(tool.run(args, run, undefined, dispatch)).rejects.toThrow();
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
