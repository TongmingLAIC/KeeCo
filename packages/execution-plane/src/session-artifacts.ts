import type { EngineValue, StorageEngine } from '@keeco/storage/driver';
import type { ToolDispatchIntent } from '@keeco/harness';
import { isBindingIntact, type ExecutionBinding } from '@keeco/agent-runtime';
import type { ResourceAuthority, SessionResourceStore } from '@keeco/session';
import type { SessionResources } from '@keeco/session/portable';
import { OFFICE_USE_CAPABILITY } from '@keeco/document/task-policy';
import { OFFICE_PLUGIN_KEY } from '@keeco/plugins/composition/libraries/documents/authorization';

/**
 * Recover artifact links from successful native or plugin Office receipts. The document
 * authority must confirm the exact owner/version/digest before a link is made.
 * Assistant prose and read-only inspections never create artifact facts.
 *
 * Evidence is read through a port (`OfficeCallEvidenceSource`).
 * `capabilityVersion: null` fails closed — a call whose version cannot be
 * proven never becomes an artifact fact.
 */

const OFFICE_OPERATIONS = [
  'create',
  'transact',
  'compose',
  'confirm',
  'undo',
  'redo',
  'export',
  'startgeneration',
  'generatepage',
  'updateoutline'
] as const;
const DIRECT_OFFICE_OPERATIONS = new Map<string, string>(
  OFFICE_OPERATIONS.map((operation) => [`office.${operation}`, operation])
);
const OFFICE_CAPABILITIES = [
  OFFICE_USE_CAPABILITY,
  `plugin.${OFFICE_PLUGIN_KEY}`,
  ...DIRECT_OFFICE_OPERATIONS.keys()
];
const PAGE = 100;

export interface OfficeCallEvidence {
  id: string;
  runId: string;
  capabilityId: string;
  capabilityVersion: string | null;
  operation: string;
  binding: unknown;
  sourceInputSeq: number | null;
  answeringInputSeq: number | null;
  result: unknown;
}

export interface OfficeCallEvidenceQuery {
  afterId: string;
  limit: number;
  capabilityIds: readonly string[];
  operations: readonly string[];
}

/** Read-only evidence port. It never writes the ledger and never links. */
export interface OfficeCallEvidenceSource {
  listSucceededCalls(
    scope: { tenantId: string },
    sessionId: string,
    query: OfficeCallEvidenceQuery
  ): Promise<OfficeCallEvidence[]>;
}

const rejectedEvidence = (id: string, runId: string): OfficeCallEvidence => ({
  id,
  runId,
  capabilityId: '',
  capabilityVersion: null,
  operation: '',
  binding: null,
  sourceInputSeq: null,
  answeringInputSeq: null,
  result: null
});

/** Native receipts are fenced by the ledger and identify the sealed execution pin.
 * Their value envelope is distinct from the retired agent_calls result shape.
 * Derive the admitted version only from that exact pin in the intact run seal.
 */
const nativeOfficeEvidence = (
  row: Record<string, EngineValue>,
  query: OfficeCallEvidenceQuery
): OfficeCallEvidence => {
  // Keep rejected rows in the page so a full invalid page cannot truncate replay.
  const rejected = rejectedEvidence(
    `native:${String(row['run_id'])}:${String(row['call_id'])}`,
    String(row['run_id'])
  );
  const binding = parseJson(row['binding']) as ExecutionBinding | null;
  const intent = parseJson(row['intent']) as ToolDispatchIntent | null;
  const receipt = parseJson(row['receipt']) as {
    outcome?: string;
    result?: { value?: unknown; isError?: boolean };
  } | null;
  if (
    !binding ||
    !isBindingIntact(binding) ||
    !intent?.executionPin ||
    !query.capabilityIds.includes(intent.executionPin.capability) ||
    intent.notDispatched ||
    !intent.schemaDigest ||
    receipt?.outcome !== 'succeeded' ||
    receipt.result?.isError === true
  )
    return rejected;
  const tool = binding.tools.find((tool) => tool.capability === intent.executionPin?.capability);
  const operation =
    intent.executionPin.operation ??
    intent.arguments?.['operation'] ??
    DIRECT_OFFICE_OPERATIONS.get(tool?.capability ?? '');
  if (!tool || typeof operation !== 'string' || !query.operations.includes(operation))
    return rejected;
  return {
    id: rejected.id,
    runId: rejected.runId,
    capabilityId: tool.capability,
    capabilityVersion: tool.capabilityVersion,
    operation,
    binding,
    sourceInputSeq: numericOrNull(row['source_input_seq']),
    answeringInputSeq: numericOrNull(row['answering_input_seq']),
    result: receipt.result?.value
  };
};

