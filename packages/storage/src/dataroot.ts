import { lstatSync } from 'node:fs';
import { lstat, mkdir, opendir, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { SqliteDatabase } from './sqlite.js';

export interface PersonalDataLayout {
  readonly root: string;
  readonly databaseFile: string;
  readonly artifactsDir: string;
  readonly templatesDir: string;
  readonly pluginsDir: string;
  readonly skillsDir: string;
  readonly agentsDir: string;
  readonly objectsDir: string;
  readonly documentVersionsRoot: string;
  readonly workDir: string;
  readonly cacheDir: string;
  readonly backupsDir: string;
  readonly logsDir: string;
}

/**
 * Disk headroom policy (feat/disk-policy, replaces the §1 10%-of-volume ratio).
 *
 * WHY per-project absolute bytes instead of a volume percentage: KeeCo's own
 * footprint (~130 MB dataRoot on a personal machine) is independent of the
 * disk it happens to live on. A ratio line harasses large volumes (a 200 GB
 * disk demanded 20 GB free while the project needed a rounding error) and
 * under-protects small ones. The requirement is therefore derived from what
 * the project itself occupies, clamped to hard bounds:
 *
 *   minFreeBytes = clamp(2 × dataRootBytes, 1 GiB, 32 GiB)
 *
 * - multiplier 2: covers the host's own largest self-created consumer — a
 *   same-disk verified backup snapshot (S23) — plus live growth between
 *   sweeps. Headroom is sized against what THIS project can write next.
 * - floor 1 GiB: absolute minimum working set even for a fresh project
 *   (SQLite WAL checkpoints, temp spill, one staging snapshot). Matches the
 *   previous absolute warn line, so small disks lose no protection.
 * - ceiling 32 GiB: the clamp that keeps a grown dataRoot from dragging the
 *   requirement up with it until it starves the volume — threshold growth
 *   decouples from project growth by construction.
 */
export const PERSONAL_DISK_POLICY_MIN_FREE_FLOOR_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const PERSONAL_DISK_POLICY_MIN_FREE_CEILING_BYTES = 32 * 1024 * 1024 * 1024; // 32 GiB
/**
 * Critical escalation floor: a quarter of the requirement stops being
 * meaningful below this, but SQLite still needs burst room (WAL checkpoint
 * can transiently demand tens of MB) — below 256 MiB free the volume can no
 * longer absorb even one staging snapshot, whatever the project size.
 */
export const PERSONAL_DISK_POLICY_CRITICAL_FLOOR_BYTES = 256 * 1024 * 1024; // 256 MiB
/**
 * warn/critical write reservation cap (EC-08): never reserve more than a
 * quarter of what is actually free (the OS and other processes keep the rest)
 * and never more than one SQLite burst budget. Only ever set when the tier is
 * not `ok`, so a healthy volume keeps admission fully open.
 */
export const PERSONAL_DISK_POLICY_WRITE_RESERVATION_MAX_BYTES = 256 * 1024 * 1024; // 256 MiB

export type PersonalDiskTier = 'ok' | 'warn' | 'critical';

export interface PersonalDiskPolicyLimits {
  readonly minFreeFloorBytes: number;
  readonly minFreeCeilingBytes: number;
}

/**
 * Shape of the optional `personal.diskPolicy` config block (zod-inferred:
 * explicit `| undefined` keeps assignability under exactOptionalPropertyTypes).
 */
export interface PersonalDiskPolicyInput {
  readonly minFreeFloorBytes?: number | undefined;
  readonly minFreeCeilingBytes?: number | undefined;
}

export const PERSONAL_DISK_POLICY_DEFAULT_LIMITS: PersonalDiskPolicyLimits = {
  minFreeFloorBytes: PERSONAL_DISK_POLICY_MIN_FREE_FLOOR_BYTES,
  minFreeCeilingBytes: PERSONAL_DISK_POLICY_MIN_FREE_CEILING_BYTES
};

/**
 * Resolves optional config overrides (personal.diskPolicy) onto the defaults.
 * Throws on nonsense instead of clamping silently: a floor above the ceiling
 * is a configuration error, not a preference.
 */
export function resolvePersonalDiskPolicyLimits(
  policy?: PersonalDiskPolicyInput,
  defaults: PersonalDiskPolicyLimits = PERSONAL_DISK_POLICY_DEFAULT_LIMITS
): PersonalDiskPolicyLimits {
  const limits: PersonalDiskPolicyLimits = {
    minFreeFloorBytes: policy?.minFreeFloorBytes ?? defaults.minFreeFloorBytes,
    minFreeCeilingBytes: policy?.minFreeCeilingBytes ?? defaults.minFreeCeilingBytes
  };
  assertPersonalDiskPolicyLimits(limits);
  return limits;
}

function assertPersonalDiskPolicyLimits(limits: PersonalDiskPolicyLimits): void {
  for (const [name, value] of Object.entries(limits) as [
    keyof PersonalDiskPolicyLimits,
    number
  ][]) {
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new TypeError(`personal.diskPolicy.${name} must be a positive safe integer`);
  }
  if (limits.minFreeFloorBytes > limits.minFreeCeilingBytes)
    throw new TypeError(
      'personal.diskPolicy.minFreeFloorBytes must not exceed minFreeCeilingBytes'
    );
}

/**
 * Pure core of the model: `clamp(2 × dataDirBytes, floor, ceiling)`.
 * `dataDirBytes` is the measured dataRoot occupancy (see
 * measurePersonalDataCapacity — data/, objects/, backups/ and the rest all
 * count: they write to the same volume).
 */
export function computePersonalDiskMinFreeBytes(
  dataDirBytes: number,
  limits: PersonalDiskPolicyLimits = PERSONAL_DISK_POLICY_DEFAULT_LIMITS
): number {
  if (!Number.isSafeInteger(dataDirBytes) || dataDirBytes < 0)
    throw new TypeError('dataDirBytes must be a non-negative safe integer');
  assertPersonalDiskPolicyLimits(limits);
  return Math.min(limits.minFreeCeilingBytes, Math.max(limits.minFreeFloorBytes, 2 * dataDirBytes));
}

export interface PersonalDiskClassification {
  readonly tier: PersonalDiskTier;
  /** clamp(2 × dataDirBytes, floor, ceiling) — the warn line. */
  readonly minFreeBytes: number;
  /** max(256 MiB, 0.25 × minFreeBytes) — the critical line under the warn line. */
  readonly criticalBelowBytes: number;
}

/**
 * Tier classification. `warn`: free < minFreeBytes. `critical`:
 * free < max(256 MiB, 0.25 × minFreeBytes). Both are strict `<`, checked
 * critical first (critical is a strict subset of warn by construction:
 * minFree ≥ 1 GiB ⇒ 0.25 × minFree ≤ minFree).
 */
export function classifyPersonalDiskCapacity(
  input: { readonly freeBytes: number; readonly dataDirBytes: number },
  limits: PersonalDiskPolicyLimits = PERSONAL_DISK_POLICY_DEFAULT_LIMITS
): PersonalDiskClassification {
  const { freeBytes, dataDirBytes } = input;
  if (!Number.isSafeInteger(freeBytes) || freeBytes < 0)
    throw new TypeError('freeBytes must be a non-negative safe integer');
  const minFreeBytes = computePersonalDiskMinFreeBytes(dataDirBytes, limits);
  const criticalBelowBytes = Math.min(
    minFreeBytes,
    Math.max(PERSONAL_DISK_POLICY_CRITICAL_FLOOR_BYTES, Math.floor(minFreeBytes / 4))
  );
  const tier: PersonalDiskTier =
    freeBytes < criticalBelowBytes ? 'critical' : freeBytes < minFreeBytes ? 'warn' : 'ok';
  return { tier, minFreeBytes, criticalBelowBytes };
}

/**
 * EC-08 reservation value for a tier: `ok` reserves nothing (0 disables
 * admission); warn/critical reserve min(256 MiB, ⌊free/4⌋) so mutating
 * batches preflight against real headroom without ever claiming most of it.
 */
export function computePersonalDiskWriteReservationBytes(
  tier: PersonalDiskTier,
  freeBytes: number
): number {
  if (tier === 'ok') return 0;
  if (!Number.isSafeInteger(freeBytes) || freeBytes < 0)
    throw new TypeError('freeBytes must be a non-negative safe integer');
  return Math.min(PERSONAL_DISK_POLICY_WRITE_RESERVATION_MAX_BYTES, Math.floor(freeBytes / 4));
}

/**
 * Wiring seam for the SQLite owner assembly point (EC-08): applies the
 * preflight's reservation to the real owner database. Callers must invoke it
 * AFTER boot migrations — the reservation admits mutating batches against
 * free space, and the boot's own migrations must never be gated by it.
 */
export function applyPersonalDiskWriteReservation(
  database: SqliteDatabase,
  capacity: PersonalDiskPreflight
): void {
  if (capacity.tier === 'ok') return; // healthy volume: stay 0 / disabled
  if (capacity.writeReservationBytes > 0)
    database.setWriteReservation(capacity.writeReservationBytes);
}

function existingLayoutEntry(path: string, directory = false) {
  try {
    const info = lstatSync(path);
    if (directory ? !info.isDirectory() : !info.isFile())
      throw new Error(`Unexpected personal data entry: ${path}`);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function resolvePersonalDataRoot(root: string): PersonalDataLayout {
  if (!root.trim()) throw new Error('Personal data root must be a non-empty path');
  const base = resolve(root);
  const artifactsDir = resolve(base, 'artifacts');
  const databaseFile = resolve(base, 'keeco.sqlite3');
  const previousDatabase = resolve(base, 'data', 'keeco.sqlite3');
  const previousObjects = resolve(base, 'objects');
  // Opening an existing profile must retain its original SQLite owner and blob keys.
  const legacy = existingLayoutEntry(previousDatabase);
  if (legacy && existingLayoutEntry(databaseFile))
    throw new Error(
      'The personal data root contains two SQLite databases. Choose one data layout before opening KeeCo.'
    );
  return {
    root: base,
    databaseFile: legacy ? previousDatabase : databaseFile,
    artifactsDir,
    templatesDir: resolve(base, 'templates'),
    pluginsDir: resolve(base, 'plugins'),
    skillsDir: resolve(base, 'skills'),
    agentsDir: resolve(base, 'agents'),
    objectsDir:
      legacy && existingLayoutEntry(previousObjects, true)
        ? previousObjects
        : resolve(artifactsDir, '.blobs'),
    documentVersionsRoot: legacy ? resolve(base, 'data') : resolve(artifactsDir, '.revisions'),
    workDir: resolve(base, 'work'),
    cacheDir: resolve(base, 'cache'),
    backupsDir: resolve(base, 'backups'),
    logsDir: resolve(base, 'logs')
  };
}

/** Creates the layout directories (owner-only). Idempotent. */
export async function ensurePersonalDataLayout(layout: PersonalDataLayout): Promise<void> {
  const parent = resolve(layout.root, 'data');
  await Promise.all(
    [
      parent,
      layout.artifactsDir,
      layout.templatesDir,
      layout.pluginsDir,
      layout.skillsDir,
      layout.agentsDir,
      layout.objectsDir,
      layout.workDir,
      layout.cacheDir,
      layout.backupsDir,
      layout.logsDir
    ].map((directory) => mkdir(directory, { recursive: true, mode: 0o700 }))
  );
}

export interface PersonalDataCapacity {
  readonly freeBytes: number;
  /** Volume size — observation only, NEVER a judgment input (no ratio lines). */
  readonly totalBytes: number;
  /** Measured dataRoot occupancy (files under the layout, symlinks excluded). */
  readonly dataDirBytes: number;
  /**
   * False when the bounded scan hit its entry/time budget and the sum is a
   * lower bound. The tier still computes from the partial sum: the 1 GiB
   * floor is unconditional and the 32 GiB ceiling caps the runaway case, so
   * a truncated scan can only ever relax the warn line for already-huge
   * projects — and the flag is surfaced so no caller can miss it.
   */
  readonly dataDirBytesComplete: boolean;
  readonly tier: PersonalDiskTier;
  readonly minFreeBytes: number;
  readonly criticalBelowBytes: number;
  /** EC-08 reservation derived from the tier; 0 keeps admission disabled. */
  readonly writeReservationBytes: number;
  /**
   * Compat projection for the local-performance diagnostics consumers
   * (`tier !== 'ok'`): the ratio-based meaning is gone, the field survives
   * so existing observers keep rendering one honest boolean.
   */
  readonly warned: boolean;
}

/** Scan budget for the occupancy walk — same bounds as local-performance. */
const DATA_ROOT_SCAN_ENTRY_LIMIT = 50_000;
const DATA_ROOT_SCAN_TIME_BUDGET_MS = 1_500;

async function measureDataRootBytes(root: string): Promise<{
  bytes: number;
  complete: boolean;
}> {
  const deadline = performance.now() + DATA_ROOT_SCAN_TIME_BUDGET_MS;
  const pending: string[] = [root];
  let bytes = 0;
  let count = 0;
  while (pending.length) {
    if (++count > DATA_ROOT_SCAN_ENTRY_LIMIT || performance.now() > deadline)
      return { bytes, complete: false };
    const path = pending.pop()!;
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      // A file that vanished mid-scan genuinely contributes nothing now —
      // not a degraded measurement. Any other error is a real I/O failure
      // and propagates (never mistaken for free space).
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw error;
    }
    if (info.isSymbolicLink()) continue; // never leave the data root
    if (info.isDirectory()) {
      for await (const entry of await opendir(path)) pending.push(join(path, entry.name));
    } else if (info.isFile()) bytes += info.size;
  }
  return { bytes, complete: true };
}

async function personalVolume(root: string, policy?: PersonalDiskPolicyInput) {
  const path = resolve(root);
  const stats = await statfs(path);
  const limits = resolvePersonalDiskPolicyLimits(policy);
  const freeBytes = stats.bsize * stats.bavail;
  const totalBytes = stats.bsize * stats.blocks;
  return { path, limits, freeBytes, totalBytes };
}

export type PersonalDiskPreflight =
  PersonalDataCapacity | { readonly tier: 'ok'; readonly writeReservationBytes: 0 };

export async function preflightPersonalDisk(
  root: string,
  policy?: PersonalDiskPolicyInput
): Promise<PersonalDiskPreflight> {
  const volume = await personalVolume(root, policy);
  const { freeBytes, limits } = volume;
  // Even the largest data root cannot raise either threshold above the ceiling.
  if (Number.isSafeInteger(freeBytes) && freeBytes >= limits.minFreeCeilingBytes)
    return { tier: 'ok', writeReservationBytes: 0 };
  return measureCapacity(volume);
}

export async function measurePersonalDataCapacity(
  root: string,
  policy?: PersonalDiskPolicyInput
): Promise<PersonalDataCapacity> {
  return measureCapacity(await personalVolume(root, policy));
}

async function measureCapacity(
  volume: Awaited<ReturnType<typeof personalVolume>>
): Promise<PersonalDataCapacity> {
  const { path, freeBytes, totalBytes, limits } = volume;
  const { bytes: dataDirBytes, complete: dataDirBytesComplete } = await measureDataRootBytes(path);
  const { tier, minFreeBytes, criticalBelowBytes } = classifyPersonalDiskCapacity(
    { freeBytes, dataDirBytes },
    limits
  );
  return {
    freeBytes,
    totalBytes,
    dataDirBytes,
    dataDirBytesComplete,
    tier,
    minFreeBytes,
    criticalBelowBytes,
    writeReservationBytes: computePersonalDiskWriteReservationBytes(tier, freeBytes),
    warned: tier !== 'ok'
  };
}
