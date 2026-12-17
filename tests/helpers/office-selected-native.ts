import { resolvePersonalDataRoot, sqliteEngine } from '@keeco/storage';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import type { SessionDocumentReference } from '@keeco/contracts';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { SqliteDocumentStore, createDocumentContentStore } from '@keeco/document';
import {
  SqliteRunStore,
  PgMirroringSessionLedgerQueries,
  buildExecutionBinding,
  sessionToolEvidence
} from '@keeco/agent-runtime';
import {
  NativeAgentTools,
  CapabilityPermissions,
  SessionEvidenceReader,
  SessionModelMessages,
  SqlSessionMessageEvidenceSource,
  nativeSessionHistoryContext
} from '@keeco/execution-plane';
import { officeUseAuthorizer } from '@keeco/plugins/documents';
import { createRunToolApprovalPolicyCore } from '../../packages/execution-plane/src/harness/approval-core.js';
import { verifySessionDocumentReferences } from '@keeco/plugins/documents';
import { startPersonalLocal } from './warm-personal-local.js';
import { setLocalPluginAvailability } from './local-application-permissions.js';
import { hostPluginBinding } from './host-plugin.js';
import { localRunLedger } from '../../apps/api/src/local-run-ledger.js';
import { permissionControl } from './permission-policy.js';

export type OfficePermissionGroup = 'text' | 'word' | 'spreadsheet' | 'presentation-pdf';

function officeGroup(format: string): OfficePermissionGroup {
  if (format === 'docx') return 'word';
  if (format === 'xlsx') return 'spreadsheet';
  if (format === 'pptx' || format === 'pdf') return 'presentation-pdf';
  return 'text';
}

const officeScenarios = [
  ...(['text', 'docx', 'xlsx', 'pptx', 'pdf'] as const)
    .flatMap((format) => [
      { format, selectedAccess: false, explicitTarget: false, sourceOperation: 'inspect' as const },
      { format, selectedAccess: true, explicitTarget: false, sourceOperation: 'inspect' as const },
      ...(['docx', 'xlsx', 'pdf'].includes(format)
        ? [
            {
              format,
              selectedAccess: true,
              explicitTarget: true,
              sourceOperation: 'inspect' as const
            }
          ]
        : [])
    ])
    .map((scenario) => ({ ...scenario, wholeWorkbookTarget: null })),
  {
    format: 'pdf' as const,
    selectedAccess: false,
    explicitTarget: false,
    sourceOperation: 'open' as const,
    wholeWorkbookTarget: null
  },
  {
    format: 'text' as const,
    selectedAccess: false,
    explicitTarget: false,
    sourceOperation: 'export' as const,
    wholeWorkbookTarget: null
  },
  ...(['code', 'markdown', 'docx', 'xlsx', 'pptx', 'pdf'] as const).map((format) => ({
    format,
    selectedAccess: false,
    explicitTarget: false,
    sourceOperation: 'export' as const,
    wholeWorkbookTarget: null
  })),
  ...[
    { format: 'docx' as const, sourceOperation: 'create' as const },
    { format: 'text' as const, sourceOperation: 'transact' as const },
    { format: 'xlsx' as const, sourceOperation: 'transact' as const },
    { format: 'pptx' as const, sourceOperation: 'compose' as const }
  ].map((scenario) => ({
    ...scenario,
    selectedAccess: false,
    explicitTarget: false,
    wholeWorkbookTarget: null
  })),
  ...(['text', 'code', 'markdown', 'docx', 'xlsx', 'pptx'] as const).map((format) => ({
    format,
    selectedAccess: false,
    explicitTarget: false,
    sourceOperation: 'undo' as const,
    wholeWorkbookTarget: null
  })),
  ...(['sheet-only', 'partial-window', 'large-window'] as const).map((wholeWorkbookTarget) => ({
    format: 'xlsx' as const,
    selectedAccess: true,
    explicitTarget: true,
    sourceOperation: 'inspect' as const,
    wholeWorkbookTarget
  }))
];

