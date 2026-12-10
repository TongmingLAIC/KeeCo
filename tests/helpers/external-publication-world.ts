import { pgExternalPublicationStore } from './app-store-pg.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import {
  SqliteDatabase,
  createPool,
  migrate,
  postgresEngine,
  postgresIsolatedEngine
} from '@keeco/storage';
import {
  ArtifactService,
  FsBlobStore,
  SqlArtifactMetaStore,
  openSqliteArtifactMetaStore
} from '@keeco/artifacts';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';
import * as store from '@keeco/plugin-platform/resources';
import { externalArtifactCipher } from '../../apps/api/src/plugin-resource-external.js';
import { externalPackage } from './app-store-external.js';
import { boundedTestDatabase, dropTestSchema } from './bounded-test-database.js';

export async function externalWorld(kind: 'sqlite' | 'pg' = 'sqlite', scannerConfigured = true) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-external-contract-'));
  let db: SqliteDatabase | undefined, pool: Pool | undefined;
  const schema = `external_store_${randomBytes(6).toString('hex')}`;
  if (kind === 'sqlite') db = await SqliteDatabase.open(join(root, 'store.sqlite'));
  else {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Isolated PG database required');
    pool = createPool(boundedTestDatabase(config.database, schema), () => {});
    await migrate(pool, resolve('migrations'), schema);
  }
  const state = db
    ? await store.openSqliteExternalPublicationStore(db)
    : pgExternalPublicationStore(pool!);
  const catalog = db
    ? await store.openSqliteAppStoreCatalog(db)
    : new store.SqlAppStoreCatalog(postgresEngine(pool!));
  const meta = db
    ? await openSqliteArtifactMetaStore(db)
    : new SqlArtifactMetaStore(postgresEngine(pool!), postgresIsolatedEngine(pool!));
  const blobs = new FsBlobStore(join(root, 'bytes'));
  const artifacts = new ArtifactService(meta, blobs, undefined, undefined, state);
  const owner = { kind: 'local-owner' as const, id: newEntityId() };
  const actor = {
    owner,
    uploader: owner,
    scope: { tenantId: newEntityId(), userId: newEntityId() }
  };
  const cipher = externalArtifactCipher(new SecretsBox({ masterKey: generateMasterKey() }));
  let allowed = true,
    offset = 0;
  const scanner = scannerConfigured
    ? new store.ExternalContentScanner({
        toolDirectory: resolve('.local/app-store-scanner/tools'),
        tempDirectory: root
      })
    : undefined;
  const service = new store.ExternalPublicationService(catalog, state, artifacts, scanner, {
    cipher,
    authorize: async () => allowed,
    now: () => new Date(Date.now() + offset)
  });
  const input = (body?: string) => {
    const raw = externalPackage(body);
    return {
      ...raw,
      files: raw.files.map((f) => ({ path: f.path, content: Buffer.from(f.base64, 'base64') }))
    };
  };
  return {
    root,
    blobs,
    db,
    pool,
    state,
    catalog,
    meta,
    artifacts,
    owner,
    actor,
    cipher,
    scanner,
    service,
    input,
    setAllowed(value: boolean) {
      allowed = value;
    },
    setNow(value: number) {
      offset = value - Date.now();
    },
    async close() {
      await service.dispose();
      if (db) await db.close();
      if (pool) {
        await dropTestSchema(pool, schema);
        await pool.end();
      }
      await rm(root, { recursive: true, force: true });
    }
  };
}
