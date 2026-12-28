/**
 * EC-05a single material transfer.
 *
 * One submission = one artifact: validated identity + digest, policy review,
 * idempotent requestKey (same key + same digest replays the first fact; a
 * different digest under the same key is a conflict and writes nothing),
 * verified upload, and a bounded retention declaration in the reference index.
 *
 * This is deliberately NOT the continuous sync stream (EC-05b) and NOT an
 * authority handoff (EC-05c): it moves one approved copy. A resource whose
 * policy says it stays at the source authority is refused here — moving bytes
 * never implicitly moves identity, enterprise grants or an activity authority.
 */

import type { ArtifactRecord } from './types.js';
import type { ArtifactReferenceIndex, ArtifactReferenceRecord } from './references.js';

export type MaterialPurpose = 'attachment' | 'reference' | 'result';
export type MaterialDisposition = 'migrate' | 'fixed-copy' | 'external-authority';
export type MaterialErrorCode =
  | 'material_invalid'
  | 'material_not_permitted'
  | 'material_conflict'
  | 'material_in_progress'
  | 'material_digest_mismatch'
  | 'material_too_large';

export class MaterialError extends Error {
  readonly code: MaterialErrorCode;
  readonly status: number;
  constructor(code: MaterialErrorCode, status: number, message: string) {
    super(message);
    this.name = 'MaterialError';
    this.code = code;
    this.status = status;
  }
}

export interface MaterialDescriptor {
  readonly tenantId: string;
  readonly createdBy: string;
  readonly name: string;
  readonly mediaType: string;
  /** sha256:<64 hex>; required — a submission without an expected digest is refused. */
  readonly digest: string;
  readonly purpose: MaterialPurpose;
  /** Explicit recipients; empty is refused (no implicit "everyone"). */
  readonly recipients: readonly string[];
  /** ISO expiry of the approved retention window. */
  readonly retentionUntil: string;
  /** Optional owning resource for audit; never an authority input by itself. */
  readonly resourceId?: string;
  readonly sessionId?: string;
}

/** Source policy. Absent reviewer means fail closed at every call site. */
export interface MaterialPolicyReview {
  readonly allowed: boolean;
  readonly disposition: MaterialDisposition;
  readonly reason?: string;
}

export interface MaterialPolicyPort {
  review(descriptor: MaterialDescriptor): Promise<MaterialPolicyReview>;
}

/** Structural slice of ArtifactService. */
export interface MaterialSink {
  put(input: {
    tenantId: string;
    name: string;
    mediaType: string;
    content: AsyncIterable<Uint8Array>;
    createdBy: string;
    idempotencyKey: string;
    expectedDigest: string;
  }): Promise<{ record: ArtifactRecord; replayed: boolean }>;
  retireMaterial?(tenantId: string, key: string): Promise<ArtifactRecord | null>;
  resumeMaterial?(input: Parameters<MaterialSink['put']>[0]): ReturnType<MaterialSink['put']>;
  findByIdempotencyKey(tenantId: string, key: string): Promise<ArtifactRecord | null>;
}

export interface MaterialReceipt {
  readonly requestKey: string;
  readonly tenantId: string;
  readonly artifactId: string;
  readonly name: string;
  readonly mediaType: string;
  readonly digest: string | null;
  readonly sizeBytes: number;
  readonly status: ArtifactRecord['status'];
  readonly purpose: MaterialPurpose;
  readonly disposition: MaterialDisposition;
  readonly recipients: readonly string[];
  readonly retainedUntil: string | null;
  readonly replayed: boolean;
  readonly createdAt: string;
}

export interface MaterialTransferOptions {
  now?: () => Date;
  /** Hard ceiling for the approved retention window (default 30 days). */
  maxRetentionMs?: number;
  maxRecipients?: number;
}

const MATERIAL_OWNER = 'material';
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const PURPOSES: ReadonlySet<string> = new Set(['attachment', 'reference', 'result']);
const DEFAULT_MAX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const receiptOf = (
  requestKey: string,
  record: ArtifactRecord,
  descriptor: MaterialDescriptor,
  disposition: MaterialDisposition,
  reference: ArtifactReferenceRecord | undefined,
  replayed: boolean
): MaterialReceipt => ({
  requestKey,
  tenantId: record.tenantId,
  artifactId: record.id,
  name: record.name,
  mediaType: record.mediaType,
  digest: record.digest,
  sizeBytes: record.sizeBytes,
  status: record.status,
  purpose: descriptor.purpose,
  disposition,
  recipients: [...descriptor.recipients],
  retainedUntil: reference?.expiresAt ? reference.expiresAt.toISOString() : null,
  replayed,
  createdAt: record.createdAt.toISOString()
});

