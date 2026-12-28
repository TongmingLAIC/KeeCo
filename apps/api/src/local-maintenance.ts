import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { LocalMaintenanceStatus } from '@keeco/contracts';
import type { SqliteDatabase } from '@keeco/storage/local';

async function snapshotDigest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}

function readOptionalFile(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function removeUnpublishedSnapshot(path: string): Promise<void> {
  for (const suffix of ['', '-shm', '-wal']) await rm(path + suffix, { force: true });
}

/** One whole-database rollback point for old installations, outside both rolling retention sets. */
export async function pinLegacyOwnerDatabase(
  db: SqliteDatabase,
  backupsDir: string
): Promise<void> {
  const tables = (
    await db.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT IN ('keeco_schema_versions','keeco_domain_migrations')"
    )
  ).rows;
  if (!tables.length) return;
  if (
    tables.some((table) => table.name === 'host_owners') &&
    (await db.query('SELECT 1 FROM host_owners WHERE singleton=1')).rows.length
  )
    return;

  const directory = join(backupsDir, 'device-owner-prebatch');
  const snapshot = join(directory, 'prebatch.sqlite');
  const marker = join(directory, 'pin.json');
  const existing = await readOptionalFile(marker);
  if (existing !== null) {
    const record = JSON.parse(existing);
    if (
      (record?.version !== 1 && record?.version !== 2) ||
      record.batch !== 'device-owner-migration' ||
      record.integrity !== 'ok' ||
      !(record.bytes > 0) ||
      record.bytes !== (await stat(snapshot)).size
    )
      throw new Error('local_owner_migration_backup_invalid');
    const actual = await snapshotDigest(snapshot);
    const legacyDigest = join(directory, 'pin.v1.sha256');
    const expected = record.version === 1 ? await readOptionalFile(legacyDigest) : record.sha256;
    if (expected !== null || record.version === 2) {
      if (actual !== expected) throw new Error('local_owner_migration_backup_invalid');
      return;
    }

    // V1 records schema and integrity evidence but no digest. Read only the
    // published artifact; the source may already contain later migrations.
    // Keep both originals. The sidecar witnesses these bytes from this
    // first verified observation onward, never retrospectively.
    if (
      typeof record.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(record.createdAt)) ||
      typeof record.database !== 'string' ||
      !isAbsolute(record.database) ||
      basename(record.database) !== basename(db.path) ||
      typeof record.backup !== 'string' ||
      !isAbsolute(record.backup) ||
      basename(record.backup) !== basename(snapshot)
    )
      throw new Error('local_owner_migration_backup_invalid');
    const uri = pathToFileURL(snapshot);
    uri.searchParams.set('mode', 'ro');
    uri.searchParams.set('immutable', '1');
    await db.query('ATTACH DATABASE ? AS owner_upgrade_backup', [uri.href]);
    try {
      const integrity = await db.query('PRAGMA owner_upgrade_backup.integrity_check');
      const version = await db.query('PRAGMA owner_upgrade_backup.user_version');
      const domains = await db.query(
        'SELECT domain, version FROM owner_upgrade_backup.keeco_schema_versions'
      );
      if (
        integrity.rows.length !== 1 ||
        integrity.rows[0]?.integrity_check !== 'ok' ||
        version.rows[0]?.user_version !== record.userVersion ||
        !isDeepStrictEqual(
          record.schemaVersions,
          Object.fromEntries(domains.rows.map((r) => [String(r.domain), r.version]))
        )
      )
        throw new Error('local_owner_migration_backup_invalid');
    } finally {
      await db.query('DETACH DATABASE owner_upgrade_backup');
    }
    await writeFile(legacyDigest + '.tmp', actual, { mode: 0o600, flush: true });
    await rename(legacyDigest + '.tmp', legacyDigest);
    return;
  }

  // An unmarked copy can only precede publication. The single owner still
  // has the pre-migration state, so a retry can safely re-create that copy.
  await removeUnpublishedSnapshot(snapshot);
  const manifest = await db.verifiedBackup(snapshot);
  await writeFile(
    marker + '.tmp',
    JSON.stringify({
      version: 2,
      batch: 'device-owner-migration',
      database: db.path,
      backup: snapshot,
      bytes: manifest.bytes,
      sha256: await snapshotDigest(snapshot),
      integrity: manifest.integrity,
      userVersion: manifest.userVersion,
      schemaVersions: manifest.schemaVersions,
      createdAt: manifest.createdAt
    }),
    { mode: 0o600, flush: true }
  );
  await rename(marker + '.tmp', marker);
}

