import { createHmac, timingSafeEqual } from 'node:crypto';
import type { DocumentStore } from './store.js';
import {
  DocumentError,
  MAX_CONTROL_BYTES,
  MAX_HOST_TOKEN_TTL_MS,
  documentDigest,
  invocationArgumentsDigest,
  isZeroInvocationScope,
  validActor,
  validDocumentDigest,
  validGrant,
  validHostClaims,
  validId,
  validInvocationScope,
  zeroGrant,
  zeroInvocationScope,
  type DocumentActor,
  type DocumentGrant,
  type HostClaims,
  type InvocationScope,
  type PdfRegion
} from './types.js';

/**
 * Host token signer (P14 batch 2), ported from the legacy Go
 * `document/integration/hosttoken` (signer.go / document.go / grants.go).
 * Signs the short-lived bearer capability an out-of-process plugin uses to
 * call the platform Host APIs during exactly one tool invocation.
 *
 * Documented platform deviations (same family as batch 1):
 * - the payload JSON uses JS string escaping (Go's json.Marshal additionally
 *   HTML-escapes <, >, &); tokens are signed and resolved by this platform
 *   alone, so the context string `tlaic.host-callback.v1` is kept but exact
 *   payload bytes may differ from the legacy signer for non-ASCII content;
 * - JSON number spellings normalize under JSON.parse (`1e2` → 100) where Go's
 *   integer decoding rejected non-integer literals — accepted values are
 *   identical, the rejected spellings differ.
 */

const SIGNATURE_CONTEXT = 'tlaic.host-callback.v1\x00';
const MAX_GRANTS = 16;

/** Legacy domain.HostInvocation: protocol-neutral capability request. */
export interface HostInvocationRequest {
  readonly actor: DocumentActor;
  readonly installationId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly operation: string;
  readonly effect: string;
  readonly idempotencyKey: string;
  /** Raw JSON object string, exactly as admitted for the durable call. */
  readonly arguments: string;
  /** Raw JSON values, one per human review grant. */
  readonly grants: readonly string[];
}

function invalid(message: string): DocumentError {
  return new DocumentError('document_invalid', message);
}