export class MaterialTransfer {
  private readonly now: () => Date;
  private readonly maxRetentionMs: number;
  private readonly maxRecipients: number;

  constructor(
    private readonly sink: MaterialSink,
    private readonly references: Pick<
      ArtifactReferenceIndex,
      'retain' | 'release' | 'list' | 'sweepExpired'
    >,
    private readonly policy: MaterialPolicyPort,
    options: MaterialTransferOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.maxRetentionMs = options.maxRetentionMs ?? DEFAULT_MAX_RETENTION_MS;
    this.maxRecipients = options.maxRecipients ?? 64;
  }

  async submit(input: {
    requestKey: string;
    descriptor: MaterialDescriptor;
    content: AsyncIterable<Uint8Array>;
    /** Serialized durable owner recovery only. */
    resumeInterrupted?: boolean;
  }): Promise<MaterialReceipt> {
    const requestKey = input.requestKey.trim();
    this.assertDescriptor(requestKey, input.descriptor);
    const review = await this.policy.review(input.descriptor);
    if (!review.allowed)
      throw new MaterialError(
        'material_not_permitted',
        403,
        review.reason ?? '来源策略不允许传输此材料。'
      );
    if (review.disposition === 'external-authority')
      throw new MaterialError(
        'material_not_permitted',
        409,
        '此材料保留在来源授权下，只能传输引用。'
      );

    // Cheap conflict check before any bytes move.
    const existing = await this.sink.findByIdempotencyKey(input.descriptor.tenantId, requestKey);
    if (
      existing &&
      !(input.resumeInterrupted && existing.status !== 'available' && this.sink.resumeMaterial)
    ) {
      if (existing.digest === null)
        throw new MaterialError('material_in_progress', 409, '此 requestKey 的上传仍在进行中。');
      if (existing.digest !== input.descriptor.digest)
        throw new MaterialError('material_conflict', 409, 'requestKey 已用于其他内容。');
      const reference = await this.retain(
        requestKey,
        input.descriptor,
        existing,
        review.disposition
      );
      return receiptOf(requestKey, existing, input.descriptor, review.disposition, reference, true);
    }

    const write =
      input.resumeInterrupted && this.sink.resumeMaterial
        ? this.sink.resumeMaterial.bind(this.sink)
        : this.sink.put.bind(this.sink);
    const { record, replayed } = await write({
      tenantId: input.descriptor.tenantId,
      name: input.descriptor.name,
      mediaType: input.descriptor.mediaType,
      content: input.content,
      createdBy: input.descriptor.createdBy,
      idempotencyKey: requestKey,
      expectedDigest: input.descriptor.digest
    });
    // ArtifactService verifies a fresh upload; a concurrent replay can still
    // surface here with another payload and must not be accepted.
    if (record.digest !== input.descriptor.digest)
      throw new MaterialError('material_conflict', 409, 'requestKey 已用于其他内容。');
    const reference = await this.retain(requestKey, input.descriptor, record, review.disposition);
    return receiptOf(requestKey, record, input.descriptor, review.disposition, reference, replayed);
  }

  /** Only the durable owner, under its transfer lock, can retire an interrupted publication. */
  async retireIncomplete(tenantId: string, requestKey: string): Promise<MaterialReceipt | null> {
    if (!this.sink.retireMaterial)
      throw new MaterialError('material_in_progress', 409, '材料恢复暂不可用。');
    await this.sink.retireMaterial(tenantId, requestKey);
    return this.receipt(tenantId, requestKey);
  }

  /** Receipt query: same key resolves to the first accepted fact, never a new upload. */
  async receipt(tenantId: string, requestKey: string): Promise<MaterialReceipt | null> {
    const record = await this.sink.findByIdempotencyKey(tenantId, requestKey.trim());
    if (!record) return null;
    const reference = await this.referenceOf(tenantId, requestKey, record.id);
    const raw = reference?.metadata ?? {};
    const metadata = raw as Partial<{
      purpose: MaterialPurpose;
      disposition: MaterialDisposition;
      recipients: readonly string[];
      resourceId: string;
      sessionId: string;
    }>;
    const descriptor: MaterialDescriptor = {
      tenantId,
      createdBy: record.createdBy,
      name: record.name,
      mediaType: record.mediaType,
      digest: record.digest ?? '',
      purpose: metadata.purpose && PURPOSES.has(metadata.purpose) ? metadata.purpose : 'attachment',
      recipients: metadata.recipients ?? [],
      retentionUntil: reference?.expiresAt?.toISOString() ?? record.createdAt.toISOString(),
      ...(typeof metadata.resourceId === 'string' ? { resourceId: metadata.resourceId } : {}),
      ...(typeof metadata.sessionId === 'string' ? { sessionId: metadata.sessionId } : {})
    };
    const disposition: MaterialDisposition =
      metadata.disposition === 'migrate' || metadata.disposition === 'external-authority'
        ? metadata.disposition
        : 'fixed-copy';
    return receiptOf(requestKey.trim(), record, descriptor, disposition, reference, false);
  }

