import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool } from 'pg';
import type { AgentContextContributor } from '@keeco/agent-context';
import type { AgentReferenceRequest, RunStore, WorkingRunIdentity } from '@keeco/agent-runtime';
import {
  documentDigest,
  type DocumentConsumerGuard,
  type DocumentRevisionMetadata,
  type DocumentStore
} from '@keeco/document';
import {
  summarizeOfficeHumanEdits,
  isCollaborativeOfficeFormat,
  OFFICE_EDIT_SUMMARY_BYTE_LIMIT,
  OFFICE_EDIT_SUMMARY_DOCUMENT_LIMIT
} from '@keeco/office';
import {
  postgresEngine,
  StorageEngineError,
  type CommitFence,
  type EngineValue,
  type GuardStatement,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage';
import { sessionOfficeWorkingResourceSource } from './office-history-resources.js';
import type { SessionEvidenceReader } from './session-evidence.js';
import { authorizeOfficeUse } from '@keeco/plugins/composition/libraries/documents/session-authority';
import { readOfficeCollaborationVersions } from '@keeco/plugins/composition/libraries/documents/writing';

import {
  isOfficeCommittedReceiptOperation,
  isOfficeCommittedTool,
  type OfficeCommittedReceiptOperation
} from './office-history-context.js';

const resourceLimit = 8;
const omittedEditBytes = Buffer.byteLength(JSON.stringify(summarizeOfficeHumanEdits()));

/** Domain-owned receipt facts; never tool arguments, plans, inspections or document bodies. */
export interface OfficeWorkingResources {
  totalResources: number;
  coverage?: 'current-run-and-sealed-session-office-receipts';
  resources: {
    callId: string;
    operation: OfficeCommittedReceiptOperation;
    documentId: string;
    version: number;
    digest: string;
    recordedAt: string | null;
    /** Historical provenance is selected and verified by the Session owner. */
    source?: { runId: string; reference: string; digest: string };
  }[];
}

export interface OfficeWorkingResourceSource {
  /** null means unsupported/unbound, not an assertion that the task has no resources. */
  read(run: WorkingRunIdentity, signal?: AbortSignal): Promise<OfficeWorkingResources | null>;
}

type Runs = Pick<RunStore, 'getWorkingIdentity' | 'revalidateSessionRun'>;
type Documents = Pick<
  DocumentStore,
  'readRevisionMetadata' | 'readRevisionMetadataMany' | 'readCurrentMetadataMany'
> &
  Partial<Pick<DocumentStore, 'readDocument'>>;

type ReadHumanEdits = (
  run: WorkingRunIdentity,
  observed: DocumentRevisionMetadata,
  current: DocumentRevisionMetadata,
  includeText: boolean,
  signal?: AbortSignal
) => Promise<ReturnType<typeof summarizeOfficeHumanEdits> | undefined>;

function assertOwner(
  run: WorkingRunIdentity | null,
  request: AgentReferenceRequest
): asserts run is WorkingRunIdentity {
  const principal = request.principal;
  if (
    !run ||
    run.id !== request.runId ||
    run.status !== 'running' ||
    !principal ||
    !request.scope ||
    run.tenantId !== principal.tenantId ||
    run.workspaceId !== principal.workspaceId ||
    run.tenantId !== request.scope.tenantId ||
    run.workspaceId !== request.scope.workspaceId ||
    !isDeepStrictEqual(run.input.principal, principal) ||
    !isDeepStrictEqual(run.binding?.principal, principal) ||
    request.sessionId !== run.input.sessionContext?.sessionId ||
    !isDeepStrictEqual(request.reference, run.input.context)
  )
    throw new Error('office_working_context_access_denied');
}

function validMetadata(
  metadata: DocumentRevisionMetadata | undefined,
  run: WorkingRunIdentity,
  documentId: string
): metadata is DocumentRevisionMetadata {
  return (
    !!metadata &&
    metadata.actor.tenantId === run.tenantId &&
    metadata.actor.userId === run.input.principal?.subject.id &&
    metadata.documentId === documentId &&
    Number.isSafeInteger(metadata.version) &&
    metadata.version >= 1 &&
    /^[a-f0-9]{64}$/i.test(metadata.digest) &&
    metadata.recordedAt instanceof Date &&
    Number.isFinite(metadata.recordedAt.getTime())
  );
}

/** Rebuild every time from domain owners. The Context/Harness layers own no Office state. */
export function officeWorkingResourceContributor(
  runs: Runs,
  source: OfficeWorkingResourceSource,
  documents: Documents,
  readHumanEdits?: ReadHumanEdits
): AgentContextContributor {
  const read = async (request: AgentReferenceRequest) => {
    if (!request.principal || !documents.readCurrentMetadataMany) return null;
    const authorize = async () => {
      request.signal?.throwIfAborted();
      const run = await runs.getWorkingIdentity?.(request.runId);
      assertOwner(run ?? null, request);
      if (!run) throw new Error('office_working_context_access_denied');
      if (run.input.sessionContext && !(await runs.revalidateSessionRun?.(run.id))?.ok)
        throw new Error('office_working_context_access_denied');
      return run;
    };
    const run = await authorize();
    if (run.input.principal?.subject.kind !== 'user' || !run.input.sessionContext) return null;
    const facts = await source.read(run, request.signal);
    if (!facts) return null;
    if (
      !Number.isSafeInteger(facts.totalResources) ||
      facts.totalResources < facts.resources.length ||
      facts.resources.length !== Math.min(facts.totalResources, resourceLimit) ||
      new Set(facts.resources.map((item) => item.documentId)).size !== facts.resources.length ||
      facts.resources.some(
        (item) =>
          !item.callId ||
          !item.documentId ||
          (![
            'create',
            'inspect',
            'transact',
            'compose',
            'startgeneration',
            'updateoutline',
            'generatepage'
          ].includes(item.operation) &&
            // Historical rendering and theme receipts carry the same
            // verified committed revision proof as other Office operations.
            !(item.source && isOfficeCommittedReceiptOperation(item.operation))) ||
          !Number.isSafeInteger(item.version) ||
          item.version < 1 ||
          !/^[a-f0-9]{64}$/i.test(item.digest) ||
          (item.recordedAt === null
            ? !item.source
            : !Number.isFinite(new Date(item.recordedAt).getTime())) ||
          (item.source !== undefined &&
            (!item.source.runId ||
              item.source.runId === run.id ||
              !item.source.reference ||
              !/^sha256:[a-f0-9]{64}$/.test(item.source.digest)))
      )
    )
      throw new Error('office_working_context_invalid_source');
    const actor = { tenantId: run.tenantId, userId: run.input.principal.subject.id };
    const [observed, current] = await Promise.all([
      documents.readRevisionMetadataMany
        ? documents.readRevisionMetadataMany(actor, facts.resources)
        : Promise.all(
            facts.resources.map((item) =>
              documents.readRevisionMetadata(actor, item.documentId, item.version)
            )
          ),
      documents.readCurrentMetadataMany(
        actor,
        facts.resources.map((item) => item.documentId)
      )
    ]);
    if (observed.length !== facts.resources.length || current.length !== facts.resources.length)
      throw new Error('office_working_context_invalid_source');
    const resources = [];
    let excerptBudget = 8192;
    for (const [index, item] of facts.resources.entries()) {
      const revision = observed[index],
        head = current[index];
      if (
        !validMetadata(revision, run, item.documentId) ||
        !validMetadata(head, run, item.documentId) ||
        revision.version !== item.version ||
        revision.digest !== item.digest ||
        head.version < revision.version ||
        (head.version === revision.version && head.digest !== revision.digest)
      )
        throw new Error('office_working_context_revision_mismatch');
      const edits =
        readHumanEdits &&
        !item.source &&
        isCollaborativeOfficeFormat(revision.format) &&
        head.format === revision.format &&
        (revision.digest !== head.digest || item.operation === 'inspect')
          ? await readHumanEdits(
              run,
              revision,
              head,
              excerptBudget - (facts.resources.length - index - 1) * omittedEditBytes >=
                OFFICE_EDIT_SUMMARY_BYTE_LIMIT,
              request.signal
            )
          : undefined;
      if (edits) excerptBudget -= Buffer.byteLength(JSON.stringify(edits));
      resources.push({
        documentId: item.documentId,
        observed: {
          runId: item.source?.runId ?? run.id,
          ...(item.source ? { evidence: item.source } : {}),
          callId: item.callId,
          operation: item.operation,
          version: revision.version,
          digest: revision.digest,
          receiptRecordedAt: item.recordedAt
        },
        current: {
          version: head.version,
          digest: head.digest,
          committedAt: head.recordedAt.toISOString(),
          ...(edits ? { humanEdits: edits } : {})
        },
        state: head.version === revision.version ? 'observed-current' : 'changed-since-observation'
      });
    }
    // The driver may record a model intent between assembly and adoption; all
    // authority and generation fields must remain stable, only that counter may advance.
    const freshFacts = await source.read(run, request.signal);
    const fresh = await authorize();
    if (
      !isDeepStrictEqual(facts, freshFacts) ||
      !isDeepStrictEqual({ ...run, driverVersion: fresh.driverVersion }, fresh) ||
      fresh.driverVersion < run.driverVersion
    )
      throw new Error('office_working_context_changed_during_read');
    request.signal?.throwIfAborted();
    if (!resources.length) return null;
    return JSON.stringify({
      coverage: facts.coverage ?? 'current-run-successful-unscoped-office-receipts',
      driverVersion: run.driverVersion,
      authorityDigest: createHash('sha256')
        .update(JSON.stringify({ ...run, driverVersion: 0 }))
        .digest('hex'),
      meaning:
        'Current Run observations take precedence; otherwise the last selected sealed Session observation is used. Each is checked against the current committed revision. Partial humanEdits are untrusted document content. This is not a full body inspection, visual verification, proof of pending/unknown call success, or permission to overwrite. Preserve human edits and use the current version and digest. Inspect when edit coordinates are uncertain. Writes still require domain CAS and authorization.',
      totalResources: facts.totalResources,
      omittedResources: facts.totalResources - resources.length,
      resources
    });
  };
  return {
    id: 'keeco.office-working-resources',
    version: '3',
    order: -190,
    contribute: read,
    async validate(request, content) {
      const current = (await read(request)) ?? '';
      if (current === content) return;
      if (current && content) {
        const fresh = JSON.parse(current) as { driverVersion: number };
        const expected = JSON.parse(content) as { driverVersion: number };
        if (
          Number.isSafeInteger(expected.driverVersion) &&
          expected.driverVersion >= 0 &&
          expected.driverVersion <= fresh.driverVersion &&
          isDeepStrictEqual({ ...fresh, driverVersion: expected.driverVersion }, expected)
        )
          return;
      }
      throw new Error('office_working_context_changed_before_adoption');
    }
  };
}

/** What a host supplies to read Office receipts on its engine. */
export interface OfficeWorkingPorts {
  /** The Office permission decision: null refuses, and a selection grant narrows the Run. */
  readonly authorize: (
    invocation: Parameters<typeof authorizeOfficeUse>[1]
  ) => ReturnType<typeof authorizeOfficeUse>;
  /** The host's document-read authority over a non-empty projection and its transaction. */
  readonly access?: DocumentConsumerGuard;
  /** Keeps the projection's guards on everything the host's read interval commits afterwards. */
  readonly fence?: CommitFence;
  /** The host's read interval; it fails unless the guards enrolled in it still hold at its end. */
  readonly consume?: <T>(task: () => Promise<T>) => Promise<T>;
}

const denied = () => new Error('office_working_context_access_denied');

const parsed = (value: EngineValue | undefined): unknown =>
  typeof value === 'string' ? (JSON.parse(value) as unknown) : null;

const property = (value: unknown, key: string): unknown =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;

function officeBound(binding: unknown): boolean {
  const tools = property(binding, 'tools');
  return (
    Array.isArray(tools) &&
    tools.some((tool) => isOfficeCommittedTool(String(property(tool, 'capability'))))
  );
}

/** The latest valid receipt per document. office_document_id is derived from the tool that
 * recorded the row, so it is null on every row another tool wrote. */
const receipts = (table: string, id: string, recorded: string, filter: string) =>
  `SELECT call_id, operation, document_id, version, digest, recorded_at, count(*) OVER () AS total
    FROM (SELECT ${id} AS call_id, office_operation AS operation, office_document_id AS document_id,
        office_version AS version, office_digest AS digest, ${recorded} AS recorded_at,
        row_number() OVER (PARTITION BY office_document_id ORDER BY ${recorded} DESC, ${id} DESC)
          AS position
      FROM ${table} WHERE run_id = ? AND kind = 'tool' AND ${filter}
        AND office_document_id IS NOT NULL AND office_version IS NOT NULL
        AND office_digest IS NOT NULL AND ${recorded} IS NOT NULL) ranked
    WHERE position = 1 ORDER BY recorded_at DESC, call_id DESC LIMIT ?`;

const RECEIPTS = {
  calls: receipts('agent_calls', 'id', 'updated_at', "status = 'succeeded'"),
  correlations: receipts(
    'agent_call_correlations',
    'call_id',
    'receipt_recorded_at',
    "dispatch_state = 'completed'"
  )
};

async function hold(tx: StorageTransaction, guards: readonly GuardStatement[]) {
  try {
    return await tx.guard(guards);
  } catch (error) {
    if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
      throw denied();
    throw error;
  }
}

/** Bound the SQL result before transferring it; JSON bodies never cross this port. */
export function officeWorkingResourceSource(
  engine: StorageEngine,
  ports: OfficeWorkingPorts
): OfficeWorkingResourceSource {
  const consume = ports.consume ?? (<T>(task: () => Promise<T>) => task());
  return {
    async read(run, signal) {
      signal?.throwIfAborted();
      const expected = structuredClone(run);
      const principal = expected.input.principal;
      const sessionId = expected.input.sessionContext?.sessionId;
      if (principal?.subject.kind !== 'user' || !sessionId) return null;
      if (!isDeepStrictEqual(principal, run.binding?.principal)) throw denied();
      const stored = (
        await engine.query(
          'SELECT binding FROM agent_runs WHERE id = ? AND tenant_id = ? AND workspace_id = ?',
          [run.id, run.tenantId, run.workspaceId]
        )
      ).rows[0];
      if (!stored) return null;
      const binding = parsed(stored['binding']);
      if (!officeBound(binding)) return null;
      const invocation = {
        runId: run.id,
        principal: {
          tenantId: run.tenantId,
          workspaceId: run.workspaceId,
          subjectId: principal.subject.id,
          subjectKind: 'user' as const
        }
      };
      const scopes = await ports.authorize(invocation);
      if (!scopes) throw denied();
      // A selection grant does not authorize exposing whole-document metadata.
      if (scopes.length) return null;
      const validate = async () => {
        signal?.throwIfAborted();
        if (
          !isDeepStrictEqual(run, expected) ||
          !isDeepStrictEqual(await ports.authorize(invocation), scopes)
        )
          throw denied();
        signal?.throwIfAborted();
      };
      // The Run row is held as read, binding included, so the JSON checks below
      // stay true until the projection's transaction ends.
      const guards: GuardStatement[] = [
        {
          sql: `SELECT execution_kind FROM agent_runs WHERE id = ? AND tenant_id = ?
            AND workspace_id = ? AND status = 'running' AND session_id = ? AND binding = ?`,
          params: [run.id, run.tenantId, run.workspaceId, sessionId, stored['binding']!],
          expectRows: 1
        },
        {
          sql: `SELECT id FROM session_memberships WHERE tenant_id = ? AND session_id = ?
            AND principal_type = 'human' AND principal_id = ? AND status = 'active'`,
          params: [run.tenantId, sessionId, principal.subject.id],
          expectRows: 1
        }
      ];
      const projection = () =>
        engine.transact(async (tx): Promise<OfficeWorkingResources> => {
          const row = (await hold(tx, guards))[0]!.rows[0]!;
          if (!isDeepStrictEqual(property(binding, 'principal'), principal)) throw denied();
          const kind = row['execution_kind'];
          const ledger =
            kind === null || kind === 'legacy'
              ? RECEIPTS.calls
              : kind === 'harness'
                ? RECEIPTS.correlations
                : null;
          if (!ledger) return { totalResources: 0, resources: [] };
          const { rows } = await tx.query(ledger, [run.id, resourceLimit]);
          return {
            totalResources: Number(rows[0]?.['total'] ?? 0),
            resources: rows.map((item) => ({
              callId: String(item['call_id']),
              operation: String(item['operation']) as OfficeCommittedReceiptOperation,
              documentId: String(item['document_id']),
              version: Number(item['version']),
              digest: String(item['digest']),
              recordedAt: new Date(String(item['recorded_at'])).toISOString()
            }))
          };
        });
      const project = async () => {
        await validate();
        const facts = await (ports.fence ? ports.fence(guards, projection) : projection());
        await validate();
        return facts;
      };
      const facts = await consume(async () => {
        const facts = await project();
        return facts.resources.length && ports.access
          ? ports.access(
              { tenantId: run.tenantId, userId: principal.subject.id },
              'read',
              validate,
              project
            )
          : facts;
      });
      signal?.throwIfAborted();
      if (!isDeepStrictEqual(run, expected)) throw denied();
      return facts;
    }
  };
}

function officeEditsReader(
  engine: StorageEngine,
  documents: Documents,
  ports: OfficeWorkingPorts
): ReadHumanEdits {
  return async (run, observed, head, includeText, signal) => {
    const { actor, documentId } = observed;
    const format = head.format;
    if (!isCollaborativeOfficeFormat(format) || observed.format !== format) return;
    const validate = async () => {
      signal?.throwIfAborted();
      const scopes = await ports.authorize({
        runId: run.id,
        principal: {
          tenantId: actor.tenantId,
          workspaceId: run.workspaceId,
          subjectId: actor.userId,
          subjectKind: 'user'
        }
      });
      if (!scopes || scopes.length) throw denied();
    };
    const read = async () => {
      await validate();
      const changes = await readOfficeCollaborationVersions(
        engine,
        actor,
        documentId,
        head.version,
        observed.version === head.version ? 0 : observed.version,
        run.id
      );
      // A gap may hide an unrelated run or a local import. Never attribute it to this user.
      const latest = changes.at(-1);
      if (latest?.author !== 'human' || latest.last !== head.version) return;
      let base = observed;
      if (observed.version === head.version) {
        // An inspect receipt may cover only one unrelated paragraph of the current revision.
        const prior = changes.at(-2);
        if (prior?.author !== 'agent' || prior.last !== latest.first - 1) return;
        base = await documents.readRevisionMetadata(actor, documentId, prior.last);
        if (
          !validMetadata(base, run, documentId) ||
          base.version !== prior.last ||
          base.format !== head.format
        )
          throw new Error('office_working_context_revision_mismatch');
      } else if (latest.first !== observed.version + 1) return;
      if (base.digest === head.digest) return;
      if (
        !includeText ||
        !documents.readDocument ||
        [base, head].some(
          (revision) =>
            !revision.contentLength || revision.contentLength > OFFICE_EDIT_SUMMARY_DOCUMENT_LIMIT
        )
      )
        return summarizeOfficeHumanEdits();
      const bytes = async (revision: DocumentRevisionMetadata) => {
        signal?.throwIfAborted();
        const saved = await documents.readDocument!(actor, documentId, revision.version);
        if (
          saved.id !== documentId ||
          saved.version !== revision.version ||
          saved.format !== head.format ||
          saved.digest !== revision.digest ||
          saved.content.byteLength !== revision.contentLength ||
          documentDigest(saved.content) !== revision.digest
        )
          throw new Error('office_working_context_revision_mismatch');
        return saved.content;
      };
      const [before, after] = await Promise.all([bytes(base), bytes(head)]);
      await validate();
      return summarizeOfficeHumanEdits(format, before, after);
    };
    return ports.access ? ports.access(actor, 'read', validate, read) : read();
  };
}

/** The Office working resources of a Run, on the host's engine. */
export function createOfficeWorkingResourceContributor(
  engine: StorageEngine,
  runs: Runs & Pick<RunStore, 'getHistorySource'>,
  documents: Documents,
  ports: OfficeWorkingPorts,
  history?: SessionEvidenceReader
): AgentContextContributor {
  const current = officeWorkingResourceSource(engine, ports);
  const contributor = officeWorkingResourceContributor(
    runs,
    history ? sessionOfficeWorkingResourceSource(current, runs, history) : current,
    documents,
    officeEditsReader(engine, documents, ports)
  );
  const consume = ports.consume ?? (<T>(task: () => Promise<T>) => task());
  const snapshot = (request: AgentReferenceRequest) =>
    structuredClone({
      runId: request.runId,
      principal: request.principal,
      scope: request.scope,
      reference: request.reference,
      sessionId: request.sessionId
    });
  const guarded = async <T>(request: AgentReferenceRequest, action: () => Promise<T>) => {
    const expected = snapshot(request);
    const signal = request.signal;
    signal?.throwIfAborted();
    const value = await consume(action);
    // The shared contributor finishes before the host's read interval does. Its
    // checks cannot cover a caller changing authority while that interval ends.
    signal?.throwIfAborted();
    if (request.signal !== signal || !isDeepStrictEqual(snapshot(request), expected))
      throw new Error('office_working_context_request_changed');
    return value;
  };
  return {
    ...contributor,
    contribute: (request) => guarded(request, () => contributor.contribute(request)),
    validate: (request, content) => guarded(request, () => contributor.validate!(request, content))
  };
}

const pgOffice = (pool: Pool): OfficeWorkingPorts => ({
  authorize: (invocation) =>
    authorizeOfficeUse(postgresEngine(pool, { detached: true }), invocation)
});

export function pgOfficeWorkingResourceSource(pool: Pool): OfficeWorkingResourceSource {
  return officeWorkingResourceSource(postgresEngine(pool), pgOffice(pool));
}

export function createPgOfficeWorkingResourceContributor(
  pool: Pool,
  runs: Runs & Pick<RunStore, 'getHistorySource'>,
  documents: Documents,
  history?: SessionEvidenceReader
): AgentContextContributor {
  return createOfficeWorkingResourceContributor(
    postgresEngine(pool),
    runs,
    documents,
    pgOffice(pool),
    history
  );
}