const PAYLOAD_KEYS = new Set([
  'actor',
  'installationId',
  'turnId',
  'callId',
  'grants',
  'invocation',
  'iat',
  'exp',
  'idempotencyKey',
  'argumentsDigest'
]);
const ACTOR_KEYS = new Set(['tenantId', 'actorId']);
const GRANT_KEYS = new Set([
  'documentId',
  'version',
  'digest',
  'format',
  'slideId',
  'elementId',
  'blockId',
  'sheetId',
  'cell',
  'range',
  'startCharacter',
  'endCharacter',
  'page',
  'region',
  'annotationId'
]);
const REGION_KEYS = new Set(['coordinateSpace', 'xMinPt', 'yMinPt', 'xMaxPt', 'yMaxPt']);
const INVOCATION_KEYS = new Set([
  'operation',
  'effect',
  'documentId',
  'baseVersion',
  'baseDigest',
  'readVersion',
  'readDigest',
  'proposalId',
  'attachmentIds',
  'publishAttachmentId',
  'allowDocumentCreation'
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function strictKeys(value: Record<string, unknown>, allowed: Set<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

/** Go json.Unmarshal into string: null keeps the zero value, else string only. */
function wireString(parent: Record<string, unknown>, key: string): string | null {
  const value = parent[key];
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') return null;
  return value;
}

/** Go json.Unmarshal into int64: null keeps zero, else an integer number. */
function wireInt(parent: Record<string, unknown>, key: string): number | null {
  const value = parent[key];
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null;
  return value;
}

function wireRegion(value: unknown): PdfRegion | null {
  if (value === undefined || value === null) {
    return { coordinateSpace: '', xMinPt: 0, yMinPt: 0, xMaxPt: 0, yMaxPt: 0 };
  }
  if (!isPlainObject(value) || !strictKeys(value, REGION_KEYS)) return null;
  const coordinateSpace = wireString(value, 'coordinateSpace');
  if (coordinateSpace === null) return null;
  const numbers: number[] = [];
  for (const key of ['xMinPt', 'yMinPt', 'xMaxPt', 'yMaxPt'] as const) {
    const field = value[key];
    if (field === undefined || field === null) {
      numbers.push(0);
    } else if (typeof field === 'number' && Number.isFinite(field)) {
      numbers.push(field);
    } else {
      return null;
    }
  }
  return {
    coordinateSpace,
    xMinPt: numbers[0]!,
    yMinPt: numbers[1]!,
    xMaxPt: numbers[2]!,
    yMaxPt: numbers[3]!
  };
}

/** Strict wire → domain grant; null on any shape violation (legacy fail-closed). */
export function grantFromWire(value: unknown): DocumentGrant | null {
  if (value === null) return zeroGrant(); // Go: null into struct = zero value
  if (!isPlainObject(value) || !strictKeys(value, GRANT_KEYS)) return null;
  const strings: string[] = [];
  for (const key of [
    'documentId',
    'digest',
    'format',
    'slideId',
    'elementId',
    'blockId',
    'sheetId',
    'cell',
    'range',
    'annotationId'
  ] as const) {
    const field = wireString(value, key);
    if (field === null) return null;
    strings.push(field);
  }
  const ints: number[] = [];
  for (const key of ['version', 'startCharacter', 'endCharacter', 'page'] as const) {
    const field = wireInt(value, key);
    if (field === null) return null;
    ints.push(field);
  }
  const region = wireRegion(value['region']);
  if (region === null) return null;
  return {
    documentId: strings[0]!,
    version: ints[0]!,
    digest: strings[1]!,
    format: strings[2]!,
    slideId: strings[3]!,
    elementId: strings[4]!,
    blockId: strings[5]!,
    sheetId: strings[6]!,
    cell: strings[7]!,
    range: strings[8]!,
    startCharacter: ints[1]!,
    endCharacter: ints[2]!,
    page: ints[3]!,
    region,
    annotationId: strings[9]!
  };
}

function grantToWire(grant: DocumentGrant): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    documentId: grant.documentId,
    version: grant.version,
    digest: grant.digest,
    format: grant.format
  };
  if (grant.slideId !== '') wire['slideId'] = grant.slideId;
  if (grant.elementId !== '') wire['elementId'] = grant.elementId;
  if (grant.blockId !== '') wire['blockId'] = grant.blockId;
  if (grant.sheetId !== '') wire['sheetId'] = grant.sheetId;
  if (grant.cell !== '') wire['cell'] = grant.cell;
  if (grant.range !== '') wire['range'] = grant.range;
  if (grant.startCharacter !== 0) wire['startCharacter'] = grant.startCharacter;
  if (grant.endCharacter !== 0) wire['endCharacter'] = grant.endCharacter;
  if (grant.page !== 0) wire['page'] = grant.page;
  if (
    grant.region.coordinateSpace !== '' ||
    grant.region.xMinPt !== 0 ||
    grant.region.yMinPt !== 0 ||
    grant.region.xMaxPt !== 0 ||
    grant.region.yMaxPt !== 0
  ) {
    wire['region'] = {
      coordinateSpace: grant.region.coordinateSpace,
      xMinPt: grant.region.xMinPt,
      yMinPt: grant.region.yMinPt,
      xMaxPt: grant.region.xMaxPt,
      yMaxPt: grant.region.yMaxPt
    };
  }
  if (grant.annotationId !== '') wire['annotationId'] = grant.annotationId;
  return wire;
}

function invocationFromWire(value: unknown): InvocationScope | null {
  if (value === undefined || value === null) return zeroInvocationScope();
  if (!isPlainObject(value) || !strictKeys(value, INVOCATION_KEYS)) return null;
  const strings: string[] = [];
  for (const key of [
    'operation',
    'effect',
    'documentId',
    'baseDigest',
    'readDigest',
    'proposalId',
    'publishAttachmentId'
  ] as const) {
    const field = wireString(value, key);
    if (field === null) return null;
    strings.push(field);
  }
  const ints: number[] = [];
  for (const key of ['baseVersion', 'readVersion'] as const) {
    const field = wireInt(value, key);
    if (field === null) return null;
    ints.push(field);
  }
  const attachmentIds: string[] = [];
  const rawIds = value['attachmentIds'];
  if (rawIds !== undefined && rawIds !== null) {
    if (!Array.isArray(rawIds)) return null;
    for (const element of rawIds) {
      if (element === null) {
        attachmentIds.push(''); // Go: null into string = zero value
      } else if (typeof element === 'string') {
        attachmentIds.push(element);
      } else {
        return null;
      }
    }
  }
  const flag = value['allowDocumentCreation'];
  if (flag !== undefined && flag !== null && typeof flag !== 'boolean') return null;
  return {
    operation: strings[0]!,
    effect: strings[1]!,
    documentId: strings[2]!,
    baseVersion: ints[0]!,
    baseDigest: strings[3]!,
    readVersion: ints[1]!,
    readDigest: strings[4]!,
    proposalId: strings[5]!,
    attachmentIds,
    publishAttachmentId: strings[6]!,
    allowDocumentCreation: flag === true
  };
}

function invocationToWire(scope: InvocationScope): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    operation: scope.operation,
    effect: scope.effect
  };
  if (scope.documentId !== '') wire['documentId'] = scope.documentId;
  if (scope.baseVersion !== 0) wire['baseVersion'] = scope.baseVersion;
  if (scope.baseDigest !== '') wire['baseDigest'] = scope.baseDigest;
  if (scope.readVersion !== 0) wire['readVersion'] = scope.readVersion;
  if (scope.readDigest !== '') wire['readDigest'] = scope.readDigest;
  if (scope.proposalId !== '') wire['proposalId'] = scope.proposalId;
  if (scope.attachmentIds.length > 0) wire['attachmentIds'] = [...scope.attachmentIds];
  if (scope.publishAttachmentId !== '') wire['publishAttachmentId'] = scope.publishAttachmentId;
  if (scope.allowDocumentCreation) wire['allowDocumentCreation'] = true;
  return wire;
}

