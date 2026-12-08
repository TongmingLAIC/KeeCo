import { sha256BytesHex } from '@keeco/contracts/sha256';
import {
  ArtifactService,
  blobKeyForDigest,
  openSqliteArtifactMetaStore,
  type ArtifactBlobStore,
  type ByteReadContext
} from '@keeco/artifacts/portable';
import type { SqliteDriverPort } from '@keeco/storage/driver';
type BundleDatabase = Pick<
  SqliteDriverPort,
  'query' | 'transaction' | 'transact' | 'coordinate' | 'migrate'
>;

/** Small shipped Bundle assets use the same ArtifactService and metadata owner.
 * SQLite stores their immutable bytes even on identity hosts without a file port. */
export class BundleArtifactBlobs implements ArtifactBlobStore {
  private constructor(private readonly db: BundleDatabase) {}
  static async open(db: BundleDatabase) {
    await db.migrate('plugin-bundle-blobs', 1, [
      {
        sql: 'CREATE TABLE plugin_bundle_blobs(key TEXT PRIMARY KEY, bytes BLOB NOT NULL, digest TEXT NOT NULL)'
      }
    ]);
    return new BundleArtifactBlobs(db);
  }
  async owns(key: string) {
    return Boolean(
      (await this.db.query('SELECT 1 FROM plugin_bundle_blobs WHERE key=?', [key])).rows.length
    );
  }
  async putStaging(id: string, content: AsyncIterable<Uint8Array>) {
    const chunks: Uint8Array[] = [];
    let sizeBytes = 0;
    for await (const chunk of content) {
      sizeBytes += chunk.byteLength;
      if (sizeBytes > 8 * 1024 * 1024) throw new Error('bundle_asset_too_large');
      chunks.push(Uint8Array.from(chunk));
    }
    const bytes = new Uint8Array(sizeBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const digestHex = sha256BytesHex(bytes);
    await this.db.query(
      'INSERT INTO plugin_bundle_blobs(key,bytes,digest) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET bytes=excluded.bytes,digest=excluded.digest',
      ['staging/' + id, bytes, digestHex]
    );
    return { digestHex, sizeBytes };
  }
  async commit(id: string, digestHex: string) {
    const key = blobKeyForDigest(digestHex, id);
    await this.db.transaction([
      {
        sql: 'SELECT 1 FROM plugin_bundle_blobs WHERE key=? AND digest=?',
        params: ['staging/' + id, digestHex],
        expectRows: 1
      },
      {
        sql: 'INSERT INTO plugin_bundle_blobs(key,bytes,digest) SELECT ?,bytes,digest FROM plugin_bundle_blobs WHERE key=? ON CONFLICT(key) DO NOTHING',
        params: [key, 'staging/' + id]
      },
      { sql: 'DELETE FROM plugin_bundle_blobs WHERE key=?', params: ['staging/' + id] }
    ]);
    return key;
  }
  async openByteRead(key: string, context?: ByteReadContext) {
    const row = (
      await this.db.query('SELECT bytes,digest FROM plugin_bundle_blobs WHERE key=?', [key])
    ).rows[0];
    if (
      !(row?.bytes instanceof Uint8Array) ||
      !key.startsWith(blobKeyForDigest(String(row.digest)) + '.') ||
      sha256BytesHex(row.bytes) !== row.digest
    )
      throw new Error('bundle_asset_unavailable');
    let bytes: Uint8Array | null = Uint8Array.from(row.bytes);
    return {
      async next(): Promise<IteratorResult<Uint8Array>> {
        if (!bytes || context?.signal?.aborted) {
          bytes = null;
          return { done: true, value: undefined };
        }
        const value = bytes;
        bytes = null;
        return { done: false, value };
      },
      async close() {
        bytes = null;
      }
    };
  }
  async openRead(key: string): Promise<AsyncIterable<Uint8Array>> {
    const reader = await this.openByteRead(key);
    return {
      async *[Symbol.asyncIterator]() {
        try {
          const item = await reader.next();
          if (!item.done) yield item.value;
        } finally {
          await reader.close();
        }
      }
    };
  }
  async deleteBlob(key: string) {
    if (!/^objects\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{64}\.[a-f0-9-]+$/u.test(key))
      throw new Error('bundle_asset_key_invalid');
    await this.db.query('DELETE FROM plugin_bundle_blobs WHERE key=?', [key]);
  }
  async discardStaging(id: string) {
    await this.db.query('DELETE FROM plugin_bundle_blobs WHERE key=?', ['staging/' + id]);
  }
  private async keys(prefix: string) {
    return (
      await this.db.query('SELECT key FROM plugin_bundle_blobs WHERE key LIKE ? ORDER BY key', [
        prefix + '%'
      ])
    ).rows.map((row) => String(row.key));
  }
  async listStaging() {
    return (await this.keys('staging/')).map((key) => key.slice(8));
  }
  listBlobs() {
    return this.keys('objects/');
  }
  async *scanStaging() {
    yield* await this.listStaging();
  }
  async *scanBlobs() {
    yield* await this.listBlobs();
  }
  async blobInfo(key: string) {
    const row = (
      await this.db.query('SELECT length(bytes) size FROM plugin_bundle_blobs WHERE key=?', [key])
    ).rows[0];
    return row ? { sizeBytes: Number(row.size) } : null;
  }
  async inspectStaging(id: string) {
    const row = (
      await this.db.query('SELECT digest,length(bytes) size FROM plugin_bundle_blobs WHERE key=?', [
        'staging/' + id
      ])
    ).rows[0];
    return row ? { digestHex: String(row.digest), sizeBytes: Number(row.size) } : null;
  }
}

export async function openBundleArtifacts(db: BundleDatabase) {
  const meta = await openSqliteArtifactMetaStore(db);
  return new ArtifactService(meta, await BundleArtifactBlobs.open(db));
}

/** Existing native attachment IO can read retained Bundle assets through the
 * same metadata catalog. Uploads keep using the native file owner. */
export function withBundleArtifactReads(
  native: ArtifactBlobStore,
  bundles: BundleArtifactBlobs
): ArtifactBlobStore {
  const owner = async (key: string) => ((await bundles.owns(key)) ? bundles : native);
  const staging = (id: string) => owner('staging/' + id);
  return {
    putStaging: (id, content) => native.putStaging(id, content),
    commit: async (id, digest) => (await staging(id)).commit(id, digest),
    openRead: async (key) => (await owner(key)).openRead(key),
    openByteRead: async (key, context) => (await owner(key)).openByteRead(key, context),
    deleteBlob: async (key) => (await owner(key)).deleteBlob(key),
    discardStaging: async (id) => (await staging(id)).discardStaging(id),
    inspectStaging: async (id) => (await staging(id)).inspectStaging?.(id) ?? null,
    listStaging: async () => [...(await native.listStaging()), ...(await bundles.listStaging())],
    listBlobs: async () => [...(await native.listBlobs()), ...(await bundles.listBlobs())],
    async *scanStaging() {
      yield* native.scanStaging();
      yield* bundles.scanStaging();
    },
    async *scanBlobs() {
      yield* native.scanBlobs();
      yield* bundles.scanBlobs();
    }
  };
}
