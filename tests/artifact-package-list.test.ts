import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  ArtifactService,
  InMemoryArtifactMetaStore,
  InMemoryBlobStore,
  openSqliteArtifactMetaStore
} from '@keeco/artifacts';

it.each(['memory', 'sqlite'] as const)(
  'filters package publications before pagination using %s metadata',
  async (engine) => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-package-list-'));
    let db: SqliteDatabase | undefined;
    try {
      const meta =
        engine === 'memory'
          ? new InMemoryArtifactMetaStore()
          : await (async () => {
              db = await SqliteDatabase.open(join(directory, 'test.sqlite'));
              const store = await openSqliteArtifactMetaStore(db);
              return store;
            })();
      const service = new ArtifactService(meta, new InMemoryBlobStore());
      const tenantId = newEntityId(),
        createdBy = newEntityId();
      const put = (name: string, idempotencyKey?: string) =>
        service.put({
          tenantId,
          createdBy,
          name,
          mediaType: 'text/plain',
          ...(idempotencyKey ? { idempotencyKey } : {}),
          content: (async function* () {
            yield new TextEncoder().encode(name);
          })()
        });
      const internal = [];
      for (let i = 0; i < 55; i++)
        internal.push((await put('package.json', `standard:import:${i}`)).record.id);
      const user = (await put('package.json', 'user-upload')).record;
      const withoutKey = (await put('notes.txt')).record;
      expect(await service.list(tenantId)).toHaveLength(50);
      const listed = await service.list(tenantId, {
        limit: 2,
        status: 'available',
        excludePackageAssets: true
      });
      expect(listed.map((row) => row.id)).toEqual([user.id, withoutKey.id]);
      expect(await service.list('other-tenant', { excludePackageAssets: true })).toEqual([]);
      expect((await service.get(tenantId, internal[0]!)).status).toBe('available');
    } finally {
      await db?.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