/**
 * Legacy DecodeGrants: protocol-neutral JSON values → module-owned grants.
 * Unknown fields, trailing values, invalid grants and duplicates fail closed.
 */
export function decodeGrants(values: readonly string[]): DocumentGrant[] {
  if (values.length > MAX_GRANTS) throw invalid('host token: invalid or expired token');
  const grants: DocumentGrant[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw invalid('host token: invalid or expired token');
    }
    const grant = grantFromWire(value);
    if (grant === null || !validGrant(grant)) {
      throw invalid('host token: invalid or expired token');
    }
    const key = JSON.stringify(grant);
    if (seen.has(key)) throw invalid('host token: invalid or expired token');
    seen.add(key);
    grants.push(grant);
  }
  return grants;
}

export { officeDocumentId, resolveOfficeDocumentId } from './office-identity.js';
import { officeDocumentId, resolveOfficeDocumentId } from './office-identity.js';

/** Legacy Host publication key, never the artifact authority's entity ID. */
function exportPublicationKey(documentId: string, baseDigest: string): string {
  return `office-export-${documentDigest(Buffer.from(`${documentId}\x00${baseDigest}`, 'utf8')).slice(0, 40)}`;
}

/** Byte-wise lexicographic order, matching Go's slices.Sort on strings. */
function byteCompare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

type MutableScope = {
  -readonly [K in keyof InvocationScope]: InvocationScope[K];
};

