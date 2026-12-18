import { mkdtemp, readdir, copyFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Pool } from 'pg';
import { migrate } from '@keeco/storage';

/**
 * Migration rehearsal support (root, round 19).
 *
 * Several PG rehearsal suites prove "real baseline → legacy data → forward
 * migration" by applying a candidate SQL on top of `migrations/`. Once root
 * promotes a candidate to a numbered migration, the full directory would
 * apply it twice. `migrateBaselineBefore` runs exactly the numbered files
 * below `version` (e.g. `'0040'`) so the suite keeps rehearsing the upgrade
 * from the pre-promotion world, and `migrationFile` points at the promoted
 * file so the rehearsal applies the very SQL production will run.
 *
 * The temporary directory is only a filtered copy; nothing under `migrations/`
 * is modified.
 */
export async function migrateBaselineBefore(
  pool: Pool,
  version: string,
  schema: string
): Promise<string[]> {
  if (!/^\d{4}$/.test(version)) throw new Error(`Invalid migration version: ${version}`);
  const source = resolve('migrations');
  const dir = await mkdtemp(join(tmpdir(), 'keeco-baseline-'));
  try {
    const names = (await readdir(source)).filter(
      (name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name) && name.slice(0, 4) < version
    );
    await Promise.all(names.map((name) => copyFile(join(source, name), join(dir, name))));
    return await migrate(pool, dir, schema);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Absolute path of the numbered migration starting with `version`. */
export async function migrationFile(version: string): Promise<string> {
  const source = resolve('migrations');
  const match = (await readdir(source)).find((name) => name.startsWith(`${version}_`));
  if (!match) throw new Error(`No migration with version ${version}`);
  return join(source, match);
}

// Keep the permission matrix pinned while exercising today's account, role and audit stores.
export async function migrateIdentityStoreDependencies(
  pool: Pool,
  baseline: '0040' | '0049' | '0050',
  alreadyApplied: readonly string[] = []
): Promise<void> {
  for (const version of [
    '0041',
    '0044',
    '0073',
    '0076',
    '0079',
    '0110',
    '0112',
    '0113',
    '0114',
    '0368',
    '0730'
  ]) {
    if (version > baseline && !alreadyApplied.includes(version))
      await pool.query(await readFile(await migrationFile(version), 'utf8'));
  }
}

export async function applyCurrentIdentityColumns(pool: Pick<Pool, 'query'>): Promise<void> {
  for (const version of ['0110', '0368'])
    await pool.query(await readFile(await migrationFile(version), 'utf8'));
}
