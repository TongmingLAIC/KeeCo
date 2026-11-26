import { isDeepStrictEqual } from 'node:util';
import {
  historyContentDigest,
  type RunHistorySource,
  type SessionToolEvidence
} from '@keeco/agent-runtime';
import type { DocumentActor, DocumentStore } from '@keeco/document';
import { FORMATS, isOfficeFormat, officeAttachmentMediaTypeOfName } from '@keeco/plugins/documents';
import {
  officeHistorySelectionProof,
  type OfficeHistoryEntry,
  type OfficeHistoryLedger
} from './history-selection.js';
import {
  officePreferenceHistoryProof,
  type OfficeCatalogHistoryReader
} from './preference-history.js';
import type { OfficeHistoryAuthority } from './history-authority.js';

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const OFFICE_COMMITTED_RECEIPT_OPERATIONS = [
  'create',
  'open',
  'inspect',
  'transact',
  'compose',
  'export',
  'undo',
  'redo',
  'render',
  'startgeneration',
  'generatepage',
  'updateoutline',
  'applybrand'
] as const;
export type OfficeCommittedReceiptOperation = (typeof OFFICE_COMMITTED_RECEIPT_OPERATIONS)[number];
export const isOfficeCommittedReceiptOperation = (
  value: unknown
): value is OfficeCommittedReceiptOperation =>
  typeof value === 'string' &&
  (OFFICE_COMMITTED_RECEIPT_OPERATIONS as readonly string[]).includes(value);

export const isOfficeCommittedTool = (tool: string): boolean =>
  tool === 'session.office' ||
  (tool.startsWith('office.') && isOfficeCommittedReceiptOperation(tool.slice(7)));

export function officeReceipt(
  evidence: Pick<SessionToolEvidence, 'tool' | 'content' | 'arguments'>
) {
  if (!isOfficeCommittedTool(evidence.tool)) return null;
  try {
    const body: unknown = JSON.parse(evidence.content);
    const recordedInvocation: unknown = JSON.parse(evidence.arguments);
    if (!record(recordedInvocation)) return null;
    if (
      evidence.tool !== 'session.office' &&
      Object.keys(recordedInvocation).some((key) => key !== 'arguments')
    )
      return null;
    const invocation =
      evidence.tool === 'session.office'
        ? recordedInvocation
        : { operation: evidence.tool.slice(7), arguments: recordedInvocation.arguments };
    if (
      !record(body) ||
      body.outcome !== 'succeeded' ||
      !record(body.result) ||
      !record(invocation) ||
      !record(invocation.arguments)
    )
      return null;
    if ('isError' in body.result && body.result.isError !== false) return null;
    // Native Session traces persist the ledger result envelope. Retain that
    // envelope in projections; only the domain receipt inside value is interpreted.
    const resultWrapper =
      !('documentId' in body.result) && 'value' in body.result ? body.result : null;
    const result = resultWrapper ? resultWrapper.value : body.result;
    if (!record(result)) return null;
    if (
      typeof result.documentId !== 'string' ||
      !isOfficeCommittedReceiptOperation(invocation.operation) ||
      (!['create', 'open'].includes(String(invocation.operation)) &&
        result.documentId !== invocation.arguments.documentId) ||
      !Number.isSafeInteger(result.version) ||
      Number(result.version) < 1 ||
      typeof result.digest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(result.digest) ||
      'proposalId' in result ||
      'candidate' in result ||
      'reviewScopes' in result ||
      'status' in result
    )
      return null;
    if (invocation.operation === 'undo') {
      const args = invocation.arguments;
      const baseVersion = Number(result.version) - 1;
      const hasBase = 'baseDigest' in args || 'baseVersion' in args;
      if (
        typeof result.format !== 'string' ||
        !isOfficeFormat(result.format) ||
        !Number.isSafeInteger(result.restoredVersion) ||
        Number(result.restoredVersion) < 1 ||
        Number(result.restoredVersion) >= baseVersion ||
        result.restoredVersion !==
          (args.targetVersion === undefined ? baseVersion - 1 : args.targetVersion) ||
        ((hasBase || ['docx', 'xlsx', 'pptx', 'pdf'].includes(result.format)) &&
          (args.baseVersion !== baseVersion ||
            typeof args.baseDigest !== 'string' ||
            !/^[a-f0-9]{64}$/.test(args.baseDigest)))
      )
        return null;
    }
    if (
      invocation.operation === 'open' &&
      (typeof invocation.arguments.attachmentId !== 'string' ||
        !invocation.arguments.attachmentId ||
        (invocation.arguments.documentId !== undefined && invocation.arguments.documentId !== ''))
    )
      return null;
    if (
      invocation.operation === 'export' &&
      (typeof result.attachmentId !== 'string' ||
        !result.attachmentId ||
        typeof result.name !== 'string' ||
        !result.name ||
        typeof result.mediaType !== 'string' ||
        !result.mediaType ||
        !Number.isSafeInteger(result.sizeBytes) ||
        Number(result.sizeBytes) < 1 ||
        typeof result.contentDigest !== 'string' ||
        !/^sha256:[a-f0-9]{64}$/.test(result.contentDigest))
    )
      return null;
    return { body, result, invocation, resultWrapper };
  } catch {
    return null;
  }
}

