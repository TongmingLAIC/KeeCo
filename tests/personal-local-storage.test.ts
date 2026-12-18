import { describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preflightPersonalDisk } from '@keeco/storage/local';
import {
  PERSONAL_DISK_POLICY_MIN_FREE_CEILING_BYTES,
  PERSONAL_DISK_POLICY_MIN_FREE_FLOOR_BYTES,
  SqliteDatabase,
  applyPersonalDiskWriteReservation,
  classifyPersonalDiskCapacity,
  computePersonalDiskMinFreeBytes,
  computePersonalDiskWriteReservationBytes,
  ensurePersonalDataLayout,
  isSqliteOwnerErrorCode,
  measurePersonalDataCapacity,
  resolvePersonalDataRoot,
  resolvePersonalDiskPolicyLimits
} from '@keeco/storage';

/**
 * T02 local storage foundation — sources only, never executed during
 * development (write-only until A05's unified isolated verification).
 * Everything lives under a fresh OS-temp directory; nothing touches the
 * shared `keeco` PostgreSQL schema, daily services, or real credentials.
 */

describe('data: personal local storage dataroot', () => {
  it('resolves the standard layout under an absolute root', () => {
    const layout = resolvePersonalDataRoot('/opt/personal');
    expect(layout.root).toBe('/opt/personal');
    expect(layout.databaseFile).toBe('/opt/personal/keeco.sqlite3');
    expect(layout.objectsDir).toBe('/opt/personal/artifacts/.blobs');
    expect(layout.workDir).toBe('/opt/personal/work');
    expect(layout.cacheDir).toBe('/opt/personal/cache');
    expect(layout.backupsDir).toBe('/opt/personal/backups');
    expect(layout.logsDir).toBe('/opt/personal/logs');
  });

  it('creates the layout idempotently with private permissions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-dataroot-'));
    try {
      const layout = resolvePersonalDataRoot(join(directory, 'root'));
      await ensurePersonalDataLayout(layout);
      await ensurePersonalDataLayout(layout);
      for (const path of [
        layout.root,
        layout.objectsDir,
        layout.templatesDir,
        layout.pluginsDir,
        layout.skillsDir,
        layout.agentsDir,
        layout.workDir,
        layout.cacheDir,
        layout.backupsDir,
        layout.logsDir
      ]) {
        const info = await stat(path);
        expect(info.isDirectory()).toBe(true);
      }
      const databaseDir = await stat(join(layout.root, 'data'));
      expect(databaseDir.isDirectory()).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('resolves the previous owner and content without creating a second database', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-legacy-layout-'));
    try {
      await mkdir(join(root, 'data'));
      await mkdir(join(root, 'objects'));
      const databaseFile = join(root, 'data', 'keeco.sqlite3');
      await writeFile(databaseFile, '');
      const layout = resolvePersonalDataRoot(root);
      await ensurePersonalDataLayout(layout);
      expect(layout.databaseFile).toBe(databaseFile);
      expect(layout.objectsDir).toBe(join(root, 'objects'));
      expect(layout.documentVersionsRoot).toBe(join(root, 'data'));
      await expect(stat(join(root, 'keeco.sqlite3'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('measures a real volume: tier facts ride along, totalBytes never judges', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-capacity-'));
    try {
      const capacity = await measurePersonalDataCapacity(directory);
      expect(capacity.totalBytes).toBeGreaterThan(0);
      expect(capacity.freeBytes).toBeGreaterThan(0);
      expect(capacity.freeBytes).toBeLessThanOrEqual(capacity.totalBytes);
      expect(capacity.dataDirBytes).toBe(0); // empty root: floor applies, not the volume
      expect(capacity.dataDirBytesComplete).toBe(true);
      // A CI/dev volume normally has headroom, so the default policy must
      // classify it ok: the requirement tracks the project, not the volume.
      expect(capacity.tier).toBe('ok');
      expect(capacity.minFreeBytes).toBe(PERSONAL_DISK_POLICY_MIN_FREE_FLOOR_BYTES);
      expect(capacity.writeReservationBytes).toBe(0);
      expect(capacity.warned).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('skips occupancy only for startup with guaranteed headroom', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-disk-preflight-'));
    try {
      await writeFile(join(root, 'blob'), 'abc');
      const small = { minFreeFloorBytes: 1, minFreeCeilingBytes: 2 };
      expect(await preflightPersonalDisk(root, small)).toEqual({
        tier: 'ok',
        writeReservationBytes: 0
      });
      expect((await measurePersonalDataCapacity(root, small)).dataDirBytes).toBe(3);
      const limit = Number.MAX_SAFE_INTEGER;
      const constrained = await preflightPersonalDisk(root, {
        minFreeFloorBytes: limit,
        minFreeCeilingBytes: limit
      });
      expect(constrained).toMatchObject({
        dataDirBytes: 3,
        dataDirBytesComplete: true,
        warned: true
      });
      expect(constrained.writeReservationBytes).toBeGreaterThan(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('measures dataRoot occupancy from real files, skipping symlinks', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-occupancy-'));
    try {
      const layout = resolvePersonalDataRoot(directory);
      await ensurePersonalDataLayout(layout);
      await writeFile(join(layout.root, 'data', 'keeco.sqlite3'), Buffer.alloc(1024));
      await writeFile(join(layout.objectsDir, 'blob'), Buffer.alloc(2048));
      // Dangling or unreadable symlinks must never join the occupancy sum.
      await symlink(join(directory, 'missing-target'), join(layout.cacheDir, 'link')).catch(
        () => undefined
      );
      const capacity = await measurePersonalDataCapacity(directory);
      expect(capacity.dataDirBytes).toBe(1024 + 2048);
      expect(capacity.dataDirBytesComplete).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('data: personal disk policy thresholds (feat/disk-policy)', () => {
  const GIB = 1024 * 1024 * 1024;

  it('derives minFreeBytes as clamp(2 × dataDirBytes, 1 GiB, 32 GiB)', () => {
    // Small project: the 1 GiB absolute floor applies.
    expect(computePersonalDiskMinFreeBytes(0)).toBe(GIB);
    expect(computePersonalDiskMinFreeBytes(130 * 1024 * 1024)).toBe(GIB);
    // Mid-size: exactly 2× the occupancy, between the bounds.
    expect(computePersonalDiskMinFreeBytes(4 * GIB)).toBe(8 * GIB);
    // Huge project: the 32 GiB ceiling caps the requirement — a grown
    // dataRoot must not drag the threshold up until it starves the volume.
    expect(computePersonalDiskMinFreeBytes(64 * GIB)).toBe(
      PERSONAL_DISK_POLICY_MIN_FREE_CEILING_BYTES
    );
    expect(computePersonalDiskMinFreeBytes(Number.MAX_SAFE_INTEGER)).toBe(
      PERSONAL_DISK_POLICY_MIN_FREE_CEILING_BYTES
    );
  });

  it('classifies tiers at every free-space band', () => {
    const dataDirBytes = 4 * GIB; // minFree 8 GiB, critical below 2 GiB
    const { minFreeBytes, criticalBelowBytes } = classifyPersonalDiskCapacity({
      freeBytes: 100 * GIB,
      dataDirBytes
    });
    expect(minFreeBytes).toBe(8 * GIB);
    expect(criticalBelowBytes).toBe(2 * GIB);
    expect(classifyPersonalDiskCapacity({ freeBytes: 8 * GIB, dataDirBytes }).tier).toBe('ok');
    expect(classifyPersonalDiskCapacity({ freeBytes: 8 * GIB + 1, dataDirBytes }).tier).toBe('ok');
    // Strict <: exactly at the line is ok, one byte under warns.
    expect(classifyPersonalDiskCapacity({ freeBytes: 8 * GIB - 1, dataDirBytes }).tier).toBe(
      'warn'
    );
    expect(classifyPersonalDiskCapacity({ freeBytes: 2 * GIB - 1, dataDirBytes }).tier).toBe(
      'critical'
    );
    // The 256 MiB critical floor bites on tiny projects (minFree 1 GiB → 0.25 × = 256 MiB).
    expect(
      classifyPersonalDiskCapacity({ freeBytes: 256 * 1024 * 1024 - 1, dataDirBytes: 0 }).tier
    ).toBe('critical');
    expect(
      classifyPersonalDiskCapacity({ freeBytes: 256 * 1024 * 1024, dataDirBytes: 0 }).tier
    ).toBe('warn');
    // Configured requirements below the default critical floor still keep
    // critical as a subset of warn.
    const smallRequirement = { minFreeFloorBytes: 1024, minFreeCeilingBytes: GIB };
    expect(
      classifyPersonalDiskCapacity({ freeBytes: 1024, dataDirBytes: 0 }, smallRequirement).tier
    ).toBe('ok');
    expect(
      classifyPersonalDiskCapacity({ freeBytes: 1023, dataDirBytes: 0 }, smallRequirement).tier
    ).toBe('critical');
    // Ceiling-clamped project: the critical line caps with it (0.25 × 32 GiB = 8 GiB).
    expect(
      classifyPersonalDiskCapacity({ freeBytes: 8 * GIB - 1, dataDirBytes: 512 * GIB }).tier
    ).toBe('critical');
  });

  it('derives the EC-08 reservation: min(256 MiB, ⌊free/4⌋), nothing on ok', () => {
    expect(computePersonalDiskWriteReservationBytes('ok', 0)).toBe(0);
    expect(computePersonalDiskWriteReservationBytes('ok', 10 * GIB)).toBe(0);
    expect(computePersonalDiskWriteReservationBytes('warn', 10 * GIB)).toBe(256 * 1024 * 1024);
    expect(computePersonalDiskWriteReservationBytes('critical', 10 * GIB)).toBe(256 * 1024 * 1024);
    expect(computePersonalDiskWriteReservationBytes('warn', 100 * 1024 * 1024)).toBe(
      25 * 1024 * 1024
    );
    // ⌊free/4⌋ floors: odd byte counts never over-reserve.
    expect(computePersonalDiskWriteReservationBytes('critical', 7)).toBe(1);
    expect(computePersonalDiskWriteReservationBytes('critical', 3)).toBe(0);
  });

  it('rejects nonsensical inputs loudly instead of clamping silently', () => {
    expect(() => computePersonalDiskMinFreeBytes(-1)).toThrow(TypeError);
    expect(() => computePersonalDiskMinFreeBytes(1.5)).toThrow(TypeError);
    expect(() =>
      computePersonalDiskMinFreeBytes(0, {
        minFreeFloorBytes: 2 * GIB,
        minFreeCeilingBytes: GIB
      })
    ).toThrow(TypeError);
    expect(() =>
      computePersonalDiskMinFreeBytes(0, {
        minFreeFloorBytes: 0,
        minFreeCeilingBytes: GIB
      })
    ).toThrow(TypeError);
    expect(() => classifyPersonalDiskCapacity({ freeBytes: -5, dataDirBytes: 0 })).toThrow(
      TypeError
    );
    expect(() =>
      resolvePersonalDiskPolicyLimits({ minFreeFloorBytes: 2 * GIB, minFreeCeilingBytes: GIB })
    ).toThrow(TypeError);
    // Valid overrides resolve verbatim.
    expect(resolvePersonalDiskPolicyLimits({ minFreeFloorBytes: 512 * 1024 * 1024 })).toEqual({
      minFreeFloorBytes: 512 * 1024 * 1024,
      minFreeCeilingBytes: 32 * GIB
    });
  });

  it('applies the tier reservation to a real owner database and never on ok', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-disk-policy-db-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      await db.query('CREATE TABLE facts (key TEXT PRIMARY KEY)');
      const { freeBytes } = await measurePersonalDataCapacity(directory);
      // ok tier: the helper is a no-op — admission stays fully open (0).
      applyPersonalDiskWriteReservation(db, {
        freeBytes,
        totalBytes: freeBytes * 2,
        dataDirBytes: 0,
        dataDirBytesComplete: true,
        minFreeBytes: GIB,
        criticalBelowBytes: 256 * 1024 * 1024,
        tier: 'ok',
        writeReservationBytes: 0,
        warned: false
      });
      await db.transaction([{ sql: "INSERT INTO facts VALUES ('ok-tier')" }]);
      // warn tier with a reservation larger than the real volume's free
      // space: deterministic denial on any filesystem — proving the helper
      // actually reaches the EC-08 admission preflight, not a dry call.
      applyPersonalDiskWriteReservation(db, {
        freeBytes,
        totalBytes: freeBytes * 2,
        dataDirBytes: 0,
        dataDirBytesComplete: true,
        minFreeBytes: GIB,
        criticalBelowBytes: 256 * 1024 * 1024,
        tier: 'warn',
        writeReservationBytes: freeBytes + 1,
        warned: true
      });
      const denial = await db.transaction([{ sql: "INSERT INTO facts VALUES ('denied')" }]).then(
        () => undefined,
        (error: unknown) => error
      );
      expect((denial as { code?: string })?.code).toBe('sqlite_write_reservation_exhausted');
      // Reads stay admitted under the reservation (EC-08 contract).
      expect((await db.query('SELECT COUNT(*) AS n FROM facts')).rows[0]?.['n']).toBe(1);
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
});

describe('data: personal local sqlite owner', () => {
  it('runs query/transaction roundtrips and aborts a whole batch on a CAS miss', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-owner-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      await db.query('CREATE TABLE facts (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      await db.transaction([{ sql: "INSERT INTO facts VALUES ('a','committed')" }]);
      // The guard SELECT returns a row; expectRows 0 must abort the batch and
      // roll back the insert that preceded it.
      await expect(
        db.transaction([
          { sql: "INSERT INTO facts VALUES ('b','doomed')" },
          { sql: "SELECT 1 AS blocked FROM facts WHERE key='a'", expectRows: 0 }
        ])
      ).rejects.toThrow();
      expect((await db.query('SELECT count(*) AS n FROM facts')).rows[0]?.['n']).toBe(1);
      expect((await db.query("SELECT value FROM facts WHERE key='a'")).rows[0]?.['value']).toBe(
        'committed'
      );
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('applies domain migrations idempotently with a stable deterministic checksum', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-migrate-'));
    const filename = join(directory, 'keeco.sqlite3');
    const statements = [
      {
        script: true,
        sql: 'CREATE TABLE domain_facts (id TEXT PRIMARY KEY); CREATE TABLE domain_marks (id TEXT PRIMARY KEY)'
      },
      { sql: "INSERT INTO domain_facts VALUES ('seed-1')" },
      { sql: "INSERT INTO domain_marks VALUES ('seed-1')" }
    ];
    const db = await SqliteDatabase.open(filename);
    try {
      await db.migrate('scratch', 1, statements);
      // Re-applying the identical domain/version is a no-op, not an error.
      await db.migrate('scratch', 1, statements);
      expect((await db.query('SELECT count(*) AS n FROM domain_facts')).rows[0]?.['n']).toBe(1);
      // A different statement list under the same version is a checksum
      // conflict and must fail loudly rather than silently re-seeding.
      await expect(
        db.migrate('scratch', 1, [{ sql: 'CREATE TABLE other (id TEXT PRIMARY KEY)' }])
      ).rejects.toThrow();
    } finally {
      await db.close();
    }
    // A second owner over the same file sees the applied version and skips.
    const reopened = await SqliteDatabase.open(filename);
    try {
      await reopened.migrate('scratch', 1, statements);
      expect((await reopened.query('SELECT count(*) AS n FROM domain_facts')).rows[0]?.['n']).toBe(
        1
      );
    } finally {
      try {
        await reopened.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('serializes work sharing a coordination key and never interleaves it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-coordinate-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      await db.query('CREATE TABLE marks (slot INTEGER PRIMARY KEY, tag TEXT NOT NULL)');
      const seen: string[] = [];
      const worker = (tag: string) =>
        db.coordinate('shared-key', async () => {
          seen.push(`enter:${tag}`);
          const n = Number((await db.query('SELECT count(*) AS n FROM marks')).rows[0]?.['n'] ?? 0);
          await db.transaction([{ sql: 'INSERT INTO marks VALUES (?,?)', params: [n + 1, tag] }]);
          seen.push(`exit:${tag}`);
        });
      await Promise.all([worker('first'), worker('second')]);
      // No interleaving: between each unit's enter and exit there is no
      // other unit's enter (whichever worker is scheduled first).
      expect(seen).toHaveLength(4);
      const firstEnter = seen.findIndex((entry) => entry.startsWith('enter:'));
      const [, firstTag] = seen[firstEnter]!.split(':');
      expect(seen[firstEnter + 1]).toBe(`exit:${firstTag}`);
      expect(seen.filter((entry) => entry.startsWith('enter:')).length).toBe(2);
      expect((await db.query('SELECT count(*) AS n FROM marks')).rows[0]?.['n']).toBe(2);
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('rejects post-close use with a typed taxonomy error', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-closed-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    await db.query('CREATE TABLE leftover (id TEXT PRIMARY KEY)');
    await db.close();
    try {
      // Every rejection from a closed transport carries a taxonomy code.
      const failure = await db.query('SELECT 1').then(
        () => undefined,
        (error: unknown) => error
      );
      expect(failure).toBeInstanceOf(Error);
      const code = (failure as { code?: unknown }).code;
      expect(typeof code).toBe('string');
      expect(isSqliteOwnerErrorCode(code as string)).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('data: personal local storage integer fidelity (R22)', () => {
  it('returns safe-range integers exactly and rejects unsafe ones loudly', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-int64-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      await db.query('CREATE TABLE counters (id TEXT PRIMARY KEY, n INTEGER)');
      // 2^52 and MAX_SAFE_INTEGER-2^52: each far above practical counters and
      // comfortably inside the safe range — and their SUM lands exactly on
      // MAX_SAFE_INTEGER, so the aggregate is provably safe too. (The first
      // spelling of this fixture summed to 2^53+2^45, which is past the safe
      // range: the owner correctly refused to decode it and the test read
      // that typed refusal as its own failure — T1259 R22 fixture defect.)
      await db.transaction([
        { sql: "INSERT INTO counters VALUES ('big-safe', 4503599627370496)" },
        { sql: "INSERT INTO counters VALUES ('max-safe', 4503599627370495)" }
      ]);
      const safe = (await db.query('SELECT n FROM counters WHERE id=?', ['big-safe'])).rows[0];
      expect(safe?.['n']).toBe(4503599627370496);
      const top = (await db.query('SELECT n FROM counters WHERE id=?', ['max-safe'])).rows[0];
      expect(top?.['n']).toBe(4503599627370495);
      const sum = (await db.query('SELECT sum(n) AS total FROM counters')).rows[0];
      expect(sum?.['total']).toBe(9007199254740991);

      // 2^53 is past MAX_SAFE_INTEGER: the row exists in SQLite (an SQL
      // expression like revision+1 can produce it without any writer ever
      // binding an unsafe value), but the owner refuses to return a lossy
      // Number — a typed rejection, never silent corruption.
      await db.transaction([{ sql: "INSERT INTO counters VALUES ('unsafe', 9007199254740992)" }]);
      const failure = await db.query('SELECT n FROM counters WHERE id=?', ['unsafe']).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(isSqliteOwnerErrorCode(String((failure as Error)?.message))).toBe(true);
      expect((failure as Error).message).toContain('sqlite_integer_out_of_range');

      // The rejection is a READ failure only: the safe rows still read exact,
      // and the store keeps working — no corruption escaped into any domain.
      const after = (await db.query('SELECT count(*) AS c FROM counters')).rows[0];
      expect(after?.['c']).toBe(3);
      // A transaction batch containing an unsafe read aborts atomically.
      await expect(
        db.transaction([
          { sql: 'SELECT 1' },
          { sql: 'SELECT n FROM counters WHERE id=?', params: ['unsafe'], expectRows: 1 }
        ])
      ).rejects.toThrow();
      const probe = (await db.query('SELECT 1 AS one')).rows[0];
      expect(probe?.['one']).toBe(1);
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
});

describe('data: personal local storage hard-refusal boundaries (H05/H10/H15)', () => {
  it('refuses a second live owner over the same file and releases the lock on close (H05)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-second-owner-'));
    const filename = join(directory, 'keeco.sqlite3');
    const first = await SqliteDatabase.open(filename);
    try {
      await first.query('CREATE TABLE alive (id TEXT PRIMARY KEY)');
      // A second owner while the first still holds the OS owner lock is a
      // typed refusal — never two data owners over one file.
      await expect(SqliteDatabase.open(filename)).rejects.toMatchObject({
        code: 'sqlite_owner_locked'
      });
      // The refused open leaves the first owner fully functional.
      await first.transaction([{ sql: "INSERT INTO alive VALUES ('still-writing')" }]);
      expect((await first.query('SELECT count(*) AS n FROM alive')).rows[0]?.['n']).toBe(1);
    } finally {
      await first.close();
    }
    // close() releases the OS lock with no stale state: the next owner opens.
    const second = await SqliteDatabase.open(filename);
    try {
      expect((await second.query('SELECT count(*) AS n FROM alive')).rows[0]?.['n']).toBe(1);
    } finally {
      try {
        await second.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('refuses a file written by a newer runtime schema without touching it (H10)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-newer-schema-'));
    const filename = join(directory, 'keeco.sqlite3');
    const writer = await SqliteDatabase.open(filename);
    await writer.query('CREATE TABLE kept (id TEXT PRIMARY KEY)');
    await writer.transaction([{ sql: "INSERT INTO kept VALUES ('precious')" }]);
    // Simulate a future runtime having stamped a newer file schema.
    await writer.query('PRAGMA user_version = 2');
    await writer.close();
    // This runtime refuses at open — before any statement — so the file is
    // never written by an older program (H10: no data destruction).
    await expect(SqliteDatabase.open(filename)).rejects.toMatchObject({
      code: 'sqlite_schema_newer_than_runtime'
    });
    try {
      const before = await stat(filename);
      expect(before.size).toBeGreaterThan(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses domain version regressions and gaps while keeping applied data (H10)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-version-guard-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      const v1 = [{ script: true, sql: 'CREATE TABLE guard_a (id TEXT PRIMARY KEY)' }];
      const v2 = [{ script: true, sql: 'CREATE TABLE guard_b (id TEXT PRIMARY KEY)' }];
      await db.migrate('guard', 1, v1);
      await db.migrate('guard', 2, v2);
      // Older runtime against a newer applied domain: typed refusal.
      await expect(db.migrate('guard', 1, v1)).rejects.toMatchObject({
        code: 'sqlite_domain_schema_newer_than_runtime'
      });
      // Skipping versions is a gap, never a silent leap.
      await expect(db.migrate('leap', 3, v1)).rejects.toMatchObject({
        code: 'sqlite_domain_migration_gap'
      });
      // Both refusals wrote nothing: applied data is intact and usable.
      await db.transaction([{ sql: "INSERT INTO guard_a VALUES ('one')" }]);
      expect((await db.query('SELECT count(*) AS n FROM guard_a')).rows[0]?.['n']).toBe(1);
      expect(
        (await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', ['guard']))
          .rows[0]?.['version']
      ).toBe(2);
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('bounds decoded result sets with a typed limit and keeps paging usable (H15)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-result-limit-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      await db.query('CREATE TABLE burst (n INTEGER PRIMARY KEY)');
      // 10001 rows from one SQL expression: the owner decodes at most 10k
      // rows / 16MB per statement and fails loudly instead of unbounded
      // decode (H15: 解码有界且无无限补读).
      const unbounded =
        'WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x<10001) SELECT x FROM seq';
      const failure = await db.query(unbounded).then(
        () => undefined,
        (error: unknown) => error
      );
      expect((failure as { code?: string })?.code).toBe('sqlite_result_limit');
      expect(isSqliteOwnerErrorCode(String((failure as Error).message))).toBe(true);
      // The bounded page the caller should have asked for still works, and
      // the store stays healthy after the refusal.
      const page = await db.query('SELECT x FROM (' + unbounded + ') LIMIT 10000');
      expect(page.rows).toHaveLength(10000);
      const again = await db.query('SELECT 1 AS one');
      expect(again.rows[0]?.['one']).toBe(1);
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
});

describe('data: personal local write reservation admission', () => {
  it('denies mutating batches below the host reservation, never reads or close, and lifts on zero (reservation admission)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-reservation-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      await db.query('CREATE TABLE facts (key TEXT PRIMARY KEY)');
      await db.transaction([{ sql: "INSERT INTO facts VALUES ('seed')" }]);

      // Reserve more than the volume actually has free: deterministic denial
      // on any real filesystem, no fixture disk needed.
      const { freeBytes } = await measurePersonalDataCapacity(directory);
      expect(freeBytes).toBeGreaterThan(0);
      db.setWriteReservation(freeBytes + 1);
      const denial = await db.transaction([{ sql: "INSERT INTO facts VALUES ('denied')" }]).then(
        () => undefined,
        (error: unknown) => error
      );
      expect((denial as { code?: string })?.code).toBe('sqlite_write_reservation_exhausted');
      expect(isSqliteOwnerErrorCode(String((denial as Error).message))).toBe(true);
      // Denied BEFORE any SQLite work — nothing was written…
      expect((await db.query('SELECT COUNT(*) AS n FROM facts')).rows[0]?.['n']).toBe(1);
      // …a backup is a mutating batch and is denied the same way…
      const backupDenial = await db.verifiedBackup(join(directory, 'b', 'no.sqlite3')).then(
        () => undefined,
        (error: unknown) => error
      );
      expect((backupDenial as { code?: string })?.code).toBe('sqlite_write_reservation_exhausted');
      // …reads stay admitted under pressure…
      const read = await db.query('SELECT COUNT(*) AS n FROM facts');
      expect(read.rows[0]?.['n']).toBe(1);
      // …and lifting the reservation admits the identical batch again.
      db.setWriteReservation(0);
      await db.transaction([{ sql: "INSERT INTO facts VALUES ('after')" }]);
      expect((await db.query('SELECT COUNT(*) AS n FROM facts')).rows[0]?.['n']).toBe(2);
      // Draining is never capacity-gated: close below still succeeds (the
      // finally block asserts it by awaiting close with the reservation set).
      db.setWriteReservation(freeBytes + 1);
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('rejects invalid reservation values without disturbing the current one', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-local-reservation-invalid-'));
    const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
    try {
      await db.query('CREATE TABLE facts (key TEXT PRIMARY KEY)');
      const { freeBytes } = await measurePersonalDataCapacity(directory);
      db.setWriteReservation(freeBytes + 1);
      expect(() => db.setWriteReservation(-1)).toThrow(TypeError);
      expect(() => db.setWriteReservation(Number.NaN)).toThrow(TypeError);
      expect(() => db.setWriteReservation(1.5)).toThrow(TypeError);
      // The high reservation is still in force after the refused updates.
      const denial = await db.transaction([{ sql: "INSERT INTO facts VALUES ('x')" }]).then(
        () => undefined,
        (error: unknown) => error
      );
      expect((denial as { code?: string })?.code).toBe('sqlite_write_reservation_exhausted');
    } finally {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
});
