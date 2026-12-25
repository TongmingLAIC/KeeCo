// Portable digests/byte-lengths (phase 5d, 2026-10-23): @keeco/contracts'
// audited noble hash is byte-identical to node:crypto (parity pinned by the
// contracts suites), and utf8ByteLength replaces Buffer.byteLength — the
// document domain's type annotations still SAY Buffer (the desktop storage
// stance), but no Node VALUE remains in this module's graph, so the mobile
// trusted bundle can alias this file directly.
import { sha256BytesHex } from '@keeco/contracts/sha256';
import { utf8ByteLength } from '@keeco/contracts/utf8';

/**
 * Document authority domain, ported from the legacy Go
 * `document/domain` (types.go / pdf_region.go / invocation.go). Editing
 * plugins consume this authority through Host callbacks; they never own the
 * persisted actor, revision, proposal, receipt, or attachment identities.
 *
 * Documented platform deviations:
 * - digests are bare lowercase hex sha256 WITHOUT the `sha256:` prefix used by
 *   the agent platform — this is the legacy document wire/storage stance and
 *   the CHECK constraints keep it;
 * - `invocationArgumentsDigest` canonicalizes with sorted keys like Go's
 *   json.Marshal of a map, but JS numbers normalize spellings (1e2 → 100)
 *   where Go's UseNumber preserved literals — recorded, not hidden;
 * - Go strings are byte arrays; JS strings are UTF-16 — source-name validity
 *   additionally rejects unpaired surrogates to match utf8.ValidString.
 */

export const MAX_CONTROL_BYTES = 1 * 1024 * 1024;
export const MAX_HOST_TOKEN_TTL_MS = 2 * 60 * 1000;

export type DocumentErrorCode =
  | 'document_invalid'
  | 'document_not_found'
  | 'document_version_conflict'
  | 'document_identity_conflict'
  | 'document_idempotency_conflict';

export class DocumentError extends Error {
  constructor(
    readonly code: DocumentErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'DocumentError';
  }
}

export class InvocationError extends Error {
  constructor(
    readonly code: string,
    cause?: Error
  ) {
    super(
      cause
        ? `document: invocation ${code} failed: ${cause.message}`
        : `document: invocation ${code} failed`
    );
    this.name = 'InvocationError';
  }
}

/** Actor is derived from a verified Host token, never from a request body. */
export interface DocumentActor {
  readonly tenantId: string;
  readonly userId: string;
}

export function validId(value: string): boolean {
  return (
    value !== '' &&
    value.length <= 128 &&
    value.trim() === value &&
    !value.includes('\0') &&
    !value.includes('\r') &&
    !value.includes('\n')
  );
}

/** Legacy ValidDigest: 64 lowercase hex, no schema prefix. */
export function validDocumentDigest(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

/** Legacy Digest: bare hex sha256 of the content bytes. */
export function documentDigest(content: Uint8Array): string {
  return sha256BytesHex(content);
}

export type DocumentFormat = '' | 'pptx' | 'docx' | 'xlsx' | 'pdf' | 'markdown' | 'text' | 'code';

export function validDocumentFormat(format: string): format is DocumentFormat {
  return (
    format === '' ||
    format === 'pptx' ||
    format === 'docx' ||
    format === 'xlsx' ||
    format === 'pdf' ||
    format === 'markdown' ||
    format === 'text' ||
    format === 'code'
  );
}

/** Unpaired surrogates cannot encode as valid UTF-8 (legacy utf8.ValidString). */
function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Legacy ValidDocumentSourceName. */
export function validDocumentSourceName(name: string): boolean {
  if (name === '') return true; // Historical revisions stored no filename.
  if (
    [...name].length > 255 ||
    name === '.' ||
    name === '..' ||
    hasUnpairedSurrogate(name) ||
    name.trim() !== name
  )
    return false;
  for (const symbol of name) {
    const code = symbol.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f || '/\\:*?"<>|'.includes(symbol)) return false;
  }
  return true;
}