/** The committed undo must identify both the replaced head and the restored revision. */
export async function verifyOfficeUndoRevisions(
  parsed: NonNullable<ReturnType<typeof officeReceipt>>,
  actor: DocumentActor,
  documents: Pick<DocumentStore, 'readRevisionMetadata'>
): Promise<boolean> {
  if (!['undo', 'redo'].includes(String(parsed.invocation.operation))) return true;
  const documentId = String(parsed.result.documentId);
  const baseVersion = Number(parsed.result.version) - 1;
  const targetVersion = Number(parsed.result.restoredVersion);
  const args = parsed.invocation.arguments as Record<string, unknown>;
  const [base, target] = await Promise.all([
    documents.readRevisionMetadata(actor, documentId, baseVersion),
    documents.readRevisionMetadata(actor, documentId, targetVersion)
  ]);
  return (
    isDeepStrictEqual(base.actor, actor) &&
    base.documentId === documentId &&
    base.version === baseVersion &&
    (args.baseDigest === undefined || base.digest === args.baseDigest) &&
    isDeepStrictEqual(target.actor, actor) &&
    target.documentId === documentId &&
    target.version === targetVersion &&
    target.digest === parsed.result.digest &&
    target.format === parsed.result.format
  );
}

/** The host supplies the existing owner/resource permission path, not a raw
 * catalog lookup. This proves receipt provenance, never attachment download access. */
export type OfficeReceiptAttachmentMetadata = (
  actor: DocumentActor,
  id: string
) => Promise<{
  id: string;
  artifactId?: string;
  name: string;
  mediaType: string;
  sizeBytes: number;
  digest: string;
}>;

export async function officeReceiptAttachmentProof(
  parsed: NonNullable<ReturnType<typeof officeReceipt>>,
  actor: DocumentActor,
  metadata?: OfficeReceiptAttachmentMetadata
): Promise<() => Promise<void>> {
  const operation = parsed.invocation.operation;
  if (operation === 'render' && record(parsed.result.preview)) {
    if (!metadata) throw new Error('office_history_attachment_unavailable');
    const preview = parsed.result.preview;
    const id = String(preview.attachmentId);
    const expected = structuredClone(await metadata(actor, id));
    if (
      expected.id !== id ||
      expected.mediaType !== preview.mediaType ||
      expected.sizeBytes !== preview.sizeBytes ||
      expected.digest !== `sha256:${String(preview.digest).replace(/^sha256:/, '')}`
    )
      throw new Error('office_history_attachment_changed');
    return async () => {
      if (!isDeepStrictEqual(await metadata(actor, id), expected))
        throw new Error('office_history_attachment_changed');
    };
  }
  if (operation !== 'open' && operation !== 'export') return async () => {};
  if (!metadata) throw new Error('office_history_attachment_unavailable');
  const id = String(
    operation === 'open'
      ? (parsed.invocation.arguments as Record<string, unknown>).attachmentId
      : parsed.result.attachmentId
  );
  const expected = structuredClone(await metadata(actor, id));
  // Older native exports describe the format MIME in their receipt, while the
  // attachment bridge publishes by filename (e.g. .ts is application/octet-stream).
  // Prove both existing meanings, retaining all byte and revision identity checks.
  const format = parsed.result.format;
  const mediaTypeMatches =
    expected.mediaType === parsed.result.mediaType ||
    (typeof format === 'string' &&
      isOfficeFormat(format) &&
      parsed.result.mediaType === FORMATS[format].mediaType &&
      expected.mediaType === officeAttachmentMediaTypeOfName(expected.name));
  if (
    expected.id !== id ||
    !expected.name ||
    !expected.mediaType ||
    !Number.isSafeInteger(expected.sizeBytes) ||
    expected.sizeBytes < 1 ||
    !/^sha256:[a-f0-9]{64}$/.test(expected.digest) ||
    (operation === 'export' &&
      (expected.name !== parsed.result.name ||
        !mediaTypeMatches ||
        expected.sizeBytes !== parsed.result.sizeBytes ||
        expected.digest !== parsed.result.contentDigest))
  )
    throw new Error('office_history_attachment_changed');
  return async () => {
    if (!isDeepStrictEqual(await metadata(actor, id), expected))
      throw new Error('office_history_attachment_changed');
  };
}