/**
 * S23 backup sweep for the personal-local host (A01 composition, 2026-10-18).
 *
 * What this driver OWNS: producing verified same-disk snapshots of the single
 * SQLite owner database into `<dataRoot>/backups/`, retaining a bounded set,
 * and reporting the measured recovery point. What it does NOT own: any UI,
 * any offsite/cloud copy, and any claim about a file it did not write.
 *
 * Honesty rules baked in here:
 *  - A snapshot only counts as a recovery point when BOTH the snapshot file
 *    and the verification manifest written beside it exist. The manifest is
 *    written only after `verifiedBackup` (online backup + read-back
 *    integrity_check) returned `integrity: 'ok'`; a crash between the two
 *    steps therefore yields an uncounted file, never a fake recovery point.
 *  - The recovery-point TIME is the snapshot file's own mtime (S23: "界面
 *    display the actual file time"), not "now" and not "when the sweep ran".
 *  - `diskScope` is the literal 'same-disk': both files live under the data
 *    root, on the volume that also holds the live database.
 *  - Files that do not match our exact naming pattern are never touched.
 *    Files with our name but no manifest are left in place (they are evidence
 *    of an interrupted pass) and are not counted.
 *  - A failed pass keeps every previous point and reports a typed code in
 *    `lastError`; it never deletes the newest good snapshot.
 */

/** Tick granularity: how often the driver checks whether a pass is due. */
const TICK_MS = 5 * 60_000;
export const DEFAULT_MAINTENANCE_INTERVAL_MS = 6 * 60 * 60_000;
export const DEFAULT_MAINTENANCE_MAX_SNAPSHOTS = 8;
export const DEFAULT_MAINTENANCE_MAX_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MAINTENANCE_MAX_AGE_MS = 14 * 24 * 60 * 60_000;
/** S23: "more than one day without a backup" is the stale warning threshold. */
export const DEFAULT_MAINTENANCE_STALE_AFTER_MS = 24 * 60 * 60_000;

const SNAPSHOT_PATTERN = /^keeco-snapshot-(\d{13})(?:-(\d+))?\.sqlite3$/;

/**
 * The structural slice of `SqliteDatabase` this driver needs. Declared here
 * (not imported) so the sweep can be unit-tested against a fake, and so the
 * composition never widens its dependency to the whole owner transport.
 */
export interface LocalMaintenanceBackupPort {
  /** Changes include schema and writes; an owner restart must invalidate the token. */
  changeToken?(): Promise<string>;
  verifiedBackup(filename: string): Promise<{
    integrity: 'ok';
    createdAt: string;
    bytes: number;
    schemaVersions: Record<string, number>;
    durability: unknown;
  }>;
}

export interface LocalMaintenanceSweepOptions {
  readonly database: LocalMaintenanceBackupPort;
  /** `<dataRoot>/backups`; must already exist (ensurePersonalDataLayout). */
  readonly backupsDir: string;
  readonly intervalMs?: number;
  readonly maxSnapshots?: number;
  readonly maxAgeMs?: number;
  readonly maxBytes?: number;
  /** Trusted host may defer heavy work; the maximum recovery age still wins. */
  readonly deferHeavyWork?: () => Promise<boolean>;
  readonly staleAfterMs?: number;
  /** Clock seam for tests; production uses Date.now. */
  readonly now?: () => number;
  /** Entry-owned log sink; receives the raw failure. Never throws outward. */
  readonly onError?: (error: unknown) => void;
}