export interface DocumentRevision {
  readonly id: string;
  /** Internal immutable save sequence for CAS/history, not a user-published
   * document version, application contract version or authorization revision. */
  readonly version: number;
  readonly content: Uint8Array;
  readonly digest: string;
  /** Empty only for revisions written before explicit format identity. */
  readonly format: DocumentFormat;
  /** Portable original basename when one is known. */
  readonly sourceName: string;
}

export function validDocumentRevision(document: DocumentRevision): boolean {
  return (
    validId(document.id) &&
    document.version > 0 &&
    document.content.length > 0 &&
    document.digest === documentDigest(document.content) &&
    validDocumentFormat(document.format) &&
    validDocumentSourceName(document.sourceName) &&
    (document.format !== 'code' || sourceNameExtension(document.sourceName) !== '')
  );
}

function sourceNameExtension(name: string): string {
  const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  const base = name.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot) : '';
}

export type ProposalStatus = 'pending' | 'committed' | 'partially_committed' | 'rejected';

export interface DocumentProposal {
  readonly id: string;
  readonly baseVersion: number;
  readonly digest: string;
  readonly content: Uint8Array;
  readonly metadata: unknown;
  readonly status: ProposalStatus;
}

export function validProposalStatus(value: unknown): value is ProposalStatus {
  return (
    value === 'pending' ||
    value === 'committed' ||
    value === 'partially_committed' ||
    value === 'rejected'
  );
}

export function validProposal(proposal: DocumentProposal): boolean {
  return (
    validId(proposal.id) &&
    proposal.baseVersion > 0 &&
    validDocumentDigest(proposal.digest) &&
    proposal.content.length > 0 &&
    proposal.metadata !== undefined &&
    validProposalStatus(proposal.status)
  );
}

export interface DocumentReceipt {
  readonly key: string;
  readonly digest: string;
  readonly response: unknown;
}

export function validReceipt(receipt: DocumentReceipt): boolean {
  if (
    !validId(receipt.key) ||
    !validDocumentDigest(receipt.digest) ||
    receipt.response === undefined
  )
    return false;
  const serialized = JSON.stringify(receipt.response);
  return (
    typeof serialized === 'string' &&
    serialized.length > 0 &&
    utf8ByteLength(serialized) <= MAX_CONTROL_BYTES
  );
}

/**
 * Legacy CommitRequest: the single atomic mutation accepted by the Host
 * callback. ExpectedVersion is zero for a new document; Revision is optional
 * for proposal-only changes; Receipt is mandatory for every commit.
 */
export interface DocumentCommitRequest {
  readonly expectedVersion: number;
  readonly revision: DocumentRevision | null;
  readonly proposals: readonly DocumentProposal[];
  readonly receipt: DocumentReceipt;
}

export function validateCommitRequest(documentId: string, request: DocumentCommitRequest): void {
  if (
    !validId(documentId) ||
    request.expectedVersion < 0 ||
    !validReceipt(request.receipt) ||
    request.proposals.length > 100
  )
    throw new DocumentError('document_invalid', 'document: invalid request');
  if (request.revision !== null) {
    if (
      !validDocumentRevision(request.revision) ||
      request.revision.id !== documentId ||
      request.revision.version !== request.expectedVersion + 1
    )
      throw new DocumentError('document_invalid', 'document: invalid request');
  }
  const seen = new Set<string>();
  for (const proposal of request.proposals) {
    if (!validProposal(proposal) || seen.has(proposal.id))
      throw new DocumentError('document_invalid', 'document: invalid request');
    seen.add(proposal.id);
  }
}

export interface DocumentCommitResult {
  readonly receipt: DocumentReceipt;
  readonly replayed: boolean;
}

/**
 * Legacy domain.RevisionMetadata: the immutable, owner-scoped commit evidence
 * for consumers that do not render or transfer the document package.
 */
export interface DocumentRevisionMetadata {
  /** Original stored facts; optional for legacy adapters, never synthesized by consumers. */
  readonly contentLength?: number;
  readonly format?: DocumentFormat;
  readonly sourceName?: string;
  readonly actor: DocumentActor;
  readonly documentId: string;
  readonly version: number;
  readonly digest: string;
  readonly recordedAt: Date;
}