/** Legacy invocationScope: derive the sealed scope from the admitted call. */
export function invocationScope(request: HostInvocationRequest): InvocationScope {
  if (
    !validActor(request.actor) ||
    !validId(request.installationId) ||
    !validId(request.turnId) ||
    !validId(request.callId) ||
    !validId(request.operation) ||
    !validId(request.idempotencyKey) ||
    request.arguments.length === 0 ||
    Buffer.byteLength(request.arguments, 'utf8') > MAX_CONTROL_BYTES
  ) {
    throw invalid('host token: invalid or expired token');
  }
  let fields: unknown;
  try {
    fields = JSON.parse(request.arguments);
  } catch {
    throw invalid('host token: invalid or expired token');
  }
  if (!isPlainObject(fields)) throw invalid('host token: invalid or expired token');

  const scope: MutableScope = {
    ...zeroInvocationScope(),
    operation: request.operation,
    effect: request.effect,
    attachmentIds: []
  };
  const documentId = fields['documentId'];
  if (documentId !== undefined && documentId !== null) {
    if (typeof documentId !== 'string') throw invalid('host token: invalid or expired token');
    scope.documentId = documentId;
  }
  const baseVersion = fields['baseVersion'];
  if (baseVersion !== undefined && baseVersion !== null) {
    if (typeof baseVersion !== 'number' || !Number.isSafeInteger(baseVersion))
      throw invalid('host token: invalid or expired token');
    scope.baseVersion = baseVersion;
  }
  const baseDigest = fields['baseDigest'];
  if (baseDigest !== undefined && baseDigest !== null) {
    if (typeof baseDigest !== 'string') throw invalid('host token: invalid or expired token');
    scope.baseDigest = baseDigest;
  }
  const attachmentIds: string[] = [];
  let sourceAttachmentId = '';
  if (fields['attachmentId'] !== undefined) {
    const raw = fields['attachmentId'];
    if (typeof raw !== 'string' || !validId(raw))
      throw invalid('host token: invalid or expired token');
    sourceAttachmentId = raw;
    attachmentIds.push(raw);
  }
  if (fields['commands'] !== undefined && fields['commands'] !== null) {
    const commands = fields['commands'];
    if (!Array.isArray(commands)) throw invalid('host token: invalid or expired token');
    for (const command of commands) {
      if (command === null) continue; // Go: null into map = nil map
      if (!isPlainObject(command)) throw invalid('host token: invalid or expired token');
      if (!('assetId' in command)) continue;
      const assetId = command['assetId'];
      if (typeof assetId !== 'string' || !validId(assetId))
        throw invalid('host token: invalid or expired token');
      attachmentIds.push(assetId);
    }
  }
  attachmentIds.sort(byteCompare);
  scope.attachmentIds = attachmentIds.filter(
    (id, index) => index === 0 || id !== attachmentIds[index - 1]
  );
  if (scope.documentId === '' && sourceAttachmentId !== '') {
    scope.documentId = officeDocumentId(request.actor, `attachment:${sourceAttachmentId}`);
    scope.allowDocumentCreation = request.operation === 'open' && request.effect === 'write';
  }
  if (scope.documentId === '' && request.operation === 'create' && request.effect === 'write') {
    scope.documentId = officeDocumentId(request.actor, request.idempotencyKey);
    scope.allowDocumentCreation = true;
  }
  if (
    request.operation === 'export' &&
    scope.documentId !== '' &&
    validDocumentDigest(scope.baseDigest)
  ) {
    scope.publishAttachmentId = exportPublicationKey(scope.documentId, scope.baseDigest);
  }
  if (!validInvocationScope(scope)) throw invalid('host token: invalid or expired token');
  return scope;
}

export class HostTokenSigner {
  private readonly key: Buffer;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly store: DocumentStore | null;
  private readonly resolveAttachmentIdentity:
    | ((actor: DocumentActor, id: string) => Promise<{ importKey: string; artifactId: string }>)
    | undefined;

  constructor(
    key: Buffer | string,
    ttlMs: number,
    options: {
      store?: DocumentStore;
      now?: () => number;
      resolveAttachmentIdentity?: (
        actor: DocumentActor,
        id: string
      ) => Promise<{ importKey: string; artifactId: string }>;
    } = {}
  ) {
    const keyBytes = typeof key === 'string' ? Buffer.from(key, 'utf8') : key;
    if (keyBytes.length < 16 || ttlMs <= 0 || ttlMs > MAX_HOST_TOKEN_TTL_MS) {
      throw invalid('host token: key must be ≥16 bytes and 0 < ttl ≤ 120s');
    }
    this.key = keyBytes;
    this.ttlMs = ttlMs;
    this.now = options.now ?? (() => Date.now());
    this.store = options.store ?? null;
    this.resolveAttachmentIdentity = options.resolveAttachmentIdentity;
  }

  private signature(encoded: string): string {
    return createHmac('sha256', this.key)
      .update(`${SIGNATURE_CONTEXT}${encoded}`, 'utf8')
      .digest('base64url');
  }

  issue(claims: HostClaims): string {
    if (!validHostClaims(claims)) throw invalid('host token: invalid or expired token');
    const nowMs = this.now();
    const iat = Math.floor(nowMs / 1000);
    const exp = Math.floor((nowMs + this.ttlMs) / 1000);
    const payload: Record<string, unknown> = {
      actor: { tenantId: claims.actor.tenantId, actorId: claims.actor.userId },
      installationId: claims.installationId,
      turnId: claims.turnId,
      callId: claims.callId
    };
    if (claims.grants.length > 0) payload['grants'] = claims.grants.map(grantToWire);
    if (!isZeroInvocationScope(claims.invocation)) {
      payload['invocation'] = invocationToWire(claims.invocation);
    }
    payload['iat'] = iat;
    payload['exp'] = exp;
    if (claims.idempotencyKey !== '') payload['idempotencyKey'] = claims.idempotencyKey;
    if (claims.argumentsDigest !== '') payload['argumentsDigest'] = claims.argumentsDigest;
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    return `${encoded}.${this.signature(encoded)}`;
  }

