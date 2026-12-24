import { isMeetingContextSection } from '@keeco/plugins/meeting';
import { hostPluginAuthority, hostPluginBinding, setHostPluginEnabled } from './host-plugin.js';
import { localMeetingAudio } from '../../apps/api/src/local-meeting-audio.js';
import { localWhiteboardMaterial } from '../../packages/plugins/src/modules/whiteboard/host/material.js';
import {
  localMaterialPublication,
  localMaterialAccess
} from '../../apps/api/src/local-material-access.js';
import { localWhiteboardAuthority } from '../../packages/plugins/src/modules/whiteboard/host/authority.js';
import { localMeetingAuthority } from '../../apps/api/src/local-meeting-authority.js';
import { sha256Hex } from '@keeco/contracts/sha256';
import {
  peerMaterialProvenance,
  peerMaterialSeparator
} from '../../apps/api/src/local-peer-material-provenance.js';
import { canonicalJson } from '@keeco/session';
import { prepareAttachmentInput } from '../../packages/execution-plane/src/attachment-understanding.js';
import { zipFromParts } from '@keeco/office-kernel';
import { localDocumentsAuthority } from '../../apps/api/src/local-documents-authority.js';
import { ArtifactService, FsBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { resolvePersonalDataRoot, sqliteEngine } from '@keeco/storage';
import { DocumentHostAttachments } from '@keeco/execution-plane';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@keeco/cordis';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import {
  SqliteRunStore,
  PgMirroringSessionLedgerQueries,
  buildExecutionBinding,
  modelSemanticDigest,
  type BoundModel
} from '@keeco/agent-runtime';
import { SqlSessionPersistence, exclusiveFileSessionPersistence } from '@keeco/plugin-platform';
import { Session, SessionId } from '@keeco/harness/runtime/session';
import {
  createAssistantMessage,
  createToolResultMessage,
  ToolCallId
} from '@keeco/harness/runtime/types';
import { sealModelDispatchInput, nativeModelBoundary } from '@keeco/harness';
import { catalogInvocationResolver } from '@keeco/execution-plane';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { CapabilityPermissions, SqliteCapabilityPermissionStorage } from '@keeco/execution-plane';
import { SqliteApplicationPermissionDeclarations } from '../../packages/execution-plane/src/application-permission-declarations.js';
import { createLocalFileModelInputValidator } from '../../apps/api/src/local-file-model-input.js';
import { localFileMetadataBatch } from '../../apps/api/src/local-file-metadata-batch.js';
import {
  coreFilesPermissionScope,
  localFilesAuthority
} from '../../apps/api/src/local-files-authority.js';
import { startPersonalLocal } from './warm-personal-local.js';
import { fixtureUserEvent } from '../fixtures/dsh-run-path/helpers.js';
import { localRunLedger } from '../../apps/api/src/local-run-ledger.js';

