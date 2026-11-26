import { sha256Hex } from '@keeco/contracts/sha256';
import { isEntityId, newEntityId } from '@keeco/ids';
import { CatalogError } from './types.js';
import {
  MODEL_DESCRIPTOR_PRODUCER,
  type ModelSourceAuthor,
  type ModelSourceChange,
  type ModelSourceEvidence,
  type ModelSourceKind,
  type ModelSourceRow
} from './source-types.js';

export function sourceCanonical(value: unknown): string {
  const sort = (item: unknown): unknown =>
    Array.isArray(item)
      ? item.map(sort)
      : item && typeof item === 'object'
        ? Object.fromEntries(
            Object.entries(item)
              .filter(([, v]) => v !== undefined)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => [k, sort(v)])
          )
        : item;
  return JSON.stringify(sort(value));
}
export const modelSourceDigest = (value: unknown): string =>
  `sha256:${sha256Hex(sourceCanonical(value))}`;
export function sourceDrift(): never {
  throw new CatalogError(
    'model_revision_drift',
    409,
    'Model source evidence is unavailable or changed; explicit source migration is required.'
  );
}
/** Private domain metadata; never copy provider address or credential material. */
export function modelSourceSemantic(
  kind: ModelSourceKind,
  row: ModelSourceRow
): Record<string, unknown> {
  const { createdAt: _created, updatedAt: _updated, ...fields } = row;
  if (kind === 'provider') {
    const {
      credentialRef: _secret,
      alias: _alias, // Presentation belongs to the connection, outside the execution descriptor.
      baseUrl,
      ...safe
    } = fields as Omit<import('./types.js').ProviderRecord, 'createdAt' | 'updatedAt'>;
    return { ...safe, addressDigest: modelSourceDigest(['provider-address/v1', baseUrl]) };
  }
  const { protocolCapabilities, pricing, ...safe } = fields as typeof fields & {
    protocolCapabilities: unknown;
    pricing?: unknown;
  };
  return {
    ...safe,
    protocolCapabilitiesDigest: modelSourceDigest(protocolCapabilities ?? null),
    ...(kind === 'model' ? { pricingDigest: modelSourceDigest(pricing ?? null) } : {})
  };
}
export function evidenceDigest(evidence: Omit<ModelSourceEvidence, 'digest'>): string {
  return modelSourceDigest(['model-source-evidence/v1', evidence]);
}
export function validateModelSourceEvidence(evidence: ModelSourceEvidence): void {
  const { digest, ...body } = evidence;
  if (
    evidence.producer !== MODEL_DESCRIPTOR_PRODUCER ||
    evidence.schemaVersion !== 1 ||
    !isEntityId(evidence.id) ||
    !isEntityId(evidence.owner.id) ||
    !isEntityId(evidence.author.id) ||
    !isEntityId(evidence.creator.id) ||
    evidenceDigest(body) !== digest
  )
    sourceDrift();
}
export function planModelSourceEvidence(
  author: ModelSourceAuthor,
  change: ModelSourceChange,
  previous: ModelSourceEvidence | null
): ModelSourceEvidence | null {
  const row = change.after ?? change.before;
  if (
    !row ||
    row.tenantId !== author.scope.tenantId ||
    !isEntityId(author.author.id) ||
    !isEntityId(author.owner.id) ||
    !isEntityId(row.id)
  )
    sourceDrift();
  if (previous) {
    validateModelSourceEvidence(previous);
    if (
      !change.before ||
      previous.deleted ||
      previous.owner.kind !== author.owner.kind ||
      previous.owner.id !== author.owner.id ||
      sourceCanonical(previous.semantic) !==
        sourceCanonical(modelSourceSemantic(change.kind, change.before))
    )
      sourceDrift();
  } else if (change.before) return null; // Historical/imported writes never gain original proof.
  const semantic = modelSourceSemantic(change.kind, row);
  if (previous && change.after && sourceCanonical(previous.semantic) === sourceCanonical(semantic))
    return null;
  const evidence: Omit<ModelSourceEvidence, 'digest'> = {
    id: newEntityId(),
    schemaVersion: 1,
    producer: MODEL_DESCRIPTOR_PRODUCER,
    kind: change.kind,
    tenantId: row.tenantId,
    resourceId: row.id,
    modelCatalogId:
      change.kind === 'route' ? (row as import('./types.js').RouteRecord).modelCatalogId : null,
    owner: previous?.owner ?? author.owner,
    creator: previous?.creator ?? author.author,
    author: author.author,
    scope: author.scope,
    predecessorId: previous?.id ?? null,
    deleted: change.after === null,
    semantic
  };
  return { ...evidence, digest: evidenceDigest(evidence) };
}
