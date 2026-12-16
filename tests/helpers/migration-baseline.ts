import { mkdtemp, readdir, readFile, copyFile, rm } from 'node:fs/promises';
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

/**
 * The identity rehearsals apply a few numbered files by hand over an old
 * baseline. The current store also reads the role governance basis 0368 adds
 * and writes audit ids as UUID v7 text, which 0114 remints from bigserial.
 */
export async function applyCurrentIdentityColumns(pool: Pick<Pool, 'query'>): Promise<void> {
  await pool.query(await readFile(await migrationFile('0368'), 'utf8'));
  // 0114 keeps the default several audit writers rely on; its generator is 0110's.
  const uuidV7 = /CREATE OR REPLACE FUNCTION keeco_uuid_v7\(\)[\s\S]*?\n\$\$;/.exec(
    await readFile(await migrationFile('0110'), 'utf8')
  )?.[0];
  if (!uuidV7) throw new Error('0110 no longer defines keeco_uuid_v7');
  await pool.query(uuidV7);
  await pool.query(
    `ALTER TABLE identity_audit_log ALTER COLUMN id DROP DEFAULT;
     ALTER TABLE identity_audit_log ALTER COLUMN id TYPE text USING id::text;
     ALTER TABLE identity_audit_log ALTER COLUMN id SET DEFAULT keeco_uuid_v7()::text`
  );
}