function replaceOfficeResult(
  parsed: NonNullable<ReturnType<typeof officeReceipt>>,
  value: Record<string, unknown>
) {
  return parsed.resultWrapper ? { ...parsed.resultWrapper, value } : value;
}

/** Current resource access plus the original selected inspection authority. */
export function createOfficeEvidenceAuthorizer(
  documents: Pick<DocumentStore, 'readRevisionMetadata' | 'readRevisionMetadataMany'>,
  authorize: OfficeHistoryAuthority,
  documentAccess?: import('@keeco/document').DocumentConsumerGuard,
  history?: OfficeHistoryLedger,
  attachmentMetadata?: OfficeReceiptAttachmentMetadata,
  catalog?: OfficeCatalogHistoryReader
) {
  return async (
    run: RunHistorySource,
    evidence: readonly OfficeHistoryEntry[]
  ): Promise<readonly (boolean | 'unsupported')[]> => {
    const principal = run.input.principal;
    if (
      principal?.subject.kind !== 'user' ||
      !run.binding?.tools.some((tool) => tool.capability === 'session.office')
    )
      return evidence.map(() => 'unsupported');
    const scopes = await authorize({
      runId: run.id,
      principal: {
        subjectKind: 'user',
        subjectId: principal.subject.id,
        tenantId: run.tenantId,
        workspaceId: run.workspaceId
      }
    });
    if (!scopes) return evidence.map(() => false);
    if (scopes.length > 0 && (!history?.getHistorySource || !history.readToolEvidence))
      return evidence.map(() => 'unsupported');
    const selected = evidence.map((entry) => officeReceipt(entry));
    const verifySources: (() => Promise<void>)[] = [];
    const preferences = new Set<number>();
    if (!scopes.length) {
      for (let index = 0; index < evidence.length; index++) {
        if (selected[index]) continue;
        const proof = await officePreferenceHistoryProof(
          run,
          evidence[index]!,
          history,
          authorize,
          catalog,
          attachmentMetadata
        );
        if (proof) {
          preferences.add(index);
          verifySources.push(proof);
        }
      }
    }
    if (scopes.length) {
      for (let index = 0; index < evidence.length; index++) {
        const parsed = selected[index];
        if (parsed)
          verifySources.push(
            await officeHistorySelectionProof(
              history!,
              authorize,
              run,
              evidence[index]!,
              parsed,
              scopes
            )
          );
      }
    }
    const actor = { tenantId: run.tenantId, userId: principal.subject.id };
    for (const parsed of selected)
      if (parsed && ['open', 'export', 'render'].includes(String(parsed.invocation.operation)))
        verifySources.push(await officeReceiptAttachmentProof(parsed, actor, attachmentMetadata));
    const references = selected.flatMap((parsed) =>
      parsed
        ? [{ documentId: String(parsed.result.documentId), version: Number(parsed.result.version) }]
        : []
    );
    const validate = async () => {
      for (const verify of verifySources) await verify();
      const current = await authorize({
        runId: run.id,
        principal: {
          subjectKind: 'user',
          subjectId: principal.subject.id,
          tenantId: run.tenantId,
          workspaceId: run.workspaceId
        }
      });
      if (!current || !isDeepStrictEqual(current, scopes))
        throw new Error('office_history_authorization_changed');
    };
    const inspect = async () => {
      const metadata = documents.readRevisionMetadataMany
        ? await documents.readRevisionMetadataMany(actor, references)
        : await Promise.all(
            references.map((entry) =>
              documents.readRevisionMetadata(actor, entry.documentId, entry.version)
            )
          );
      if (metadata.length !== references.length)
        throw new Error('office_history_metadata_incomplete');
      const undoProofs = new Map<(typeof selected)[number], boolean>();
      for (const parsed of selected)
        if (parsed && ['undo', 'redo'].includes(String(parsed.invocation.operation)))
          undoProofs.set(parsed, await verifyOfficeUndoRevisions(parsed, actor, documents));
      let index = 0;
      const results = selected.map((parsed, position) => {
        if (!parsed) return preferences.has(position) ? true : ('unsupported' as const);
        const source = metadata[index++]!;
        return (
          undoProofs.get(parsed) !== false &&
          source.actor.tenantId === actor.tenantId &&
          source.actor.userId === actor.userId &&
          source.documentId === parsed.result.documentId &&
          source.version === parsed.result.version &&
          source.digest === parsed.result.digest &&
          ((!scopes.length &&
            !['open', 'export', 'undo', 'redo'].includes(String(parsed.invocation.operation))) ||
            source.format === parsed.result.format)
        );
      });
      // Source verification also awaits; the current selection is checked last.
      for (const verify of verifySources) await verify();
      const finalScopes = await authorize({
        runId: run.id,
        principal: {
          subjectKind: 'user',
          subjectId: principal.subject.id,
          tenantId: run.tenantId,
          workspaceId: run.workspaceId
        }
      });
      if (!finalScopes || !isDeepStrictEqual(finalScopes, scopes)) return evidence.map(() => false);
      return results;
    };
    if (!references.length) return inspect();
    try {
      return documentAccess
        ? await documentAccess(actor, 'read', validate, inspect)
        : await inspect();
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        (('code' in error && error.code === 'permission_denied') ||
          ('statusCode' in error && error.statusCode === 403))
      )
        return evidence.map(() => false);
      throw error;
    }
  };
}

