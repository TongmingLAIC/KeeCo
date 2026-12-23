import type { DocumentContentStore, DocumentContentReference } from '@keeco/document';
import type { EngineValue, StorageEngine } from '@keeco/storage';
import type { ArtifactByteReader, ArtifactRecord } from '@keeco/artifacts';
import type { ResourceAuthority, ResourceDescription } from '@keeco/session';
import type { SessionActorRef } from '@keeco/session/portable';
import { FORMATS, isOfficeFormat } from '@keeco/office';

/**
 * US09 production ResourceAuthority for session delivery manifests. Bytes
 * and versions stay in their OWN authorities — this adapter only resolves
 * (tenantId, resourceId, versionRef) against them:
 *
 * - `document:{id}` + `v{N}` → the document version authority. The owner is
 *   checked by the source itself (the revision row IS the version authority).
 *   Sources report bare hex digests; the manifest world speaks `sha256:{hex}`.
 * - `artifact:{id}` (or a bare artifact id) + its digest or `v1` → the
 *   immutable artifacts byte store. Unknown versions and foreign owners
 *   never describe as readable content.
 *
 * Domain coupling is a structural port (`DocumentRevisionSource`): a host wires
 * `SqlDocumentRevisionSource` over its engine or any store that owns document
 * versions. Artifact bytes are reached through the same `ArtifactService`
 * shape in both.
 */

const DOCUMENT_PREFIX = 'document:';
const ARTIFACT_PREFIX = 'artifact:';
const VERSION_REF = /^v([1-9][0-9]{0,15})$/;
const MAX_RESOURCE_BYTES = 64 * 1024 * 1024;

export interface DocumentRevisionQuery {
  tenantId: string;
  documentId: string;
  version: number;
  /** The owning user the caller acts as; a revision of another owner never matches. */
  ownerUserId: string;
}

export interface DocumentRevisionFacts {
  /** Bare lowercase hex (no `sha256:` prefix). */
  digest: string;
  contentLength: number;
  sourceName?: string;
  format?: string;
}

/** Version authority port. Implementations MUST scope by `ownerUserId`. */
export interface DocumentRevisionSource {
  describe(query: DocumentRevisionQuery): Promise<DocumentRevisionFacts | null>;
  read(query: DocumentRevisionQuery): Promise<Uint8Array | null>;
}

/** Structural slice of ArtifactService the authority needs. */
export interface ArtifactByteAuthority {
  get(tenantId: string, id: string): Promise<ArtifactRecord | null>;
  currentRecord?(tenantId: string, id: string): Promise<ArtifactRecord>;
  openReader(
    tenantId: string,
    id: string
  ): Promise<{ readonly reader: ArtifactByteReader; readonly record?: ArtifactRecord }>;
}

const REVISION_SCOPE = 'tenant_id=? AND document_id=? AND version=? AND owner_user_id=?';

const revisionScope = (query: DocumentRevisionQuery): EngineValue[] => [
  query.tenantId,
  query.documentId,
  query.version,
  query.ownerUserId
];

/** `document_revisions` read directly; a revision of another owner never matches. */
export class SqlDocumentRevisionSource implements DocumentRevisionSource {
  constructor(
    private readonly engine: StorageEngine,
    private readonly contentStore?: DocumentContentStore
  ) {}

  async describe(query: DocumentRevisionQuery): Promise<DocumentRevisionFacts | null> {
    const revision = (
      await this.engine.query(
        `SELECT content_digest,content_bytes,CAST(content_ref AS TEXT) AS content_ref,length(content) AS inline_bytes,source_name,format
         FROM document_revisions WHERE ${REVISION_SCOPE} LIMIT 1`,
        revisionScope(query)
      )
    ).rows[0];
    if (!revision) return null;
    const sourceName = revision['source_name'];
    const format = revision['format'];
    return {
      digest: String(revision['content_digest']).replace(/^sha256:/, ''),
      contentLength: storedLength(revision),
      ...(sourceName ? { sourceName: String(sourceName) } : {}),
      ...(format ? { format: String(format) } : {})
    };
  }

  async read(query: DocumentRevisionQuery): Promise<Uint8Array | null> {
    const revision = (
      await this.engine.query(
        `SELECT content,CAST(content_ref AS TEXT) AS content_ref FROM document_revisions
         WHERE ${REVISION_SCOPE} LIMIT 1`,
        revisionScope(query)
      )
    ).rows[0];
    if (!revision) return null;
    const reference = contentReference(revision['content_ref']);
    if (reference) {
      if (!this.contentStore) throw new Error('document_content_storage_unavailable');
      return this.contentStore.get(
        { tenantId: query.tenantId, userId: query.ownerUserId },
        query.documentId,
        reference
      );
    }
    const content = revision['content'];
    if (!(content instanceof Uint8Array)) throw new Error('document_content_unavailable');
    return new Uint8Array(content);
  }
}

const contentReference = (value: EngineValue | undefined): DocumentContentReference | null =>
  value === null || value === undefined
    ? null
    : (JSON.parse(String(value)) as DocumentContentReference);