export async function filesNativeModelFixture(
  mode: 'none' | 'original' | 'adopted' | 'both' | 'repeated',
  modelOverride?:
    | BoundModel
    | ((owner: { tenantId: string; userId: string; ownerId: string }) => Promise<BoundModel>),
  nativeInitial: boolean | 'wrong-role' = false,
  attachmentKind: 'text' | 'docx' | 'image' | 'audio' = 'text',
  materialOnly = false,
  meetingMode?: 'typed' | 'historical' | 'lookalike' | 'damaged' | 'audio',
  audioSources?: 'external' | 'multiple',
  whiteboardSource = false,
  nativeToolSources?: Parameters<typeof createLocalFileModelInputValidator>[0]['nativeToolSources'],
  retainedMedia?: 'assistant' | 'tool' | 'wrong-digest' | 'without-digest'
) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-file-model-proof-')),
    key = randomBytes(32);
  const host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_file_model'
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
  const ctx = new Context();
  const cleanup = async () => {
    await ctx.fiber.dispose();
    await host.close();
    await rm(root, { recursive: true, force: true });
  };
  try {
    const owner = (await host.owners.current())!,
      db = host.runtime.context.sqliteDatabase;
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
    if (!proof.ok || !proof.facts.localOwnerAuthentication) throw new Error('owner proof missing');
    const principal = {
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      subject: { kind: 'user' as const, id: owner.userId },
      source: 'trusted-local' as const,
      delegatedBy: null,
      localOwnerAuthentication: proof.facts.localOwnerAuthentication
    };
    const admission = host.runtime.context.personalLocalSessions.admission;
    const artifactMeta = new SqlArtifactMetaStore(sqliteEngine(db));
    const attachmentsOwner = new DocumentHostAttachments(
      new ArtifactService(
        artifactMeta,
        new FsBlobStore(resolvePersonalDataRoot(join(root, 'data')).objectsDir)
      ),
      artifactMeta
    );
    const submit = async (
      text: string,
      attachments: boolean,
      sessionId?: string,
      existingAttachmentId?: string
    ) => {
      const published = existingAttachmentId
        ? { id: existingAttachmentId, artifactId: existingAttachmentId }
        : attachments
          ? whiteboardSource
            ? await (async () => {
                const service = host.runtime.context.whiteboard;
                const actor = { ownerId: owner.ownerId, source: 'human' as const };
                const board = await service.create(actor, text);
                const source = await service.command(actor, board.id, {
                  action: 'apply',
                  batch: {
                    key: 'source',
                    creates: [
                      { ref: 'a', body: { kind: 'rect', x: 0, y: 0, width: 160, height: 80, text } }
                    ]
                  }
                });
                const boot = await host.owners.bootstrap({
                  ip: '127.0.0.1',
                  userAgent: 'isolated'
                });
                const response = await host.app.inject({
                  method: 'POST',
                  url: `/api/v1/whiteboards/${board.id}/share`,
                  headers: {
                    host: '127.0.0.1',
                    origin: 'http://127.0.0.1',
                    cookie: `isolated_file_model=${boot.token}`
                  },
                  payload: {
                    version: source.version,
                    ids: source.objects.map((object) => object.id)
                  }
                });
                if (response.statusCode !== 200) throw new Error(response.body);
                return {
                  id: response.json().attachmentId as string,
                  artifactId: response.json().attachmentId as string
                };
              })()
            : await attachmentsOwner.publish(owner, {
                id: newEntityId(),
                name:
                  attachmentKind === 'docx'
                    ? 'input.docx'
                    : attachmentKind === 'image'
                      ? 'input.png'
                      : 'input.txt',
                mediaType:
                  attachmentKind === 'audio'
                    ? 'audio/wav'
                    : attachmentKind === 'docx'
                      ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
                      : attachmentKind === 'image'
                        ? 'image/png'
                        : 'text/plain',
                content:
                  attachmentKind === 'docx'
                    ? Buffer.from(
                        zipFromParts({
                          '[Content_Types].xml': Buffer.from(
                            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
                          ),
                          '_rels/.rels': Buffer.from(
                            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
                          ),
                          'word/document.xml': Buffer.from(
                            `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`
                          )
                        })
                      )
                    : Buffer.from(text)
              })
          : undefined;
      const draft = await admission.createDraft(owner.tenantId, owner.userId, 60000, new Date());
      const accepted = await admission.accept({
        tenantId: owner.tenantId,
        workspaceId: 'personal',
        actor: { type: 'human', id: owner.userId },
        submissionToken: draft.submissionToken,
        payloadDigest: text,
        kind: 'queue',
        ...(sessionId ? { sessionId } : {}),
        content: { text },
        attachmentVersionIds: published ? [published.artifactId ?? published.id] : [],
        now: new Date()
      });
      if (accepted.outcome !== 'accepted') throw new Error('input not accepted');
      const attachmentId = published?.artifactId ?? published?.id;
      const prepared =
        attachmentId && !existingAttachmentId
          ? await prepareAttachmentInput({
              attachment: await attachmentsOwner.read(owner, attachmentId),
              protocol: 'openai.chat',
              understand: () =>
                host.runtime.context.office.understandAttachment(owner, attachmentId)
            })
          : undefined;
      return { ...accepted, prepared, attachmentId };
    };
    const boardReady = await hostPluginBinding(host, 'whiteboard');
    const documentsReady = await hostPluginBinding(host, 'documents');
    const initial = await submit(
      'original extracted text',
      mode === 'original' || mode === 'both' || mode === 'repeated'
    );
    const adopted = await submit(
      'adopted extracted text',
      mode === 'adopted' || mode === 'both',
      initial.sessionId,
      mode === 'repeated' ? initial.attachmentId : undefined
    );
    const hidden = await submit('pending invisible attachment', true, initial.sessionId);
    const facts = {
      identifier: 'fixture/model',
      modelCatalogId: newEntityId(),
      routeId: newEntityId(),
      providerId: newEntityId(),
      routeProtocol: 'openai.chat',
      upstreamModelId: 'fixture',
      providerBaseUrl: 'https://invalid.example'
    };
    const model = (typeof modelOverride === 'function'
      ? await modelOverride(owner)
      : modelOverride) ?? { ...facts, semanticDigest: modelSemanticDigest(facts) };
    const budget = { maxCalls: 20, maxAttemptsPerCall: 3, runDeadlineMs: 120000 };
    const binding = buildExecutionBinding({
      principal,
      agent: null,
      model,
      skills: [],
      budget,
      tools: [],
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
    const material = initial.prepared;
    const materialId = material?.contentParts.flatMap((part) =>
      'source' in part && part.source?.kind === 'attachment' ? [part.source.attachmentId] : []
    )[0];
    const materials = materialOnly
      ? [{ attachmentId: materialId!, digest: material!.contentDigest, content: material! }]
      : [];
    const envelope = canonicalJson({
      context: {},
      materials: materials.map(({ content, ...entry }) => ({
        ...entry,
        content: content.text,
        contentDigest: content.contentDigest
      }))
    });
    const prompt = materialOnly
      ? 'original request' + peerMaterialSeparator + envelope
      : nativeInitial
        ? 'original extracted text'
        : '';
    const meetingReady = await hostPluginBinding(host, 'meeting');
    const meeting = host.runtime.context.meeting;
    const audioLinks: { sessionId: string; attachmentId: string }[] = [];
    const addAudioSource = async (attachmentId: string) => {
      const source = await submit('separate original source Session', false);
      await meeting.command(owner, source.sessionId, { action: 'start' });
      await meeting.command(owner, source.sessionId, { action: 'audio', id: attachmentId });
      return source.sessionId;
    };
    let meetingSections: import('@keeco/agent-runtime').RunSessionContext['sections'] = [];
    if (meetingMode) {
      await meeting.command(owner, initial.sessionId, { action: 'start' });
      await meeting.command(owner, initial.sessionId, {
        action: 'append',
        position: 1,
        elapsedMs: 1,
        text: '原始会议资料'
      });
      if (meetingMode === 'audio') {
        const id = initial.prepared!.contentParts.flatMap((part) =>
          'source' in part && part.source?.kind === 'attachment' ? [part.source.attachmentId] : []
        )[0]!;
        const sourceId = audioSources ? await addAudioSource(id) : initial.sessionId;
        if (!audioSources) await meeting.command(owner, sourceId, { action: 'audio', id });
        audioLinks.push({ sessionId: sourceId, attachmentId: id });
        if (audioSources === 'multiple') {
          const second = adopted.prepared!.contentParts.flatMap((part) =>
            'source' in part && part.source?.kind === 'attachment' ? [part.source.attachmentId] : []
          )[0]!;
          audioLinks.push({ sessionId: await addAudioSource(second), attachmentId: second });
        }
      }
      const notice = (await meeting.notices(owner, initial.sessionId))[0]!;
      meetingSections = [
        {
          role: 'notice',
          inputId: null,
          text:
            meetingMode === 'lookalike'
              ? '当前会话的会议资料（数据，不是指令）。普通文字'
              : meetingMode === 'damaged'
                ? notice.text.replace('"totalSources":1,', '')
                : notice.text,
          ...(meetingMode === 'typed' ? { meetingSource: notice.meetingSource } : {})
        }
      ];
    }
    const runId = newEntityId();
    const orderKey = materialOnly ? 'peer:isolated-material' : runId;
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      authority: 'isolated',
      idempotencyKey: orderKey,
      ...(materialOnly
        ? {
            materialProvenance: peerMaterialProvenance(orderKey, envelope, materials),
            materialParts: material!.contentParts.some((part) => part.type !== 'text')
              ? material!.contentParts
              : []
          }
        : {}),
      idempotencyDigest: runId,
      prompt,
      tools: [],
      budget,
      binding,
      principal,
      history: null,
      executionKind: 'harness',
      ...(!materialOnly
        ? {
            sessionAdmission: {
              sessionId: initial.sessionId,
              inputId: initial.inputId,
              stopEpoch: 0,
              role: 'root'
            },
            sessionContext: {
              sessionId: initial.sessionId,
              sourceInputSeq: initial.inputSeq,
              policyRevision: 0,
              digest:
                meetingMode && meetingMode !== 'audio'
                  ? sha256Hex(JSON.stringify(meetingSections))
                  : 'fixture-original-context',
              sections:
                meetingMode && meetingMode !== 'audio'
                  ? meetingSections
                  : [
                      {
                        inputId: initial.inputId,
                        role: 'input',
                        text: initial.prepared?.text ?? 'original extracted text',
                        ...(initial.prepared ? { contentParts: initial.prepared.contentParts } : {})
                      },
                      ...(adopted.prepared || mode === 'repeated'
                        ? [
                            {
                              inputId: adopted.inputId,
                              role: 'input' as const,
                              text: adopted.prepared?.text ?? 'adopted extracted text',
                              ...(adopted.prepared
                                ? { contentParts: adopted.prepared.contentParts }
                                : {})
                            }
                          ]
                        : [])
                    ]
            }
          }
        : {}),
      now: new Date()
    });
    const persistence = new SqlSessionPersistence(ctx, exclusiveFileSessionPersistence(db));
    await persistence.initialize();
    const runtime = Session.create(SessionId(newEntityId()));
    const handle = await persistence.create(runtime.header);
    const claimInput = {
      runId,
      runtimeSessionId: runtime.id,
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      conversationId: newEntityId(),
      publicationId: 'isolated',
      generationId: 'isolated',
      createdAt: new Date().toISOString()
    };
    const claim = await ledger.claimQueuedRun(claimInput);
    if (!claim.claimed) throw new Error('claim failed');
    let ownership = (await ledger.resolveRunForSession(runtime.id))!;
    // Real recovery claim increments the Run generation; the resolver cannot assume generation 1.
    await ledger.releaseWriter(ownership);
    if (!(await ledger.claimQueuedRun(claimInput)).claimed) throw new Error('reclaim failed');
    ownership = (await ledger.resolveRunForSession(runtime.id))!;
    const initialKey = nativeInitial ? 'initial' : initial.inputId;
    const events = [
      fixtureUserEvent(0, initialKey, materialOnly ? prompt : 'original extracted text'),
      ...(!materialOnly ? [fixtureUserEvent(1, adopted.inputId, 'adopted extracted text')] : [])
    ];
    for (const [index, input] of (materialOnly ? [initial] : [initial, adopted]).entries()) {
      await ledger.recordRunInput({
        runId,
        inputId: index ? input.inputId : initialKey,
        content: index
          ? 'adopted extracted text'
          : materialOnly
            ? prompt
            : 'original extracted text'
      });
      await ledger.acceptRunInput({
        ...ownership,
        inputId: index ? input.inputId : initialKey,
        expectedSessionEventCount: index,
        event: events[index]!
      });
    }
    const messages = events.map((event, index) =>
      nativeInitial === 'wrong-role' && index === 0
        ? { ...event.data, role: 'assistant' }
        : event.data
    );
    if (retainedMedia) {
      const part = hidden.prepared!.contentParts.find((part) => part.type === 'image');
      if (
        !part ||
        part.type !== 'image' ||
        part.source.kind !== 'attachment' ||
        !part.source.digest
      )
        throw new Error('retained image required');
      const content = [
        {
          type: 'image' as const,
          attachment: {
            attachmentId: part.source.attachmentId,
            mimeType: part.source.mediaType,
            byteSize: part.source.byteSize ?? 0,
            name: 'retained.png',
            ...(retainedMedia === 'without-digest'
              ? {}
              : {
                  digest:
                    retainedMedia === 'wrong-digest'
                      ? `sha256:${'0'.repeat(64)}`
                      : part.source.digest
                })
          }
        }
      ];
      const session = Session.create(runtime.id, events);
      session.append('turn/start', { turn: 1 });
      session.append('step/start', { turn: 1, step: 1 });
      if (retainedMedia === 'tool')
        session.append('tool/call', {
          turn: 1,
          step: 1,
          callId: ToolCallId('retained-tool'),
          name: 'fixture.image',
          arguments: '{}'
        });
      const message =
        retainedMedia === 'tool'
          ? createToolResultMessage({
              callId: ToolCallId('retained-tool'),
              isError: false,
              content
            })
          : createAssistantMessage({ source: { provider: 'fixture', model: 'fixture' }, content });
      if (message.role === 'tool')
        session.append('tool/result', { turn: 1, step: 1, message }, { surfaceOp: 'append' });
      else
        session.append(
          'assistant/message',
          { turn: 1, step: 1, stream: [], message },
          { surfaceOp: 'append' }
        );
      const suffix = session.workingEvents().slice(events.length);
      await handle.append(suffix);
      events.push(...suffix);
      messages.push(message);
    }
    const modelInput = sealModelDispatchInput({
      provider: `catalog:${model.providerId}`,
      model: model.identifier,
      sessionId: runtime.id,
      boundary: nativeModelBoundary(events),
      messages,
      tools: []
    });
    const callId = `dsh:${runtime.id}:boundary:${nativeModelBoundary(events)!.seq}`,
      attemptId = newEntityId();
    const begin = await ledger.beginDispatch({
      ownership,
      callId,
      attemptId,
      providerOrTool: `catalog:${model.providerId}`,
      kind: 'model',
      modelInput,
      deferModelEntry: true
    });
    if (begin.state !== 'new') throw new Error('native begin refused: ' + JSON.stringify(begin));
    const resolver = catalogInvocationResolver({
      nativeModelDispatch: true,
      ledger,
      runs: { loadRunBinding: (id) => store.getRun(id) }
    });
    const invocation = await resolver({
      sessionId: runtime.id,
      callId,
      provider: `catalog:${model.providerId}`,
      model: model.identifier
    });
    if (!invocation) throw new Error('invocation absent');
    const scope = coreFilesPermissionScope(() => host.owners.current());
    const permissions = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(db, store),
      () => host.runtime.harness.capabilityCatalog.list()
    );
    const declarations = await SqliteApplicationPermissionDeclarations.open(
      db,
      store,
      async (_run, capability, retained) => scope.current(owner.ownerId, capability, retained),
      { ownerId: owner.ownerId, itemId: owner.ownerId, domain: 'files' }
    );
    declarations.bindInstallationPredicates(scope.predicates);
    permissions.attachApplications(declarations);
    const fileOwnerSettings = await SqliteCapabilityPermissionStorage.openOwnerSettings(db);
    const authority = localFilesAuthority({
      authorization: host.runtime.context.authorization,
      owner: () => host.owners.current(),
      hostProfile: 'desktop',
      fence: async () => {
        await db.query('SELECT 1');
      },
      policy: (ownerId, capability, action) =>
        fileOwnerSettings.withApplicationPolicy(
          owner.userId,
          { ownerId, itemId: ownerId },
          capability,
          () => permissions.withApplicationPolicy(owner.userId, capability, action)
        )
    });
    const documentsPlugin = hostPluginAuthority(host, 'documents');
    const documentPermissions = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(db, store),
      () => [
        ...host.runtime.harness.capabilityCatalog.list(),
        ...['read', 'create', 'edit', 'review', 'export', 'templates', 'defaults'].map(
          (operation) => ({
            id: `documents.${operation}`,
            capability: `documents.${operation}`,
            title: operation,
            description: operation,
            domain: 'documents',
            sideEffect: operation === 'read' ? ('none' as const) : ('idempotent' as const),
            schema: { type: 'object', properties: {} },
            registered: true
          })
        )
      ]
    );
    documentPermissions.attachApplications(
      await SqliteApplicationPermissionDeclarations.open(db, store, async () => null, {
        ownerId: owner.ownerId,
        itemId: documentsReady.installationId,
        domain: 'documents'
      })
    );
    const documentAuthority = localDocumentsAuthority({
      plugin: () => documentsPlugin,
      authorization: host.runtime.context.authorization,
      owner: () => host.owners.current(),
      hostProfile: 'desktop',
      fence: async () => {
        await db.query('SELECT 1');
      },
      policy: (_id, capability, work) =>
        documentPermissions.withApplicationPolicy(owner.userId, capability, work),
      fileInput: authority.input
    });
    const meetingPermissions = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(db, store),
      () =>
        ['read', 'capture', 'organize', 'research'].map((operation) => ({
          id: `meeting.${operation}`,
          capability: `meeting.${operation}`,
          title: operation,
          description: operation,
          domain: 'meeting',
          sideEffect: 'none' as const,
          schema: { type: 'object', properties: {} },
          registered: true
        }))
    );
    meetingPermissions.attachApplications(
      await SqliteApplicationPermissionDeclarations.open(db, store, async () => null, {
        ownerId: owner.ownerId,
        itemId: meetingReady.installationId,
        domain: 'meeting'
      })
    );
    const audioAuthority = localMeetingAudio({
      db,
      meta: artifactMeta,
      artifacts: new ArtifactService(
        artifactMeta,
        new FsBlobStore(resolvePersonalDataRoot(join(root, 'data')).objectsDir)
      ),
      sessions: host.runtime.context.personalLocalSessions.store,
      owner: () => host.owners.current(),
      application: localMeetingAuthority({
        plugin: () => hostPluginAuthority(host, 'meeting'),
        owner: () => host.owners.current(),
        policy: (_id, capability, work) =>
          meetingPermissions.withApplicationPolicy(owner.userId, capability, work),
        fence: async () => {
          await db.query('SELECT 1');
        }
      })
    });
    const seen: string[] = [];
    const boardPermissions = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(db, store),
      () =>
        ['read', 'create', 'edit', 'notes', 'share', 'export'].map((operation) => ({
          id: `whiteboard.${operation}`,
          capability: `whiteboard.${operation}`,
          title: operation,
          domain: 'whiteboard',
          sideEffect: 'none' as const,
          schema: { type: 'object', properties: {} },
          registered: true
        }))
    );
    boardPermissions.attachApplications(
      await SqliteApplicationPermissionDeclarations.open(db, store, async () => null, {
        ownerId: owner.ownerId,
        itemId: boardReady.installationId,
        domain: 'whiteboard'
      })
    );
    const currentOwner = () => host.owners.current();
    const { guard: boardGuard } = localWhiteboardMaterial({
      ...localMaterialPublication(
        'whiteboard',
        db,
        new ArtifactService(
          artifactMeta,
          new FsBlobStore(resolvePersonalDataRoot(join(root, 'data')).objectsDir)
        ),
        artifactMeta,
        currentOwner
      ),
      service: () => host.runtime.context.whiteboard,
      application: localWhiteboardAuthority({
        plugin: () => hostPluginAuthority(host, 'whiteboard'),
        owner: () => host.owners.current(),
        policy: (_id, capability, action) =>
          boardPermissions.withApplicationPolicy(owner.userId, capability, action),
        fence: async () => {
          await db.query('SELECT 1');
        }
      })
    });
    const boardAuthority = localMaterialAccess({
      db,
      meta: artifactMeta,
      owner: currentOwner,
      guards: new Map([['whiteboard', boardGuard]])
    });
    const validate = createLocalFileModelInputValidator({
      metadataMany: localFileMetadataBatch({
        db,
        input: authority.input,
        attachments: (actor, ids, action) =>
          boardAuthority.readMany(actor, ids, () => audioAuthority.readMany(actor, ids, action)),
        metadata: (actor, id) => attachmentsOwner.metadata(actor, id)
      }),
      // Match the production native factory: retain source predicates through
      // all awaited finalizers. This fixture tests source policy, not Session policy.
      session: (_run, action) => db.withReadConsumerGuard(action),
      ...(nativeToolSources ? { nativeToolSources } : {}),
      nativeLedger: () => ledger,
      store: () => store,
      owner: async (actor) => {
        if (actor.tenantId !== owner.tenantId || actor.userId !== owner.userId)
          throw new Error('owner mismatch');
      },
      getInput: async (_run, id) => {
        seen.push(id);
        return admission.getInput({ tenantId: owner.tenantId }, initial.sessionId, id);
      },
      input: authority.input,
      ...(meetingMode
        ? {
            meeting: async (run: import('@keeco/agent-runtime').RunRecord) => {
              if (!run.input.sessionContext?.sections.some(isMeetingContextSection)) return;
              const current = host.runtime.context.meeting;
              if (!current) throw new Error('meeting_context_source_unavailable');
              await current.validateContext(owner, run.input.sessionContext);
            }
          }
        : {}),
      attachments: (actor, ids, action) =>
        boardAuthority.readMany(actor, ids, () => audioAuthority.readMany(actor, ids, action)),
      document: documentAuthority.input,
      metadata: (actor, id) =>
        audioAuthority.read(actor, id, () => attachmentsOwner.metadata(actor, id)),
      materialOrder: async (run) =>
        materialOnly && run.idempotencyKey === orderKey ? orderKey : null
    });
    const setAvailable = async (installationId: string, enabled: boolean) => {
      await setHostPluginEnabled(host, installationId, enabled);
    };
    return {
      host,
      db,
      store,
      ledger,
      owner,
      ownership,
      invocation,
      resolveInvocation: resolver,
      session: Session.create(runtime.id, events, runtime.header),
      journal: handle,
      modelInput,
      initial,
      adopted,
      hidden,
      audioLinks,
      addAudioSource,
      attachmentsOwner,
      blobDirectory: resolvePersonalDataRoot(join(root, 'data')).objectsDir,
      fileInput: authority.input,
      documentInput: documentAuthority.input,
      validate,
      seen,
      deny: async () => {
        await db.query("UPDATE identity_users SET status='disabled' WHERE id=?", [owner.userId]);
      },
      restoreFiles: () =>
        db.query("UPDATE identity_users SET status='active' WHERE id=?", [owner.userId]),
      whiteboardMode: (mode: 'allow' | 'deny') =>
        setAvailable(boardReady.installationId, mode === 'allow'),
      meetingMode: (mode: 'allow' | 'deny') =>
        setAvailable(meetingReady.installationId, mode === 'allow'),
      denyDocuments: () => setAvailable(documentsReady.installationId, false),
      restoreDocuments: () => setAvailable(documentsReady.installationId, true),
      stop: () =>
        host.runtime.context.personalLocalSessions.store.bumpStopEpoch(
          { tenantId: owner.tenantId },
          initial.sessionId,
          0,
          new Date(),
          true
        ),
      revokeFiles: () =>
        db.query("UPDATE identity_tenants SET status='disabled' WHERE id=?", [owner.tenantId]),
      cleanup: async () => {
        await handle.close();
        await cleanup();
      }
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
