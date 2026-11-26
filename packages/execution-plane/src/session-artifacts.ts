import type { Pool } from 'pg';
import type { ToolDispatchIntent } from '@keeco/harness';
import { isBindingIntact, type ExecutionBinding } from '@keeco/agent-runtime';
import type {
  ResourceAuthority,
  SessionResourceStore,
  SessionResources
} from '@keeco/plugins/sessions';
import { SESSION_OFFICE_CAPABILITY } from './collaboration-office.js';
import { OFFICE_PLUGIN_KEY } from '@keeco/plugins/documents';

/**
 * Recover artifact links from successful native or plugin Office receipts. The document
 * authority must confirm the exact owner/version/digest before a link is made.
 * Assistant prose and read-only inspections never create artifact facts.
 *
 * Evidence is read through a port (`OfficeCallEvidenceSource`) so the cloud PG
 * ledger and the desktop SQLite ledger reconcile identically; the host is the
 * only difference. `capabilityVersion: null` fails closed — a call whose
 * version cannot be proven never becomes an artifact fact.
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
  SESSION_OFFICE_CAPABILITY,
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

/** Native receipts are fenced by the ledger and identify the sealed execution pin.
 * Their value envelope is distinct from the retired agent_calls result shape.
 * Derive the admitted version only from that exact pin in the intact run seal.
 */
const nativeOfficeEvidence = (row: Record<string, unknown>): OfficeCallEvidence => {
  // Keep rejected rows in the page so a full invalid page cannot truncate replay.
  const rejected: OfficeCallEvidence = {
    id: String(row['id']),
    runId: String(row['run_id']),
    capabilityId: '',
    capabilityVersion: null,
    operation: '',
    binding: null,
    sourceInputSeq: null,
    answeringInputSeq: null,
    result: null
  };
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
    intent.notDispatched ||
    !intent.schemaDigest ||
    receipt?.outcome !== 'succeeded' ||
    receipt.result?.isError === true
  )
    return rejected;
  const tool = binding.tools.find((tool) => tool.capability === intent.executionPin?.capability);
  const operation =
    intent.executionPin.operation ??
    intent.arguments['operation'] ??
    DIRECT_OFFICE_OPERATIONS.get(tool?.capability ?? '');
  if (!tool || typeof operation !== 'string') return rejected;
  return {
    id: String(row['id']),
    runId: String(row['run_id']),
    capabilityId: tool.capability,
    capabilityVersion: tool.capabilityVersion,
    operation,
    binding,
    sourceInputSeq: numericOrNull(row['source_input_seq']),
    answeringInputSeq: numericOrNull(row['answering_input_seq']),
    result: receipt.result?.value
  };
};

const mergeOfficeEvidence = (
  legacy: OfficeCallEvidence[],
  native: Array<Record<string, unknown>>,
  limit: number
) =>
  [...legacy, ...native.map(nativeOfficeEvidence)]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, limit);

/** Postgres ledger implementation (the cloud composition). */
export class PgOfficeCallEvidenceSource implements OfficeCallEvidenceSource {
  constructor(private readonly pool: Pool) {}