  /**
   * Legacy IssueInvocation: protocol-neutral Host authority → sealed document
   * capability. With a store, review baselines are verified and the target
   * document pinned before signing.
   */
  async issueInvocation(request: HostInvocationRequest): Promise<string> {
    const grants = decodeGrants(request.grants);
    let scope = invocationScope(request);
    const digest = invocationArgumentsDigest(request.arguments);
    if (scope.allowDocumentCreation) {
      if (!this.store)
        throw invalid('host token: document creation requires the document authority');
      const fields = JSON.parse(request.arguments) as { attachmentId?: string };
      let identity =
        request.operation === 'open' ? `attachment:${fields.attachmentId}` : request.idempotencyKey;
      const aliases: string[] = [];
      if (request.operation === 'open') {
        if (!this.resolveAttachmentIdentity || !fields.attachmentId)
          throw invalid('host token: imports require the attachment authority');
        const resolved = await this.resolveAttachmentIdentity(request.actor, fields.attachmentId);
        aliases.push(identity, `attachment:${resolved.artifactId}`);
        identity = `attachment:${resolved.importKey}`;
      }
      scope = {
        ...scope,
        documentId: await resolveOfficeDocumentId(
          this.store,
          request.actor,
          request.operation === 'open' ? 'open' : 'create',
          identity,
          aliases
        )
      };
    }
    if (this.store !== null && scope.documentId !== '' && !scope.allowDocumentCreation) {
      await this.validateReviewBaselines(request, grants);
      scope = await this.pinDocument(request, scope);
    }
    return this.issue({
      actor: request.actor,
      installationId: request.installationId,
      turnId: request.turnId,
      callId: request.callId,
      grants,
      invocation: scope,
      idempotencyKey: request.idempotencyKey,
      argumentsDigest: digest
    });
  }

