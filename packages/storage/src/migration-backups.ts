import { lstat, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export interface MigrationBackupRecord {
  version: 1;
  database: string;
  integrity: 'ok';
  state: 'pending' | 'committed';
  kind?: 'baseline' | 'step';
  scope?: 'initial-schema';
  createdAt: number;
  bytes: number;
}

export async function recordMigrationBackup(directory: string, record: MigrationBackupRecord) {
  const target = join(directory, 'migration.json');
  await writeFile(`${target}.tmp`, JSON.stringify(record), { mode: 0o600 });
  await rename(`${target}.tmp`, target);
}

/** Only our verified, committed batches are disposable. Unknown/failed batches survive. */
export async function pruneMigrationBackups(
  database: string,
  activeDirectory: string,
  limits = { count: 3, bytes: 256 * 1024 * 1024, ageMs: 30 * 86400_000 },
  now = Date.now()
): Promise<void> {
  const parent = dirname(database);
  const prefix = `${basename(database)}.migration-`;
  const candidates: { directory: string; record: MigrationBackupRecord }[] = [];
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const directory = join(parent, entry.name);
    try {
      const names = await readdir(directory);
      if (
        names.some(
          (name) =>
            !['before.sqlite', 'before.sqlite-wal', 'before.sqlite-shm', 'migration.json'].includes(
              name
            )
        )
      )
        continue;
      if ((await lstat(join(directory, 'migration.json'))).isSymbolicLink()) continue;
      const record = JSON.parse(
        await readFile(join(directory, 'migration.json'), 'utf8')
      ) as MigrationBackupRecord;
      const file = await lstat(join(directory, 'before.sqlite'));
      if (
        record.version !== 1 ||
        record.database !== database ||
        record.integrity !== 'ok' ||
        record.state !== 'committed' ||
        !Number.isFinite(record.createdAt) ||
        !file.isFile() ||
        file.size !== record.bytes
      )
        continue;
      candidates.push({ directory, record });
    } catch {
      /* Missing or incomplete recovery evidence is never permission to delete. */
    }
  }
  candidates.sort((a, b) => b.record.createdAt - a.record.createdAt);
  // Keep upgrade starting points as well as the latest individual step. This
  // permits restoring the prior schema set, not just a partially upgraded set.
  const protectedDirectories = new Set([
    activeDirectory,
    ...candidates
      .filter((item) => item.record.kind === 'baseline')
      .slice(0, 2)
      .map((item) => item.directory)
  ]);
  candidates.sort(
    (a, b) =>
      Number(protectedDirectories.has(b.directory)) -
        Number(protectedDirectories.has(a.directory)) || b.record.createdAt - a.record.createdAt
  );
  let retained = 0;
  let bytes = 0;
  for (const [index, item] of candidates.entries()) {
    const keep =
      protectedDirectories.has(item.directory) ||
      index === 0 ||
      (retained < limits.count &&
        bytes + item.record.bytes <= limits.bytes &&
        now - item.record.createdAt <= limits.ageMs);
    if (keep) {
      retained++;
      bytes += item.record.bytes;
      continue;
    }
    await rm(item.directory, { recursive: true });
  }
}