/** The stored byte length, whichever way the bytes are kept. */
function storedLength(row: Record<string, EngineValue>): number {
  if (row['content_bytes'] !== null && row['content_bytes'] !== undefined)
    return Number(row['content_bytes']);
  return contentReference(row['content_ref'])?.bytes ?? Number(row['inline_bytes']);
}

/**
 * Structural document store port (memory/sqlite/pg all satisfy it). Owner
 * scoping is the store's own `readDocument` authorization: `actor` is the
 * exact principal, never the tenant alone.
 */
export interface DocumentRevisionStore {
  readRevisionMetadata?: import('@keeco/document').DocumentStore['readRevisionMetadata'];
  readDocument(
    actor: { tenantId: string; userId: string },
    documentId: string,
    version: number
  ): Promise<{
    content: Uint8Array | Buffer;
    digest: string;
    format: string;
    sourceName?: string | null;
  } | null>;
}

/**
 * The file catalog owns a document's current display name. A rename rewrites
 * the catalog placement only: revision `sourceName` is frozen per version and
 * `DocumentState.commit` refuses to change it, so a revision name is history,
 * never the live title.
 */
export interface DocumentDisplayNameSource {
  displayName(
    actor: { tenantId: string; userId: string },
    documentId: string
  ): Promise<string | null>;
}

/** Any DocumentStore-like owner of versions, without the PG table shape. */
export class DocumentStoreRevisionSource implements DocumentRevisionSource {
  constructor(
    private readonly store: DocumentRevisionStore,
    private readonly requireMetadata = false,
    private readonly names?: DocumentDisplayNameSource
  ) {}

  /** The live catalog name; absent authority or a removed placement keeps the revision name. */
  private async liveName(
    query: DocumentRevisionQuery,
    revisionName: string | undefined
  ): Promise<string | undefined> {
    if (!this.names) return revisionName;
    try {
      const name = await this.names.displayName(
        { tenantId: query.tenantId, userId: query.ownerUserId },
        query.documentId
      );
      return name ?? revisionName;
    } catch {
      return revisionName;
    }
  }

  async describe(query: DocumentRevisionQuery): Promise<DocumentRevisionFacts | null> {
    if (this.store.readRevisionMetadata) {
      let metadata;
      try {
        metadata = await this.store.readRevisionMetadata(
          { tenantId: query.tenantId, userId: query.ownerUserId },
          query.documentId,
          query.version
        );
      } catch (error) {
        if (
          error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'document_not_found'
        )
          return null;
        throw error;
      }
      if (
        typeof metadata.contentLength === 'number' &&
        Number.isSafeInteger(metadata.contentLength) &&
        metadata.contentLength >= 0 &&
        metadata.format !== undefined &&
        metadata.sourceName !== undefined
      ) {
        const liveName = await this.liveName(query, metadata.sourceName);
        return {
          digest: metadata.digest.replace(/^sha256:/, ''),
          contentLength: metadata.contentLength,
          format: metadata.format,
          ...(liveName ? { sourceName: liveName } : {})
        };
      }
    }
    if (this.requireMetadata) throw new Error('document_revision_metadata_unavailable');
    let revision: Awaited<ReturnType<DocumentRevisionStore['readDocument']>>;
    try {
      revision = await this.store.readDocument(
        { tenantId: query.tenantId, userId: query.ownerUserId },
        query.documentId,
        query.version
      );
    } catch {
      return null;
    }
    if (!revision) return null;
    const sourceName = await this.liveName(query, revision.sourceName ?? undefined);
    return {
      digest: revision.digest.replace(/^sha256:/, ''),
      contentLength: revision.content.byteLength,
      ...(sourceName ? { sourceName } : {}),
      ...(revision.format ? { format: revision.format } : {})
    };
  }
  async read(query: DocumentRevisionQuery): Promise<Uint8Array | null> {
    const revision = await this.store.readDocument(
      { tenantId: query.tenantId, userId: query.ownerUserId },
      query.documentId,
      query.version
    );
    return revision ? new Uint8Array(revision.content) : null;
  }
}

export interface SessionResourceSources {
  documents?: DocumentRevisionSource;
  artifacts?: ArtifactByteAuthority | null;
}

/** Neutral authority: no host, no dialect, only the ports above. */
export class SessionResourceAuthority implements ResourceAuthority {
  constructor(
    private readonly sources: SessionResourceSources,
    private readonly documentAccess?: import('@keeco/document').DocumentConsumerGuard
  ) {}

  private document<T>(
    input: { tenantId: string; actor?: SessionActorRef; validate?: () => Promise<void> },
    operation: 'read' | 'export',
    work: () => Promise<T>
  ): Promise<T> {
    if (!this.documentAccess) return work();
    if (input.actor?.type !== 'human' || !input.validate)
      return Promise.reject(new Error('document_session_proof_required'));
    return this.documentAccess(
      { tenantId: input.tenantId, userId: input.actor.id },
      operation,
      input.validate,
      work
    );
  }

