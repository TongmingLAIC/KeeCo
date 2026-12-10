import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { RotatingLog } from '../apps/desktop/src/rotating-log.js';
import {
  DesktopCacheMaintenance,
  HTTP_CACHE_BUDGET
} from '../apps/desktop/src/cache-maintenance.js';

it('rotates while alive, handles oversized chunks and retains exactly the bounded tail', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-log-budget-'));
  try {
    const path = join(dir, 'backend.log');
    await writeFile(path, 'legacy-oversized-log');
    await writeFile(`${path}.1`, 'legacy-oversized-archive');
    const trimmed = await RotatingLog.open(path, 8);
    trimmed.end();
    await finished(trimmed);
    expect(await readFile(path, 'utf8')).toBe('ized-log');
    expect(await readFile(`${path}.1`, 'utf8')).toBe('-archive');
    await rm(path);
    await rm(`${path}.1`);
    const stream = await RotatingLog.open(path, 8);
    stream.write(Buffer.from('0123456789abcdefXYZ'));
    stream.end();
    await finished(stream);
    expect(await readFile(path, 'utf8')).toBe('XYZ');
    expect(await readFile(`${path}.1`, 'utf8')).toBe('89abcdef');
    const reopened = await RotatingLog.open(path, 8);
    reopened.end('123456789');
    await finished(reopened);
    expect((await stat(path)).size).toBeLessThanOrEqual(8);
    expect((await stat(`${path}.1`)).size).toBeLessThanOrEqual(8);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('cache maintenance preserves unrelated files and reports partial clear failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-cache-budget-'));
  let http = HTTP_CACHE_BUDGET + 1;
  const port = {
    getCacheSize: vi.fn(async () => http),
    clearCache: vi.fn(async () => {
      http = 0;
    }),
    clearCodeCaches: vi.fn(async () => {})
  };
  try {
    await writeFile(join(dir, 'draft.txt'), 'keep');
    const cache = new DesktopCacheMaintenance(port, join(dir, 'Code Cache'));
    expect((await cache.enforce()).httpBytes).toBe(0);
    expect(port.clearCodeCaches).not.toHaveBeenCalled();
    port.getCacheSize.mockClear();
    expect((await cache.enforce()).httpBytes).toBe(0);
    expect(port.getCacheSize).toHaveBeenCalledTimes(1);
    await cache.read();
    expect(await readFile(join(dir, 'draft.txt'), 'utf8')).toBe('keep');
    http = 123;
    await cache.read(true);
    port.clearCodeCaches.mockRejectedValueOnce(new Error('unavailable'));
    await expect(cache.clear()).rejects.toThrow('unavailable');
    expect((await cache.read()).httpBytes).toBe(0);
    const calls = port.clearCache.mock.calls.length;
    await Promise.all([cache.clear(), cache.clear()]);
    expect(port.clearCache.mock.calls.length - calls).toBe(1);
    await expect(cache.clear()).resolves.toMatchObject({ httpBytes: 0, codeBytes: 0 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('bounds verified migration recovery points while preserving failed and unknown backups', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-migration-budget-'));
  const path = join(dir, 'authority.sqlite');
  const db = await SqliteDatabase.open(path);
  const unknown = join(dir, 'authority.sqlite.migration-legacy');
  await mkdir(unknown);
  await writeFile(join(unknown, 'before.sqlite'), 'unverified historical recovery point');
  try {
    for (let version = 1; version <= 5; version++) {
      await db.migrate('resource-test', version, [
        { sql: `CREATE TABLE facts_${version} (value TEXT)` }
      ]);
    }
    const points = () =>
      readdir(dir).then((names) =>
        names.filter(
          (name) =>
            name.startsWith('authority.sqlite.migration-') &&
            name !== 'authority.sqlite.migration-legacy'
        )
      );
    expect((await points()).length).toBeLessThanOrEqual(3);
    const before = await db.changeToken();
    await db.query('SELECT * FROM facts_1');
    expect(await db.changeToken()).toBe(before);
    await db.query("INSERT INTO facts_1 VALUES ('after-upgrade')");
    expect(await db.changeToken()).not.toBe(before);
    await expect(db.migrate('resource-test', 6, [{ sql: 'INVALID SQL' }])).rejects.toThrow();
    const failed = await Promise.all(
      (await points()).map(async (name) => ({
        name,
        record: JSON.parse(await readFile(join(dir, name, 'migration.json'), 'utf8'))
      }))
    );
    const pending = failed.find((point) => point.record.state === 'pending')!;
    expect(pending).toBeDefined();
    await db.migrate('resource-test', 6, [{ sql: 'CREATE TABLE final_facts (value TEXT)' }]);
    expect(await points()).toContain(pending.name);
    expect(await readFile(join(unknown, 'before.sqlite'), 'utf8')).toBe(
      'unverified historical recovery point'
    );
    const recovery = await SqliteDatabase.open(join(dir, pending.name, 'before.sqlite'));
    try {
      expect((await recovery.query('SELECT value FROM facts_1')).rows).toEqual([
        { value: 'after-upgrade' }
      ]);
      expect(
        (
          await recovery.query(
            "SELECT version FROM keeco_schema_versions WHERE domain='resource-test'"
          )
        ).rows
      ).toEqual([{ version: 5 }]);
    } finally {
      await recovery.close();
    }
    expect((await db.query('PRAGMA integrity_check')).rows[0]?.integrity_check).toBe('ok');
    expect((await db.query('SELECT value FROM facts_1')).rows).toEqual([
      { value: 'after-upgrade' }
    ]);
  } finally {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it('retains bounded upgrade starting points across owner restarts and can restore their data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-upgrade-recovery-'));
  const path = join(dir, 'authority.sqlite');
  const tokens = new Set<string>();
  try {
    for (let version = 1; version <= 5; version++) {
      const owner = await SqliteDatabase.open(path);
      try {
        tokens.add(await owner.changeToken());
        await owner.migrate('release', version, [
          { sql: `CREATE TABLE facts_${version} (value TEXT)` }
        ]);
        await owner.query(`INSERT INTO facts_${version} VALUES (?)`, [`release-${version}`]);
      } finally {
        await owner.close();
      }
    }
    expect(tokens.size).toBe(5);
    const points = await Promise.all(
      (await readdir(dir))
        .filter((name) => name.startsWith('authority.sqlite.migration-'))
        .map(async (name) => ({
          name,
          record: JSON.parse(await readFile(join(dir, name, 'migration.json'), 'utf8'))
        }))
    );
    expect(points.length).toBeLessThanOrEqual(3);
    expect(
      points.every(
        (point) => point.record.kind === 'baseline' && point.record.state === 'committed'
      )
    ).toBe(true);
    points.sort((a, b) => b.record.createdAt - a.record.createdAt);
    const restored = await SqliteDatabase.open(join(dir, points[0]!.name, 'before.sqlite'));
    try {
      expect((await restored.query('SELECT value FROM facts_4')).rows).toEqual([
        { value: 'release-4' }
      ]);
      expect(
        (await restored.query("SELECT name FROM sqlite_master WHERE name='facts_5'")).rows
      ).toEqual([]);
      expect((await restored.query('PRAGMA integrity_check')).rows[0]?.integrity_check).toBe('ok');
    } finally {
      await restored.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