  /**
   * End a retention window early. Bytes are NOT deleted here: the artifact
   * row and every other domain's reference still decide. This only removes
   * this submission's pin, which is what lets GC reclaim it later.
   */
  async release(tenantId: string, requestKey: string): Promise<boolean> {
    return this.references.release(tenantId, `${MATERIAL_OWNER}:${requestKey.trim()}`);
  }

  /** Sweep retained declarations whose approved window ended. */
  async sweep(): Promise<number> {
    return this.references.sweepExpired(this.now());
  }

  // ---- internals ---------------------------------------------------------------

  private async retain(
    requestKey: string,
    descriptor: MaterialDescriptor,
    record: ArtifactRecord,
    disposition: MaterialDisposition
  ): Promise<ArtifactReferenceRecord | undefined> {
    const expiresAt = new Date(descriptor.retentionUntil);
    await this.references.retain({
      tenantId: descriptor.tenantId,
      referenceId: `${MATERIAL_OWNER}:${requestKey}`,
      owner: MATERIAL_OWNER,
      artifactId: record.id,
      digest: record.digest,
      blobKey: record.blobKey,
      expiresAt,
      metadata: {
        purpose: descriptor.purpose,
        disposition,
        recipients: [...descriptor.recipients],
        ...(descriptor.resourceId === undefined ? {} : { resourceId: descriptor.resourceId }),
        ...(descriptor.sessionId === undefined ? {} : { sessionId: descriptor.sessionId })
      }
    });
    return this.referenceOf(descriptor.tenantId, requestKey, record.id);
  }

  private async referenceOf(
    tenantId: string,
    requestKey: string,
    artifactId: string
  ): Promise<ArtifactReferenceRecord | undefined> {
    const records = await this.references.list(tenantId, artifactId);
    return records.find(
      (record) =>
        record.owner === MATERIAL_OWNER &&
        record.referenceId === `${MATERIAL_OWNER}:${requestKey.trim()}`
    );
  }

  private assertDescriptor(requestKey: string, descriptor: MaterialDescriptor): void {
    const bad = (message: string): never => {
      throw new MaterialError('material_invalid', 400, message);
    };
    if (requestKey === '' || requestKey.length > 256) bad('requestKey 长度必须为 1..256 个字符。');
    if (descriptor.tenantId.trim() === '' || descriptor.createdBy.trim() === '')
      bad('需要提供 tenantId 和 createdBy。');
    if (descriptor.name.trim() === '' || descriptor.name.length > 500)
      bad('name 长度必须为 1..500 个字符。');
    if (descriptor.mediaType.trim() === '' || descriptor.mediaType.length > 200)
      bad('mediaType 长度必须为 1..200 个字符。');
    if (!DIGEST.test(descriptor.digest)) bad('digest 必须是 sha256:<64 位小写十六进制>。');
    if (!PURPOSES.has(descriptor.purpose)) bad('purpose 必须是 attachment、reference 或 result。');
    if (descriptor.recipients.length === 0 || descriptor.recipients.length > this.maxRecipients)
      bad(`recipients 必须包含 1..${this.maxRecipients} 项。`);
    for (const recipient of descriptor.recipients) {
      if (recipient.trim() === '' || recipient.length > 320)
        bad('每个 recipient 长度必须为 1..320 个字符。');
    }
    const retention = Date.parse(descriptor.retentionUntil);
    if (Number.isNaN(retention)) bad('retentionUntil 必须是 ISO 时间戳。');
    const now = this.now().getTime();
    if (retention <= now) bad('retentionUntil 必须是未来时间。');
    if (retention > now + this.maxRetentionMs) bad('retentionUntil 超过了批准的保留期限上限。');
    if (descriptor.resourceId !== undefined && descriptor.resourceId.trim() === '')
      bad('存在 resourceId 时不能为空。');
    if (descriptor.sessionId !== undefined && descriptor.sessionId.trim() === '')
      bad('存在 sessionId 时不能为空。');
  }
}