  async listSucceededCalls(
    scope: { tenantId: string },
    sessionId: string,
    query: OfficeCallEvidenceQuery
  ): Promise<OfficeCallEvidence[]> {
    const page = await this.pool.query<{
      id: string;
      run_id: string;
      capability_id: string;
      capability_version: string | null;
      operation: string | null;
      binding: ExecutionBinding | null;
      source_input_seq: number | null;
      answering_input_seq: number | null;
      result: unknown;
    }>(
      `SELECT c.id,c.run_id,c.capability_id,c.capability_version,c.input->>'operation' AS operation,r.binding,
         r.input->'sessionContext'->'sourceInputSeq' AS source_input_seq,
         r.input->'sessionContext'->'answeringInputSeq' AS answering_input_seq,c.result
       FROM agent_calls c JOIN agent_runs r ON r.id=c.run_id
       WHERE r.tenant_id=$1 AND r.session_id=$2 AND r.run_role<>'child'
         AND c.id>$3 AND c.kind='tool' AND c.status='succeeded' AND c.capability_id=ANY($4::text[])
         AND c.input->>'operation' IN (${query.operations.map((_, index) => `$${5 + index}`).join(',')})
         AND NOT EXISTS (SELECT 1 FROM session_resource_links l
           WHERE l.tenant_id=$1 AND l.session_id=$2 AND l.source_ref='call:' || c.id
             AND l.relation='artifact_delivery')
       ORDER BY c.id LIMIT $${5 + query.operations.length}`,
      [
        scope.tenantId,
        sessionId,
        query.afterId,
        [...query.capabilityIds],
        ...query.operations,
        query.limit
      ]
    );
    const native = await this.pool.query(
      `SELECT 'native:' || c.run_id || ':' || c.call_id AS id, c.run_id, r.binding, c.intent, c.receipt,
         r.input->'sessionContext'->'sourceInputSeq' AS source_input_seq,
         r.input->'sessionContext'->'answeringInputSeq' AS answering_input_seq
       FROM agent_call_correlations c JOIN agent_runs r ON r.id=c.run_id
       WHERE r.tenant_id=$1 AND r.session_id=$2 AND r.run_role<>'child'
         AND 'native:' || c.run_id || ':' || c.call_id > $3
         AND c.kind='tool' AND c.dispatch_state='completed' AND c.receipt->>'outcome'='succeeded'
         AND c.intent->'executionPin'->>'capability'=ANY($4::text[])
         AND COALESCE(c.intent->'executionPin'->>'operation', c.intent->'arguments'->>'operation', split_part(c.intent->'executionPin'->>'capability', '.', 2))=ANY($5::text[])
         AND NOT EXISTS (SELECT 1 FROM session_resource_links l
           WHERE l.tenant_id=$1 AND l.session_id=$2
             AND l.source_ref='call:native:' || c.run_id || ':' || c.call_id AND l.relation='artifact_delivery')
       ORDER BY id LIMIT $6`,
      [
        scope.tenantId,
        sessionId,
        query.afterId,
        [...query.capabilityIds],
        [...query.operations],
        query.limit
      ]
    );
    return mergeOfficeEvidence(
      page.rows.map((row) => ({
        id: row.id,
        runId: row.run_id,
        capabilityId: row.capability_id,
        capabilityVersion: row.capability_version,
        operation: row.operation ?? '',
        binding: row.binding,
        sourceInputSeq: row.source_input_seq,
        answeringInputSeq: row.answering_input_seq,
        result: row.result
      })),
      native.rows,
      query.limit
    );
  }
}

export type EvidenceSqlValue = string | number | null;

