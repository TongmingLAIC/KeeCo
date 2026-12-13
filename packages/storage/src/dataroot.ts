import { lstatSync } from 'node:fs';
import { mkdir, statfs } from 'node:fs/promises';
import { resolve } from 'node:path';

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

/** Free-space warning thresholds consumed by entry preflight (§1: 10% / 1 GiB). */
export const PERSONAL_DATA_CAPACITY_WARN_RATIO = 0.1;
export const PERSONAL_DATA_CAPACITY_WARN_BYTES = 1024 * 1024 * 1024;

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
  readonly totalBytes: number;
  readonly warnRatio: number;
  readonly warnBytes: number;
  /** True when free space is under EITHER threshold — entry should warn, not block. */
  readonly warned: boolean;
}

/**
 * Capacity preflight over the filesystem that actually holds the data root.
 * The root directory must already exist (ensurePersonalDataLayout first);
 * failures propagate so callers never mistake a missing volume for free space.
 */
export async function measurePersonalDataCapacity(root: string): Promise<PersonalDataCapacity> {
  const stats = await statfs(resolve(root));
  const freeBytes = Number(stats.bsize) * Number(stats.bavail);
  const totalBytes = Number(stats.bsize) * Number(stats.blocks);
  return {
    freeBytes,
    totalBytes,
    warnRatio: PERSONAL_DATA_CAPACITY_WARN_RATIO,
    warnBytes: PERSONAL_DATA_CAPACITY_WARN_BYTES,
    warned:
      totalBytes > 0 &&
      (freeBytes / totalBytes < PERSONAL_DATA_CAPACITY_WARN_RATIO ||
        freeBytes < PERSONAL_DATA_CAPACITY_WARN_BYTES)
  };
}
