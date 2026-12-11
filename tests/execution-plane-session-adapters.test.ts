import { describe, expect, it } from 'vitest';
import {
  buildExecutionBinding,
  modelSemanticDigest,
  type BoundTool,
  type ExecutionBinding,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import type { ArtifactRecord } from '@keeco/artifacts';
import { FORMATS } from '@keeco/plugins/documents';
import type { SessionResources, SessionStore } from '@keeco/plugins/sessions';
import type { CallCorrelationRecord } from '@keeco/harness';
import type { Pool } from 'pg';
import {
  DocumentStoreRevisionSource,
  PgSessionArtifacts,
  PgSessionModelMessages,
  PgSessionResourceAuthority,
  SessionArtifacts,
  SessionModelMessages,
  SessionResourceArtifactRetainer,
  SessionResourceAuthority,
  SqliteOfficeCallEvidenceSource,
  projectLegacySessionModelMessage,
  projectSessionModelMessage,
  readLegacySessionModelMessage,
  readSessionModelMessage,
  type DocumentRevisionSource,
  type EvidenceSqlite,
  type OfficeCallEvidence,
  type OfficeCallEvidenceSource,
  type SessionMessageEvidenceSource,
  type SessionMessageLegacyCall
} from '@keeco/execution-plane';

/**
 * US09/US10 host-neutral session adapters (2026-10-18). The SAME classes run
 * in the cloud (PG ledger) and on the desktop (SQLite ledger); only the
 * evidence port differs. What is asserted here is the contract each host
 * depends on:
 *
 * - neutral ports: authority resolution scopes every read by the acting human
 *   and by the exact fixed version, and the artifact/office evidence ports
 *   never invent facts from unknown, tampered or version-mismatched rows;
 * - PG compatibility wrappers are the same behavior (inheritance, no fork);
 * - the desktop SQLite evidence probe returns "no evidence yet" before either
 *   owner initialized, rather than querying tables that do not exist.
 */

const TENANT = 'tenant-a';
const SESSION = 'session-1';
const hex = (fill: string) => fill.repeat(64);
const human = { type: 'human' as const, id: 'owner-1' };

const modelPin = {
  identifier: 'test-model',
  modelCatalogId: 'catalog-1',
  routeId: 'route-1',
  providerId: 'provider-1',
  routeProtocol: 'openai.chat' as const,
  upstreamModelId: 'test-model',
  providerBaseUrl: 'https://model.test'
};

const binding = (
  tools: BoundTool[],
  overrides: Partial<ExecutionPrincipal> = {}
): ExecutionBinding =>
  buildExecutionBinding({
    principal: {
      tenantId: TENANT,
      workspaceId: 'workspace-1',
      subject: { kind: 'user' as const, id: 'owner-1' },
      source: 'http-session' as const,
      delegatedBy: null,
      ...overrides
    } as ExecutionPrincipal,
    agent: null,
    model: { ...modelPin, semanticDigest: modelSemanticDigest(modelPin) },
    tools,
    skills: [],
    budget: { maxCalls: 4, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });

const nativeOfficeTool = (capabilityVersion = 'office-v1'): BoundTool => ({
  capability: 'office.use',
  capabilityVersion,
  plugin: null,
  operations: []
});

const pluginOfficeTool = (
  operations: readonly string[] = ['create', 'compose'],
  capabilityVersion = 'office-v1'
): BoundTool => ({
  capability: 'plugin.keeco-office',
  capabilityVersion,
  plugin: {
    installationId: 'install-1',
    installationControlVersion: 1,
    packageKey: 'keeco-office',
    packageVersion: '1.0.0',
    packageDigest: `sha256:${hex('a')}`
  },
  operations
});

const officeCall = (
  overrides: Partial<OfficeCallEvidence> = {},
  seal = binding([nativeOfficeTool()])
): OfficeCallEvidence => ({
  id: 'call-1',
  runId: 'run-1',
  capabilityId: 'office.use',
  capabilityVersion: 'office-v1',
  operation: 'create',
  binding: seal,
  sourceInputSeq: 3,
  answeringInputSeq: null,
  result: { documentId: 'doc-1', version: 2, digest: hex('b') },
  ...overrides
});

const authorize = (digest = `sha256:${hex('b')}`) =>
  ({
    describe: async () => ({ digest, contentLength: 10 })
  }) as unknown as { describe: () => Promise<{ digest: string; contentLength: number }> };

const linkRecorder = () => {
  const calls: Array<{
    scope: { tenantId: string };
    actor: { type: string; id: string };
    sessionId: string;
    input: Record<string, unknown>;
  }> = [];
  const resources = {
    link: async (
      scope: { tenantId: string },
      actor: { type: string; id: string },
      sessionId: string,
      input: Record<string, unknown>
    ) => {
      calls.push({ scope, actor, sessionId, input });
      return { outcome: 'linked' as const, link: {} };
    }
  } as unknown as SessionResources;
  return { calls, resources };
};

const reconcile = (call: OfficeCallEvidence, options: { digest?: string } = {}) => {
  const { calls, resources } = linkRecorder();
  const evidence: OfficeCallEvidenceSource = {
    listSucceededCalls: async () => [call]
  };
  const artifacts = new SessionArtifacts(
    resources,
    options.digest === undefined ? authorize() : authorize(options.digest),
    evidence
  );
  return { artifacts, calls, resources };
};

describe('SessionResourceAuthority (neutral document/artifact port)', () => {
  const record = (overrides: Partial<ArtifactRecord> = {}): ArtifactRecord => ({
    id: 'artifact-1',
    tenantId: TENANT,
    name: 'report.docx',
    mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 42,
    digest: `sha256:${hex('c')}`,
    status: 'available',
    failureReason: null,
    blobKey: `blobs/${hex('c')}`,
    createdBy: 'owner-1',
    createdAt: new Date('2026-10-18T00:00:00.000Z'),
    updatedAt: new Date('2026-10-18T00:00:00.000Z'),
    deletedAt: null,
    ...overrides
  });

  const authority = (
    store: {
      get?: (tenantId: string, id: string) => Promise<ArtifactRecord | null>;
      reader?: { next: () => Promise<IteratorResult<Uint8Array>>; close: () => Promise<void> };
      documents?: DocumentRevisionSource;
    } = {}
  ) =>
    new SessionResourceAuthority({
      ...(store.documents ? { documents: store.documents } : {}),
      artifacts:
        store.get === undefined
          ? null
          : {
              get: store.get,
              openReader: async () => ({
                reader: store.reader ?? {
                  next: async () => ({ done: true as const, value: undefined }),
                  close: async () => undefined
                }
              })
            }
    });

  it('describes a document version as the acting owner only, with the sha256 prefix restored', async () => {
    const queries: Array<Record<string, unknown>> = [];
    const documents: DocumentRevisionSource = {
      describe: async (query) => {
        queries.push({ ...query });
        return query.ownerUserId === 'owner-1'
          ? { digest: hex('d'), contentLength: 12, sourceName: 'notes.docx', format: 'docx' }
          : null;
      },
      read: async () => new Uint8Array([1, 2, 3])
    };
    const subject = authority({ documents });
    const described = await subject.describe({
      tenantId: TENANT,
      actor: human,
      resourceId: 'document:doc-1',
      versionRef: 'v4'
    });
    expect(described).toEqual({
      digest: `sha256:${hex('d')}`,
      contentLength: 12,
      name: 'notes.docx',
      mediaType: FORMATS.docx.mediaType,
      documentId: 'doc-1',
      documentVersion: 4
    });
    expect(queries[0]).toEqual({
      tenantId: TENANT,
      documentId: 'doc-1',
      version: 4,
      ownerUserId: 'owner-1'
    });

    // Another actor is another owner: the version does not exist for them.
    expect(
      await subject.describe({
        tenantId: TENANT,
        actor: { type: 'human', id: 'owner-2' },
        resourceId: 'document:doc-1',
        versionRef: 'v4'
      })
    ).toBeNull();
    // A non-version ref never reaches the source.
    expect(
      await subject.describe({
        tenantId: TENANT,
        actor: human,
        resourceId: 'document:doc-1',
        versionRef: 'v0'
      })
    ).toBeNull();
    // A service actor has no readable resource authority.
    expect(
      await subject.describe({
        tenantId: TENANT,
        actor: { type: 'service', id: 'worker' },
        resourceId: 'document:doc-1',
        versionRef: 'v4'
      })
    ).toBeNull();
  });

  it('describes an artifact only for its creator, live status and the pinned version', async () => {
    const subject = authority({ get: async () => record() });
    const base = {
      tenantId: TENANT,
      actor: human,
      resourceId: 'artifact:artifact-1',
      versionRef: `sha256:${hex('c')}`
    };
    expect(await subject.describe(base)).toEqual({
      digest: `sha256:${hex('c')}`,
      contentLength: 42,
      name: 'report.docx',
      mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    });
    // The bare artifact id resolves the same record; v1 is its immutable version.
    expect(
      await subject.describe({ ...base, resourceId: 'artifact-1', versionRef: 'v1' })
    ).not.toBeNull();
    // Version mismatch: neither the digest nor v1 — nothing is described.
    expect(await subject.describe({ ...base, versionRef: `sha256:${hex('e')}` })).toBeNull();
    // Foreign creator, deleted row and unverified digest are all absent.
    for (const facts of [
      record({ createdBy: 'owner-2' }),
      record({ status: 'deleted' }),
      record({ digest: null })
    ]) {
      const scoped = authority({ get: async () => facts });
      expect(await scoped.describe(base)).toBeNull();
    }
    expect(await authority({ get: async () => null }).describe(base)).toBeNull();
    // Without an artifact authority nothing is described, not an error.
    expect(await authority().describe(base)).toBeNull();
  });

  it('reads document and artifact bytes through the same authorization', async () => {
    const documents: DocumentRevisionSource = {
      describe: async () => ({ digest: hex('d'), contentLength: 3 }),
      read: async (query) => (query.version === 1 ? new Uint8Array([7, 8, 9]) : null)
    };
    const subject = authority({ documents });
    await expect(
      subject.read({
        tenantId: TENANT,
        actor: human,
        resourceId: 'document:doc-1',
        versionRef: 'v1'
      })
    ).resolves.toEqual(new Uint8Array([7, 8, 9]));
    await expect(
      subject.read({
        tenantId: TENANT,
        actor: human,
        resourceId: 'document:doc-1',
        versionRef: 'v2'
      })
    ).rejects.toThrow('unknown version document:doc-1@v2');

    const close = { calls: 0 };
    const chunks = [new Uint8Array([1, 2]), new Uint8Array([3])];
    const artifacts = new SessionResourceAuthority({
      artifacts: {
        get: async () => record({ sizeBytes: 3, digest: `sha256:${hex('c')}` }),
        openReader: async () => ({
          reader: {
            next: async () =>
              chunks.length
                ? { done: false as const, value: chunks.shift()! }
                : { done: true as const, value: undefined },
            close: async () => {
              close.calls += 1;
            }
          }
        })
      }
    });
    await expect(
      artifacts.read({
        tenantId: TENANT,
        actor: human,
        resourceId: 'artifact:artifact-1',
        versionRef: 'v1'
      })
    ).resolves.toEqual(new Uint8Array([1, 2, 3]));
    // Release is confirmed by close(), never assumed.
    expect(close.calls).toBe(1);

    // Oversize is refused before any byte is read.
    const opened = { calls: 0 };
    const huge = new SessionResourceAuthority({
      artifacts: {
        get: async () => record({ sizeBytes: 64 * 1024 * 1024 + 1 }),
        openReader: async () => {
          opened.calls += 1;
          throw new Error('unreachable');
        }
      }
    });
    await expect(
      huge.read({
        tenantId: TENANT,
        actor: human,
        resourceId: 'artifact:artifact-1',
        versionRef: 'v1'
      })
    ).rejects.toThrow('resource_too_large');
    expect(opened.calls).toBe(0);
  });
});

describe('DocumentStoreRevisionSource', () => {
  it('fails closed on a store error and scopes by the acting user', async () => {
    const seen: Array<{ userId: string; documentId: string; version: number }> = [];
    const source = new DocumentStoreRevisionSource({
      readDocument: async (actor, documentId, version) => {
        seen.push({ userId: actor.userId, documentId, version });
        if (actor.userId !== 'owner-1') throw new Error('not found');
        return {
          content: new Uint8Array([1]),
          digest: `sha256:${hex('f')}`,
          format: 'docx',
          sourceName: null
        };
      }
    });
    expect(
      await source.describe({
        tenantId: TENANT,
        documentId: 'doc-1',
        version: 2,
        ownerUserId: 'owner-1'
      })
    ).toEqual({ digest: hex('f'), contentLength: 1, format: 'docx' });
    // A foreign or missing row describes as absent, never as readable.
    expect(
      await source.describe({
        tenantId: TENANT,
        documentId: 'doc-1',
        version: 2,
        ownerUserId: 'owner-2'
      })
    ).toBeNull();
    expect(seen).toEqual([
      { userId: 'owner-1', documentId: 'doc-1', version: 2 },
      { userId: 'owner-2', documentId: 'doc-1', version: 2 }
    ]);
  });

  it('describes the live catalog name so a rename reaches the session', async () => {
    const metadata = {
      actor: { tenantId: TENANT, userId: 'owner-1' },
      documentId: 'doc-1',
      version: 2,
      digest: hex('f'),
      recordedAt: new Date(0),
      contentLength: 1,
      format: 'docx' as const,
      sourceName: 'notes.docx'
    };
    const store = {
      readRevisionMetadata: async () => metadata,
      readDocument: async () => ({
        content: new Uint8Array([1]),
        digest: hex('f'),
        format: 'docx' as const,
        sourceName: 'notes.docx'
      })
    };
    const query = { tenantId: TENANT, documentId: 'doc-1', version: 2, ownerUserId: 'owner-1' };

    // The revision name is history; the catalog owns what the file is called now.
    const renamed = new DocumentStoreRevisionSource(store, true, {
      displayName: async () => '报告.docx'
    });
    expect(await renamed.describe(query)).toMatchObject({ sourceName: '报告.docx' });

    // A document the catalog no longer places keeps its revision name.
    const removed = new DocumentStoreRevisionSource(store, true, { displayName: async () => null });
    expect(await removed.describe(query)).toMatchObject({ sourceName: 'notes.docx' });

    // A failing catalog read never makes the resource unreadable.
    const broken = new DocumentStoreRevisionSource(store, true, {
      displayName: async () => {
        throw new Error('file_catalog_unavailable');
      }
    });
    expect(await broken.describe(query)).toMatchObject({
      digest: hex('f'),
      sourceName: 'notes.docx'
    });

    // Without the catalog authority the revision name is all that is known.
    const unwired = new DocumentStoreRevisionSource(store, true);
    expect(await unwired.describe(query)).toMatchObject({ sourceName: 'notes.docx' });
  });
});

describe('SessionArtifacts (neutral office evidence reconciler)', () => {
  it('links a successful office receipt against the exact authority version', async () => {
    const { artifacts, calls } = reconcile(officeCall());
    await artifacts.reconcile({ tenantId: TENANT }, SESSION);
    expect(calls).toEqual([
      {
        scope: { tenantId: TENANT },
        actor: { type: 'human', id: 'owner-1' },
        sessionId: SESSION,
        input: {
          relation: 'artifact_delivery',
          resourceId: 'document:doc-1',
          versionRef: 'v2',
          sourceRef: 'call:call-1',
          audience: 'members',
          sourceInputSeq: 3
        }
      }
    ]);
  });

  it('never links a capability version the sealed tool face does not prove', async () => {
    // 版本不符不链接: binding pins office-v2, the settled call reports office-v1.
    const drifted = reconcile(officeCall({}, binding([nativeOfficeTool('office-v2')])));
    await drifted.artifacts.reconcile({ tenantId: TENANT }, SESSION);
    expect(drifted.calls).toEqual([]);
    // A call whose version cannot be proven never becomes an artifact fact.
    const unprovable = reconcile(officeCall({ capabilityVersion: null }));
    await unprovable.artifacts.reconcile({ tenantId: TENANT }, SESSION);
    expect(unprovable.calls).toEqual([]);
    // A capability absent from the sealed tool face has no evidence either.
    const unsealed = reconcile(officeCall(), {});
    const withoutTool = new SessionArtifacts(unsealed.resources, authorize(), {
      listSucceededCalls: async () => [officeCall({}, binding([]))]
    });
    await withoutTool.reconcile({ tenantId: TENANT }, SESSION);
    expect(unsealed.calls).toEqual([]);
  });

  it('rejects a tampered binding, a foreign tenant and a mismatched authority digest', async () => {
    const seal = binding([nativeOfficeTool()]);
    const tampered = { ...seal, closureDigest: `sha256:${hex('0')}` } as ExecutionBinding;
    const broken = reconcile(officeCall({}, tampered));
    await broken.artifacts.reconcile({ tenantId: TENANT }, SESSION);
    expect(broken.calls).toEqual([]);

    const foreign = reconcile(
      officeCall({}, binding([nativeOfficeTool()], { tenantId: 'tenant-b' }))
    );
    await foreign.artifacts.reconcile({ tenantId: TENANT }, SESSION);
    expect(foreign.calls).toEqual([]);

    const mismatch = reconcile(officeCall(), { digest: `sha256:${hex('9')}` });
    await mismatch.artifacts.reconcile({ tenantId: TENANT }, SESSION);
    expect(mismatch.calls).toEqual([]);

    // The receipt itself must name a document version and digest.
    for (const result of [
      { documentId: 'doc-1', version: 0, digest: hex('b') },
      { documentId: 'doc-1', version: 2, digest: 'not-a-digest' },
      { documentId: '', version: 2, digest: hex('b') }
    ]) {
      const invalid = reconcile(officeCall({ result }));
      await invalid.artifacts.reconcile({ tenantId: TENANT }, SESSION);
      expect(invalid.calls).toEqual([]);
    }
  });

  it('accepts a plugin office tool only for an operation the seal lists', async () => {
    const tool = pluginOfficeTool(['create', 'compose']);
    const linked = reconcile(
      officeCall({ capabilityId: 'plugin.keeco-office', operation: 'compose' }, binding([tool]))
    );
    await linked.artifacts.reconcile({ tenantId: TENANT }, SESSION);
    expect(linked.calls).toHaveLength(1);

    const unlisted = reconcile(
      officeCall({ capabilityId: 'plugin.keeco-office', operation: 'export' }, binding([tool]))
    );
    await unlisted.artifacts.reconcile({ tenantId: TENANT }, SESSION);
    expect(unlisted.calls).toEqual([]);

    // The native capability never carries plugin facts.
    const impostor = reconcile(
      officeCall(
        { capabilityId: 'office.use', operation: 'create' },
        binding([{ ...pluginOfficeTool(['create']), capability: 'office.use' }])
      )
    );
    await impostor.artifacts.reconcile({ tenantId: TENANT }, SESSION);
    expect(impostor.calls).toEqual([]);
  });
});

describe('SessionResourceArtifactRetainer', () => {
  it('answers the retention probe with both artifact id spellings, tenant-wide', async () => {
    const seen: Array<{ tenantId: string; ids: string[] }> = [];
    const retainer = new SessionResourceArtifactRetainer({
      isResourceLinked: async (tenantId, ids) => {
        seen.push({ tenantId, ids: [...ids] });
        return ids.includes('artifact:artifact-1');
      }
    });
    const fact = {
      tenantId: TENANT,
      artifactId: 'artifact-1',
      digest: `sha256:${hex('c')}`,
      blobKey: `blobs/${hex('c')}`
    };
    expect(await retainer.retained(fact)).toBe(true);
    expect(seen[0]).toEqual({
      tenantId: TENANT,
      ids: ['artifact:artifact-1', 'artifact-1']
    });
    const released = new SessionResourceArtifactRetainer({
      isResourceLinked: async () => false
    });
    expect(await released.retained(fact)).toBe(false);
  });
});

const createdAt = new Date('2026-10-18T00:00:00.000Z');
const updatedAt = new Date('2026-10-18T00:00:05.000Z');

const legacyModelCall = (
  overrides: Partial<SessionMessageLegacyCall> = {}
): SessionMessageLegacyCall => ({
  id: 'call-legacy',
  kind: 'model',
  status: 'succeeded',
  result: { content: 'legacy reply' },
  error: null,
  input: {},
  capabilityId: 'model',
  createdAt,
  updatedAt,
  ...overrides
});

const correlation = (overrides: Partial<CallCorrelationRecord> = {}): CallCorrelationRecord => ({
  runId: 'run-1',
  callId: 'call-1',
  attemptId: 'attempt-1',
  providerOrTool: 'model',
  kind: 'model',
  dispatchState: 'completed',
  receiptRecordedAt: '2026-10-18T00:00:01.000Z',
  receipt: {
    outcome: 'succeeded',
    result: { text: 'correlated reply' }
  },
  ...overrides
});

const messageHarness = (
  options: {
    correlations?: CallCorrelationRecord[];
    legacy?: SessionMessageLegacyCall[];
    bound?: string[];
  } = {}
) => {
  const reads: string[] = [];
  const evidence: SessionMessageEvidenceSource = {
    boundRunIds: async (_scope, _sessionId, runIds) =>
      (options.bound ?? ['run-1']).filter((id) => runIds.includes(id)),
    loadLegacyCalls: async (runId) => {
      reads.push(`legacy:${runId}`);
      return options.legacy ?? [];
    },
    loadLegacyCallsBatch: async () => [],
    runsAwaitingProjection: async () => [],
    terminalModelCalls: async () => []
  };
  const ledger = {
    loadCorrelations: async (runId: string) => {
      reads.push(`correlation:${runId}`);
      return options.correlations ?? [];
    }
  };
  const messages = new SessionModelMessages(evidence, ledger, {} as unknown as SessionStore);
  return { messages, reads };
};

describe('SessionModelMessages (neutral ledger port)', () => {
  it('reads a message only for a run bound to this tenant and session', async () => {
    const { messages, reads } = messageHarness({ correlations: [correlation()] });
    expect(await messages.getMessage(TENANT, SESSION, 'run-foreign', 'call-1')).toBeNull();
    expect(reads).toEqual([]);
    expect(await messages.getMessage(TENANT, SESSION, 'run-1', 'call-1')).toBe('correlated reply');
  });

  it('prefers the dispatch receipt over a legacy row and never exposes a failed one as a message', async () => {
    const { messages } = messageHarness({
      correlations: [correlation()],
      legacy: [legacyModelCall({ id: 'call-1', result: { content: 'legacy duplicate' } })]
    });
    // The dispatch receipt owns the reply; the legacy row never overwrites it.
    expect(await messages.getMessage(TENANT, SESSION, 'run-1', 'call-1')).toBe('correlated reply');
    // A call with no correlation and no legacy row has no message at all.
    expect(await messages.getMessage(TENANT, SESSION, 'run-1', 'call-legacy')).toBeNull();

    const failed = messageHarness({
      correlations: [
        correlation({
          receipt: { outcome: 'failed', reason: 'upstream error' }
        })
      ]
    });
    // getMessage only surfaces a succeeded reply; the receipt is still there.
    expect(await failed.messages.getMessage(TENANT, SESSION, 'run-1', 'call-1')).toBeNull();

    const unknownReceipt = correlation({ receipt: { outcome: 'external-unknown' } });
    const unknown = messageHarness({ correlations: [unknownReceipt] });
    expect(await unknown.messages.getMessage(TENANT, SESSION, 'run-1', 'call-1')).toBeNull();
    expect(readSessionModelMessage(unknownReceipt)).toBeNull();
  });

  it('exposes a completed tool receipt as a call, and refuses anything else', async () => {
    const tool = correlation({
      callId: 'tool-1',
      kind: 'tool',
      providerOrTool: 'office.use',
      intent: { arguments: { operation: 'create' } } as never,
      receipt: { outcome: 'succeeded', result: { documentId: 'doc-1' } }
    });
    const { messages } = messageHarness({ correlations: [tool] });
    expect(await messages.getCall(TENANT, SESSION, 'run-1', 'tool-1')).toEqual({
      callId: 'tool-1',
      runId: 'run-1',
      tool: 'office.use',
      outcome: 'succeeded',
      result: { documentId: 'doc-1' },
      reason: null,
      receiptRecordedAt: '2026-10-18T00:00:01.000Z',
      invocation: {
        id: 'tool-1',
        name: 'office.use',
        arguments: JSON.stringify({ operation: 'create' })
      }
    });
    // A model call is not a tool call, and an unsettled dispatch has no receipt.
    expect(await messages.getCall(TENANT, SESSION, 'run-1', 'call-1')).toBeNull();
    const unsettled = messageHarness({
      correlations: [
        correlation({
          callId: 'tool-2',
          kind: 'tool',
          providerOrTool: 'office.use',
          dispatchState: 'in-flight',
          // Even a leftover payload is not a receipt until the dispatch settles.
          receipt: { outcome: 'succeeded', result: { ok: true } }
        })
      ]
    });
    expect(await unsettled.messages.getCall(TENANT, SESSION, 'run-1', 'tool-2')).toBeNull();

    // The legacy fallback keeps its tool identity and normalized outcome.
    const legacy = messageHarness({
      legacy: [
        legacyModelCall({
          id: 'legacy-tool',
          kind: 'tool',
          status: 'canceled',
          result: { ok: false },
          error: { code: 'canceled', message: 'stopped' },
          input: { toolCallId: 'tc-1', rawArguments: '{"a":1}' },
          capabilityId: 'agent.plan'
        })
      ]
    });
    expect(await legacy.messages.getCall(TENANT, SESSION, 'run-1', 'legacy-tool')).toEqual({
      callId: 'legacy-tool',
      runId: 'run-1',
      tool: 'agent.plan',
      outcome: 'cancelled',
      result: { ok: false },
      reason: 'stopped',
      receiptRecordedAt: updatedAt.toISOString(),
      invocation: { id: 'tc-1', name: 'agent.plan', arguments: '{"a":1}' }
    });
  });

  it('projects a fenced receipt as one idempotent session event', async () => {
    const events: Array<Record<string, unknown>> = [];
    const store = {
      appendEvents: async (
        _scope: { tenantId: string },
        _sessionId: string,
        batch: Array<Record<string, unknown>>
      ) => {
        events.push(...batch);
      }
    } as unknown as SessionStore;
    await projectSessionModelMessage(
      store,
      { tenantId: TENANT },
      SESSION,
      { runId: 'run-1', runRole: 'root', sourceInputSeq: 2 },
      correlation()
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventId: 'message:run-1:call-1:receipt',
      type: 'agent.message.committed',
      itemId: 'message:run-1:call-1',
      source: { kind: 'run', id: 'run-1', eventId: 'message:run-1:call-1:receipt' },
      cause: { runId: 'run-1', callId: 'call-1' },
      payload: {
        runId: 'run-1',
        callId: 'call-1',
        attemptId: 'attempt-1',
        sourceInputSeq: 2,
        answeringInputSeq: null,
        status: 'succeeded',
        interrupted: false,
        outputLength: 'correlated reply'.length
      }
    });
    expect((events[0]!.occurredAt as Date).toISOString()).toBe('2026-10-18T00:00:01.000Z');

    // A child run's reply is not a session message; an interrupted receipt is.
    await projectSessionModelMessage(
      store,
      { tenantId: TENANT },
      SESSION,
      { runId: 'run-child', runRole: 'child' },
      { ...correlation(), runId: 'run-child' }
    );
    expect(events).toHaveLength(1);
    await projectSessionModelMessage(
      store,
      { tenantId: TENANT },
      SESSION,
      { runId: 'run-2', runRole: 'root' },
      {
        ...correlation(),
        runId: 'run-2',
        receipt: { outcome: 'failed', reason: 'x', result: { text: 'partial reply' } }
      }
    );
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: 'agent.message.interrupted' });
  });

  it('projects the legacy row with its own clock and no duplicate receipt', async () => {
    const events: Array<Record<string, unknown>> = [];
    const store = {
      appendEvents: async (
        _scope: unknown,
        _sessionId: string,
        batch: Array<Record<string, unknown>>
      ) => {
        events.push(...batch);
      }
    } as unknown as SessionStore;
    await projectLegacySessionModelMessage(
      store,
      { tenantId: TENANT },
      SESSION,
      { runId: 'run-1', runRole: 'root', answeringInputSeq: 4 },
      legacyModelCall()
    );
    expect(events).toEqual([
      expect.objectContaining({
        eventId: 'message:run-1:call-legacy:receipt',
        type: 'agent.message.committed',
        occurredAt: updatedAt,
        payload: expect.objectContaining({
          callId: 'call-legacy',
          sourceInputSeq: null,
          answeringInputSeq: 4,
          status: 'succeeded'
        })
      })
    ]);
    expect(readLegacySessionModelMessage(legacyModelCall())).toMatchObject({
      text: 'legacy reply',
      status: 'succeeded',
      failure: null
    });
    expect(readLegacySessionModelMessage(legacyModelCall({ kind: 'tool' }))).toBeNull();
  });
});

