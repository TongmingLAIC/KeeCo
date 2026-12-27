import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';
import { probeResourceProcess } from './helpers/probe-resource-process.js';
import { zipFromParts } from '@keeco/office-kernel';
import { ArtifactService, FsBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { resolvePersonalDataRoot, sqliteEngine } from '@keeco/storage';
import { DocumentHostAttachments } from '@keeco/execution-plane';
import { sessionRuntimeTools, type SessionRuntimeHost } from '@keeco/plugins/sessions';
import { createLocalFileSessionAttachmentReader } from '../apps/api/src/local-file-session-attachments.js';
import {
  coreFilesPermissionScope,
  localFilesAuthority
} from '../apps/api/src/local-files-authority.js';
import { fileBuiltinTools } from '../apps/api/src/core-file-tools.js';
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
  NativeAgentTools,
  SqliteCapabilityPermissionStorage,
  SqliteApplicationInvocation,
  createRunPrincipalReader
} from '@keeco/execution-plane';
import { startPersonalLocal } from '../apps/api/src/local-entry.js';
import { SqliteApplicationPermissionDeclarations } from '../packages/execution-plane/src/application-permission-declarations.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';
import { permissionControl } from './helpers/permission-policy.js';

it.each([
  { sessionBound: false, restart: false },
  { sessionBound: true, restart: false },
  { sessionBound: true, restart: true }
])(
  'validates genuine files consumers with Session binding=$sessionBound and restart=$restart',
  async ({ sessionBound, restart }) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-files-declarations-'));
    const key = randomBytes(32);
    const openHost = () =>
      startPersonalLocal(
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
    let capturedTarget: NativeAgentTools | undefined,
      actualPermissions: CapabilityPermissions | undefined;
    const start = async () => {
      if (!restart) return openHost();
      const register = NativeAgentTools.prototype.registerCapabilities,
        attach = CapabilityPermissions.prototype.attachApplications;
      const targets = new Set<NativeAgentTools>(),
        policies = new Set<CapabilityPermissions>();
      const registrations = vi
        .spyOn(NativeAgentTools.prototype, 'registerCapabilities')
        .mockImplementation(function (this: NativeAgentTools, ...args) {
          targets.add(this);
          return register.apply(this, args);
        });
      const authorities = vi
        .spyOn(CapabilityPermissions.prototype, 'attachApplications')
        .mockImplementation(function (this: CapabilityPermissions, ...args) {
          policies.add(this);
          return attach.apply(this, args);
        });
      try {
        const host = await openHost();
        expect(targets.size).toBe(1);
        expect(policies.size).toBe(1);
        [capturedTarget] = targets;
        [actualPermissions] = policies;
        return host;
      } finally {
        registrations.mockRestore();
        authorities.mockRestore();
      }
    };
    let host = await start();
    try {
      const owner = (await host.owners.current())!;
      const db = host.runtime.context.sqliteDatabase;
      const projectsReady = restart ? await hostPluginBinding(host, 'projects') : null;
      const sessionsReady = restart ? await hostPluginBinding(host, 'sessions') : null;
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
      let recoveryProject: string | undefined;
      let recoveryHeaders: Record<string, string> = {};
      let memoryRev = 0;
      const memoryText = 'Remember desktop original';
      const changeMemory = async (enabled: boolean) => {
        const reply = await host.app.inject({
          method: 'POST',
          url: '/api/v1/memory/document',
          headers: recoveryHeaders,
          payload: {
            scope: { kind: 'personal', id: owner.ownerId },
            expectedRevision: memoryRev,
            commandId: newEntityId(),
            memory: { text: memoryText },
            enabled,
            private: true
          }
        });
        expect(reply.statusCode, reply.body).toBe(200);
        memoryRev = reply.json().revision;
      };
      if (restart) {
        const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
        recoveryHeaders = {
          host: '127.0.0.1',
          origin: 'http://127.0.0.1',
          cookie: 'isolated_declarations=' + boot.token
        };
        const created = await host.app.inject({
          method: 'POST',
          url: '/api/v1/projects',
          headers: recoveryHeaders,
          payload: { name: 'Desktop recovery project', commandKey: 'recover' }
        });
        expect(created.statusCode, created.body).toBe(200);
        recoveryProject = created.json().project.id;
        const saved = await host.app.inject({
          method: 'POST',
          url: '/api/v1/projects/' + recoveryProject + '/files/write',
          headers: recoveryHeaders,
          payload: { path: 'original.txt', content: 'Desktop original text', expectedVersion: 0 }
        });
        expect(saved.statusCode, saved.body).toBe(200);
        await changeMemory(true);
      }
      const capability = 'files.list';
      const boundTools = [
        capability,
        'files.read',
        'files.manage',
        'session.attachment.read',
        ...(restart ? ['project.read', 'workspace.files.read', 'memory.read'] : [])
      ];
      const budget = {
        maxCalls: restart ? 20 : 10,
        maxAttemptsPerCall: 2,
        runDeadlineMs: 180_000
      };
      const binding = buildExecutionBinding({
        principal,
        agent: null,
        model: null,
        skills: [],
        budget,
        tools: boundTools.map((capability) => ({
          capability,
          capabilityVersion: '1.0.0',
          plugin: null,
          ...(capability === 'project.read' ? { component: projectsReady! } : {}),
          ...(capability === 'workspace.files.read' ? { component: sessionsReady! } : {}),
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
          payloadDigest: 'isolated-files-tool-input',
          ...(recoveryProject ? { projectId: recoveryProject } : {}),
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
        tools: boundTools,
        budget,
        binding,
        principal,
        history: null,
        executionKind: 'harness',
        approvalMode: 'full_access',
        now: new Date()
      });
      // Direct protocol dispatch runs without Harness's lease heartbeat; match the run deadline.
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
      const scope = coreFilesPermissionScope(() => host.owners.current());
      const definition = host.runtime.harness.capabilityCatalog
        .list()
        .find((item) => item.id === capability)!;
      expect(definition.registered).toBe(true);
      const declarations = await SqliteApplicationPermissionDeclarations.open(
        db,
        store,
        async (_run, capability, retained) => scope.current(owner.ownerId, capability, retained),
        { ownerId: owner.ownerId, itemId: owner.ownerId, domain: 'files' }
      );
      declarations.bindInstallationPredicates(scope.predicates);
      const args = { query: '', type: 'all' as const, offset: 0 };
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
      // An enabled provider supplies the operation; it does not create a task-wide grant.
      expect((await basis()).rows).toEqual([]);
      await permissions.recordDelegation(run, offer, 'agenda-bridge', args);
      await permissions.recordDelegation(run, offer, 'undeclared', args);
      await permissions.recordDelegation(run, offer, 'agenda-bridge', {
        ...args,
        cursor: newEntityId()
      });
      expect((await basis()).rows).toHaveLength(0);
      const display = applicationDeclarationOf(bridgeReference);
      expect(display).toMatchObject({ capability, destination: '本机个人文件与会话附件' });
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
      const tools = fileBuiltinTools(
        () => host.runtime.context.personalFiles,
        async (live, capability, args, native) => ({
          ...(await invocation.invocation(live, capability, args, native)),
          tenantId: owner.tenantId,
          userId: owner.userId
        })
      );
      const list = tools.find((t) => t.id === 'files.list')!;
      expect(
        await list.run(args, run, undefined, { callId: reference.callId.slice(5), native })
      ).toMatchObject({ data: [] });
      await expect(list.run(args, run, undefined, { callId: 'wrong', native })).rejects.toThrow();
      await expect(
        list.run(args, run, undefined, { callId: reference.callId.slice(5) })
      ).rejects.toThrow();
      let assertOldAttachmentRefused: (() => Promise<void>) | undefined;
      if (sessionBound) {
        let stage = 'publish';
        try {
          const attachmentOwner = new DocumentHostAttachments(
            new ArtifactService(
              new SqlArtifactMetaStore(sqliteEngine(db)),
              new FsBlobStore(resolvePersonalDataRoot(join(root, 'data')).objectsDir)
            ),
            new SqlArtifactMetaStore(sqliteEngine(db))
          );
          const bytes = Buffer.from(
            zipFromParts({
              '[Content_Types].xml': new TextEncoder().encode(
                '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
              ),
              '_rels/.rels': new TextEncoder().encode(
                '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
              ),
              'word/document.xml': new TextEncoder().encode(
                '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Original private Session attachment</w:t></w:r></w:p><w:sectPr/></w:body></w:document>'
              )
            })
          );
          const published = await attachmentOwner.publish(owner, {
            id: newEntityId(),
            name: 'original.docx',
            mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            content: bytes
          });
          const input = {
            attachmentId: published.artifactId ?? published.id,
            digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
            mode: 'structure' as const
          };
          const alias = 'session.attachment.read',
            definition = host.runtime.harness.capabilityCatalog
              .list()
              .find((row) => row.id === alias)!;
          const missingPreparation = { ...reference, callId: 'tool:attachment-missing' };
          const missingNative = {
            ...missingPreparation,
            kind: 'native-tool' as const,
            attemptId: newEntityId()
          };
          const dispatchAlias = async (native: typeof missingNative) =>
            ledger.beginDispatch({
              ownership,
              callId: native.callId,
              attemptId: native.attemptId,
              providerOrTool: alias,
              kind: 'tool',
              intent: {
                executionPin: { capability: alias },
                arguments: input,
                sideEffect: definition.sideEffect,
                schemaDigest:
                  'sha256:' +
                  createHash('sha256').update(JSON.stringify(definition.schema)).digest('hex')
              }
            });
          await dispatchAlias(missingNative);
          const authority = localFilesAuthority({
            authorization: host.runtime.context.authorization,
            owner: () => host.owners.current(),
            hostProfile: 'desktop',
            fence: async () => {
              await db.query('SELECT 1');
            },
            policy: (_ownerId, capability, action) =>
              permissions.withApplicationPolicy(owner.userId, capability, action)
          });
          const read = createLocalFileSessionAttachmentReader({
            invocation: () => invocation,
            admission: () => authority.admission,
            attachments: attachmentOwner,
            // This fixture tests the files/native contract; document policy is tested on the real local host separately.
            documentAccess: async (actor, operation, validate, action) => {
              expect(actor).toEqual({ tenantId: owner.tenantId, userId: owner.userId });
              expect(operation).toBe('read');
              await validate();
              return action();
            },
            office: host.runtime.context.office
          });
          const tool = sessionRuntimeTools({
            resolve: () => ({ attachments: read }) as SessionRuntimeHost,
            interactions: []
          }).find((tool) => tool.id === alias)!;
          await expect(
            tool.run(input, run, undefined, { callId: 'attachment-missing', native: missingNative })
          ).rejects.toThrow();
          const preparation = { ...reference, callId: 'tool:attachment-read' };
          const native = { ...preparation, kind: 'native-tool' as const, attemptId: newEntityId() };
          stage = 'declare';
          await declarations.declare(
            preparation,
            run,
            definition,
            input,
            (await permissions.offer(run, alias, input))!
          );
          await dispatchAlias(native);
          stage = 'read';
          expect(
            await tool.run(input, run, undefined, { callId: 'attachment-read', native })
          ).toMatchObject({ contentDigest: input.digest });
          await expect(
            tool.run(input, run, undefined, { callId: 'attachment-read' })
          ).rejects.toThrow();
          assertOldAttachmentRefused = async () => {
            await expect(
              tool.run(input, run, undefined, { callId: 'attachment-read', native })
            ).rejects.toThrow();
          };
        } catch (error) {
          throw new Error(`alias stage ${stage}`, { cause: error });
        }
      }
      const prepare = async (call: string, operation: Record<string, unknown>, declared = true) => {
        const capability = 'files.manage',
          input = { operation },
          definition = manageDefinition;
        const preparation = { ...reference, callId: `tool:${call}` };
        if (declared)
          await declarations.declare(
            preparation,
            run,
            definition,
            input,
            (await permissions.offer(run, capability, input))!
          );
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
      const operation = { action: 'create-file', name: 'native.md', parentId: null };
      const manage = tools.find((t) => t.id === 'files.manage')!;
      const manageDefinition = host.runtime.harness.capabilityCatalog
        .list()
        .find((entry) => entry.id === 'files.manage')!;
      const missing = await prepare('missing', operation, false);
      await expect(
        manage.run({ operation }, run, undefined, { callId: 'missing', native: missing })
      ).rejects.toThrow();
      await ledger.recordReceipt(
        {
          runId: missing.runId,
          callId: missing.callId,
          attemptId: missing.attemptId,
          writerFence: missing.writerFence,
          providerOrTool: 'files.manage',
          kind: 'tool',
          intent: {
            executionPin: { capability: 'files.manage' },
            arguments: { operation },
            sideEffect: manageDefinition.sideEffect,
            schemaDigest:
              'sha256:' +
              createHash('sha256').update(JSON.stringify(manageDefinition.schema)).digest('hex')
          }
        },
        { outcome: 'failed', result: { error: { code: 'application_dispatch_invalid' } } }
      );
      const createCall = sessionBound ? 'create-' + 'x'.repeat(180) : 'create';
      const create = await prepare(createCall, operation);
      const first = await manage.run({ operation }, run, undefined, {
        callId: createCall,
        native: create
      });
      expect(Object.keys(first).sort()).toEqual(['id', 'kind', 'name']);
      const receiptKey = String(
        (await db.query('SELECT command_id FROM file_command_receipts')).rows[0]!.command_id
      );
      expect(receiptKey.length).toBeLessThanOrEqual(200);
      if (!sessionBound) expect(receiptKey).toBe(`native:${run.id}:${create.callId}`);
      expect(
        await manage.run({ operation }, run, undefined, { callId: createCall, native: create })
      ).toEqual(first);
      expect(
        (await db.query('SELECT DISTINCT document_id FROM document_revisions')).rows
      ).toHaveLength(1);
      // Exercise the original native read tool with its own sealed declaration and dispatch.
      const readTool = tools.find((tool) => tool.id === 'files.read')!;
      const readInput = { kind: 'document', id: first.id };
      const readDefinition = host.runtime.harness.capabilityCatalog
        .list()
        .find((row) => row.id === 'files.read')!;
      const readPreparation = { ...reference, callId: 'tool:file-read' };
      await declarations.declare(
        readPreparation,
        run,
        readDefinition,
        readInput,
        (await permissions.offer(run, 'files.read', readInput))!
      );
      const readNative = {
        ...readPreparation,
        kind: 'native-tool' as const,
        attemptId: newEntityId()
      };
      await ledger.beginDispatch({
        ownership,
        callId: readNative.callId,
        attemptId: readNative.attemptId,
        providerOrTool: 'files.read',
        kind: 'tool',
        intent: {
          executionPin: { capability: 'files.read' },
          arguments: readInput,
          sideEffect: readDefinition.sideEffect,
          schemaDigest:
            'sha256:' +
            createHash('sha256').update(JSON.stringify(readDefinition.schema)).digest('hex')
        }
      });
      expect(
        await readTool.run(readInput, run, undefined, { callId: 'file-read', native: readNative })
      ).toMatchObject({ id: first.id, kind: 'document', name: 'native.md' });
      await expect(
        readTool.run(readInput, run, undefined, { callId: 'file-read' })
      ).rejects.toThrow();
      await expect(
        readTool.run({ ...readInput, id: newEntityId() }, run, undefined, {
          callId: 'file-read',
          native: readNative
        })
      ).rejects.toThrow();
      const actualRef = { ...readNative, callId: 'tool:recover-read', attemptId: newEntityId() };
      const realRead = (record: typeof run) =>
        capturedTarget!.invokeTool('files.read', readInput, record, undefined, {
          callId: 'recover-read',
          native: actualRef
        });
      const calls = [
        {
          capability: 'files.read',
          args: readInput as Record<string, unknown>,
          callId: 'recover-read',
          native: actualRef
        }
      ];
      const checkDomains = async (
        record: typeof run,
        projectsAllowed: boolean,
        memoryEnabled = projectsAllowed
      ) => {
        for (const call of calls.slice(1)) {
          const read = capturedTarget!.invokeTool(call.capability, call.args, record, undefined, {
            callId: call.callId,
            native: call.native
          });
          if (call.capability === 'memory.read') {
            const result = await read;
            expect(result).toHaveProperty('text', expect.any(String));
            expect(String(result.text).includes(memoryText)).toBe(memoryEnabled);
          } else if (projectsAllowed)
            expect(JSON.stringify(await read)).toContain(
              call.capability === 'project.read'
                ? 'Desktop recovery project'
                : 'Desktop original text'
            );
          else await expect(read).rejects.toThrow();
        }
      };
      if (restart) {
        for (const [capability, args] of [
          ['project.read', { projectId: recoveryProject }],
          ['workspace.files.read', { path: 'original.txt' }],
          ['memory.read', {}]
        ] as const) {
          const callId = 'recover-' + capability;
          calls.push({
            capability,
            args,
            callId,
            native: { ...actualRef, callId: 'tool:' + callId, attemptId: newEntityId() }
          });
        }
        for (const call of calls) {
          const def = host.runtime.harness.capabilityCatalog
            .list()
            .find((d) => d.id === call.capability)!;
          expect(
            await createRunToolApprovalPolicyCore(
              store,
              { waiver: async () => null },
              actualPermissions!,
              undefined,
              permissionControl
            )({
              preparation: { ...readPreparation, callId: call.native.callId },
              runId,
              tenantId: owner.tenantId,
              callId: call.callId,
              capabilityId: call.capability,
              toolName: call.capability,
              toolSchema: def.schema,
              arguments: call.args,
              sideEffect: def.sideEffect,
              signal: new AbortController().signal
            })
          ).toMatchObject({ kind: 'allow' });
          expect(
            await ledger.beginDispatch({
              ownership,
              callId: call.native.callId,
              attemptId: call.native.attemptId,
              providerOrTool: call.capability,
              kind: 'tool',
              intent: {
                executionPin: { capability: call.capability },
                arguments: call.args,
                sideEffect: def.sideEffect,
                schemaDigest:
                  'sha256:' + createHash('sha256').update(JSON.stringify(def.schema)).digest('hex')
              }
            })
          ).toMatchObject({ state: 'new' });
        }
        expect(await realRead(run)).toMatchObject({ id: first.id });
        await checkDomains(run, true);
      }
      if (restart) {
        await setHostPluginEnabled(host, projectsReady!.installationId, false);
        await changeMemory(false);
        await checkDomains(run, false);
        const originalBoot = await host.owners.bootstrap({
          ip: '127.0.0.1',
          userAgent: 'isolated'
        });
        await host.close();
        const observed = await probeResourceProcess({
          desktop: { root, key: key.toString('base64') },
          ownerId: owner.ownerId,
          runId,
          headers: {
            host: '127.0.0.1',
            origin: 'http://127.0.0.1',
            cookie: 'isolated_declarations=' + originalBoot.token
          },
          urls: ['/api/v1/files/entry?kind=document&id=' + first.id],
          calls
        });
        expect(observed.pid).not.toBe(process.pid);
        expect(observed.digest).toBe(binding.closureDigest);
        expect(observed.statuses).toEqual([200]);
        expect(observed.reads.map((r) => r.ok)).toEqual([true, false, false, true]);
        expect(observed.reads[3]?.text).not.toContain(memoryText);
        host = await start();
        const reopenedDb = host.runtime.context.sqliteDatabase;
        const restoredStore = await SqliteRunStore.open(reopenedDb, {
          sessions: new PgMirroringSessionLedgerQueries(reopenedDb)
        });
        const original = (await restoredStore.getRun(run.id))!;
        expect(original.binding?.closureDigest).toBe(binding.closureDigest);
        const invoke = () => realRead(original);
        await checkDomains(original, false);
        await expect(invoke()).resolves.toMatchObject({ id: first.id });
        await changeMemory(true);
        await checkDomains(original, false, true);
        await setHostPluginEnabled(host, projectsReady!.installationId, true);
        // Restart preserves an active binding, while an explicit disable/enable
        // rotates the acquisition. Old calls cannot reuse a new installation generation.
        await checkDomains(original, false, true);
        const originalEvidence = JSON.parse(
          String(
            (
              await reopenedDb.query(
                "SELECT record_json FROM capability_call_declarations WHERE run_id=? AND call_id=? AND capability='files.read'",
                [runId, actualRef.callId]
              )
            ).rows[0]?.record_json
          )
        );
        expect(await scope.current(owner.ownerId, 'files.read')).toEqual(originalEvidence.scope);
        await expect(invoke()).resolves.toMatchObject({ id: first.id });
        return;
      }
      const access = await invocation.invocation(run, 'files.manage', { operation }, create);
      await expect(
        host.runtime.context.personalFiles
          .forInvocation(access.invocation)
          .nativeOperate(
            { tenantId: owner.tenantId, userId: newEntityId() },
            operation as never,
            'foreign'
          )
      ).rejects.toThrow();
      await expect(
        manage.run({ operation: { ...operation, name: 'changed.md' } }, run, undefined, {
          callId: createCall,
          native: create
        })
      ).rejects.toThrow();
      const lateOperation = { action: 'create-file', name: 'late.md', parentId: null };
      const late = await prepare('late', lateOperation);
      let resume!: () => void;
      let entered!: () => void;
      const atCommit = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const wait = new Promise<void>((resolve) => {
        resume = resolve;
      });
      // The commit stops before it begins, so the revocation below is not
      // queued behind the open transaction; it then runs again from the start.
      const transact = db.transact.bind(db);
      const boundary = new Error('file command commit boundary');
      let stopped = false;
      const intercept = vi.spyOn(db, 'transact').mockImplementation(async (work) => {
        try {
          return await transact((tx) =>
            work({
              run: async (statements) => {
                if (
                  !stopped &&
                  statements.some((s) => s.sql.startsWith('INSERT INTO file_command_receipts'))
                ) {
                  stopped = true;
                  throw boundary;
                }
                return tx.run(statements);
              }
            })
          );
        } catch (error) {
          if (error !== boundary) throw error;
          entered();
          await wait;
          return transact(work);
        }
      });
      try {
        const pending = manage
          .run({ operation: lateOperation }, run, undefined, { callId: 'late', native: late })
          .then(
            (value) => ({ value }),
            (error: unknown) => {
              return { error };
            }
          );
        await Promise.race([
          atCommit,
          pending.then((outcome) => {
            throw new Error(
              `operation settled before its commit boundary: ${JSON.stringify(outcome)}`
            );
          })
        ]);
        if (session)
          await host.runtime.context.personalLocalSessions.store.bumpStopEpoch(
            { tenantId: owner.tenantId },
            session.sessionId,
            0,
            new Date(),
            true
          );
        else
          await db.query("UPDATE identity_users SET status='disabled' WHERE id=?", [owner.userId]);
        resume();
        expect(await pending).toHaveProperty('error');
        expect(
          (await db.query('SELECT DISTINCT document_id FROM document_revisions')).rows
        ).toHaveLength(1);
        expect((await db.query('SELECT command_id FROM file_command_receipts')).rows).toHaveLength(
          1
        );
      } finally {
        resume();
        intercept.mockRestore();
      }
      await db.query("UPDATE identity_users SET status='disabled' WHERE id=?", [owner.userId]);
      await assertOldAttachmentRefused?.();
      expect(await declarations.matches(run, capability, args, offer, reference.callId)).toBe(
        false
      );
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
  180_000
);
