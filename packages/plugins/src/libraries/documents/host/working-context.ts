import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AgentContextContributor } from '@keeco/agent-context';
import type { AgentReferenceRequest, RunStore, WorkingRunIdentity } from '@keeco/agent-runtime';
import {
  documentDigest,
  type DocumentActor,
  type DocumentRevisionMetadata,
  type DocumentStore
} from '@keeco/document';
import {
  summarizeOfficeHumanEdits,
  isCollaborativeOfficeFormat,
  OFFICE_EDIT_SUMMARY_BYTE_LIMIT,
  OFFICE_EDIT_SUMMARY_DOCUMENT_LIMIT,
  type OfficeCollaborationVersion
} from '@keeco/office';
import {
  isOfficeCommittedReceiptOperation,
  isOfficeCommittedTool,
  type OfficeCommittedReceiptOperation
} from './history-tools.js';
import {
  sessionOfficeWorkingResourceSource,
  type SessionHistoryReader
} from './working-history.js';

const resourceLimit = 8;
const operations: readonly OfficeCommittedReceiptOperation[] = [
  'create',
  'inspect',
  'transact',
  'compose',
  'startgeneration',
  'updateoutline',
  'generatepage'
];

/** The uses that leave the model with a revision to go on from. */
export const WORKING_DOCUMENTS = {
  kind: 'document',
  operations,
  limit: resourceLimit,
  bound: isOfficeCommittedTool
};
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
          (!operations.includes(item.operation) &&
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

/** What the kernel recorded about the documents this Run's calls used. */
interface UsedDocuments {
  read(
    run: WorkingRunIdentity,
    signal?: AbortSignal
  ): Promise<{
    totalResources: number;
    resources: {
      callId: string;
      operation: string;
      id: string;
      version: string | null;
      digest: string | null;
      recordedAt: string;
    }[];
  } | null>;
}

export const officeWorkingResources = (used: UsedDocuments): OfficeWorkingResourceSource => ({
  async read(run, signal) {
    const facts = await used.read(run, signal);
    return (
      facts && {
        totalResources: facts.totalResources,
        resources: facts.resources.map(({ id, operation, version, digest, ...use }) => ({
          ...use,
          operation: operation as OfficeCommittedReceiptOperation,
          documentId: id,
          version: Number(version),
          digest: digest ?? ''
        }))
      }
    );
  }
});

interface OfficeWorkingContext {
  readonly runs: Runs & Pick<RunStore, 'getHistorySource'>;
  readonly documents: Documents;
  readonly current: OfficeWorkingResourceSource;
  /** Earlier runs of the same conversation. */
  readonly history?: SessionHistoryReader | undefined;
  /** The Office permission decision: null refuses, and a selection grant narrows the Run. */
  authorize(invocation: {
    runId: string;
    principal: { tenantId: string; workspaceId: string; subjectId: string; subjectKind: 'user' };
  }): Promise<readonly unknown[] | null>;
  readonly access?: <T>(
    actor: DocumentActor,
    operation: 'read',
    validate: () => Promise<void>,
    action: () => Promise<T>
  ) => Promise<T>;
  readonly consume?: <T>(task: () => Promise<T>) => Promise<T>;
  /** Who wrote each stretch of revisions, as far as `runId` may see it. */
  versions(
    actor: DocumentActor,
    documentId: string,
    throughVersion: number,
    afterVersion: number,
    runId: string
  ): Promise<OfficeCollaborationVersion[]>;
}

const denied = () => new Error('office_working_context_access_denied');

function officeEditsReader(ports: OfficeWorkingContext): ReadHumanEdits {
  const { documents } = ports;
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
      const changes = await ports.versions(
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

/** Tells the model which documents it last worked with, and what people changed in them since. */
export function officeWorkingContext(ports: OfficeWorkingContext): AgentContextContributor {
  const { runs, history, current } = ports;
  const contributor = officeWorkingResourceContributor(
    runs,
    history ? sessionOfficeWorkingResourceSource(current, runs, history) : current,
    ports.documents,
    officeEditsReader(ports)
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
