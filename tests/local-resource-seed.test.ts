import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  LocalResourceDirectory,
  registerLocalResourceVersions,
  type ResourceFile
} from '../apps/api/src/local-resource-directory.js';
import Fastify from 'fastify';

const files: ResourceFile[] = [
  { path: 'keeco.yaml', content: Buffer.from('kind: Plugin\n') },
  { path: 'package.json', content: Buffer.from('{"name":"seeded"}\n') },
  { path: 'dist/plugin.mjs', content: Buffer.from('export default {};\n') }
];
const actor = { tenantId: newEntityId(), userId: newEntityId(), ownerId: newEntityId() };
const id = newEntityId();
let root: string;
let db: SqliteDatabase;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-resource-seed-'));
  db = await SqliteDatabase.open(join(root, 'state.sqlite'));
});
afterEach(async () => {
  await db.close();
  await rm(root, { recursive: true, force: true });
});

/** A plugin whose first copy to disk stopped before its last files were written. */
async function interrupted(written: Record<string, string>) {
  const adopt = vi.fn(async () => ({ id: newEntityId(), version: 'other' }));
  let stopped = true;
  await registerLocalResourceVersions(Fastify(), db, async () => actor);
  const directory = await LocalResourceDirectory.open(db, {
    kind: 'plugins',
    root: join(root, 'plugins'),
    marker: (path) => /\/(?:keeco\.yaml|package\.json)$/u.test(path),
    sources: async () => [
      {
        id,
        version: 'sha256:1',
        path: 'seeded/1/keeco.yaml',
        files: async () => {
          if (stopped) throw new Error('stopped');
          return files.map((file) => ({ ...file }));
        }
      }
    ],
    adopt
  });
  await directory.refresh(actor, true);
  stopped = false;
  for (const [path, content] of Object.entries(written)) {
    await mkdir(join(root, 'plugins/seeded/1'), { recursive: true });
    await writeFile(join(root, 'plugins/seeded/1', path), content);
  }
  const errors: unknown[] = [];
  const entries = await directory.refresh(actor, true, (error) => errors.push(error));
  return { adopt, errors, entry: entries.get(id) };
}

it('finishes a first copy that was interrupted', async () => {
  const { adopt, errors, entry } = await interrupted({ 'package.json': '{"name":"seeded"}\n' });
  expect(errors).toEqual([]);
  expect(entry).toMatchObject({ state: 'available', path: 'seeded/1/keeco.yaml' });
  for (const file of files)
    expect(await readFile(join(root, 'plugins/seeded/1', file.path))).toEqual(file.content);
  expect(adopt).not.toHaveBeenCalled();
});

it('keeps a different file that is already at the path', async () => {
  const { errors, entry } = await interrupted({ 'package.json': '{"name":"mine"}\n' });
  expect(errors).toHaveLength(1);
  expect(entry?.state).toBe('seeding');
  expect(await readFile(join(root, 'plugins/seeded/1/package.json'), 'utf8')).toBe(
    '{"name":"mine"}\n'
  );
});