interface Snapshot {
  readonly path: string;
  /** The recovery point: the snapshot file's own mtime. */
  readonly mtimeMs: number;
  /** Completion time recorded by verifiedBackup in the paired manifest. */
  readonly capturedAt: number;
  readonly nameAt: number;
  readonly attempt: number;
  readonly sha256?: string;
  readonly bytes: number;
  readonly changeToken?: string;
}

interface SnapshotManifest {
  readonly sha256?: string;
  readonly changeToken?: string;
  readonly integrity: string;
  readonly createdAt: string;
  readonly bytes?: number;
  readonly schemaVersions?: Record<string, number>;
  readonly diskScope?: string;
}

export class LocalMaintenanceSweep {
  private readonly database: LocalMaintenanceBackupPort;
  private readonly backupsDir: string;
  private readonly intervalMs: number;
  private readonly maxSnapshots: number;
  private readonly maxAgeMs: number;
  private readonly maxBytes: number;
  private readonly deferHeavyWork: (() => Promise<boolean>) | undefined;
  private readonly staleAfterMs: number;
  private readonly now: () => number;
  private readonly onError: ((error: unknown) => void) | undefined;
  private snapshots: Snapshot[] = [];
  private running: Promise<void> | undefined;
  private timer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private nextCheckAt = 0;
  private lastError: string | null = null;

  constructor(options: LocalMaintenanceSweepOptions) {
    if (!options.backupsDir.trim()) throw new Error('维护清理需要备份目录。');
    this.database = options.database;
    this.backupsDir = options.backupsDir;
    this.intervalMs = options.intervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS;
    this.maxSnapshots = options.maxSnapshots ?? DEFAULT_MAINTENANCE_MAX_SNAPSHOTS;
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAINTENANCE_MAX_AGE_MS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAINTENANCE_MAX_BYTES;
    this.deferHeavyWork = options.deferHeavyWork;
    this.staleAfterMs = options.staleAfterMs ?? DEFAULT_MAINTENANCE_STALE_AFTER_MS;
    this.now = options.now ?? (() => Date.now());
    this.onError = options.onError;
  }

