import { describe, expect, it, vi } from 'vitest';
import {
  copyFile,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  truncate,
  utimes,
  writeFile
} from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { SqliteDatabase } from '@keeco/storage/local';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localMaintenanceStatusSchema } from '@keeco/contracts';
import {
  LocalMaintenanceSweep,
  type LocalMaintenanceBackupPort
} from '../apps/api/src/local-maintenance.js';

/**
 * S23 backup sweep — sources only, never executed during development
 * (write-only until A05's unified isolated verification). Every case runs in
 * a fresh OS-temp directory; no PostgreSQL, daily data root, keyring or real
 * credential is touched.
 *
 * The fake stamps the snapshot file with the injected clock so the reported
 * filesystem mtime is predictable. Tests advance by interval + margin.
 */

const HOUR = 60 * 60_000;
/** Advance amount for tests whose interval is HOUR. */
const HOUR_PLUS = HOUR + 1_000;

async function newBackupsDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'keeco-maintenance-'));
}

interface BackupsDir {
  /** Every path the port was asked to produce (creation ORDER matters). */
  readonly calls: string[];
  failWith(error: Error | null): void;
}

/**
 * A verified-backup fake: writes real bytes, returns a real manifest, and
 * stamps the file's mtime with the test clock so `due()` and the reported
 * recovery point share one time domain.
 */
function fakeBackups(now: () => number): { port: LocalMaintenanceBackupPort; harness: BackupsDir } {
  const calls: string[] = [];
  let failure: Error | null = null;
  const port: LocalMaintenanceBackupPort = {
    async verifiedBackup(path: string) {
      if (failure) throw failure;
      calls.push(path);
      await writeFile(path, 'sqlite-snapshot-bytes', { mode: 0o600 });
      const stamp = new Date(now());
      await utimes(path, stamp, stamp);
      const facts = await stat(path);
      return {
        integrity: 'ok' as const,
        createdAt: new Date(facts.mtimeMs).toISOString(),
        bytes: facts.size,
        schemaVersions: { identity: 8 },
        durability: {}
      };
    }
  };
  const harness: BackupsDir = {
    calls,
    failWith(error) {
      failure = error;
    }
  };
  return { port, harness };
}

// The SQLite worker has its own clock. Date its real, verified backup in the
// same time domain as the sweep so these fixtures can span days without waiting.
function datedBackups(db: SqliteDatabase, now: () => number): LocalMaintenanceBackupPort {
  return {
    changeToken: () => db.changeToken(),
    async verifiedBackup(path) {
      const manifest = await db.verifiedBackup(path);
      const at = new Date(now());
      await utimes(path, at, at);
      return { ...manifest, createdAt: at.toISOString() };
    }
  };
}

async function snapshotNames(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name.endsWith('.sqlite3')).sort();
}

