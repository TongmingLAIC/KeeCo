import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  observeProjectTreeNode,
  planProjectDirectoryCreate,
  planProjectTreeMove,
  planProjectTreeCopy,
  projectTreeNodes
} from '../packages/plugins/src/modules/sessions/service/src/project-file-tree.js';
import { migrateProjectFileTree } from '../packages/plugins/src/modules/sessions/service/src/project-file-tree-migration.js';
import { migrateSqliteProjectFiles } from '../packages/plugins/src/modules/sessions/service/src/project-files-sqlite.js';
import { SqlProjectFileTree } from '../packages/plugins/src/modules/sessions/service/src/project-file-tree-store.js';

const file = { id: newEntityId(), path: 'src/nested/a.ts', version: 4, digest: 'source' };
const directory = { id: newEntityId(), path: 'archive', revision: 1 };
const state = { files: [file], directories: [directory] };

it('observes the whole source subtree and preserves file identity in relocation plans', () => {
  const source = observeProjectTreeNode(state, 'src');
  const move = planProjectTreeMove(state, {
    path: 'src',
    destination: 'archive/code',
    expectedRevision: source.revision
  });
  expect(move.files).toEqual([{ ...file, destination: 'archive/code/nested/a.ts' }]);
  expect(move.kind).toBe('directory');
  expect(() =>
    planProjectTreeMove(
      { ...state, files: [{ ...file, version: 5 }] },
      { path: 'src', destination: 'archive/code', expectedRevision: source.revision }
    )
  ).toThrow('已变化');
  const unrelated = {
    ...state,
    files: [...state.files, { ...file, id: newEntityId(), path: 'elsewhere.ts' }]
  };
  expect(observeProjectTreeNode(unrelated, 'src').revision).toBe(source.revision);
});

it('rejects subtree cycles, occupied destinations, absent parents and invalid descendant paths', () => {
  const source = observeProjectTreeNode(state, 'src');
  const move = (destination: string) =>
    planProjectTreeMove(state, { path: 'src', destination, expectedRevision: source.revision });
  expect(() => move('src/nested/new')).toThrow('自身内部');
  expect(() => move('archive')).toThrow('已存在');
  expect(() => move('absent/code')).toThrow('不存在');
  expect(() => move('../code')).toThrow('无效');
  const deep = Array.from({ length: 15 }, () => 'a').join('/');
  const deepState = {
    ...state,
    directories: [...state.directories, { ...directory, id: newEntityId(), path: deep }]
  };
  expect(() =>
    planProjectTreeMove(deepState, {
      path: 'src',
      destination: deep + '/code',
      expectedRevision: source.revision
    })
  ).toThrow('无效');
});

it('creates real empty directories and refuses file/directory shadowing', () => {
  expect(planProjectDirectoryCreate(state, 'src/empty')).toEqual(['src', 'src/empty']);
  expect(planProjectDirectoryCreate(state, 'archive/empty')).toEqual(['archive/empty']);
  expect(() => planProjectDirectoryCreate(state, 'src')).toThrow('已存在');
  expect(() => planProjectDirectoryCreate(state, 'src/nested/a.ts/child')).toThrow(
    '父级路径是文件'
  );
  expect(() =>
    projectTreeNodes({
      ...state,
      files: [...state.files, { ...file, id: newEntityId(), path: 'src' }]
    })
  ).toThrow('同时包含');
});