const legacyOfficeEvidence = (
  row: Record<string, EngineValue>,
  query: OfficeCallEvidenceQuery
): OfficeCallEvidence => {
  const operation = typeof row['operation'] === 'string' ? row['operation'] : '';
  if (!query.operations.includes(operation))
    return rejectedEvidence(String(row['id']), String(row['run_id']));
  return {
    id: String(row['id']),
    runId: String(row['run_id']),
    capabilityId: String(row['capability_id']),
    capabilityVersion:
      typeof row['capability_version'] === 'string' ? row['capability_version'] : null,
    operation,
    binding: parseJson(row['binding']),
    sourceInputSeq: numericOrNull(row['source_input_seq']),
    answeringInputSeq: numericOrNull(row['answering_input_seq']),
    result: parseJson(row['result'])
  };
};

const EVIDENCE_TABLES = [
  'agent_runs',
  'agent_calls',
  'agent_call_correlations',
  'session_resource_links'
] as const;

/**
 * Ledger evidence over `agent_runs`, `agent_calls`, `agent_call_correlations`
 * and `session_resource_links`. Until their owners have created them there is
 * no evidence: the reconciler must not invent links before then.
 */
export class SqlOfficeCallEvidenceSource implements OfficeCallEvidenceSource {
  private ready = false;

  constructor(private readonly engine: Pick<StorageEngine, 'query' | 'describe'>) {}

  private async tablesReady(): Promise<boolean> {
    if (!this.ready)
      this.ready = (
        await Promise.all(EVIDENCE_TABLES.map((table) => this.engine.describe(table)))
      ).every((columns) => columns.length > 0);
    return this.ready;
  }

  async listSucceededCalls(
    scope: { tenantId: string },
    sessionId: string,
    query: OfficeCallEvidenceQuery
  ): Promise<OfficeCallEvidence[]> {
    if (!(await this.tablesReady())) return [];
    const capabilities = query.capabilityIds.map(() => '?').join(',');
    const legacy = await this.engine.query(
      `SELECT c.id, c.run_id, c.capability_id, c.capability_version, c.operation, r.binding,
         r.source_input_seq, r.answering_input_seq, c.result
       FROM agent_calls c JOIN agent_runs r ON r.id=c.run_id
       WHERE r.tenant_id=? AND r.session_id=? AND r.run_role<>'child'
         AND c.id>? AND c.kind='tool' AND c.status='succeeded'
         AND c.capability_id IN (${capabilities})
         AND NOT EXISTS (SELECT 1 FROM session_resource_links l
           WHERE l.tenant_id=r.tenant_id AND l.session_id=r.session_id
             AND l.source_ref='call:' || c.id AND l.relation='artifact_delivery')
       ORDER BY c.id LIMIT ?`,
      [scope.tenantId, sessionId, query.afterId, ...query.capabilityIds, query.limit]
    );
    const native = await this.engine.query(
      `SELECT c.run_id, c.call_id, r.binding, c.intent, c.receipt,
         r.source_input_seq, r.answering_input_seq
       FROM agent_call_correlations c JOIN agent_runs r ON r.id=c.run_id
       WHERE r.tenant_id=? AND r.session_id=? AND r.run_role<>'child'
         AND 'native:' || c.run_id || ':' || c.call_id > ?
         AND c.kind='tool' AND c.dispatch_state='completed' AND c.receipt_outcome='succeeded'
         AND c.pin_capability IN (${capabilities})
         AND NOT EXISTS (SELECT 1 FROM session_resource_links l
           WHERE l.tenant_id=r.tenant_id AND l.session_id=r.session_id
             AND l.source_ref='call:native:' || c.run_id || ':' || c.call_id
             AND l.relation='artifact_delivery')
       ORDER BY 'native:' || c.run_id || ':' || c.call_id LIMIT ?`,
      [scope.tenantId, sessionId, query.afterId, ...query.capabilityIds, query.limit]
    );
    return [
      ...legacy.rows.map((row) => legacyOfficeEvidence(row, query)),
      ...native.rows.map((row) => nativeOfficeEvidence(row, query))
    ]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, query.limit);
  }
}

const parseJson = (value: EngineValue | undefined): unknown => {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
};

const numericOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : null;