describe('SqliteOfficeCallEvidenceSource (desktop ledger)', () => {
  const call = officeCall();

  it.each(['office.use', 'office.create'])(
    'projects %s committed receipts and refuses missing or tampered execution pins',
    async (capability) => {
      const seal = binding([{ ...nativeOfficeTool(), capability }]);
      const intent = {
        executionPin: { capability },
        schemaDigest: 'sha256:' + hex('a'),
        arguments: capability === 'office.use' ? { operation: 'create' } : {}
      };
      const native = {
        id: 'native:run-1:call-1',
        run_id: 'run-1',
        binding: JSON.stringify(seal),
        intent: JSON.stringify(intent),
        source_input_seq: 3,
        answering_input_seq: null,
        receipt: JSON.stringify({
          outcome: 'succeeded',
          result: { value: { documentId: 'doc-1', version: 2, digest: hex('b') } }
        })
      };
      let row = native;
      const source = new SqliteOfficeCallEvidenceSource({
        query: async (sql) => ({
          rows: sql.includes('sqlite_master')
            ? [
                'agent_runs',
                'agent_calls',
                'agent_call_correlations',
                'session_resource_links'
              ].map((name) => ({ name }))
            : sql.includes('FROM agent_call_correlations')
              ? [row]
              : []
        })
      });
      const { calls, resources } = linkRecorder();
      const artifacts = new SessionArtifacts(resources, authorize(), source);
      await artifacts.reconcile({ tenantId: TENANT }, SESSION);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.input.sourceRef).toBe('call:native:run-1:call-1');
      for (const invalid of [
        { ...native, intent: JSON.stringify({ ...intent, executionPin: undefined }) },
        { ...native, intent: JSON.stringify({ ...intent, notDispatched: true }) },
        {
          ...native,
          receipt: JSON.stringify({
            outcome: 'succeeded',
            result: { isError: true, value: { documentId: 'doc-1', version: 2, digest: hex('b') } }
          })
        },
        { ...native, binding: JSON.stringify({ ...seal, closureDigest: 'tampered' }) },
        {
          ...native,
          receipt: JSON.stringify({
            outcome: 'failed',
            result: { value: { documentId: 'doc-1', version: 2, digest: hex('b') } }
          })
        }
      ]) {
        row = invalid;
        await artifacts.reconcile({ tenantId: TENANT }, SESSION);
        expect(calls).toHaveLength(1);
        const page = await source.listSucceededCalls({ tenantId: TENANT }, SESSION, {
          afterId: '',
          limit: 100,
          capabilityIds: [capability],
          operations: ['create']
        });
        expect(page[0]?.id).toBe(native.id);
        expect(page[0]?.capabilityVersion).toBeNull();
      }
    }
  );

  it('returns no evidence before either owner has created its tables', async () => {
    const queries: string[] = [];
    const sqlite: EvidenceSqlite = {
      query: async (sql) => {
        queries.push(sql);
        return { rows: [{ name: 'agent_runs' }, { name: 'agent_calls' }] };
      }
    };
    const source = new SqliteOfficeCallEvidenceSource(sqlite);
    expect(
      await source.listSucceededCalls({ tenantId: TENANT }, SESSION, {
        afterId: '',
        limit: 100,
        capabilityIds: ['office.use', 'plugin.keeco-office'],
        operations: ['create']
      })
    ).toEqual([]);
    // A missing links table means the reconciler must not invent links either.
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('sqlite_master');
  });

  it('maps rows and passes the scope, cursor and capability filters through', async () => {
    const seen: { sql: string; params?: Array<string | number | null> }[] = [];
    const sqlite: EvidenceSqlite = {
      query: async (sql, params) => {
        seen.push(params ? { sql, params: [...params] } : { sql });
        if (sql.includes('sqlite_master'))
          return {
            rows: [
              { name: 'agent_runs' },
              { name: 'agent_calls' },
              { name: 'session_resource_links' }
            ]
          };
        return {
          rows: [
            {
              id: 'call-1',
              run_id: 'run-1',
              capability_id: 'office.use',
              capability_version: 'office-v1',
              operation: 'create',
              binding: JSON.stringify(call.binding),
              source_input_seq: 3,
              answering_input_seq: 2.5,
              result: JSON.stringify({ documentId: 'doc-1' })
            }
          ]
        };
      }
    };
    const source = new SqliteOfficeCallEvidenceSource(sqlite);
    const rows = await source.listSucceededCalls({ tenantId: TENANT }, SESSION, {
      afterId: 'call-0',
      limit: 50,
      capabilityIds: ['office.use', 'plugin.keeco-office'],
      operations: ['create', 'compose']
    });
    expect(rows).toEqual([
      {
        id: 'call-1',
        runId: 'run-1',
        capabilityId: 'office.use',
        capabilityVersion: 'office-v1',
        operation: 'create',
        binding: call.binding,
        sourceInputSeq: 3,
        answeringInputSeq: null,
        result: { documentId: 'doc-1' }
      }
    ]);
    expect(seen).toHaveLength(2);
    // tenant, session, cursor, capabilities…, operations…, tenant, session, limit
    expect(seen[1]!.params?.slice(0, 3)).toEqual([TENANT, SESSION, 'call-0']);
    expect(seen[1]!.params?.slice(3, 5)).toEqual(['office.use', 'plugin.keeco-office']);
    expect(seen[1]!.params?.at(-1)).toBe(50);
  });
});