/** Structural slice of the desktop's sole SQLite owner. Read-only. */
export interface EvidenceSqlite {
  query(
    sql: string,
    params?: EvidenceSqlValue[]
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/**
 * Desktop ledger implementation over A04's `agent_runs`/`agent_calls` and
 * A03's `session_resource_links`. Missing tables mean "no evidence yet":
 * the reconciler must not invent links before either owner initialized.
 */
export class SqliteOfficeCallEvidenceSource implements OfficeCallEvidenceSource {
  constructor(private readonly sqlite: EvidenceSqlite) {}

  async listSucceededCalls(
    scope: { tenantId: string },
    sessionId: string,
    query: OfficeCallEvidenceQuery
  ): Promise<OfficeCallEvidence[]> {
    const probe = await this.sqlite.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('agent_runs','agent_calls','agent_call_correlations','session_resource_links')"
    );
    const tables = new Set(probe.rows.map((row) => String(row['name'])));
    if (
      !tables.has('agent_runs') ||
      !tables.has('agent_calls') ||
      !tables.has('session_resource_links')
    )
      return [];
    const operations = [...query.operations];
    const result = await this.sqlite.query(
      `SELECT c.id, c.run_id, c.capability_id, c.capability_version,
         json_extract(c.input,'$.operation') AS operation, r.binding,
         json_extract(r.input,'$.sessionContext.sourceInputSeq') AS source_input_seq,
         json_extract(r.input,'$.sessionContext.answeringInputSeq') AS answering_input_seq,
         c.result
       FROM agent_calls c JOIN agent_runs r ON r.id=c.run_id
       WHERE r.tenant_id=? AND r.session_id=? AND r.run_role<>'child'
         AND c.id>? AND c.kind='tool' AND c.status='succeeded'
         AND c.capability_id IN (${query.capabilityIds.map(() => '?').join(',')})
         AND json_extract(c.input,'$.operation') IN (${operations.map(() => '?').join(',')})
         AND NOT EXISTS (SELECT 1 FROM session_resource_links l
           WHERE l.tenant_id=? AND l.session_id=? AND l.source_ref='call:' || c.id
             AND l.relation='artifact_delivery')
       ORDER BY c.id LIMIT ?`,
      [
        scope.tenantId,
        sessionId,
        query.afterId,
        ...query.capabilityIds,
        ...operations,
        scope.tenantId,
        sessionId,
        query.limit
      ]
    );
    const native = tables.has('agent_call_correlations')
      ? await this.sqlite.query(
          `SELECT 'native:' || c.run_id || ':' || c.call_id AS id, c.run_id, r.binding, c.intent, c.receipt,
         json_extract(r.input,'$.sessionContext.sourceInputSeq') AS source_input_seq,
         json_extract(r.input,'$.sessionContext.answeringInputSeq') AS answering_input_seq
       FROM agent_call_correlations c JOIN agent_runs r ON r.id=c.run_id
       WHERE r.tenant_id=? AND r.session_id=? AND r.run_role<>'child'
         AND 'native:' || c.run_id || ':' || c.call_id > ?
         AND c.kind='tool' AND c.dispatch_state='completed' AND json_extract(c.receipt,'$.outcome')='succeeded'
         AND json_extract(c.intent,'$.executionPin.capability') IN (${query.capabilityIds.map(() => '?').join(',')})
         AND COALESCE(json_extract(c.intent,'$.executionPin.operation'),json_extract(c.intent,'$.arguments.operation'),substr(json_extract(c.intent,'$.executionPin.capability'),8)) IN (${operations.map(() => '?').join(',')})
         AND NOT EXISTS (SELECT 1 FROM session_resource_links l
           WHERE l.tenant_id=? AND l.session_id=?
             AND l.source_ref='call:native:' || c.run_id || ':' || c.call_id AND l.relation='artifact_delivery')
       ORDER BY id LIMIT ?`,
          [
            scope.tenantId,
            sessionId,
            query.afterId,
            ...query.capabilityIds,
            ...operations,
            scope.tenantId,
            sessionId,
            query.limit
          ]
        )
      : { rows: [] };
    return mergeOfficeEvidence(
      result.rows.map((row) => ({
        id: String(row['id']),
        runId: String(row['run_id']),
        capabilityId: String(row['capability_id']),
        capabilityVersion:
          typeof row['capability_version'] === 'string' ? row['capability_version'] : null,
        operation: typeof row['operation'] === 'string' ? row['operation'] : '',
        binding: parseJson(row['binding']),
        sourceInputSeq: numericOrNull(row['source_input_seq']),
        answeringInputSeq: numericOrNull(row['answering_input_seq']),
        result: parseJson(row['result'])
      })),
      native.rows,
      query.limit
    );
  }
}

const parseJson = (value: unknown): unknown => {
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
          call.capabilityId === SESSION_OFFICE_CAPABILITY ||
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

/** Compatibility wrapper for existing cloud composition (same behavior as before). */
export class PgSessionArtifacts extends SessionArtifacts {
  constructor(
    pool: Pool,
    resources: SessionResources,
    authority: Pick<ResourceAuthority, 'describe'>
  ) {
    super(resources, authority, new PgOfficeCallEvidenceSource(pool));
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