const officeProduct = (
  value: unknown
): { documentId: string; version: number; digest: string } | null => {
  if (!value || typeof value !== 'object') return null;
  const result = value as { documentId?: unknown; version?: unknown; digest?: unknown };
  if (
    typeof result.documentId !== 'string' ||
    !result.documentId ||
    typeof result.version !== 'number' ||
    !Number.isSafeInteger(result.version) ||
    result.version < 1 ||
    typeof result.digest !== 'string' ||
    !/^(?:sha256:)?[a-f0-9]{64}$/.test(result.digest)
  )
    return null;
  return { documentId: result.documentId, version: result.version, digest: result.digest };
};

/** Host-neutral reconciler. */
export class SessionArtifacts {
  constructor(
    private readonly resources: SessionResources,
    private readonly authority: Pick<ResourceAuthority, 'describe'>,
    private readonly evidence: OfficeCallEvidenceSource
  ) {}

  async reconcile(scope: { tenantId: string }, sessionId: string): Promise<void> {
    let afterId = '';
    for (;;) {
      const page = await this.evidence.listSucceededCalls(scope, sessionId, {
        afterId,
        limit: PAGE,
        capabilityIds: OFFICE_CAPABILITIES,
        operations: OFFICE_OPERATIONS
      });
      for (const call of page) {
        const binding = (call.binding ?? null) as ExecutionBinding | null;
        const tool = binding?.tools.find((value) => value.capability === call.capabilityId);
        const nativeOffice =
          call.capabilityId === OFFICE_USE_CAPABILITY ||
          DIRECT_OFFICE_OPERATIONS.get(call.capabilityId) === call.operation;
        if (
          !binding ||
          !isBindingIntact(binding) ||
          binding.principal.tenantId !== scope.tenantId ||
          binding.principal.subject.kind !== 'user' ||
          !tool ||
          (nativeOffice
            ? tool.plugin !== null || tool.operations.length !== 0
            : tool.plugin?.packageKey !== OFFICE_PLUGIN_KEY ||
              !tool.plugin.installationId ||
              !tool.operations.includes(call.operation)) ||
          call.capabilityVersion === null ||
          tool.capabilityVersion !== call.capabilityVersion
        )
          continue;
        const product = officeProduct(call.result);
        if (!product) continue;
        const actor = { type: 'human' as const, id: binding.principal.subject.id };
        const resourceId = `document:${product.documentId}`;
        const versionRef = `v${product.version}`;
        const description = await this.authority.describe({
          ...scope,
          actor,
          validate: () => this.resources.assertAccess(scope, actor, sessionId, 'resource.bind'),
          resourceId,
          versionRef
        });
        if (description?.digest !== `sha256:${product.digest.replace(/^sha256:/, '')}`) continue;
        await this.resources.link(scope, actor, sessionId, {
          relation: 'artifact_delivery',
          resourceId,
          versionRef,
          sourceRef: `call:${call.id}`,
          audience: 'members',
          ...(call.sourceInputSeq !== null && call.sourceInputSeq > 0
            ? { sourceInputSeq: call.sourceInputSeq }
            : {}),
          ...(call.answeringInputSeq !== null && call.answeringInputSeq > 0
            ? { answeringInputSeq: call.answeringInputSeq }
            : {})
        });
      }
      if (page.length < PAGE) return;
      afterId = page[page.length - 1]!.id;
    }
  }
}

/**
 * Byte-retention guard for the artifact service: while any session still has
 * an ACTIVE link to an artifact, deleting the artifact row must not free its
 * bytes. Links are checked tenant-wide but only as a boolean — this is not an
 * enumeration and authorizes no read.
 *
 * Structural types keep this file independent of the artifacts package index
 * (`references.js` is an A01 export request); the shape matches
 * `ArtifactReferenceRetainer`.
 */
export interface ArtifactReferenceFactLike {
  tenantId: string;
  artifactId: string;
  digest: string | null;
  blobKey: string | null;
}

export interface ArtifactReferenceRetainerLike {
  retained(fact: ArtifactReferenceFactLike): Promise<boolean>;
}

export class SessionResourceArtifactRetainer implements ArtifactReferenceRetainerLike {
  constructor(private readonly links: Pick<SessionResourceStore, 'isResourceLinked'>) {}

  async retained(fact: ArtifactReferenceFactLike): Promise<boolean> {
    return this.links.isResourceLinked(fact.tenantId, [
      `artifact:${fact.artifactId}`,
      fact.artifactId
    ]);
  }
}