it('migrates existing SQLite files without changing identities or bytes, retaining per-path revisions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-project-tree-migration-'));
  const db = await SqliteDatabase.open(join(root, 'authority.sqlite'));
  const project = newEntityId(),
    tenant = newEntityId(),
    owner = newEntityId();
  const alive = newEntityId(),
    deleted = newEntityId();
  try {
    await db.query('CREATE TABLE projects(id TEXT PRIMARY KEY)');
    await db.query('INSERT INTO projects VALUES(?)', [project]);
    await db.migrate('project-files', 1, [
      {
        sql: `CREATE TABLE project_files(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES projects(id),path TEXT NOT NULL,version INTEGER NOT NULL,content_digest TEXT NOT NULL,content BLOB NOT NULL,size_bytes INTEGER NOT NULL,is_text INTEGER NOT NULL,written_by TEXT NOT NULL,updated_at INTEGER NOT NULL,deleted_at INTEGER,UNIQUE(tenant_id,project_id,path))`
      }
    ]);
    await db.query('INSERT INTO project_files VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', [
      alive,
      tenant,
      project,
      'src/a.ts',
      7,
      'hash',
      Buffer.from('original'),
      8,
      1,
      owner,
      100,
      null
    ]);
    await db.query('INSERT INTO project_files VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', [
      deleted,
      tenant,
      project,
      'old.ts',
      9,
      'oldhash',
      Buffer.from('retained'),
      8,
      1,
      owner,
      90,
      90
    ]);
    await migrateProjectFileTree(db);
    await migrateProjectFileTree(db);
    const rows = (await db.query('SELECT * FROM project_files ORDER BY path')).rows;
    expect(rows.map((row) => row.id)).toEqual([deleted, alive]);
    expect(Buffer.from(rows[1]!.content as Uint8Array).toString()).toBe('original');
    expect(Buffer.from(rows[0]!.content as Uint8Array).toString()).toBe('retained');
    expect(
      (await db.query('SELECT path,version FROM project_file_path_revisions ORDER BY path')).rows
    ).toEqual([
      { path: 'old.ts', version: 9 },
      { path: 'src/a.ts', version: 7 }
    ]);
    await db.query('INSERT INTO project_files VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', [
      newEntityId(),
      tenant,
      project,
      'old.ts',
      10,
      'newhash',
      Buffer.from('new'),
      3,
      1,
      owner,
      101,
      null
    ]);
    await expect(
      db.query('INSERT INTO project_files VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', [
        newEntityId(),
        tenant,
        project,
        'old.ts',
        11,
        'other',
        Buffer.from('other'),
        5,
        1,
        owner,
        102,
        null
      ])
    ).rejects.toThrow();
    expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
    const actor = { tenantId: tenant, userId: owner };
    const engine = sqliteEngine(db);
    const within = <T>(work: (tree: SqlProjectFileTree) => Promise<T>) =>
      engine.transact((tx) =>
        work(new SqlProjectFileTree(tx, actor, project, new Date().toISOString()))
      );
    const tree = {
      observe: (_actor: typeof actor, _project: string, path: string) =>
        within((t) => t.observe(path)),
      list: (_actor: typeof actor, _project: string, prefix?: string) =>
        within((t) => t.list(prefix)),
      pathVersion: (_actor: typeof actor, _project: string, path: string) =>
        within((t) => t.pathVersion(path)),
      move: (
        _actor: typeof actor,
        _project: string,
        input: Parameters<SqlProjectFileTree['move']>[0]
      ) => within((t) => t.move(input)),
      removeNode: (
        _actor: typeof actor,
        _project: string,
        input: Parameters<SqlProjectFileTree['removeNode']>[0]
      ) => within((t) => t.removeNode(input)),
      createDirectory: (_actor: typeof actor, _project: string, input: { path: string }) =>
        within((t) => t.createDirectory(input))
    };
    const target = await tree.observe(actor, project, 'old.ts');
    await tree.removeNode(actor, project, { path: 'old.ts', expectedRevision: target.revision });
    const source = await tree.observe(actor, project, 'src/a.ts');
    await tree.move(actor, project, {
      path: 'src/a.ts',
      destination: 'old.ts',
      expectedRevision: source.revision
    });
    const relocated = (
      await db.query('SELECT id,path,version FROM project_files WHERE deleted_at IS NULL')
    ).rows;
    expect(relocated).toEqual([{ id: alive, path: 'old.ts', version: 12 }]);
    expect(await tree.pathVersion(actor, project, 'src/a.ts')).toBe(8);
    expect((await tree.list(actor, project, 'src')).entries).toEqual([]);
    await expect(
      tree.move(actor, project, {
        path: 'old.ts',
        destination: 'src/other.ts',
        expectedRevision: source.revision
      })
    ).rejects.toThrow('已变化');

    await tree.createDirectory(actor, project, { path: 'archive/nested/empty' });
    expect((await tree.list(actor, project, 'archive/nested')).entries).toEqual([
      { name: 'empty', kind: 'directory', version: null, sizeBytes: null }
    ]);
    const identities = (
      await db.query("SELECT id FROM project_directories WHERE path LIKE 'archive%' ORDER BY id")
    ).rows;
    const folder = await tree.observe(actor, project, 'archive');
    await tree.move(actor, project, {
      path: 'archive',
      destination: 'code',
      expectedRevision: folder.revision
    });
    expect(
      (await db.query("SELECT id FROM project_directories WHERE path LIKE 'code%' ORDER BY id"))
        .rows
    ).toEqual(identities);
    expect((await tree.list(actor, project, 'code/nested')).entries[0]?.name).toBe('empty');
    const deleteFolder = await tree.observe(actor, project, 'code');
    await tree.createDirectory(actor, project, { path: 'code/new' });
    await expect(
      tree.removeNode(actor, project, { path: 'code', expectedRevision: deleteFolder.revision })
    ).rejects.toThrow('已变化');
    const fresh = await tree.observe(actor, project, 'code');
    await tree.removeNode(actor, project, { path: 'code', expectedRevision: fresh.revision });
    expect((await tree.list(actor, project)).entries.map((entry) => entry.name)).toEqual([
      'old.ts',
      'src'
    ]);

    const before = (await db.query('SELECT id,content FROM project_files ORDER BY id')).rows;
    await migrateSqliteProjectFiles(db);
    await migrateSqliteProjectFiles(db);
    expect((await db.query('SELECT id,content FROM project_files ORDER BY id')).rows).toEqual(
      before
    );
    expect(
      (await db.query('SELECT updated_at,deleted_at FROM project_files WHERE id=?', [deleted])).rows
    ).toEqual([{ updated_at: '1970-01-01T00:00:00.090Z', deleted_at: '1970-01-01T00:00:00.090Z' }]);
    expect(
      (
        await db.query(
          `SELECT count(*) AS n FROM project_files WHERE typeof(updated_at)<>'text'
            UNION ALL SELECT count(*) FROM project_directories WHERE typeof(updated_at)<>'text'`
        )
      ).rows
    ).toEqual([{ n: 0 }, { n: 0 }]);
    await expect(
      db.query(
        `INSERT INTO project_files SELECT ?,tenant_id,project_id,path,version+1,content_digest,content,size_bytes,is_text,written_by,updated_at,NULL
          FROM project_files WHERE id=?`,
        [newEntityId(), alive]
      )
    ).rejects.toThrow();
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('checks resulting copy quotas and includes implied and empty directories without mutating source', () => {
  const sized = {
    ...state,
    files: [{ ...file, sizeBytes: 8 }],
    directories: [...state.directories, { id: newEntityId(), path: 'src/empty', revision: 1 }]
  };
  const input = {
    path: 'src',
    destination: 'archive/copied',
    expectedRevision: observeProjectTreeNode(sized, 'src').revision
  };
  expect(planProjectTreeCopy(sized, input).directoryPaths.sort()).toEqual([
    'archive/copied',
    'archive/copied/empty',
    'archive/copied/nested'
  ]);
  expect(observeProjectTreeNode(sized, 'src').revision).toBe(input.expectedRevision);
  const full = {
    ...sized,
    files: Array.from({ length: 2000 }, (_, index) => ({
      ...file,
      id: newEntityId(),
      path: `files/${index}.txt`,
      sizeBytes: 1
    }))
  };
  expect(() =>
    planProjectTreeCopy(full, {
      path: 'files/0.txt',
      destination: 'copied.txt',
      expectedRevision: observeProjectTreeNode(full, 'files/0.txt').revision
    })
  ).toThrow('超过上限');
  const large = { ...sized, files: [{ ...file, sizeBytes: 1024 * 1024 + 1 }] };
  expect(() =>
    planProjectTreeCopy(large, {
      ...input,
      expectedRevision: observeProjectTreeNode(large, 'src').revision
    })
  ).toThrow('超过上限');
  const total = {
    ...sized,
    files: Array.from({ length: 32 }, (_, index) => ({
      ...file,
      id: newEntityId(),
      path: `files/${index}.txt`,
      sizeBytes: 1024 * 1024
    }))
  };
  expect(() =>
    planProjectTreeCopy(total, {
      path: 'files/0.txt',
      destination: 'copied.txt',
      expectedRevision: observeProjectTreeNode(total, 'files/0.txt').revision
    })
  ).toThrow('超过上限');
});
