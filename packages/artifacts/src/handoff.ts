import { sha256BytesHex } from '@keeco/contracts/sha256';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { decodeBase64Text, encodeBase64Text } from '@keeco/contracts/base64';
import { z } from 'zod';
import type { SqliteStatement } from '@keeco/storage';
import { ArtifactError, type ArtifactRecord } from './types.js';

export type ArtifactHandoffActor = { tenantId: string; userId: string };
export interface ArtifactHandoffMetadata {
  /**
   * `involved` answers which of `ids` the check could refuse a read of; a read
   * of any other id is the check's no-op.
   */
  bindAccess(
    check: (actor: ArtifactHandoffActor, id: string, write: boolean) => Promise<void>,
    involved?: (actor: ArtifactHandoffActor, ids: readonly string[]) => Promise<ReadonlySet<string>>
  ): void;
  assertVacant(id: string): Promise<void>;
  stage(
    actor: ArtifactHandoffActor,
    id: string,
    transferId: string,
    digest: string,
    record: ArtifactRecord,
    publicationId: string
  ): Promise<void>;
  activation(
    actor: ArtifactHandoffActor,
    id: string,
    transferId: string,
    digest: string
  ): Promise<SqliteStatement[]>;
  discard(actor: ArtifactHandoffActor, transferId: string): Promise<void>;
}
const artifactHandoffV1 = z.strictObject({
  version: z.literal(1),
  id: z.uuidv7().regex(/^[a-f0-9-]+$/),
  name: z.string().trim().min(1).max(500),
  mediaType: z.string().trim().min(1).max(200),
  sizeBytes: z.number().int().nonnegative(),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  content: z.string()
});
export const artifactHandoffSchema = z.discriminatedUnion('version', [
  artifactHandoffV1,
  artifactHandoffV1.extend({
    version: z.literal(2),
    personalSource: z.literal('personal-file-v1').nullable()
  })
]);
/** Wire data cannot choose local blob paths, ownership, or publication state. */
export function artifactHandoffSnapshot(id: string, serialized: string) {
  if (utf8ByteLength(serialized) > 32 * 1024 * 1024)
    throw new ArtifactError('artifact_invalid', 'Artifact handoff snapshot exceeds material limit');
  const data = artifactHandoffSchema.parse(JSON.parse(serialized));
  const bytes = decodeBase64Text(data.content);
  if (
    data.id !== id ||
    encodeBase64Text(bytes) !== data.content ||
    bytes.length !== data.sizeBytes ||
    `sha256:${sha256BytesHex(bytes)}` !== data.digest
  )
    throw new ArtifactError('artifact_digest_mismatch', 'Artifact handoff content differs');
  return { data, bytes };
}