/** Omit only duplicate document views, retaining all other facts and exact call arguments. */
export function officeHistoryView(evidence: SessionToolEvidence): string | null {
  const parsed = officeReceipt(evidence);
  if (
    !parsed ||
    !['transact', 'compose'].includes(String(parsed.invocation.operation)) ||
    !record(parsed.result.metadata)
  )
    return null;
  const metadata = { ...parsed.result.metadata };
  const omitted: string[] = [];
  for (const key of ['inspect', 'text']) {
    if (
      (key === 'text' && typeof metadata[key] === 'string') ||
      (key === 'inspect' && record(metadata[key]))
    ) {
      delete metadata[key];
      omitted.push(`result.${parsed.resultWrapper ? 'value.' : ''}metadata.${key}`);
    }
  }
  if (!omitted.length) return null;
  const view = JSON.stringify({
    ...parsed.body,
    result: replaceOfficeResult(parsed, { ...parsed.result, metadata }),
    historicalEvidence: {
      version: 'office-history-v1',
      omitted,
      read: {
        tool: 'session.evidence.read',
        reference: evidence.reference,
        digest: evidence.digest
      },
      note: 'Historical committed revision, not current document state. Read this evidence for the exact original receipt; inspect the current document before editing.'
    }
  });
  return view.length < evidence.content.length ? view : null;
}