  async withExport<T>(
    input: {
      tenantId: string;
      actor?: SessionActorRef;
      items: readonly { resourceId: string; versionRef: string; digest: string }[];
      validate?: () => Promise<void>;
    },
    action: () => Promise<T>
  ): Promise<T> {
    const validate = async () => {
      await input.validate?.();
      for (const item of input.items) {
        const described = await this.describe({ ...input, ...item });
        if (!described || described.digest !== item.digest)
          throw new Error('resource_not_authorized');
      }
      await input.validate?.();
    };
    const work = async () => {
      await validate();
      const result = await action();
      await validate();
      return result;
    };
    return input.items.some((item) => item.resourceId.startsWith(DOCUMENT_PREFIX))
      ? this.document({ ...input, validate }, 'export', work)
      : work();
  }

  async describe(input: {
    tenantId: string;
    actor?: SessionActorRef;
    validate?: () => Promise<void>;
    purpose?: 'export';
    resourceId: string;
    versionRef: string;
  }): Promise<ResourceDescription | null> {
    if (input.actor?.type !== 'human') return null;
    if (input.resourceId.startsWith(DOCUMENT_PREFIX)) {
      const version = VERSION_REF.exec(input.versionRef);
      if (!version || !this.sources.documents) return null;
      const revision = await this.document(input, 'read', () =>
        this.sources.documents!.describe({
          tenantId: input.tenantId,
          documentId: input.resourceId.slice(DOCUMENT_PREFIX.length),
          version: Number(version[1]),
          ownerUserId: input.actor!.id
        })
      ).catch((error) => {
        if (
          error &&
          typeof error === 'object' &&
          (('code' in error && error.code === 'permission_denied') ||
            ('statusCode' in error && error.statusCode === 403))
        )
          return null;
        throw error;
      });
      return revision
        ? {
            digest: `sha256:${revision.digest}`,
            contentLength: revision.contentLength,
            ...(revision.sourceName ? { name: revision.sourceName } : {}),
            ...(revision.format && isOfficeFormat(revision.format)
              ? { mediaType: FORMATS[revision.format].mediaType }
              : {}),
            documentId: input.resourceId.slice(DOCUMENT_PREFIX.length),
            documentVersion: Number(version[1])
          }
        : null;
    }
    const artifactId = input.resourceId.startsWith(ARTIFACT_PREFIX)
      ? input.resourceId.slice(ARTIFACT_PREFIX.length)
      : input.resourceId;
    // Unknown/gone/deleted rows describe as null — a manifest can never pin
    // a version the authority cannot produce bytes for.
    const record = await this.sources.artifacts?.get(input.tenantId, artifactId).catch(() => null);
    if (
      !record ||
      record.status !== 'available' ||
      record.digest === null ||
      record.createdBy !== input.actor.id
    )
      return null;
    const current = record.blobKey?.startsWith('originals/')
      ? await this.sources.artifacts?.currentRecord?.(input.tenantId, artifactId).catch(() => null)
      : record;
    if (!current?.digest || current.createdBy !== input.actor.id) return null;
    if (
      input.versionRef !== record.digest &&
      input.versionRef !== current.digest &&
      input.versionRef !== 'v1'
    )
      return null;
    return {
      digest: current.digest,
      contentLength: current.sizeBytes,
      name: record.name,
      mediaType: record.mediaType
    };
  }

  async read(input: {
    tenantId: string;
    actor?: SessionActorRef;
    validate?: () => Promise<void>;
    purpose?: 'export';
    resourceId: string;
    versionRef: string;
  }): Promise<Uint8Array> {
    const described = input.actor?.type === 'human' ? await this.describe(input) : null;
    if (!described || !input.actor) throw new Error('resource_not_authorized');
    if (described.contentLength > MAX_RESOURCE_BYTES) throw new Error('resource_too_large');
    if (input.resourceId.startsWith(DOCUMENT_PREFIX)) {
      const version = VERSION_REF.exec(input.versionRef);
      if (!version || !this.sources.documents)
        throw new Error(`unknown version ${input.resourceId}@${input.versionRef}`);
      const bytes = await this.document(input, input.purpose ?? 'read', () =>
        this.sources.documents!.read({
          tenantId: input.tenantId,
          documentId: input.resourceId.slice(DOCUMENT_PREFIX.length),
          version: Number(version[1]),
          ownerUserId: input.actor!.id
        })
      );
      if (!bytes) throw new Error(`unknown version ${input.resourceId}@${input.versionRef}`);
      return bytes;
    }
    const artifactId = input.resourceId.startsWith(ARTIFACT_PREFIX)
      ? input.resourceId.slice(ARTIFACT_PREFIX.length)
      : input.resourceId;
    if (!this.sources.artifacts) throw new Error('artifact_authority_unavailable');
    const { reader, record } = await this.sources.artifacts.openReader(input.tenantId, artifactId);
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      if (input.purpose === 'export' && record && record.digest !== described.digest)
        throw new Error('resource_not_authorized');
      for (;;) {
        const next = await reader.next();
        if (next.done) break;
        total += next.value.byteLength;
        if (total > MAX_RESOURCE_BYTES) throw new Error('resource_too_large');
        chunks.push(next.value);
      }
    } finally {
      // The release contract is confirmed by close(), not assumed.
      await reader.close();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }
}
