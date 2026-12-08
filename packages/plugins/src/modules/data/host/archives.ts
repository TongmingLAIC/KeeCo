import type { ArtifactService } from '@keeco/artifacts';
import type { DocumentActor } from '@keeco/document';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import {
  dataArchiveLimit,
  dataPublicationSchemas,
  decodeDataArchive,
  withDataCollectionScope,
  textDigest,
  type DataCatalogEntry,
  type DataInvocation,
  type DataResourceOwner,
  type VersionRef
} from '@keeco/plugins/data';

export interface DataArchiveSourceSelection {
  readonly source: VersionRef;
  readonly catalog: readonly DataCatalogEntry[];
  withRead<T>(task: () => Promise<T>): Promise<T>;
}
export interface LocalDataArchiveOwner extends DataResourceOwner {
  selectSources(
    db: SqliteDatabase,
    inv: DataInvocation,
    artifactId: string,
    digest: string
  ): Promise<DataArchiveSourceSelection>;
}

export function dataArchiveSource(artifactId: string, digest: string): VersionRef {
  return {
    resource: { kind: 'keeco', owner: 'data-archive', entityId: artifactId },
    revision: digest,
    digest,
    readMode: 'immutable'
  };
}

/** Exported archives retain their original artifact owner and immutable bytes. */
export function localDataArchives(options: {
  artifacts: Pick<ArtifactService, 'open' | 'get'>;
  actor(): Promise<DocumentActor>;
  subjectId: string;
}): LocalDataArchiveOwner {
  const read = async (inv: DataInvocation, source: VersionRef) => {
    inv.signal.throwIfAborted();
    if (
      source.resource.kind !== 'keeco' ||
      source.resource.owner !== 'data-archive' ||
      source.readMode !== 'immutable' ||
      source.revision !== source.digest ||
      source.extraction
    )
      throw new Error('data_archive_source_invalid');
    const actor = await options.actor();
    if (options.subjectId !== inv.subjectId) throw new Error('data_archive_unavailable');
    const { record, stream } = await options.artifacts.open(
      actor.tenantId,
      source.resource.entityId
    );
    const available = (value: typeof record) =>
      value.status === 'available' &&
      value.createdBy === actor.userId &&
      value.digest === source.digest;
    if (!available(record)) throw new Error('data_archive_unavailable');
    if (record.sizeBytes > dataArchiveLimit) throw new Error('data_archive_limit');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      inv.signal.throwIfAborted();
      size += chunk.length;
      if (size > dataArchiveLimit) throw new Error('data_archive_limit');
      chunks.push(Buffer.from(chunk));
    }
    const content = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    if (textDigest(content) !== source.digest) throw new Error('data_archive_digest_mismatch');
    const current = await options.artifacts.get(actor.tenantId, source.resource.entityId);
    if (!available(current)) throw new Error('data_archive_unavailable');
    const finalActor = await options.actor();
    if (finalActor.tenantId !== actor.tenantId || finalActor.userId !== actor.userId)
      throw new Error('data_archive_unavailable');
    inv.signal.throwIfAborted();
    return { content, record, actor };
  };
  const resources: LocalDataArchiveOwner = {
    async authorizeRead(inv, source) {
      await resources.read(inv, source);
    },
    async read(inv, source) {
      return (await read(inv, source)).content;
    },
    async selectSources(db, inv, artifactId, digest) {
      const args = dataPublicationSchemas['data.workspace.restore'].parse({ artifactId, digest });
      const source = dataArchiveSource(args.artifactId, args.digest);
      Object.freeze(source.resource);
      Object.freeze(source);
      const signal = inv.signal;
      const scope = JSON.stringify([
        inv.subjectId,
        inv.installationId,
        inv.releaseDigest,
        inv.sessionId,
        inv.collectionId,
        inv.operationId
      ]);
      const check = () => {
        signal.throwIfAborted();
        inv.signal.throwIfAborted();
        if (
          JSON.stringify([
            inv.subjectId,
            inv.installationId,
            inv.releaseDigest,
            inv.sessionId,
            inv.collectionId,
            inv.operationId
          ]) !== scope
        )
          throw new Error('data_archive_scope_changed');
      };
      check();
      const { content, record, actor } = await withDataCollectionScope(db, inv, () =>
        read(inv, source)
      );
      check();
      const catalog = decodeDataArchive(content).map((representation) => {
        const { id, name, kind, source } = representation;
        Object.freeze(source.resource);
        if (source.extraction) Object.freeze(source.extraction);
        Object.freeze(source);
        return Object.freeze({ id, ...(name === undefined ? {} : { name }), kind, source });
      });
      // The original artifact owner authorizes and reads bytes. This predicate only
      // retains that exact SQLite metadata proof through downstream consumption.
      const guard: SqliteStatement = {
        sql: `SELECT 1 FROM artifacts WHERE id=? AND tenant_id=? AND status='available'
          AND digest=? AND blob_key=? AND created_by=? AND size_bytes=?`,
        params: [
          args.artifactId,
          actor.tenantId,
          args.digest,
          record.blobKey,
          actor.userId,
          record.sizeBytes
        ],
        expectRows: 1,
        beforeCommit: true
      };
      const lifecycle = {
        get active() {
          return !signal.aborted;
        },
        onDispose: (revoke: () => void) => {
          signal.addEventListener('abort', revoke, { once: true });
          return () => signal.removeEventListener('abort', revoke);
        }
      };
      const guarded = <T>(task: () => Promise<T>): Promise<T> => {
        check();
        return db.withLifecycleCommitGuard(lifecycle, () =>
          withDataCollectionScope(db, inv, () =>
            db.withReadConsumerGuard(() =>
              db.withCommitGuard([guard], async () => {
                check();
                await db.query('SELECT 1');
                const value = await task();
                check();
                return value;
              })
            )
          )
        );
      };
      const verify = async () => {
        const current = await read(inv, source);
        if (current.actor.tenantId !== actor.tenantId || current.actor.userId !== actor.userId)
          throw new Error('data_archive_unavailable');
        check();
      };
      await guarded(async () => {});
      return Object.freeze({
        source,
        catalog: Object.freeze(catalog),
        withRead: <T>(task: () => Promise<T>): Promise<T> =>
          guarded(async () => {
            await verify();
            // Close inherited consumer SQL as soon as the callback returns, before tail checks.
            const value = await db.withLifecycleCommitGuard(lifecycle, () =>
              db.withReadConsumerGuard(task)
            );
            await verify();
            return value;
          })
      });
    }
  };
  return resources;
}