/** Historical reads retain their exact query, revision and coverage, not duplicate bodies. */
export function officeHistoryInspectionView(evidence: SessionToolEvidence): string | null {
  const parsed = officeReceipt(evidence);
  if (!parsed || parsed.invocation.operation !== 'inspect' || !record(parsed.result.metadata))
    return null;
  const metadata = { ...parsed.result.metadata };
  const prefix = `result.${parsed.resultWrapper ? 'value.' : ''}metadata`;
  const omitted: { path: string; jsonDigest: string; items?: number }[] = [];
  const omit = (object: Record<string, unknown>, field: string, path: string) => {
    const value = object[field];
    omitted.push({
      path,
      jsonDigest: historyContentDigest(JSON.stringify(value)),
      ...(Array.isArray(value) ? { items: value.length } : {})
    });
    delete object[field];
  };
  if (
    ['text', 'code', 'markdown', 'docx'].includes(String(parsed.result.format)) &&
    typeof metadata.text === 'string'
  )
    omit(metadata, 'text', `${prefix}.text`);
  if (
    parsed.result.format === 'pptx' &&
    metadata.protocolVersion === 'office.commands.v1' &&
    metadata.sourceDigest === parsed.result.digest &&
    Array.isArray(metadata.slides) &&
    metadata.slides.every(
      (slide) =>
        record(slide) &&
        typeof slide.slideId === 'string' &&
        slide.slideId.length > 0 &&
        Array.isArray(slide.elements) &&
        (slide.notes === undefined || typeof slide.notes === 'string')
    )
  )
    metadata.slides = metadata.slides.map((slide: Record<string, unknown>, index: number) => {
      const retained = { ...slide };
      omit(retained, 'elements', `${prefix}.slides[${index}].elements`);
      if (typeof retained.notes === 'string')
        omit(retained, 'notes', `${prefix}.slides[${index}].notes`);
      return retained;
    });
  if (!omitted.length) return null;
  const view = JSON.stringify({
    ...parsed.body,
    result: replaceOfficeResult(parsed, { ...parsed.result, metadata }),
    historicalEvidence: {
      version: 'office-history-v3',
      omitted,
      read: {
        tool: 'session.evidence.read',
        reference: evidence.reference,
        digest: evidence.digest
      },
      note: 'Historical inspection of the recorded revision and exact original query. Omitted fields are references, not inspected content supplied to this model. Coverage, partial/search markers and continuation fields remain authoritative; this does not prove the whole document was read. Read the original receipt for exact text or structure, and inspect the current document before editing.'
    }
  });
  return Buffer.byteLength(JSON.stringify(view)) <
    Buffer.byteLength(JSON.stringify(evidence.content))
    ? view
    : null;
}

/** A readback-linked historical fact. Omitted payloads are never presented as executed arguments. */
export function officeHistoryFact(evidence: SessionToolEvidence): string | null {
  const parsed = officeReceipt(evidence);
  if (
    !parsed ||
    Object.keys(parsed.invocation).some((key) => !['operation', 'arguments'].includes(key))
  )
    return null;
  const operation = parsed.invocation.operation;
  const parameters = { ...(parsed.invocation.arguments as Record<string, unknown>) };
  const field = operation === 'transact' ? 'commands' : operation === 'compose' ? 'plan' : null;
  if (!field) return null;
  const payload = parameters[field];
  if (
    field === 'commands' &&
    (!Array.isArray(payload) ||
      !payload.length ||
      payload.some((command) => !record(command) || typeof command.type !== 'string'))
  )
    return null;
  if (field === 'plan' && !record(payload)) return null;
  delete parameters[field];
  const metadata = record(parsed.result.metadata)
    ? { ...parsed.result.metadata }
    : parsed.result.metadata;
  const omittedReceiptFields: string[] = [];
  if (record(metadata))
    for (const key of ['text', 'inspect']) {
      if (
        (key === 'text' && typeof metadata[key] === 'string') ||
        (key === 'inspect' && record(metadata[key]))
      ) {
        delete metadata[key];
        omittedReceiptFields.push(`result.${parsed.resultWrapper ? 'value.' : ''}metadata.${key}`);
      }
    }
  const read = {
    tool: 'session.evidence.read',
    reference: evidence.reference,
    digest: evidence.digest
  };
  return JSON.stringify({
    version: 'office-history-v2',
    tool: evidence.tool,
    invocationSummary: {
      operation,
      retainedParameters: parameters,
      omittedParameter: {
        path: `arguments.${field}`,
        digest: historyContentDigest(JSON.stringify(payload)),
        ...(field === 'commands'
          ? { commandTypes: (payload as Record<string, unknown>[]).map((command) => command.type) }
          : {})
      },
      readOriginalArguments: {
        ...read,
        part: 'arguments',
        contentDigest: historyContentDigest(evidence.arguments)
      }
    },
    receipt: {
      ...parsed.body,
      result: replaceOfficeResult(parsed, {
        ...parsed.result,
        ...(metadata !== undefined ? { metadata } : {})
      })
    },
    omittedReceiptFields,
    readOriginalReceipt: { ...read, part: 'receipt', contentDigest: evidence.digest },
    note: 'Historical successful execution at this recorded revision, not current document state or an executable call. Invocation summary omits the payload; read original arguments and receipt for exact content or action details. Inspect the current document before editing. Do not repeat this historical write just to recover its content.'
  });
}