// Original local host tools, approval, cropper, receipts and maintenance consumer.
// Trusted admission/dispatch are driven explicitly, without a model or HTTP preflight.
// Each scenario owns its host, keys, storage and spies; partitions share only code.
export function officeSelectedNativeTests(group: OfficePermissionGroup) {
  it.each(officeScenarios.filter((scenario) => officeGroup(scenario.format) === group))(
    'consumes the original native $format $sourceOperation receipt with live document permissions (selected access=$selectedAccess, explicit target=$explicitTarget, workbook target=$wholeWorkbookTarget)',
    async ({ format, selectedAccess, explicitTarget, sourceOperation, wholeWorkbookTarget }) => {
      const root = await mkdtemp(join(tmpdir(), 'keeco-office-selected-native-'));
      // The host keeps document revisions under its data layout, not beside the database.
      const hostDocuments = (database: ConstructorParameters<typeof SqliteDocumentStore>[0]) =>
        new SqliteDocumentStore(
          database,
          createDocumentContentStore({
            directory: resolvePersonalDataRoot(join(root, 'data')).documentVersionsRoot,
            s3: null
          })
        );
      const key = randomBytes(32);
      const natives = new Set<NativeAgentTools>();
      const authorities = new Set<CapabilityPermissions>();
      const register = NativeAgentTools.prototype.registerCapabilities;
      const attach = CapabilityPermissions.prototype.attachApplications;
      const captureNative = vi
        .spyOn(NativeAgentTools.prototype, 'registerCapabilities')
        .mockImplementation(function (this: NativeAgentTools, ...args) {
          natives.add(this);
          return register.apply(this, args);
        });
      const capturePermissions = vi
        .spyOn(CapabilityPermissions.prototype, 'attachApplications')
        .mockImplementation(function (this: CapabilityPermissions, ...args) {
          authorities.add(this);
          return attach.apply(this, args);
        });
      let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
      try {
        try {
          host = await startPersonalLocal(
            configSchema.parse({
              identity: {
                mode: 'local-default',
                localOrigin: 'http://127.0.0.1',
                cookieName: 'isolated_office_selected_native'
              },
              personal: { dataRoot: join(root, 'data') },
              artifacts: { directory: join(root, 'attachments') },
              runtime: { workspaceId: 'personal' },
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
        } finally {
          captureNative.mockRestore();
          capturePermissions.mockRestore();
        }
        expect(natives.size).toBe(1);
        expect(authorities.size).toBe(1);
        const native = [...natives][0]!;
        const permissions = [...authorities][0]!;
        const documentComponent = await hostPluginBinding(host, 'documents');
        const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
        const owner = boot.owner;
        const headers = {
          host: '127.0.0.1',
          origin: 'http://127.0.0.1',
          cookie: `isolated_office_selected_native=${boot.token}`
        };
        const setAvailable = (enabled: boolean) =>
          setLocalPluginAvailability(
            host!,
            headers,
            owner.ownerId,
            'documents',
            ['documents.read'],
            enabled
          );
        const installations = await host.app.inject({
          headers,
          url: '/api/v1/standard-plugins/installations'
        });
        expect(installations.statusCode, installations.body).toBe(200);
        expect(installations.json()).not.toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              revision: expect.objectContaining({ packageKey: '@keeco/plugins/files' })
            })
          ])
        );
        const db = host.runtime.context.sqliteDatabase;
        const sessions = host.runtime.context.personalLocalSessions;
        const store = await SqliteRunStore.open(db, {
          sessions: new PgMirroringSessionLedgerQueries(db)
        });
        const ledger = localRunLedger(db);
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
        const bindingFor = (capabilities: string[]) =>
          buildExecutionBinding({
            principal,
            agent: null,
            model: null,
            skills: [],
            budget,
            tools: capabilities.map((capability) => ({
              capability,
              capabilityVersion: '1.0.0',
              plugin: null,
              ...(capability === 'office.use' ? { component: documentComponent } : {}),
              operations: []
            })),
            targetRequirements: {
              networkPolicy: null,
              deploymentTarget: null,
              sandboxProvider: null
            },
            compilerVersion: 'execution-binding-compiler/v1'
          });
        const openRun = async (
          documentReferences: SessionDocumentReference[] = [],
          sessionId?: string,
          sections: { role: 'notice'; inputId: null; text: string }[] = []
        ) => {
          const capabilities = sections.length
            ? ['office.use', 'session.evidence.read']
            : ['office.use'];
          const binding = bindingFor(capabilities);
          const draft = await sessions.admission.createDraft(
            owner.tenantId,
            owner.userId,
            60_000,
            new Date()
          );
          const accepted = await sessions.admission.accept({
            tenantId: owner.tenantId,
            workspaceId: 'personal',
            actor: { type: 'human', id: owner.userId, authorityCeiling: { documentReferences } },
            submissionToken: draft.submissionToken,
            payloadDigest: draft.submissionToken,
            ...(sessionId ? { sessionId } : {}),
            kind: 'queue',
            content: { text: 'Read the selected text' },
            now: new Date()
          });
          if (accepted.outcome !== 'accepted') throw new Error(`admission: ${accepted.outcome}`);
          const runId = newEntityId(),
            runtimeSessionId = newEntityId();
          await store.submitRun({
            runId,
            taskId: newEntityId(),
            tenantId: owner.tenantId,
            workspaceId: 'personal',
            authority: 'isolated',
            idempotencyKey: runId,
            idempotencyDigest: runId,
            prompt: '',
            tools: capabilities,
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
              sourceInputSeq: 1,
              answeringInputSeq: accepted.inputSeq,
              policyRevision: 0,
              digest: 'original-selected-office',
              sections
            }
          });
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
          const invoke = async (callId: string, args: Record<string, unknown>) => {
            const definition = permissions.definition('office.use', run)!;
            if (!('schema' in definition) || !('sideEffect' in definition))
              throw new Error('definition missing');
            const reference = {
              kind: 'native-tool-preparation' as const,
              runId,
              runtimeSessionId,
              writerFence: ownership.writerFence,
              callId: `tool:${callId}`,
              generation: run.leaseGeneration,
              bindingDigest: binding.closureDigest
            };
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
                callId,
                capabilityId: 'office.use',
                toolName: 'office.use',
                toolSchema: definition.schema,
                arguments: args,
                sideEffect: definition.sideEffect,
                signal: new AbortController().signal
              })
            ).toMatchObject({ kind: 'allow' });
            const dispatch = {
              ...reference,
              kind: 'native-tool' as const,
              attemptId: newEntityId()
            };
            expect(
              await ledger.beginDispatch({
                ownership,
                callId: dispatch.callId,
                attemptId: dispatch.attemptId,
                providerOrTool: 'office.use',
                kind: 'tool',
                intent: {
                  executionPin: { capability: 'office.use' },
                  arguments: args,
                  sideEffect: definition.sideEffect,
                  schemaDigest: `sha256:${createHash('sha256').update(JSON.stringify(definition.schema)).digest('hex')}`
                }
              })
            ).toMatchObject({ state: 'new' });
            const value = await native.invokeTool('office.use', args, run, undefined, {
              callId,
              native: dispatch
            });
            await ledger.recordReceipt(
              {
                runId,
                callId: dispatch.callId,
                attemptId: dispatch.attemptId,
                providerOrTool: 'office.use',
                kind: 'tool',
                writerFence: ownership.writerFence
              },
              {
                outcome: 'succeeded',
                result: {
                  isError: false,
                  value,
                  content: [{ type: 'text', text: JSON.stringify(value) }]
                }
              }
            );
            return value;
          };
          const finish = async () => {
            expect(
              (
                await ledger.settleBridgedRun(runId, {
                  output: 'Office operation finished',
                  writerFence: ownership.writerFence
                })
              ).settled
            ).toBe(true);
          };
          return { run, accepted, invoke, finish };
        };
        const creation = await openRun();
        const selectedText = format === 'pdf' ? 'Selected fragment' : 'Selected 😀 fragment';
        const outside = format === 'pptx' ? 'PRIVATE' : 'OUTSIDE_SELECTION_PRIVATE';
        const checkScope = (serialized: string) => {
          // C2 is outside the B2 cell selection, but inside a whole-workbook grant.
          if (wholeWorkbookTarget) expect(serialized).toContain(outside);
          else expect(serialized).not.toContain(outside);
        };
        const prefix = format === 'pdf' ? 'AA' : '前😀';
        const content = `${prefix}${selectedText}\n${outside}\n`;
        const startCharacter = [...prefix].length;
        const endCharacter = startCharacter + [...selectedText].length;
        let attachmentId: string | undefined;
        if (format === 'pdf') {
          const pdf = await PDFDocument.create();
          pdf.addPage().drawText(`${prefix}${selectedText}${outside}`, { x: 30, y: 500 });
          pdf.addPage().drawText(outside, { x: 30, y: 500 });
          const form = new FormData();
          form.append(
            'file',
            new Blob([new Uint8Array(await pdf.save())], { type: 'application/pdf' }),
            'selection.pdf'
          );
          const uploadRequest = new Request('http://127.0.0.1', { method: 'POST', body: form });
          const uploaded = await host.app.inject({
            method: 'POST',
            url: '/api/v1/agent-attachments',
            headers: { ...headers, 'content-type': uploadRequest.headers.get('content-type')! },
            payload: Buffer.from(await uploadRequest.arrayBuffer())
          });
          expect(uploaded.statusCode, uploaded.body).toBe(201);
          attachmentId = uploaded.json().id;
        }
        const created = (await creation.invoke(
          'create',
          format === 'pdf'
            ? {
                operation: 'open',
                arguments: { attachmentId }
              }
            : {
                operation: 'create',
                arguments: {
                  format,
                  title: format === 'code' ? 'selected.ts' : 'Selected text',
                  ...(format === 'docx'
                    ? {
                        plan: {
                          kind: 'docx',
                          title: 'Selected text',
                          blocks: [{ type: 'paragraph', text: content }]
                        }
                      }
                    : {})
                }
              }
        )) as { documentId: string; version: number; digest: string };
        let saved =
          format === 'docx' || format === 'pdf'
            ? created
            : format === 'pptx'
              ? ((await creation.invoke('compose', {
                  operation: 'compose',
                  arguments: {
                    documentId: created.documentId,
                    baseVersion: created.version,
                    baseDigest: created.digest,
                    plan: {
                      title: 'Selected text',
                      designMode: 'newTheme',
                      replaceExisting: true,
                      slides: [
                        {
                          clientRef: 'selected',
                          title: `${prefix}${selectedText}${outside}`,
                          bullets: [outside]
                        }
                      ]
                    }
                  }
                })) as typeof created)
              : ((await creation.invoke('write', {
                  operation: 'transact',
                  arguments: {
                    documentId: created.documentId,
                    baseVersion: created.version,
                    baseDigest: created.digest,
                    commands:
                      format === 'xlsx'
                        ? [
                            {
                              type: 'setTableCell',
                              sheetId: 's1',
                              cell: 'B2',
                              value: selectedText
                            },
                            { type: 'setTableCell', sheetId: 's1', cell: 'C2', value: outside }
                          ]
                        : [
                            {
                              type: 'patchSourceRange',
                              startCharacter: 0,
                              endCharacter: 1,
                              expectedText: '\n',
                              replacement: content
                            }
                          ]
                  }
                })) as typeof created);
        const full =
          format === 'docx' || format === 'pptx'
            ? ((await creation.invoke('inspect-full', {
                operation: 'inspect',
                arguments: { documentId: saved.documentId }
              })) as {
                metadata: {
                  blocks?: { blockId: string; text: string }[];
                  slides?: { slideId: string; elements: { elementId: string; text?: string }[] }[];
                };
              })
            : undefined;
        const blockId = full?.metadata.blocks?.find((block) =>
          block.text.includes(selectedText)
        )?.blockId;
        if (format === 'docx') expect(blockId).toBeTruthy();
        const slide = full?.metadata.slides?.find((entry) =>
          entry.elements.some((element) => element.text?.includes(selectedText))
        );
        const element = slide?.elements.find((entry) => entry.text?.includes(selectedText));
        if (format === 'pptx') expect(element).toBeTruthy();
        const selection: Partial<SessionDocumentReference['selection']> = wholeWorkbookTarget
          ? {}
          : format === 'xlsx'
            ? { sheetId: 's1', cell: 'B2' }
            : {
                ...(format === 'pdf' ? { page: 1 } : {}),
                ...(blockId ? { blockId } : {}),
                ...(slide && element
                  ? { slideId: slide.slideId, elementId: element.elementId }
                  : {}),
                startCharacter,
                endCharacter
              };
        const advanceHead = async () => {
          const edit = await openRun();
          const changedText = 'NEW_HEAD_ONLY';
          const command =
            format === 'xlsx'
              ? { type: 'setTableCell', sheetId: 's1', cell: 'B2', value: changedText }
              : format === 'pptx'
                ? { type: 'setTextBody', elementId: element!.elementId, text: changedText }
                : format === 'docx'
                  ? { type: 'setTextBody', blockId, text: changedText }
                  : {
                      type: 'patchSourceRange',
                      startCharacter,
                      endCharacter,
                      expectedText: selectedText,
                      replacement: changedText
                    };
          const edited = (await edit.invoke('edit-later', {
            operation: 'transact',
            arguments: {
              documentId: saved.documentId,
              baseVersion: saved.version,
              baseDigest: saved.digest,
              commands: [command]
            }
          })) as typeof created;
          expect(edited.version).toBe(saved.version + 1);
          expect(edited.digest).not.toBe(saved.digest);
          const head = await edit.invoke('inspect-later', {
            operation: 'inspect',
            arguments: { documentId: saved.documentId }
          });
          expect(head).toMatchObject({ version: edited.version, digest: edited.digest });
          expect(JSON.stringify(head)).toContain(changedText);
          expect(JSON.stringify(head)).not.toContain(selectedText);
          await edit.finish();
          return edited;
        };
        await creation.finish();
        await setAvailable(true);
        if (sourceOperation !== 'inspect') {
          let origin = creation;
          let callId =
            sourceOperation === 'transact'
              ? 'tool:write'
              : sourceOperation === 'compose'
                ? 'tool:compose'
                : 'tool:create';
          if (sourceOperation === 'export') {
            origin = await openRun([], creation.accepted.sessionId);
            const exported = await origin.invoke('export', {
              operation: 'export',
              arguments: {
                documentId: saved.documentId,
                baseVersion: saved.version,
                baseDigest: saved.digest
              }
            });
            expect(exported).toMatchObject({
              documentId: saved.documentId,
              version: saved.version,
              digest: saved.digest
            });
            await origin.finish();
            callId = 'tool:export';
          }
          if (sourceOperation === 'undo') {
            const changed = await advanceHead();
            origin = await openRun([], creation.accepted.sessionId);
            const undone = (await origin.invoke('undo', {
              operation: 'undo',
              arguments: {
                documentId: saved.documentId,
                baseVersion: changed.version,
                baseDigest: changed.digest,
                targetVersion: saved.version
              }
            })) as typeof saved;
            expect(undone).toMatchObject({
              documentId: saved.documentId,
              version: changed.version + 1,
              digest: saved.digest,
              restoredVersion: saved.version
            });
            saved = undone;
            await origin.finish();
            callId = 'tool:undo';
          }
          const messages = new SessionModelMessages(
            new SqlSessionMessageEvidenceSource(sqliteEngine(db)),
            ledger,
            sessions.store
          );
          const referenceId = `native-call:${origin.run.id}:${callId}`;
          await sessions.store.foldItemEvent(
            { tenantId: owner.tenantId },
            origin.accepted.sessionId,
            {
              itemId: referenceId,
              kind: 'call',
              parentItemId: null,
              audience: 'members',
              throughSeq: 1,
              payload: {
                kind: 'tool',
                runId: origin.run.id,
                callId,
                tool: 'office.use',
                sourceInputSeq: origin.run.input.sessionContext!.sourceInputSeq
              },
              now: new Date()
            }
          );
          const trace = await messages.getCall(
            owner.tenantId,
            origin.accepted.sessionId,
            origin.run.id,
            callId
          );
          expect(trace).toBeTruthy();
          const sections = [
            {
              role: 'notice' as const,
              inputId: null,
              text: JSON.stringify({ traceReference: referenceId, trace, truncated: false })
            }
          ];
          const next = await openRun([], origin.accepted.sessionId, sections);
          const evidence = sessionToolEvidence(sections)[0]!;
          const assemble = () =>
            nativeSessionHistoryContext(store, host!.runtime.agentContext).assemble({
              runId: next.run.id,
              snapshot: next.run.input.sessionContext!,
              tools: []
            });
          const readers = new Set<SessionEvidenceReader>();
          const originalRead = SessionEvidenceReader.prototype.readMany;
          const capture = vi
            .spyOn(SessionEvidenceReader.prototype, 'readMany')
            .mockImplementation(function (this: SessionEvidenceReader, ...args) {
              readers.add(this);
              return originalRead.apply(this, args);
            });
          let assembled: Awaited<ReturnType<typeof assemble>>;
          try {
            assembled = await assemble();
          } finally {
            capture.mockRestore();
          }
          expect(assembled.text).toContain(saved.documentId);
          const workingRequest = {
            runId: next.run.id,
            principal,
            scope: { tenantId: owner.tenantId, workspaceId: 'personal' },
            sessionId: origin.accepted.sessionId
          };
          const readWorking = () => host!.runtime.agentContext.assembleReferences(workingRequest);
          const working = await readWorking();
          const resource = working.references.find(
            (entry) => entry.id === 'keeco.office-working-resources'
          );
          expect(resource).toBeDefined();
          expect(resource!.content).not.toContain(selectedText);
          expect(resource!.content).not.toContain(outside);
          expect(JSON.parse(resource!.content)).toMatchObject({
            resources: [
              {
                documentId: saved.documentId,
                observed: { version: saved.version },
                state: 'observed-current'
              }
            ]
          });
          expect(readers.size).toBe(1);
          const reader = [...readers][0]!;
          const request = {
            purpose: 'session-compaction' as const,
            principal,
            sessionId: origin.accepted.sessionId,
            audience: 'members' as const,
            snapshotDigest: 'original-office-operation',
            sections
          };
          const readOriginal = () =>
            native.invokeTool(
              'session.evidence.read',
              {
                reference: evidence.reference,
                digest: evidence.digest,
                maxCharacters: evidence.content.length
              },
              next.run,
              undefined,
              { callId: 'read-original-operation' }
            );
          expect(await readOriginal()).toMatchObject({ content: evidence.content });
          await reader.validateMaintenance(request);
          if (format !== 'pdf') {
            await advanceHead();
            await expect(
              host.runtime.agentContext.validateReferences(workingRequest, working)
            ).rejects.toThrow('office_working_context_changed_before_adoption');
          }
          const latestWorking = await readWorking();
          const latestResource = latestWorking.references.find(
            (entry) => entry.id === 'keeco.office-working-resources'
          );
          expect(JSON.parse(latestResource!.content)).toMatchObject({
            resources: [
              {
                documentId: saved.documentId,
                observed: { version: saved.version },
                current: { version: saved.version + (format === 'pdf' ? 0 : 1) },
                state: format === 'pdf' ? 'observed-current' : 'changed-since-observation'
              }
            ]
          });
          const count = (await db.query('SELECT COUNT(*) AS n FROM agent_runs')).rows[0]!.n;
          expect(await readOriginal()).toMatchObject({ content: evidence.content });
          await reader.validateMaintenance(request);
          await assembled.validate();
          expect((await assemble()).text).toBe(assembled.text);
          await setAvailable(false);
          await expect(readWorking()).rejects.toThrow();
          await expect(
            host.runtime.agentContext.validateReferences(workingRequest, latestWorking)
          ).rejects.toThrow();
          await expect(assemble()).rejects.toThrow();
          await expect(assembled.validate()).rejects.toThrow();
          await expect(readOriginal()).rejects.toThrow();
          await expect(reader.validateMaintenance(request)).rejects.toThrow();
          // The file library belongs to the host. Disabling Office must not revoke
          // independently authorized file access or require a Files installation.
          const files = await host.app.inject({ headers, url: '/api/v1/files' });
          expect(files.statusCode, files.body).toBe(200);
          await setAvailable(true);
          await readWorking();
          expect((await assemble()).text).toBe(assembled.text);
          await assembled.validate();
          expect(await readOriginal()).toMatchObject({ content: evidence.content });
          await reader.validateMaintenance(request);
          expect(
            await messages.getCall(owner.tenantId, origin.accepted.sessionId, origin.run.id, callId)
          ).toEqual(trace);
          expect((await store.getRun(origin.run.id))!.binding).toEqual(origin.run.binding);
          expect((await store.getRun(origin.run.id))!.status).toBe('succeeded');
          expect((await db.query('SELECT COUNT(*) AS n FROM agent_runs')).rows[0]!.n).toBe(count);
          await next.finish();
          return;
        }
        const references = await verifySessionDocumentReferences(
          hostDocuments(db),
          {
            tenantId: owner.tenantId,
            userId: owner.userId
          },
          [
            {
              selection: {
                documentId: saved.documentId,
                version: saved.version,
                digest: saved.digest,
                format,
                name: 'Selected text',
                label: 'Selected fragment',
                ...selection
              },
              intent: 'analyze',
              annotations: []
            }
          ]
        );
        const execution = await openRun(references);
        const authorize = officeUseAuthorizer(sqliteEngine(db));
        expect(
          await authorize({
            runId: execution.run.id,
            principal: {
              tenantId: owner.tenantId,
              workspaceId: 'personal',
              subjectKind: 'user',
              subjectId: owner.userId
            }
          })
        ).toMatchObject([
          {
            documentId: saved.documentId,
            ...selection,
            intent: 'analyze'
          }
        ]);
        const inspected = await execution.invoke('inspect', {
          operation: 'inspect',
          arguments: {
            documentId: saved.documentId,
            ...(explicitTarget
              ? {
                  ...(format === 'docx'
                    ? { target: { blockId } }
                    : format === 'xlsx'
                      ? {
                          target:
                            wholeWorkbookTarget === 'sheet-only'
                              ? { sheetId: 's1' }
                              : wholeWorkbookTarget === 'partial-window'
                                ? { sheetId: 's1', rowStart: 1, rowCount: 2 }
                                : wholeWorkbookTarget === 'large-window'
                                  ? {
                                      sheetId: 's1',
                                      rowStart: 1,
                                      columnStart: 1,
                                      rowCount: 100,
                                      columnCount: 30
                                    }
                                  : { sheetId: 's1', cell: 'B2' }
                        }
                      : format === 'pdf'
                        ? { target: { page: 1, startCharacter, endCharacter } }
                        : {})
                }
              : {})
          }
        });
        expect(inspected).toMatchObject({
          documentId: saved.documentId,
          version: saved.version,
          digest: saved.digest,
          format,
          metadata:
            format === 'docx'
              ? {
                  partial: true,
                  coverage: 'human-selection-only',
                  blocks: [{ blockId, startCharacter, endCharacter, text: selectedText }]
                }
              : format === 'xlsx'
                ? {
                    partial: true,
                    sheets: [
                      {
                        sheetId: 's1',
                        cells: wholeWorkbookTarget
                          ? expect.arrayContaining([
                              expect.objectContaining({ cell: 'B2', value: selectedText }),
                              expect.objectContaining({ cell: 'C2', value: outside })
                            ])
                          : [{ cell: 'B2', value: selectedText }]
                      }
                    ]
                  }
                : format === 'pdf'
                  ? {
                      partial: true,
                      pages: [{ page: 1, text: selectedText, startCharacter, endCharacter }]
                    }
                  : format === 'pptx'
                    ? {
                        partial: true,
                        slides: [
                          {
                            slideId: slide!.slideId,
                            elements: [
                              {
                                elementId: element!.elementId,
                                textRanges: [{ startCharacter, endCharacter, text: selectedText }]
                              }
                            ]
                          }
                        ]
                      }
                    : { partial: true, startCharacter, endCharacter, text: selectedText }
        });
        checkScope(JSON.stringify(inspected));
        await execution.finish();
        const messages = new SessionModelMessages(
          new SqlSessionMessageEvidenceSource(sqliteEngine(db)),
          ledger,
          sessions.store
        );
        const referenceId = `native-call:${execution.run.id}:tool:inspect`;
        await sessions.store.foldItemEvent(
          { tenantId: owner.tenantId },
          execution.accepted.sessionId,
          {
            itemId: referenceId,
            kind: 'call',
            parentItemId: null,
            audience: 'members',
            throughSeq: 1,
            payload: {
              kind: 'tool',
              runId: execution.run.id,
              callId: 'tool:inspect',
              tool: 'office.use',
              sourceInputSeq: 1
            },
            now: new Date()
          }
        );
        const trace = await messages.getCall(
          owner.tenantId,
          execution.accepted.sessionId,
          execution.run.id,
          'tool:inspect'
        );
        expect(trace).toBeTruthy();
        const sections = [
          {
            role: 'notice' as const,
            inputId: null,
            text: JSON.stringify({ traceReference: referenceId, trace, truncated: false })
          }
        ];
        const evidence = sessionToolEvidence(sections)[0]!;
        if (selectedAccess) {
          const excludedScope =
            format === 'xlsx'
              ? { sheetId: 's1', cell: 'C2' }
              : { startCharacter: startCharacter + 1, endCharacter: endCharacter - 1 };
          const smaller = await verifySessionDocumentReferences(
            hostDocuments(db),
            { tenantId: owner.tenantId, userId: owner.userId },
            [
              {
                ...references[0]!,
                selection: {
                  ...references[0]!.selection,
                  ...excludedScope
                }
              }
            ]
          );
          const narrowed = await openRun(smaller, execution.accepted.sessionId, sections);
          expect(
            await authorize({
              runId: narrowed.run.id,
              principal: {
                tenantId: owner.tenantId,
                workspaceId: 'personal',
                subjectKind: 'user',
                subjectId: owner.userId
              }
            })
          ).toMatchObject([
            {
              documentId: saved.documentId,
              ...excludedScope
            }
          ]);
          // The new selection limits new reads. History retains the original
          // receipt, subject to current access to its recorded revision.
          const current = await narrowed.invoke('inspect-narrowed', {
            operation: 'inspect',
            arguments: { documentId: saved.documentId }
          });
          expect(JSON.stringify(current)).not.toContain(selectedText);
          expect(JSON.stringify(current)).toContain(
            format === 'xlsx' ? outside : [...selectedText].slice(1, -1).join('')
          );
          const historical = await native.invokeTool(
            'session.evidence.read',
            {
              reference: evidence.reference,
              digest: evidence.digest,
              maxCharacters: evidence.content.length
            },
            narrowed.run,
            undefined,
            { callId: 'read-original-selection' }
          );
          expect(historical).toMatchObject({ content: evidence.content });
          checkScope(JSON.stringify(historical));
          const history = await nativeSessionHistoryContext(
            store,
            host.runtime.agentContext
          ).assemble({
            runId: narrowed.run.id,
            snapshot: narrowed.run.input.sessionContext!,
            tools: []
          });
          expect(history.text).toContain(selectedText);
          checkScope(history.text);
          await history.validate();
          await narrowed.finish();
        }
        if (selectedAccess && !wholeWorkbookTarget) {
          const covering = structuredClone(references[0]!);
          if (format === 'xlsx') {
            delete covering.selection.cell;
            covering.selection.range = 'B2:C2';
          } else {
            covering.selection.startCharacter = 0;
            covering.selection.endCharacter = endCharacter + 1;
          }
          const widerReferences = await verifySessionDocumentReferences(
            hostDocuments(db),
            { tenantId: owner.tenantId, userId: owner.userId },
            [covering]
          );
          const wider = await openRun(widerReferences, execution.accepted.sessionId, sections);
          const historical = await native.invokeTool(
            'session.evidence.read',
            {
              reference: evidence.reference,
              digest: evidence.digest,
              maxCharacters: evidence.content.length
            },
            wider.run,
            undefined,
            { callId: 'read-contained-selection' }
          );
          expect(historical).toMatchObject({ content: evidence.content });
          expect(JSON.stringify(historical)).not.toContain(outside);
          const widerContext = await nativeSessionHistoryContext(
            store,
            host.runtime.agentContext
          ).assemble({
            runId: wider.run.id,
            snapshot: wider.run.input.sessionContext!,
            tools: []
          });
          expect(widerContext.text).toContain(selectedText);
          expect(widerContext.text).not.toContain(outside);
          await widerContext.validate();
          await wider.finish();
        }
        const next = await openRun(
          selectedAccess ? references : [],
          execution.accepted.sessionId,
          sections
        );
        if (selectedAccess) {
          const working = await host.runtime.agentContext.assembleReferences({
            runId: next.run.id,
            principal,
            scope: { tenantId: owner.tenantId, workspaceId: 'personal' },
            sessionId: execution.accepted.sessionId
          });
          expect(
            working.references.find((entry) => entry.id === 'keeco.office-working-resources')
          ).toMatchObject({ content: '' });
        }
        const readers = new Set<SessionEvidenceReader>();
        const readOriginal = () =>
          native.invokeTool(
            'session.evidence.read',
            {
              reference: evidence.reference,
              digest: evidence.digest,
              maxCharacters: evidence.content.length
            },
            next.run,
            undefined,
            { callId: 'read-original' }
          );
        const originalRead = SessionEvidenceReader.prototype.readMany;
        const spy = vi
          .spyOn(SessionEvidenceReader.prototype, 'readMany')
          .mockImplementation(function (this: SessionEvidenceReader, ...args) {
            readers.add(this);
            return originalRead.apply(this, args);
          });
        try {
          // A later Run reads the exact original cropped receipt through
          // the production reader. Maintenance has its own source authorization.
          const original = await readOriginal();
          expect(original).toMatchObject({
            reference: evidence.reference,
            digest: evidence.digest,
            content: evidence.content
          });
          checkScope(JSON.stringify(original));
        } finally {
          spy.mockRestore();
        }
        expect(readers.size).toBe(1);
        const reader = [...readers][0]!;
        const request = {
          purpose: 'session-compaction' as const,
          principal,
          sessionId: execution.accepted.sessionId,
          audience: 'members' as const,
          snapshotDigest: 'original-selected-office',
          sections
        };
        const assemble = () =>
          nativeSessionHistoryContext(store, host!.runtime.agentContext).assemble({
            runId: next.run.id,
            snapshot: next.run.input.sessionContext!,
            tools: []
          });
        const assembled = await assemble();
        expect(assembled.text).toContain(selectedText);
        checkScope(assembled.text);
        await reader.validateMaintenance(request);
        if (format !== 'pdf') {
          // A later native edit changes the head without rewriting the selected
          // source receipt. History must continue to authorize its original revision.
          await advanceHead();
          await expect(
            verifySessionDocumentReferences(
              hostDocuments(db),
              { tenantId: owner.tenantId, userId: owner.userId },
              references
            )
          ).rejects.toThrow('document_selection_stale');
        }
        const count = (await db.query('SELECT COUNT(*) AS n FROM agent_runs')).rows[0]!.n;
        await reader.validateMaintenance(request);
        expect(await readOriginal()).toMatchObject({ content: evidence.content });
        await assembled.validate();
        expect((await assemble()).text).toBe(assembled.text);
        await setAvailable(false);
        await expect(reader.validateMaintenance(request)).rejects.toThrow();
        await expect(readOriginal()).rejects.toThrow();
        await expect.soft(assembled.validate()).rejects.toThrow();
        await expect.soft(assemble()).rejects.toThrow();
        await setAvailable(true);
        await reader.validateMaintenance(request);
        expect(await readOriginal()).toMatchObject({ content: evidence.content });
        await assembled.validate();
        expect((await assemble()).text).toBe(assembled.text);
        expect(
          await messages.getCall(
            owner.tenantId,
            execution.accepted.sessionId,
            execution.run.id,
            'tool:inspect'
          )
        ).toEqual(trace);
        expect((await store.getRun(execution.run.id))!.binding).toEqual(execution.run.binding);
        expect((await store.getRun(execution.run.id))!.status).toBe('succeeded');
        expect((await db.query('SELECT COUNT(*) AS n FROM agent_runs')).rows[0]!.n).toBe(count);
        await next.finish();
      } finally {
        await host?.close();
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }
  );
}