/** Legacy domain.Attachment: bytes on the attachment data plane. */
export interface DocumentAttachmentBytes<TBytes extends Uint8Array = Uint8Array> {
  readonly id: string;
  readonly originalFile?: true;
  /** Canonical immutable byte-store id; the public attachment id may be an alias. */
  readonly artifactId?: string;
  /** Trusted publication/import lookup key, distinct from both entity IDs. */
  readonly importKey?: string;
  readonly name: string;
  readonly mediaType: string;
  readonly content: TBytes;
}

export type DocumentAttachment = DocumentAttachmentBytes<Buffer>;

export interface AttachmentUnderstanding {
  attachmentId: string;
  name: string;
  format: string;
  contentDigest: string;
  parserVersion: string;
  text: string;
  /** Original format-specific blocks, pages, sheets, cells and coverage facts. */
  structure: Record<string, unknown>;
  coverage: 'complete' | 'partial' | 'no-extractable-text';
  target: Record<string, unknown> | null;
}

export interface AttachmentTextExtraction {
  sheets?: {
    key: string;
    name: string;
    cells: { cell: string; value: string; type: string; formula: string; calculation: string }[];
  }[];
  text: string;
  truncated: boolean;
  parserVersion: string;
  contentDigest: string;
  parseDigest: string;
}