describe('PG compatibility wrappers (same behavior, no fork)', () => {
  it('extends the neutral classes instead of reimplementing them', () => {
    expect(Object.getPrototypeOf(PgSessionArtifacts)).toBe(SessionArtifacts);
    expect(Object.getPrototypeOf(PgSessionModelMessages)).toBe(SessionModelMessages);
    expect(Object.getPrototypeOf(PgSessionResourceAuthority)).toBe(SessionResourceAuthority);
  });

  it('keeps the cloud artifact authority wired through the artifact source', async () => {
    // The constructor only captures ports; the artifact path never touches PG.
    const wrapper = new PgSessionResourceAuthority(
      {} as Pool,
      {
        get: async () => ({
          id: 'artifact-1',
          tenantId: TENANT,
          name: 'a.txt',
          mediaType: 'text/plain',
          sizeBytes: 1,
          digest: `sha256:${hex('c')}`,
          status: 'available',
          failureReason: null,
          blobKey: null,
          createdBy: 'owner-1',
          createdAt,
          updatedAt,
          deletedAt: null
        })
      } as never
    );
    expect(wrapper).toBeInstanceOf(SessionResourceAuthority);
    expect(
      await wrapper.describe({
        tenantId: TENANT,
        actor: human,
        resourceId: 'artifact-1',
        versionRef: 'v1'
      })
    ).toMatchObject({ digest: `sha256:${hex('c')}`, contentLength: 1 });
  });
});
