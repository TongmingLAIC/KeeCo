import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { SqliteDatabase, resolvePersonalDataRoot } from '@keeco/storage/local';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { pinLegacyOwnerDatabase } from '../apps/api/src/local-maintenance.js';

it('pins the complete pre-adoption database before the first domain mounts and restores it after later boots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-owner-upgrade-'));
  const layout = resolvePersonalDataRoot(root);
  const directory = join(layout.backupsDir, 'device-owner-prebatch');
  const snapshot = join(directory, 'prebatch.sqlite');
  const marker = join(directory, 'pin.json');
  const key = randomBytes(32);
  try {
    const db = await SqliteDatabase.open(layout.databaseFile);
    try {
      await pinLegacyOwnerDatabase(db, layout.backupsDir);
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      await db.migrate('prior', 1, [{ sql: 'CREATE TABLE prior_records (id TEXT PRIMARY KEY)' }]);
      await db.query("INSERT INTO prior_records VALUES ('before upgrade')");
    } finally {
      await db.close();
    }

    // Interrupted publication from an earlier boot has no complete marker.
    await mkdir(directory, { recursive: true });
    await writeFile(snapshot, 'incomplete');
    const configPath = join(root, 'config.yaml');
    await writeFile(
      configPath,
      [
        'logging:',
        '  level: silent',
        'identity:',
        '  cookieName: keeco_upgrade_isolated',
        '  localOrigin: http://127.0.0.1',
        'artifacts:',
        `  directory: ${join(root, 'attachments')}`,
        'personal:',
        `  dataRoot: ${root}`,
        ''
      ].join('\n')
    );
    const config = await loadConfig(configPath);
    const boot = () =>
      startPersonalLocal(config, {
        admissionRuns: true,
        userTerminalHome: join(root, 'terminal'),
        hostKey: {
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated-upgrade', key }),
          historical: async () => null,
          close: async () => {}
        }
      });
    const runtime = await boot();
    try {
      await runtime.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated-upgrade' });
    } finally {
      await runtime.close();
    }
    const record = await readFile(marker, 'utf8');
    expect(JSON.parse(record)).toMatchObject({
      version: 2,
      batch: 'device-owner-migration',
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      integrity: 'ok',
      schemaVersions: { prior: 1 }
    });
    const pinned = await readFile(snapshot);
    const restarted = await boot();
    await restarted.close();
    expect(await readFile(marker, 'utf8')).toBe(record);
    expect((await readFile(snapshot)).equals(pinned)).toBe(true);

    // Exercise an offline restore into a separate authority file.
    const restoredPath = join(root, 'restore.sqlite');
    await copyFile(snapshot, restoredPath);
    const restored = await SqliteDatabase.open(restoredPath);
    try {
      expect((await restored.query('SELECT id FROM prior_records')).rows).toEqual([
        { id: 'before upgrade' }
      ]);
      expect((await restored.query('SELECT domain FROM keeco_schema_versions')).rows).toEqual([
        { domain: 'prior' }
      ]);
      expect(
        (await restored.query("SELECT name FROM sqlite_master WHERE name='host_owners'")).rows
      ).toEqual([]);
    } finally {
      await restored.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

it('keeps the first verified point across retries and refuses a damaged published pin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-owner-upgrade-retry-'));
  const db = await SqliteDatabase.open(join(root, 'db.sqlite'));
  try {
    await db.query('CREATE TABLE legacy (id INTEGER PRIMARY KEY)');
    // Reopening the copy can create the statistics table. Keep the tamper equal in size.
    await db.query('ANALYZE');
    await pinLegacyOwnerDatabase(db, root);
    const snapshot = join(root, 'device-owner-prebatch', 'prebatch.sqlite');
    const initial = await readFile(snapshot);
    await db.query('INSERT INTO legacy DEFAULT VALUES');
    await pinLegacyOwnerDatabase(db, root);
    expect((await readFile(snapshot)).equals(initial)).toBe(true);
    const replacement = await SqliteDatabase.open(snapshot);
    try {
      await replacement.query('INSERT INTO legacy VALUES (42)');
      expect((await replacement.query('PRAGMA integrity_check')).rows[0]?.integrity_check).toBe(
        'ok'
      );
    } finally {
      await replacement.close();
    }
    expect((await stat(snapshot)).size).toBeGreaterThanOrEqual(initial.length);
    const changed = await readFile(snapshot);
    expect(changed.equals(initial)).toBe(false);
    await expect(pinLegacyOwnerDatabase(db, root)).rejects.toThrow(
      'local_owner_migration_backup_invalid'
    );
    expect((await readFile(snapshot)).equals(changed)).toBe(true);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('records the first observed digest of a valid v1 snapshot even after the live source advances', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-owner-upgrade-v1-'));
  const db = await SqliteDatabase.open(join(root, 'db.sqlite'));
  const directory = join(root, 'device-owner-prebatch');
  const snapshot = join(directory, 'prebatch.sqlite');
  const marker = join(directory, 'pin.json');
  const sidecar = join(directory, 'pin.v1.sha256');
  try {
    await db.query('CREATE TABLE legacy (id INTEGER PRIMARY KEY)');
    const manifest = await db.verifiedBackup(snapshot);
    const original = await readFile(snapshot);
    const record = JSON.stringify({
      version: 1,
      batch: 'device-owner-migration',
      createdAt: manifest.createdAt,
      database: db.path,
      backup: snapshot,
      bytes: manifest.bytes,
      integrity: 'ok',
      schemaVersions: manifest.schemaVersions,
      userVersion: manifest.userVersion
    });
    await writeFile(marker, record);
    await db.query('INSERT INTO legacy DEFAULT VALUES');
    await pinLegacyOwnerDatabase(db, root);
    expect(await readFile(sidecar, 'utf8')).toMatch(/^[0-9a-f]{64}$/);
    expect(await readFile(marker, 'utf8')).toBe(record);
    expect((await readFile(snapshot)).equals(original)).toBe(true);
    await rm(sidecar);
    await writeFile(
      marker,
      JSON.stringify({ ...JSON.parse(record), schemaVersions: { missing: 2 } })
    );
    await expect(pinLegacyOwnerDatabase(db, root)).rejects.toThrow(
      'local_owner_migration_backup_invalid'
    );
    await expect(readFile(sidecar)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readFile(snapshot)).equals(original)).toBe(true);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
