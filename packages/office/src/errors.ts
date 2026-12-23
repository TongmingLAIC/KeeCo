/** P14-5b Office error surface. Codes are the legacy tool wire contract
 *  (mcpserver/server.go errorCode): infrastructure/domain errors from the
 *  Document store and the compute kernel are mapped explicitly here — they
 *  never leak raw infrastructure codes to tool callers. */

export type OfficeErrorCode =
  | 'invalid_request' // ErrInvalid; kernel operationInvalid/commandInvalid/textPreconditionFailed
  | 'not_found' // ErrNotFound
  | 'version_conflict' // ErrConflict
  | 'document_write_locked'
  | 'identity_conflict' // Existing saved documents must not be silently merged.
  | 'idempotency_conflict' // ErrIdempotency
  | 'review_scope_denied' // ErrReviewScope
  | 'unsupported_feature' // kernel unsupportedFeature/operationUnsupported
  | 'document_invalid' // kernel packageInvalid/packageRejected/documentInvalid
  | 'target_missing' // kernel targetMissing
  | 'permission_denied' // installation/operation authorization refusal
  | 'document_state_limit' // local document history/receipt index exceeded its write bound
  | 'compute_unavailable' // worker/budget pipeline unavailable
  | 'unavailable'; // unmapped infrastructure failure

export class OfficeServiceError extends Error {
  constructor(
    readonly code: OfficeErrorCode,
    message: string,
    readonly details?: unknown
  ) {
    super(message);
    this.name = 'OfficeServiceError';
  }
}

/** Locally generated argument guidance, safe to return to tool callers.
 * Keep infrastructure and compute-worker messages on their existing boundary. */
export class OfficeArgumentError extends OfficeServiceError {
  constructor(
    message: string,
    readonly reason?:
      | 'publication_review_pending'
      | 'publication_review_timeout'
      | 'publication_review_rejected'
      | 'publication_review_stalled'
  ) {
    super('invalid_request', message);
    this.name = 'OfficeArgumentError';
  }
}

/** Resource-owner diagnostics contain measured sizes/capacity, never credentials. */
export class OfficeResourceError extends OfficeServiceError {
  constructor(message: string) {
    super('compute_unavailable', message);
    this.name = 'OfficeResourceError';
  }
}

/** A kernel failure reported by the compute worker with its original code. */
export class KernelComputeError extends Error {
  constructor(
    readonly kernelCode: string,
    message: string
  ) {
    super(message);
    this.name = 'KernelComputeError';
  }
}

export const invalidRequest = (message = 'office: invalid request'): OfficeServiceError =>
  new OfficeServiceError('invalid_request', message);
export const notFound = (message = 'office: document or proposal not found'): OfficeServiceError =>
  new OfficeServiceError('not_found', message);
export const OFFICE_WRITE_CONFLICT =
  'Office version conflict. This write was not saved. Inspect the same documentId without targetVersion. Preserve concurrent edits and use the returned version and digest as baseVersion and baseDigest to transact only the missing changes. Do not recreate the document or replay the stale write.';
export const conflict = (message = 'office: conflicting document changes'): OfficeServiceError =>
  new OfficeServiceError('version_conflict', message);
export const idempotencyConflict = (): OfficeServiceError =>
  new OfficeServiceError(
    'idempotency_conflict',
    'office: idempotency key reused with different input'
  );
export const reviewScope = (
  message = 'office: operation is outside the human review scope'
): OfficeServiceError => new OfficeServiceError('review_scope_denied', message);
export const operationUnsupported = (operation: string, format: string): OfficeServiceError =>
  new OfficeServiceError(
    'unsupported_feature',
    `operation "${operation}" is not supported for format "${format}" yet (pending P14-5c)`,
    { operation, format }
  );

/** Legacy mcpserver errorCode table for kernel error codes. */
export function mapKernelCode(code: string, message: string): OfficeServiceError {
  switch (code) {
    case 'resourceBudget':
      return new OfficeResourceError(message);
    case 'operationInvalid':
    case 'commandInvalid':
    case 'textPreconditionFailed':
      return new OfficeServiceError('invalid_request', message);
    case 'unsupportedFeature':
    case 'operationUnsupported':
      return new OfficeServiceError('unsupported_feature', message);
    case 'packageInvalid':
    case 'packageRejected':
    case 'documentInvalid':
      return new OfficeServiceError('document_invalid', message);
    case 'targetMissing':
      return new OfficeServiceError('target_missing', message);
    case 'versionConflict':
    case 'proposalStale':
      return new OfficeServiceError('version_conflict', message);
    default:
      // Unmapped kernel codes pass through unchanged (legacy default branch).
      return new OfficeServiceError('compute_unavailable', message, { kernelCode: code });
  }
}

/** Maps Document authority errors onto the tool contract; unknown errors
 *  propagate untouched (they are infrastructure failures, never receipts).
 *  Duck-typed by name+code: src- and dist-loaded module instances must both
 *  map in mixed test runs. */
export function mapDomainError(error: unknown): never {
  if (error instanceof OfficeServiceError) throw error;
  if (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'SqliteOwnerError' &&
    (error as { code?: unknown }).code === 'sqlite_request_limit'
  )
    throw new OfficeServiceError(
      'document_state_limit',
      '文档历史与保存回执已达到本地写入容量上限。本次操作未提交，编辑草稿已保留。请更新 KeeCo 后重试。'
    );
  if (error instanceof Error && error.name === 'DocumentResourceError')
    throw new OfficeResourceError(error.message);
  if (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: string }).name === 'DocumentError' &&
    typeof (error as { code?: unknown }).code === 'string'
  ) {
    const code = (error as { code: string }).code;
    const message = (error as Error).message;
    switch (code) {
      case 'document_not_found':
        throw notFound();
      case 'document_idempotency_conflict':
        throw idempotencyConflict();
      case 'document_version_conflict':
        throw conflict();
      case 'document_identity_conflict':
        throw new OfficeServiceError('identity_conflict', message);
      case 'document_invalid':
        throw new OfficeServiceError('unavailable', message);
    }
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: string }).name === 'KernelComputeError' &&
    typeof (error as { kernelCode?: unknown }).kernelCode === 'string'
  )
    throw mapKernelCode((error as { kernelCode: string }).kernelCode, (error as Error).message);
  if (
    typeof error === 'object' &&
    error !== null &&
    ((error as { name?: string }).name === 'GenerationError' ||
      (error as { name?: string }).name === 'OfficeError') &&
    typeof (error as { code?: unknown }).code === 'string'
  )
    throw mapKernelCode((error as { code: string }).code, (error as Error).message);
  throw error;
}
