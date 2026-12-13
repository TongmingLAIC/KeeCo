import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase, SqliteOwnerError } from '@keeco/storage';
import {
  DeviceTrustError,
  openSqliteAccountIdentityStore,
  openSqliteDeviceTrustStore
} from '@keeco/identity';

/**
 * T13 recovery, storage slice ONLY — sources never executed during
 * development. Asserts the owner's own recovery primitives: WAL-safe verified
 * backups (never a raw copy of a live database file), manifest shape, restore
 * readability, and the pre-close drain barrier.
 *
 * TODO: the attachment-reference manifest for personal backups hangs off
 * the artifacts service; extend here when that list contract is published.
 * TODO: maintenance-window orchestration (retention, scheduled runs,
 * restore drills) consumes these primitives from the desktop host; keep this
 * file to storage-slice behavior so both sides stay layered.
 */

const IDENTITY_SCHEMA = [
  { script: true, sql: 'CREATE TABLE identity_probe (id TEXT PRIMARY KEY)' },
  { sql: "INSERT INTO identity_probe VALUES ('identity-row')" }
];
// The owner driver accepts only contiguous versions (previous + 1) and
// checksum-verifies each applied step, so a manifest that must report
// scratch=3 has to be reached through all three migrations — the shape a real
// host's history has. A single `migrate('scratch', 3, …)` from 0 is a gap.
const SCRATCH_MIGRATIONS = [
  { version: 1, statements: [{ sql: 'CREATE TABLE scratch_probe (id TEXT PRIMARY KEY)' }] },
  { version: 2, statements: [{ sql: 'ALTER TABLE scratch_probe ADD COLUMN label TEXT' }] },
  { version: 3, statements: [{ sql: 'CREATE INDEX scratch_probe_label ON scratch_probe(label)' }] }
] as const;