export interface AttachmentReader {
  understandAttachment(
    actor: DocumentActor,
    id: string,
    target?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<AttachmentUnderstanding>;
  renderAttachmentPages(
    actor: DocumentActor,
    id: string,
    range?: { fromPage?: number; count?: number },
    signal?: AbortSignal
  ): Promise<{
    contentDigest: string;
    pages: readonly {
      name: string;
      attachmentId: string;
      mimeType: string;
      digest: string;
      byteSize: number;
    }[];
  }>;
}

export interface DocumentAttachmentsPort<TBytes extends Uint8Array = Uint8Array> {
  /** Owner-scoped optional lookup. Only an absent attachment returns null; authorization failures reject. */
  find?(actor: DocumentActor, id: string): Promise<DocumentAttachmentBytes<TBytes> | null>;
  read(actor: DocumentActor, id: string): Promise<DocumentAttachmentBytes<TBytes>>;
  publish(
    actor: DocumentActor,
    attachment: DocumentAttachmentBytes<TBytes>
  ): Promise<DocumentAttachmentBytes<TBytes>>;
}

/**
 * Legacy domain.Attachments port: owner-scoped attachment reads and
 * idempotent caller-named publishes for Host callbacks. The adapter over the
 * P13 artifact plane lives in the API composition root.
 */
export interface DocumentAttachments {
  find?(actor: DocumentActor, id: string): Promise<DocumentAttachment | null>;
  read(actor: DocumentActor, id: string): Promise<DocumentAttachment>;
  publish(actor: DocumentActor, attachment: DocumentAttachment): Promise<DocumentAttachment>;
}

/** Human-selected rectangle on a displayed crop page (review authority only). */
export interface PdfRegion {
  readonly coordinateSpace: string;
  readonly xMinPt: number;
  readonly yMinPt: number;
  readonly xMaxPt: number;
  readonly yMaxPt: number;
}

export function isZeroPdfRegion(region: PdfRegion): boolean {
  return (
    region.coordinateSpace === '' &&
    region.xMinPt === 0 &&
    region.yMinPt === 0 &&
    region.xMaxPt === 0 &&
    region.yMaxPt === 0
  );
}

export function validPdfRegion(region: PdfRegion): boolean {
  if (region.coordinateSpace !== 'displayedCropPageTopLeftPt') return false;
  for (const value of [region.xMinPt, region.yMinPt, region.xMaxPt, region.yMaxPt]) {
    if (!Number.isFinite(value) || value < 0 || value > 1_000_000) return false;
  }
  return region.xMaxPt > region.xMinPt && region.yMaxPt > region.yMinPt;
}

/** Legacy Grant: a Host-sealed human review boundary, strictly narrowed per format. */
export interface DocumentGrant {
  readonly documentId: string;
  readonly version: number;
  readonly digest: string;
  readonly format: string;
  readonly slideId: string;
  readonly elementId: string;
  readonly blockId: string;
  readonly sheetId: string;
  readonly cell: string;
  readonly range: string;
  readonly startCharacter: number;
  readonly endCharacter: number;
  readonly page: number;
  readonly region: PdfRegion;
  readonly annotationId: string;
}

export function zeroGrant(): DocumentGrant {
  return {
    documentId: '',
    version: 0,
    digest: '',
    format: '',
    slideId: '',
    elementId: '',
    blockId: '',
    sheetId: '',
    cell: '',
    range: '',
    startCharacter: 0,
    endCharacter: 0,
    page: 0,
    region: { coordinateSpace: '', xMinPt: 0, yMinPt: 0, xMaxPt: 0, yMaxPt: 0 },
    annotationId: ''
  };
}

/** Legacy validXLSXGrantRange (A1[:B2], column ≤16384, row ≤1048576). */
export function validXlsxGrantRange(value: string): boolean {
  const parts = value.split(':');
  if (parts.length === 1) parts.push(parts[0]!);
  if (parts.length !== 2) return false;
  const parse = (cell: string): { column: number; row: number; ok: boolean } => {
    let column = 0;
    let index = 0;
    while (index < cell.length && index < 3) {
      let letter = cell.charCodeAt(index);
      if (letter >= 0x61 && letter <= 0x7a) letter -= 0x20;
      if (letter < 0x41 || letter > 0x5a) break;
      column = column * 26 + (letter - 0x41 + 1);
      index += 1;
    }
    if (
      index === 0 ||
      index === cell.length ||
      cell.length - index > 7 ||
      cell.charCodeAt(index) < 0x31 ||
      cell.charCodeAt(index) > 0x39
    )
      return { column: 0, row: 0, ok: false };
    const digits = cell.slice(index);
    if (!/^[0-9]+$/.test(digits)) return { column: 0, row: 0, ok: false };
    const row = Number.parseInt(digits, 10);
    return { column, row, ok: column <= 16384 && row <= 1048576 };
  };
  const left = parse(parts[0]!);
  const right = parse(parts[1]!);
  return left.ok && right.ok && left.column <= right.column && left.row <= right.row;
}

/** Legacy Grant.Valid: per-format narrowing. */
export function validGrant(grant: DocumentGrant): boolean {
  if (!validId(grant.documentId) || grant.version < 1 || !validDocumentDigest(grant.digest))
    return false;
  for (const id of [
    grant.slideId,
    grant.elementId,
    grant.blockId,
    grant.sheetId,
    grant.cell,
    grant.annotationId
  ]) {
    if (id !== '' && !validId(id)) return false;
  }
  const regionZero = isZeroPdfRegion(grant.region);
  switch (grant.format) {
    case 'pptx':
      return (
        (grant.elementId === '' || grant.slideId !== '') &&
        grant.blockId === '' &&
        grant.sheetId === '' &&
        grant.cell === '' &&
        grant.range === '' &&
        ((grant.startCharacter === 0 && grant.endCharacter === 0) ||
          (grant.elementId !== '' &&
            Number.isSafeInteger(grant.startCharacter) &&
            Number.isSafeInteger(grant.endCharacter) &&
            grant.startCharacter >= 0 &&
            grant.endCharacter > grant.startCharacter)) &&
        grant.page === 0 &&
        regionZero &&
        grant.annotationId === ''
      );
    case 'docx':
      return (
        grant.slideId === '' &&
        grant.elementId === '' &&
        grant.sheetId === '' &&
        grant.cell === '' &&
        grant.range === '' &&
        ((grant.startCharacter === 0 && grant.endCharacter === 0) ||
          (grant.blockId !== '' &&
            Number.isSafeInteger(grant.startCharacter) &&
            Number.isSafeInteger(grant.endCharacter) &&
            grant.startCharacter >= 0 &&
            grant.endCharacter > grant.startCharacter)) &&
        grant.page === 0 &&
        regionZero &&
        grant.annotationId === ''
      );
    case 'xlsx':
      if (
        grant.range !== '' &&
        (grant.sheetId === '' || grant.cell !== '' || !validXlsxGrantRange(grant.range))
      )
        return false;
      return (
        (grant.cell === '' || grant.sheetId !== '') &&
        grant.slideId === '' &&
        grant.elementId === '' &&
        grant.blockId === '' &&
        grant.startCharacter === 0 &&
        grant.endCharacter === 0 &&
        grant.page === 0 &&
        regionZero &&
        grant.annotationId === ''
      );
    case 'pdf':
      return (
        grant.page >= 0 &&
        Number.isSafeInteger(grant.page) &&
        (grant.annotationId === '' || grant.page > 0) &&
        (regionZero ||
          (grant.page > 0 && grant.annotationId === '' && validPdfRegion(grant.region))) &&
        grant.slideId === '' &&
        grant.elementId === '' &&
        grant.blockId === '' &&
        grant.sheetId === '' &&
        grant.cell === '' &&
        grant.range === '' &&
        ((grant.startCharacter === 0 && grant.endCharacter === 0) ||
          (grant.page > 0 &&
            regionZero &&
            grant.annotationId === '' &&
            Number.isSafeInteger(grant.startCharacter) &&
            Number.isSafeInteger(grant.endCharacter) &&
            grant.startCharacter >= 0 &&
            grant.endCharacter > grant.startCharacter))
      );
    case 'markdown':
    case 'text':
    case 'code':
      return (
        grant.startCharacter >= 0 &&
        grant.endCharacter > grant.startCharacter &&
        grant.endCharacter <= 64_000_000 &&
        grant.slideId === '' &&
        grant.elementId === '' &&
        grant.blockId === '' &&
        grant.sheetId === '' &&
        grant.cell === '' &&
        grant.range === '' &&
        grant.page === 0 &&
        regionZero &&
        grant.annotationId === ''
      );
    default:
      return false;
  }
}

export type ToolEffect = 'read' | 'write' | 'delete' | 'execute' | 'external';

function validToolEffect(value: string): value is ToolEffect {
  return (
    value === 'read' ||
    value === 'write' ||
    value === 'delete' ||
    value === 'execute' ||
    value === 'external'
  );
}

/**
 * Legacy InvocationScope: Host-sealed, call-scoped document authority derived
 * from an already-admitted tool call. Distinct from a human review Grant.
 */
export interface InvocationScope {
  readonly operation: string;
  readonly effect: string;
  readonly documentId: string;
  readonly baseVersion: number;
  readonly baseDigest: string;
  readonly readVersion: number;
  readonly readDigest: string;
  readonly proposalId: string;
  readonly attachmentIds: readonly string[];
  readonly publishAttachmentId: string;
  readonly allowDocumentCreation: boolean;
}

export function zeroInvocationScope(): InvocationScope {
  return {
    operation: '',
    effect: '',
    documentId: '',
    baseVersion: 0,
    baseDigest: '',
    readVersion: 0,
    readDigest: '',
    proposalId: '',
    attachmentIds: [],
    publishAttachmentId: '',
    allowDocumentCreation: false
  };
}

export function isZeroInvocationScope(scope: InvocationScope): boolean {
  return (
    scope.operation === '' &&
    scope.effect === '' &&
    scope.documentId === '' &&
    scope.baseVersion === 0 &&
    scope.baseDigest === '' &&
    scope.attachmentIds.length === 0 &&
    scope.readVersion === 0 &&
    scope.readDigest === '' &&
    scope.proposalId === '' &&
    scope.publishAttachmentId === '' &&
    !scope.allowDocumentCreation
  );
}

export function validInvocationScope(scope: InvocationScope): boolean {
  if (
    !validId(scope.operation) ||
    !validToolEffect(scope.effect) ||
    scope.baseVersion < 0 ||
    scope.attachmentIds.length > 100
  )
    return false;
  if (scope.documentId !== '' && !validId(scope.documentId)) return false;
  if (
    (scope.baseVersion === 0) !== (scope.baseDigest === '') ||
    (scope.baseVersion > 0 && (!validDocumentDigest(scope.baseDigest) || scope.documentId === ''))
  )
    return false;
  if (
    scope.readVersion < 0 ||
    (scope.readVersion === 0) !== (scope.readDigest === '') ||
    (scope.readVersion > 0 &&
      (scope.baseVersion < scope.readVersion ||
        !validDocumentDigest(scope.readDigest) ||
        (scope.operation !== 'undo' &&
          scope.operation !== 'redo' &&
          scope.operation !== 'confirm')))
  )
    return false;
  if (
    scope.proposalId !== '' &&
    (!validId(scope.proposalId) ||
      scope.documentId === '' ||
      (scope.operation !== 'confirm' && scope.operation !== 'reject'))
  )
    return false;
  const seenAttachments = new Set<string>();
  for (const id of scope.attachmentIds) {
    if (!validId(id) || seenAttachments.has(id)) return false;
    seenAttachments.add(id);
  }
  if (
    scope.publishAttachmentId !== '' &&
    (!validId(scope.publishAttachmentId) || scope.documentId === '' || scope.effect !== 'write')
  )
    return false;
  return !scope.allowDocumentCreation || (scope.documentId !== '' && scope.effect === 'write');
}

export interface HostClaims {
  readonly actor: DocumentActor;
  readonly installationId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly grants: readonly DocumentGrant[];
  readonly invocation: InvocationScope;
  readonly idempotencyKey: string;
  readonly argumentsDigest: string;
}

/** Legacy HostClaims.Valid. */
export function validHostClaims(claims: HostClaims): boolean {
  if (
    (claims.idempotencyKey === '') !== (claims.argumentsDigest === '') ||
    (claims.idempotencyKey !== '' &&
      (!validId(claims.idempotencyKey) || !validDocumentDigest(claims.argumentsDigest)))
  )
    return false;
  if (
    !validActor(claims.actor) ||
    !validId(claims.installationId) ||
    !validId(claims.turnId) ||
    !validId(claims.callId) ||
    claims.grants.length > 16 ||
    (!isZeroInvocationScope(claims.invocation) && !validInvocationScope(claims.invocation))
  )
    return false;
  const seen = new Set<string>();
  for (const grant of claims.grants) {
    if (!validGrant(grant)) return false;
    const key = JSON.stringify(grant);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

export function validActor(actor: DocumentActor): boolean {
  return validId(actor.tenantId) && validId(actor.userId);
}

/**
 * Legacy InvocationArgumentsDigest: binds the semantic JSON object despite
 * transport whitespace, key ordering and HTML escaping. JS deviation: number
 * spellings normalize (1e2 → 100) where Go's UseNumber preserved literals.
 */
export function invocationArgumentsDigest(argumentsBody: string): string {
  if (argumentsBody.length === 0 || utf8ByteLength(argumentsBody) > MAX_CONTROL_BYTES)
    throw new DocumentError('document_invalid', 'document: invalid request');
  let value: unknown;
  try {
    value = JSON.parse(argumentsBody);
  } catch {
    throw new DocumentError('document_invalid', 'document: invalid request');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new DocumentError('document_invalid', 'document: invalid request');
  return documentDigest(new TextEncoder().encode(stableStringify(value)));
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}

/**
 * Legacy CodeArtifactID: derived exclusively from the verified invocation,
 * never an identity supplied in the publishing request.
 */
export function codeArtifactId(claims: HostClaims): string {
  if (
    !validHostClaims(claims) ||
    claims.idempotencyKey === '' ||
    claims.grants.length !== 0 ||
    claims.invocation.operation !== 'code_project_export' ||
    claims.invocation.effect !== 'write' ||
    claims.invocation.documentId !== ''
  )
    return '';
  const digest = documentDigest(
    new TextEncoder().encode(
      `${claims.actor.tenantId}\0${claims.actor.userId}\0${claims.installationId}\0${claims.idempotencyKey}\0${claims.argumentsDigest}`
    )
  );
  return `code-export-${digest.slice(0, 40)}`;
}