  resolveHostToken(token: string): HostClaims {
    const parts = token.split('.');
    if (parts.length !== 2) throw invalid('host token: invalid or expired token');
    const supplied = Buffer.from(parts[1]!, 'utf8');
    const expected = Buffer.from(this.signature(parts[0]!), 'utf8');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw invalid('host token: invalid or expired token');
    }
    if (!/^[A-Za-z0-9_-]+$/.test(parts[0]!) || parts[0]!.length % 4 === 1) {
      throw invalid('host token: invalid or expired token');
    }
    let value: unknown;
    try {
      value = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
    } catch {
      throw invalid('host token: invalid or expired token');
    }
    if (!isPlainObject(value) || !strictKeys(value, PAYLOAD_KEYS)) {
      throw invalid('host token: invalid or expired token');
    }
    const actorValue = value['actor'];
    if (actorValue !== undefined && actorValue !== null && !isPlainObject(actorValue)) {
      throw invalid('host token: invalid or expired token');
    }
    const actorObject = isPlainObject(actorValue) ? actorValue : {};
    if (!strictKeys(actorObject, ACTOR_KEYS)) throw invalid('host token: invalid or expired token');
    const tenantId = wireString(actorObject, 'tenantId');
    const actorId = wireString(actorObject, 'actorId');
    if (tenantId === null || actorId === null)
      throw invalid('host token: invalid or expired token');
    const installationId = wireString(value, 'installationId');
    const turnId = wireString(value, 'turnId');
    const callId = wireString(value, 'callId');
    const idempotencyKey = wireString(value, 'idempotencyKey');
    const argumentsDigest = wireString(value, 'argumentsDigest');
    if (
      installationId === null ||
      turnId === null ||
      callId === null ||
      idempotencyKey === null ||
      argumentsDigest === null
    ) {
      throw invalid('host token: invalid or expired token');
    }
    const iat = wireInt(value, 'iat');
    const exp = wireInt(value, 'exp');
    if (iat === null || exp === null) throw invalid('host token: invalid or expired token');
    const grantsValue = value['grants'];
    const grants: DocumentGrant[] = [];
    if (grantsValue !== undefined && grantsValue !== null) {
      if (!Array.isArray(grantsValue)) throw invalid('host token: invalid or expired token');
      for (const element of grantsValue) {
        const grant = grantFromWire(element);
        if (grant === null) throw invalid('host token: invalid or expired token');
        grants.push(grant);
      }
    }
    const invocation = invocationFromWire(value['invocation']);
    if (invocation === null) throw invalid('host token: invalid or expired token');
    const claims: HostClaims = {
      actor: { tenantId, userId: actorId },
      installationId,
      turnId,
      callId,
      grants,
      invocation,
      idempotencyKey,
      argumentsDigest
    };
    if (!validHostClaims(claims)) throw invalid('host token: invalid or expired token');
    const nowSec = Math.floor(this.now() / 1000);
    if (iat > nowSec || exp <= nowSec || exp - iat > MAX_HOST_TOKEN_TTL_MS / 1000) {
      throw invalid('host token: invalid or expired token');
    }
    return claims;
  }

  /** Legacy validateReviewBaselines: each grant's baseline must survive intact. */
  private async validateReviewBaselines(
    request: HostInvocationRequest,
    grants: readonly DocumentGrant[]
  ): Promise<void> {
    for (const grant of grants) {
      const baseline = await this.store!.readDocument(
        request.actor,
        grant.documentId,
        grant.version
      );
      if (
        baseline.id !== grant.documentId ||
        baseline.version !== grant.version ||
        baseline.digest !== grant.digest
      ) {
        throw new DocumentError('document_not_found', 'document: not found');
      }
    }
  }

  /** Legacy pinDocument: seal the owner revision baseline into the scope. */
  private async pinDocument(
    request: HostInvocationRequest,
    scope: InvocationScope
  ): Promise<InvocationScope> {
    const parsed: unknown = JSON.parse(request.arguments); // already validated by invocationScope
    const args = parsed as Record<string, unknown>;
    let targetVersion: number | null = null;
    const rawTarget = args['targetVersion'];
    if (rawTarget !== undefined && rawTarget !== null) {
      if (typeof rawTarget !== 'number' || !Number.isSafeInteger(rawTarget)) {
        throw invalid('host token: invalid or expired token');
      }
      targetVersion = rawTarget;
    }
    const rawProposal = args['proposalId'];
    if (rawProposal !== undefined && rawProposal !== null && typeof rawProposal !== 'string') {
      throw invalid('host token: invalid or expired token');
    }
    const proposalId = typeof rawProposal === 'string' ? rawProposal : '';

    const pinned: MutableScope = { ...scope, attachmentIds: [...scope.attachmentIds] };
    let version = pinned.baseVersion;
    if (
      targetVersion !== null &&
      (request.operation === 'inspect' || request.operation === 'export')
    ) {
      if (targetVersion < 1 || (version > 0 && version !== targetVersion)) {
        throw invalid('host token: invalid or expired token');
      }
      version = targetVersion;
    }
    const document = await this.store!.readDocument(request.actor, pinned.documentId, version);
    if (
      document.id !== pinned.documentId ||
      document.version < 1 ||
      !validDocumentDigest(document.digest) ||
      (version > 0 && document.version !== version)
    ) {
      throw invalid('host token: invalid or expired token');
    }
    if (pinned.baseDigest !== '' && pinned.baseDigest !== document.digest) {
      throw new DocumentError('document_version_conflict', 'document: version conflict');
    }
    pinned.baseVersion = document.version;
    pinned.baseDigest = document.digest;
    let readVersion = 0;
    if (request.operation === 'undo' || request.operation === 'redo') {
      if (document.version < 2) {
        throw new DocumentError('document_version_conflict', 'document: version conflict');
      }
      if (request.operation === 'redo' && targetVersion === undefined) {
        throw invalid('host token: invalid or expired token');
      }
      readVersion = targetVersion ?? document.version - 1;
      if (readVersion < 1 || readVersion >= document.version) {
        throw invalid('host token: invalid or expired token');
      }
    } else if (request.operation === 'confirm' || request.operation === 'reject') {
      if (!validId(proposalId)) throw invalid('host token: invalid or expired token');
      const proposal = await this.store!.readProposal(request.actor, pinned.documentId, proposalId);
      pinned.proposalId = proposalId;
      if (request.operation === 'confirm') readVersion = proposal.baseVersion;
    }
    if (readVersion > 0) {
      const prior = await this.store!.readDocument(request.actor, pinned.documentId, readVersion);
      if (
        prior.id !== pinned.documentId ||
        prior.version !== readVersion ||
        !validDocumentDigest(prior.digest)
      ) {
        throw invalid('host token: invalid or expired token');
      }
      pinned.readVersion = prior.version;
      pinned.readDigest = prior.digest;
    }
    if (request.operation === 'export') {
      pinned.publishAttachmentId = exportPublicationKey(pinned.documentId, pinned.baseDigest);
    }
    return pinned;
  }
}