describe('data: personal local recovery verified backups', () => {
  it('produces an integrity-verified manifest with per-domain schema versions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-backup-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      await db.migrate('identity', 1, IDENTITY_SCHEMA);
      for (const step of SCRATCH_MIGRATIONS)
        await db.migrate('scratch', step.version, [...step.statements]);
      const backupPath = join(directory, 'backups', 'first.backup.sqlite3');
      const manifest = await db.verifiedBackup(backupPath);
      expect(manifest.integrity).toBe('ok');
      expect(manifest.path).toBe(backupPath);
      expect(typeof manifest.createdAt).toBe('string');
      expect(manifest.bytes).toBeGreaterThan(0);
      const versions = manifest.schemaVersions as Record<string, unknown>;
      expect(Number(versions['identity'])).toBe(1);
      expect(Number(versions['scratch'])).toBe(3);
      expect((await stat(backupPath)).size).toBe(manifest.bytes);
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('records the durability configuration the runtime actually ran with (durability facts)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-backup-durability-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      await db.migrate('identity', 1, IDENTITY_SCHEMA);
      const manifest = await db.verifiedBackup(join(directory, 'b', 'durability.backup.sqlite3'), {
        diskType: 'test-ssd'
      });
      // Live-connection settings read back inside the owner worker — the
      // EC-08 evidence record (journaling/synchronous 配置), not intentions.
      expect(manifest.durability.journalMode).toBe('wal');
      expect(manifest.durability.synchronous).toBe(2);
      expect(manifest.durability.foreignKeys).toBe(1);
      expect(manifest.durability.busyTimeoutMs).toBe(5000);
      expect(manifest.durability.walAutocheckpoint).toBe(1000);
      expect(manifest.durability.backupMethod).toBe('sqlite-online-backup');
      // The produced file's own persisted mode is reported as observed; a
      // restore-side reader gets the header fact, whatever it is.
      expect(typeof manifest.durability.backupFileJournalMode).toBe('string');
      expect(manifest.durability.backupFileJournalMode.length).toBeGreaterThan(0);
      // Host facts are recorded verbatim and never invented by storage.
      expect(manifest.hostFacts?.diskType).toBe('test-ssd');
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('backs up committed state only — a failed batch never leaks into a backup', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-backup-atomic-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      await db.query('CREATE TABLE facts (key TEXT PRIMARY KEY)');
      await db.transaction([{ sql: "INSERT INTO facts VALUES ('committed')" }]);
      // This batch fails on its CAS guard; neither statement may survive.
      await expect(
        db.transaction([
          { sql: "INSERT INTO facts VALUES ('doomed')" },
          { sql: 'SELECT 1 AS blocked FROM facts', expectRows: 0 }
        ])
      ).rejects.toThrow();
      const backupPath = join(directory, 'atomic.backup.sqlite3');
      await db.verifiedBackup(backupPath);
      const restored = await SqliteDatabase.open(backupPath);
      try {
        const keys = (await restored.query('SELECT key FROM facts ORDER BY key')).rows.map((row) =>
          String(row['key'])
        );
        expect(keys).toEqual(['committed']);
      } finally {
        await restored.close();
      }
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('yields a backup a fresh owner can open and re-migrate as a no-op', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-backup-restore-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      await db.migrate('identity', 1, IDENTITY_SCHEMA);
      const backupPath = join(directory, 'restore.backup.sqlite3');
      await db.verifiedBackup(backupPath);
      const restored = await SqliteDatabase.open(backupPath);
      try {
        // Same domain/version already applied in the backup: a no-op, and the
        // seeded row is intact (restore path keeps applied history immutable).
        await restored.migrate('identity', 1, IDENTITY_SCHEMA);
        expect(
          (await restored.query('SELECT count(*) AS n FROM identity_probe')).rows[0]?.['n']
        ).toBe(1);
      } finally {
        await restored.close();
      }
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('restores identity scope but never device eligibility — only original key material names principals (I05 restore)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-backup-eligibility-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      // Real TTLs, not `{}`: session material is derived from
      // `now.getTime() + sessionTtlMs`, and an absent TTL yields NaN ⇒
      // toISOString() throws 'Invalid time value' inside prepareSession.
      const accounts = await openSqliteAccountIdentityStore(db, {
        sessionTtlMs: 60_000,
        rememberMeTtlMs: 600_000
      });
      const trust = await openSqliteDeviceTrustStore(db, {});
      const login = await accounts.localDefault({
        ip: '127.0.0.1',
        userAgent: 'keeco-recovery-test',
        deviceKey: 'original-device-key'
      });
      // A consumed single-use invitation BEFORE the backup: its burned state
      // is part of the recorded world and must not resurrect on restore.
      const issued = await trust.createPairingInvitation({
        token: login.login.token,
        purpose: 'device-connect'
      });
      await trust.consumePairingInvitation({
        code: issued.code,
        deviceKey: 'paired-before-backup',
        metadata: { ip: null, userAgent: null }
      });

      const backupPath = join(directory, 'eligibility.backup.sqlite3');
      await db.verifiedBackup(backupPath);
      // The backup FILE is a separate database: a fresh owner opens it while
      // the original owner still holds the live file (reinstall / copied
      // directory / restore drill — the I05 scenario rows).
      const restored = await SqliteDatabase.open(backupPath);
      try {
        const restoredAccounts = await openSqliteAccountIdentityStore(restored, {
          sessionTtlMs: 60_000,
          rememberMeTtlMs: 600_000
        });
        const restoredTrust = await openSqliteDeviceTrustStore(restored, {});
        // (a) Data recovers by scope: the ORIGINAL session token keeps naming
        // its principal — possession of original key material still works.
        const resolved = await restoredAccounts.resolve(login.login.token);
        expect(resolved?.authentication.accountId).toBe(
          login.login.principal.authentication.accountId
        );
        // (b) Possession of the backup FILE alone names nothing: unissued
        // tokens and made-up device keys resolve no principal and no status —
        // eligibility binds to key material, never to file possession.
        expect(await restoredAccounts.resolve('acs_never_issued_by_anyone')).toBeNull();
        expect(await restoredTrust.deviceCredentialStatus({ deviceKey: 'made-up-key' })).toBeNull();
        // (c) Eligibility does not resurrect: the consumed invitation stays
        // consumed in the restored world — restore is not a re-mint, a NEW
        // device still needs a fresh invitation from the account.
        const replay = await restoredTrust
          .consumePairingInvitation({
            code: issued.code,
            deviceKey: 'new-device-after-restore',
            metadata: { ip: null, userAgent: null }
          })
          .then(
            () => undefined,
            (error: unknown) => error
          );
        expect(replay).toBeInstanceOf(DeviceTrustError);
        expect((replay as DeviceTrustError).code).toBe('PAIRING_ALREADY_USED');
        const unknown = await restoredTrust
          .consumePairingInvitation({
            code: 'pair_unknown',
            deviceKey: 'new-device-after-restore',
            metadata: { ip: null, userAgent: null }
          })
          .then(
            () => undefined,
            (error: unknown) => error
          );
        expect((unknown as DeviceTrustError).code).toBe('PAIRING_NOT_FOUND');
      } finally {
        await restored.close();
      }
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
});

describe('data: personal local recovery shutdown barrier', () => {
  it('drains registered work before close completes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-drain-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    const order: string[] = [];
    const release = db.beforeClose(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push('drained');
    });
    await db.query('CREATE TABLE shutdown_probe (id TEXT PRIMARY KEY)');
    order.push('registered');
    await db.close();
    // close() awaited the barrier before resolving.
    expect(order).toEqual(['registered', 'drained']);
    // An unregistered barrier is a no-op.
    try {
      expect(typeof release).toBe('function');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('data: personal local recovery failed drain (H26)', () => {
  it('reports a failed flush as a failed close, stays retryable, then closes clean', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-drain-fail-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    await db.query('CREATE TABLE drain_probe (id TEXT PRIMARY KEY)');
    let attempts = 0;
    db.beforeClose(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('receipt log unwritable');
    });
    // First close: the failing barrier must NOT be swallowed as a clean
    // shutdown — the rejection is a taxonomy error and carries every
    // dependent's reason on `cause` (AggregateError) for the receipt trail.
    const failure = await db.close().then(
      () => undefined,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(SqliteOwnerError);
    expect((failure as SqliteOwnerError).code).toBe('sqlite_dependents_not_drained');
    const cause = (failure as { cause?: unknown }).cause;
    expect(cause).toBeInstanceOf(AggregateError);
    expect((cause as AggregateError).errors[0]).toBeInstanceOf(Error);
    expect(String((cause as AggregateError).errors[0])).toContain('receipt log unwritable');
    // A failed close is not a closed owner: queued work still runs, so the
    // pending receipt can land and the shutdown retried.
    await db.transaction([{ sql: "INSERT INTO drain_probe VALUES ('late-receipt')" }]);
    const rows = (await db.query('SELECT id FROM drain_probe')).rows;
    expect(rows.map((row) => String(row['id']))).toEqual(['late-receipt']);
    await db.close();
    // Now genuinely closed: further use is the typed closed-owner rejection.
    try {
      await expect(db.query('SELECT 1')).rejects.toMatchObject({
        code: 'sqlite_owner_closed'
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