  /**
   * Scan what is already on disk (a restart must report the REAL recovery
   * point before it produces a new one), then kick the boot pass without
   * blocking the caller and arm the tick timer. A scan failure is reported
   * and retried on the next tick; it never aborts host startup — local data
   * use must not depend on the backup domain.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      this.snapshots = await this.scan();
    } catch (error) {
      this.snapshots = [];
      this.lastError = describeError(error);
      this.report(error);
    }
    // Boot pass: S23's trigger, and it means a host that restarted after a
    // full interval (or with no point at all) gets a real snapshot immediately
    // instead of waiting TICK_MS.
    void this.sweepNow();
    this.timer = setInterval(() => {
      void this.sweepNow();
    }, TICK_MS);
    this.timer.unref?.();
  }

  /** Stop scheduling and wait out the pass already in flight. */
  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }

  /** Live facts for GET /api/v1/system/local-runtime. */
  facts(): LocalMaintenanceStatus {
    const newest = this.snapshots[0] ?? null;
    return {
      diskScope: 'same-disk',
      // Filesystems can report fractional milliseconds; the public contract
      // uses integer epoch milliseconds, as do JavaScript Date values.
      lastRecoveryPointAt: newest ? Math.floor(newest.mtimeMs) : null,
      recoveryPoints: this.snapshots.length,
      intervalMs: this.intervalMs,
      // Next eligible check, based on when the newest snapshot was captured. Once
      // due, unchanged data or battery deferral retries at the next tick;
      // skipping a copy never advances the reported recovery point.
      nextSweepAt: !this.started
        ? null
        : newest
          ? Math.floor(Math.max(newest.capturedAt + this.intervalMs, this.nextCheckAt, this.now()))
          : this.now() + TICK_MS,
      staleAfterMs: this.staleAfterMs,
      retention: {
        maxSnapshots: this.maxSnapshots,
        maxAgeMs: this.maxAgeMs,
        maxBytes: this.maxBytes
      },
      lastError: this.lastError
    };
  }

  /**
   * Capability row. `available` means the driver is running and its last
   * pass did not fail — it never promises that a snapshot exists; the facts
   * carry that (`lastRecoveryPointAt: null`).
   */
  capability(): { state: 'available' } | { state: 'unavailable'; reason: string } {
    if (!this.started) return { state: 'unavailable', reason: 'backup-sweep-pending' };
    if (this.lastError !== null) return { state: 'unavailable', reason: 'backup-sweep-failed' };
    return { state: 'available' };
  }

  /**
   * One pass, single-flight: a tick, the boot kick and a manual trigger
   * share the same promise, so two passes can never race for the same file.
   */
  sweepNow(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.runOnce().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async runOnce(): Promise<void> {
    this.nextCheckAt = this.now() + TICK_MS;
    try {
      const before = await this.scan();
      this.snapshots = before;
      if (this.due(before)) {
        const token = await this.database.changeToken?.();
        const newest = before[0];
        const overdue = !newest || this.now() - newest.capturedAt >= this.staleAfterMs;
        const changed = token === undefined || token !== newest?.changeToken;
        if (overdue || (changed && !(await this.deferHeavyWork?.().catch(() => false)))) {
          await this.createSnapshot(token);
        }
      }
      await this.applyRetention();
      this.snapshots = await this.scan();
      this.lastError = null;
    } catch (error) {
      this.lastError = describeError(error);
      this.report(error);
    }
  }

  private due(snapshots: readonly Snapshot[]): boolean {
    const newest = snapshots[0];
    if (!newest) return true;
    return this.now() - newest.capturedAt >= this.intervalMs;
  }

  /** Reads the backup directory; only snapshot+manifest PAIRS are facts. */
  private async scan(): Promise<Snapshot[]> {
    const entries = await readdir(this.backupsDir, { withFileTypes: true });
    const present = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
    const snapshots: Snapshot[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = SNAPSHOT_PATTERN.exec(entry.name);
      if (!match) continue;
      const path = join(this.backupsDir, entry.name);
      const manifestName = `${entry.name}.manifest.json`;
      if (!present.has(manifestName)) continue;
      const manifest = await this.verifiedManifest(join(this.backupsDir, manifestName));
      if (!manifest) continue;
      const capturedAt = Date.parse(manifest.createdAt);
      if (!Number.isFinite(capturedAt)) continue;
      const facts = await stat(path);
      // Truncation can make a broken file look newest by mtime. Only a file
      // matching its verified byte count can displace an older recovery point.
      if (!facts.isFile() || facts.size <= 0 || facts.size !== manifest.bytes) continue;
      snapshots.push({
        path,
        mtimeMs: facts.mtimeMs,
        capturedAt,
        nameAt: Number(match[1]),
        attempt: Number(match[2] ?? 0),
        bytes: facts.size,
        ...(manifest.sha256 === undefined ? {} : { sha256: manifest.sha256 }),
        ...(typeof manifest.changeToken === 'string' ? { changeToken: manifest.changeToken } : {})
      });
    }
    // Restoring an older pair can give it the newest mtime. Retention protects
    // the newest database state; facts() reports that file's observed mtime.
    snapshots.sort(
      (left, right) =>
        right.capturedAt - left.capturedAt ||
        right.nameAt - left.nameAt ||
        right.attempt - left.attempt
    );
    return snapshots;
  }

  private async verifiedManifest(path: string): Promise<SnapshotManifest | null> {
    try {
      const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<SnapshotManifest>;
      return parsed.integrity === 'ok' &&
        typeof parsed.createdAt === 'string' &&
        parsed.diskScope === 'same-disk' &&
        (parsed.sha256 === undefined ||
          (typeof parsed.sha256 === 'string' && /^[0-9a-f]{64}$/.test(parsed.sha256)))
        ? (parsed as SnapshotManifest)
        : null;
    } catch {
      // A manifest we cannot parse proves nothing; the snapshot is not a fact.
      return null;
    }
  }

  private async createSnapshot(changeToken?: string): Promise<void> {
    const at = this.now();
    let attempt = 0;
    let path: string;
    for (;;) {
      const name =
        attempt === 0 ? `keeco-snapshot-${at}.sqlite3` : `keeco-snapshot-${at}-${attempt}.sqlite3`;
      path = join(this.backupsDir, name);
      if (!(await exists(path))) break;
      attempt += 1;
      if (attempt > 9) throw new Error('backup_sweep_name_collision');
    }
    const manifest = await this.database.verifiedBackup(path);
    const manifestPath = `${path}.manifest.json`;
    const temporary = `${manifestPath}.tmp`;
    try {
      await writeFile(
        temporary,
        `${JSON.stringify(
          {
            integrity: manifest.integrity,
            createdAt: manifest.createdAt,
            bytes: manifest.bytes,
            sha256: await snapshotDigest(path),
            schemaVersions: manifest.schemaVersions,
            ...(changeToken === undefined ? {} : { changeToken }),
            // The literal scope of THIS producer; a future offsite producer
            // writes its own manifest rather than relabeling this one.
            diskScope: 'same-disk'
          },
          null,
          2
        )}\n`,
        { mode: 0o600 }
      );
      await rename(temporary, manifestPath);
    } catch (error) {
      // Half a pair must never look like a recovery point.
      await rm(temporary, { force: true });
      await rm(path, { force: true });
      throw error;
    }
  }

  /**
   * Retention: always keep the newest verified pair; among the rest, drop
   * anything beyond `maxSnapshots` or older than `maxAgeMs`. Only files with
   * our exact naming AND a manifest are ever deleted.
   */
  private async applyRetention(): Promise<void> {
    const snapshots = await this.scan();
    const now = this.now();
    const newest = snapshots[0];
    // Older manifests have no checksum. Keep those pairs until the next verified capture.
    if (!newest?.sha256) return;
    const expired: Snapshot[] = [];
    let retainedBytes = newest.bytes;
    for (let index = 1; index < snapshots.length; index += 1) {
      const snapshot = snapshots[index]!;
      const tooMany = index >= this.maxSnapshots;
      const tooOld = now - snapshot.capturedAt > this.maxAgeMs;
      const tooLarge = retainedBytes + snapshot.bytes > this.maxBytes;
      if (!tooMany && !tooOld && !tooLarge) {
        retainedBytes += snapshot.bytes;
        continue;
      }
      expired.push(snapshot);
    }
    if (!expired.length) return;

    // A different valid SQLite database can have the same length. Check the
    // surviving bytes once, before any deletion; idle sweeps need no file hash.
    if ((await snapshotDigest(newest.path)) !== newest.sha256) {
      this.snapshots = snapshots.slice(1);
      throw new Error('backup_sweep_digest_mismatch');
    }
    for (const snapshot of expired) {
      const name = snapshot.path.slice(this.backupsDir.length + 1);
      await rm(snapshot.path, { force: true });
      await rm(join(this.backupsDir, `${name}.manifest.json`), { force: true });
      await rm(`${snapshot.path}-wal`, { force: true });
      await rm(`${snapshot.path}-shm`, { force: true });
    }
  }

  private report(error: unknown): void {
    try {
      this.onError?.(error);
    } catch {
      // A log sink that throws must not break the sweep loop.
    }
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code;
    const text = typeof code === 'string' && code !== '' ? code : error.message;
    return text.slice(0, 200);
  }
  return String(error).slice(0, 200);
}
