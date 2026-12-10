import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations
} from '@keeco/plugin-platform/resources';
import {
  appStoreCatalogConformance,
  appStoreConformance,
  type AppStoreFixture
} from './helpers/app-store-conformance.js';
describe('App Store shared conformance / SQLite', () => {
  let directory: string, db: SqliteDatabase, fixture: AppStoreFixture;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-store-conformance-'));
    db = await SqliteDatabase.open(join(directory, 'store.sqlite'));
    let now = new Date('2026-10-31T08:00:00Z');
    fixture = {
      catalog: await openSqliteAppStoreCatalog(db),
      store: await openSqliteAppStoreInstallations(db, { now: () => now }),
      setNow(value) {
        now = value;
      }
    };
  });
  afterEach(async () => {
    await db?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  appStoreConformance(() => fixture);
  appStoreCatalogConformance(() => fixture);
});