describe('data: personal local maintenance sweep (S23)', () => {
  it('projects fractional filesystem timestamps as integer milliseconds for the runtime API', async () => {
    const dir = await newBackupsDir();
    const clock = 1_790_000_000_000;
    const { port, harness } = fakeBackups(() => clock);
    const sweep = new LocalMaintenanceSweep({
      database: {
        async verifiedBackup(path) {
          const result = await port.verifiedBackup(path);
          await utimes(path, clock / 1000 + 0.0005, clock / 1000 + 0.0005);
          return result;
        }
      },
      backupsDir: dir,
      now: () => clock
    });
    try {
      await sweep.start();
      await sweep.sweepNow();
      expect((await stat(harness.calls[0]!)).mtimeMs % 1).not.toBe(0);
      expect(localMaintenanceStatusSchema.safeParse(sweep.facts()).success).toBe(true);
      expect(sweep.facts().lastRecoveryPointAt).toBe(clock);
    } finally {
      await sweep.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('skips unchanged copies, defers on battery, but never beyond the maximum recovery age', async () => {
    const dir = await newBackupsDir();
    let clock = Date.now(),
      revision = 0,
      battery = false;
    const { port, harness } = fakeBackups(() => clock);
    port.changeToken = async () => String(revision);
    const sweep = new LocalMaintenanceSweep({
      database: port,
      backupsDir: dir,
      intervalMs: HOUR,
      staleAfterMs: 4 * HOUR,
      now: () => clock,
      deferHeavyWork: async () => battery
    });
    try {
      await sweep.sweepNow();
      clock += HOUR_PLUS;
      await sweep.sweepNow();
      expect(harness.calls).toHaveLength(1);
      revision++;
      battery = true;
      await sweep.sweepNow();
      expect(harness.calls).toHaveLength(1);
      clock += 4 * HOUR;
      await sweep.sweepNow();
      expect(harness.calls).toHaveLength(2);
      battery = false;
      revision++;
      clock += HOUR_PLUS;
      await sweep.sweepNow();
      expect(harness.calls).toHaveLength(3);
    } finally {
      await sweep.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('applies a byte budget, keeps the newest oversized recovery point and removes its retired sidecars', async () => {
    const dir = await newBackupsDir();
    let clock = Date.now();
    const { port, harness } = fakeBackups(() => clock);
    const sweep = new LocalMaintenanceSweep({
      database: port,
      backupsDir: dir,
      intervalMs: 1,
      maxBytes: 1,
      now: () => clock
    });
    try {
      await sweep.sweepNow();
      await writeFile(`${harness.calls[0]}-shm`, 'sidecar');
      clock += 10;
      await sweep.sweepNow();
      expect(await snapshotNames(dir)).toHaveLength(1);
      expect((await readdir(dir)).some((name) => name.endsWith('-shm'))).toBe(false);
      expect(sweep.facts().recoveryPoints).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('boot produces one verified same-disk pair and reports its file time', async () => {
    const dir = await newBackupsDir();
    const clock = Date.now();
    const { port, harness } = fakeBackups(() => clock);
    const sweep = new LocalMaintenanceSweep({
      database: port,
      backupsDir: dir,
      intervalMs: HOUR,
      now: () => clock
    });
    try {
      await sweep.start();
      // Joins the detached boot pass; a second call is a no-op while not due.
      await sweep.sweepNow();
      const snapshots = await snapshotNames(dir);
      expect(snapshots).toHaveLength(1);
      expect(harness.calls).toHaveLength(1);
      const [first] = snapshots;
      expect(first).toBeDefined();
      const manifest = JSON.parse(await readFile(join(dir, `${first!}.manifest.json`), 'utf8')) as {
        integrity: string;
        diskScope: string;
        bytes: number;
      };
      expect(manifest.integrity).toBe('ok');
      expect(manifest.diskScope).toBe('same-disk');
      expect(manifest.bytes).toBeGreaterThan(0);

      const facts = sweep.facts();
      expect(facts.diskScope).toBe('same-disk');
      expect(facts.recoveryPoints).toBe(1);
      expect(facts.lastRecoveryPointAt).not.toBeNull();
      // The fact is the snapshot's own mtime, never "the sweep ran at ...".
      const file = await stat(join(dir, first!));
      expect(facts.lastRecoveryPointAt).toBe(Math.floor(file.mtimeMs));
      expect(facts.lastError).toBeNull();
      expect(sweep.capability()).toEqual({ state: 'available' });
    } finally {
      await sweep.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not mint a second snapshot inside the interval, does once it elapsed', async () => {
    const dir = await newBackupsDir();
    let clock = Date.now();
    const { port, harness } = fakeBackups(() => clock);
    const sweep = new LocalMaintenanceSweep({
      database: port,
      backupsDir: dir,
      intervalMs: HOUR,
      now: () => clock
    });
    try {
      await sweep.start();
      await sweep.sweepNow();
      await sweep.sweepNow();
      expect(harness.calls).toHaveLength(1);

      clock += HOUR_PLUS;
      await sweep.sweepNow();
      expect(harness.calls).toHaveLength(2);
      expect(sweep.facts().recoveryPoints).toBe(2);
    } finally {
      await sweep.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('counts only snapshot+manifest pairs, and never deletes foreign or unpaired files', async () => {
    const dir = await newBackupsDir();
    const clock = Date.now();
    const { port, harness } = fakeBackups(() => clock);
    // A crash between backup and manifest: ours by name, NOT a recovery point.
    await writeFile(join(dir, 'keeco-snapshot-1700000000000.sqlite3'), 'half-a-pair');
    // A manifest that does not prove verification: also not a point.
    await writeFile(join(dir, 'keeco-snapshot-1700000000001.sqlite3'), 'unverified');
    await writeFile(
      join(dir, 'keeco-snapshot-1700000000001.sqlite3.manifest.json'),
      JSON.stringify({ integrity: 'failed', createdAt: '2023-11-14T00:00:00.000Z' })
    );
    const undated = join(dir, 'keeco-snapshot-1700000000002.sqlite3');
    await writeFile(undated, 'undated');
    await writeFile(
      undated + '.manifest.json',
      JSON.stringify({ integrity: 'ok', diskScope: 'same-disk', bytes: 7, createdAt: 'unknown' })
    );
    // Foreign files: never touched, even by retention.
    await writeFile(join(dir, 'notes.txt'), 'human notes');
    await writeFile(join(dir, 'keeco-snapshot-abc.sqlite3'), 'not our naming');
    const sweep = new LocalMaintenanceSweep({
      database: port,
      backupsDir: dir,
      intervalMs: HOUR,
      maxSnapshots: 1,
      now: () => clock
    });
    try {
      await sweep.start();
      await sweep.sweepNow();
      // One real pair was created; neither unpaired file counts.
      expect(harness.calls).toHaveLength(1);
      expect(sweep.facts().recoveryPoints).toBe(1);
      const files = await readdir(dir);
      expect(files).toContain('notes.txt');
      expect(files).toContain('keeco-snapshot-abc.sqlite3');
      // Retention never deletes a file it cannot prove it wrote.
      expect(files).toContain('keeco-snapshot-1700000000000.sqlite3');
      expect(files).toContain('keeco-snapshot-1700000000001.sqlite3');
      expect(files).toContain('keeco-snapshot-1700000000002.sqlite3');
    } finally {
      await sweep.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('retains the newer database state after an older backup is copied back', async () => {
    const dir = await newBackupsDir();
    const db = await SqliteDatabase.open(join(dir, 'live.sqlite'));
    let clock = Date.now() - 2 * HOUR;
    const options = {
      database: datedBackups(db, () => clock),
      backupsDir: dir,
      intervalMs: HOUR,
      now: () => clock,
      maxSnapshots: 1
    };
    const sweep = new LocalMaintenanceSweep(options);
    try {
      await db.query('CREATE TABLE notes (body TEXT)');
      await sweep.sweepNow();
      const older = join(dir, `keeco-snapshot-${clock}.sqlite3`);
      const saved = join(dir, 'offline.sqlite');
      await copyFile(older, saved);
      await copyFile(older + '.manifest.json', saved + '.manifest.json');

      clock += HOUR_PLUS;
      await db.query("INSERT INTO notes VALUES ('only in the newer backup')");
      await sweep.sweepNow();
      const latest = join(dir, `keeco-snapshot-${clock}.sqlite3`);
      await db.query('DELETE FROM notes');

      // A normal copy gives the older pair a fresh filesystem timestamp.
      await copyFile(saved, older);
      await copyFile(saved + '.manifest.json', older + '.manifest.json');
      expect((await stat(older)).mtimeMs).toBeGreaterThan((await stat(latest)).mtimeMs);
      const restarted = new LocalMaintenanceSweep(options);
      await restarted.sweepNow();
      expect(await snapshotNames(dir)).toEqual([`keeco-snapshot-${clock}.sqlite3`]);
      const restored = new DatabaseSync(latest, { readOnly: true });
      try {
        expect(restored.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
        expect(restored.prepare('SELECT body FROM notes').get()?.body).toBe(
          'only in the newer backup'
        );
      } finally {
        restored.close();
      }
    } finally {
      await db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('takes a due backup after copying a snapshot refreshes its file time', async () => {
    const dir = await newBackupsDir();
    let clock = Date.now();
    const { port, harness } = fakeBackups(() => clock);
    const sweep = new LocalMaintenanceSweep({ database: port, backupsDir: dir, now: () => clock });
    try {
      await sweep.sweepNow();
      clock += 24 * HOUR;
      await utimes(harness.calls[0]!, new Date(clock), new Date(clock));
      await sweep.sweepNow();
      expect(harness.calls).toHaveLength(2);
      expect(sweep.facts().lastRecoveryPointAt).toBe(
        Math.floor((await stat(harness.calls[1]!)).mtimeMs)
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the last restorable SQLite snapshot when a newer copy is truncated', async () => {
    const dir = await newBackupsDir();
    const db = await SqliteDatabase.open(join(dir, 'live.sqlite'));
    function readNote(path: string) {
      const snapshot = new DatabaseSync(path, { readOnly: true });
      try {
        return snapshot.prepare('SELECT body FROM notes').get()?.body;
      } finally {
        snapshot.close();
      }
    }
    const day = 24 * HOUR;
    let clock = Date.now() - 16 * day;
    const sweep = new LocalMaintenanceSweep({
      database: datedBackups(db, () => clock),
      backupsDir: dir,
      now: () => clock
    });
    try {
      await db.query('CREATE TABLE notes (body TEXT)');
      await db.query("INSERT INTO notes VALUES ('recover me')");
      await sweep.sweepNow();
      const [first] = await snapshotNames(dir);
      const good = join(dir, first!);

      clock += day;
      await sweep.sweepNow();
      const newer = join(dir, (await snapshotNames(dir))[1]!);
      clock += 15 * day;
      await truncate(newer, 128);
      await utimes(newer, new Date(clock), new Date(clock));
      expect(() => readNote(newer)).toThrow();
      // The last good copy is outside the age limit and a fresh backup cannot be written.
      vi.spyOn(db, 'verifiedBackup').mockRejectedValueOnce(new Error('disk full'));
      await sweep.sweepNow();
      expect(await snapshotNames(dir)).toContain(first);
      expect(readNote(good)).toBe('recover me');
      expect(sweep.facts()).toMatchObject({
        recoveryPoints: 1,
        lastRecoveryPointAt: Math.floor((await stat(good)).mtimeMs),
        lastError: 'disk full'
      });

      await sweep.sweepNow();
      expect(sweep.facts()).toMatchObject({ recoveryPoints: 1, lastError: null });
      const replacement = join(dir, `keeco-snapshot-${clock}.sqlite3`);
      expect(readNote(replacement)).toBe('recover me');
      expect(await stat(newer)).toMatchObject({ size: 128 });
      expect(await snapshotNames(dir)).not.toContain(first);
    } finally {
      await db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a failed pass keeps the previous point and reports the typed code', async () => {
    const dir = await newBackupsDir();
    let clock = Date.now();
    const { port, harness } = fakeBackups(() => clock);
    const sweep = new LocalMaintenanceSweep({
      database: port,
      backupsDir: dir,
      intervalMs: HOUR,
      now: () => clock
    });
    try {
      await sweep.start();
      await sweep.sweepNow();
      const good = sweep.facts().lastRecoveryPointAt;
      expect(good).not.toBeNull();

      harness.failWith(
        Object.assign(new Error('disk full'), { code: 'sqlite_write_reservation_exhausted' })
      );
      clock += HOUR_PLUS;
      await sweep.sweepNow();

      const facts = sweep.facts();
      expect(facts.lastRecoveryPointAt).toBe(good);
      expect(facts.recoveryPoints).toBe(1);
      expect(facts.lastError).toBe('sqlite_write_reservation_exhausted');
      expect(sweep.capability()).toEqual({
        state: 'unavailable',
        reason: 'backup-sweep-failed'
      });
      // Nothing half-written survived the failure.
      expect(await snapshotNames(dir)).toHaveLength(1);

      // A later good pass clears the error without inventing history.
      harness.failWith(null);
      clock += HOUR_PLUS;
      await sweep.sweepNow();
      expect(sweep.facts().lastError).toBeNull();
      expect(sweep.facts().recoveryPoints).toBe(2);
    } finally {
      await sweep.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('retains at most maxSnapshots pairs, always keeping the newest', async () => {
    const dir = await newBackupsDir();
    let clock = Date.now();
    const { port, harness } = fakeBackups(() => clock);
    const sweep = new LocalMaintenanceSweep({
      database: port,
      backupsDir: dir,
      intervalMs: 1,
      maxSnapshots: 2,
      now: () => clock
    });
    try {
      await sweep.start();
      await sweep.sweepNow();
      for (let pass = 0; pass < 2; pass += 1) {
        clock += 2;
        await sweep.sweepNow();
      }
      const names = await snapshotNames(dir);
      expect(harness.calls).toHaveLength(3);
      expect(names).toHaveLength(2);
      expect(sweep.facts().recoveryPoints).toBe(2);
      // The newest creation stamp is the one that survived.
      const newestName = harness.calls[2]!.slice(dir.length + 1);
      expect(names).toContain(newestName);
    } finally {
      await sweep.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('drops aged pairs but never the newest one', async () => {
    const dir = await newBackupsDir();
    let clock = Date.now();
    const { port, harness } = fakeBackups(() => clock);
    const sweep = new LocalMaintenanceSweep({
      database: port,
      backupsDir: dir,
      intervalMs: 1,
      maxSnapshots: 8,
      maxAgeMs: 1_000,
      now: () => clock
    });
    try {
      await sweep.start();
      await sweep.sweepNow();
      clock += 2; // within the age window
      await sweep.sweepNow();
      clock += HOUR_PLUS; // both older files are now aged out
      await sweep.sweepNow();
      const names = await snapshotNames(dir);
      expect(harness.calls).toHaveLength(3);
      expect(names).toHaveLength(1);
      expect(sweep.facts().recoveryPoints).toBe(1);
    } finally {
      await sweep.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports the domain pending before start and stopped after stop', async () => {
    const dir = await newBackupsDir();
    const { port } = fakeBackups(() => Date.now());
    const sweep = new LocalMaintenanceSweep({
      database: port,
      backupsDir: dir,
      intervalMs: HOUR
    });
    try {
      expect(sweep.capability()).toEqual({
        state: 'unavailable',
        reason: 'backup-sweep-pending'
      });
      expect(sweep.facts().nextSweepAt).toBeNull();
      await sweep.start();
      expect(sweep.facts().nextSweepAt).not.toBeNull();
      await sweep.stop();
      expect(sweep.facts().nextSweepAt).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
