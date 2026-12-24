import { hostPluginBinding } from './helpers/host-plugin.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { sqliteProjects } from '@keeco/plugins/sessions';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('uses the same conditional tree API for real directories and persisted project files, including restart', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-tree-api-')));
  const directory = join(root, 'repository');
  await mkdir(directory);
  const key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_tree_api'
    },
    personal: { dataRoot: join(root, 'data'), workspaceRoot: join(root, 'workspaces') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    admissionRuns: true,
    hostKey: {
      id: 'isolated-tree-key',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated-tree-key', key }),
      historical: async () => null,
      close: async () => {},
      chooseProjectDirectory: async () => directory
    }
  };
  let runtime = await startPersonalLocal(config, options);
  try {
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-tree-api'
    });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_tree_api=${bootstrap.token}`
    };
    const post = (url: string, payload: object) =>
      runtime.app.inject({ method: 'POST', url, payload, headers });
    const get = (url: string) => runtime.app.inject({ url, headers });
    const selection = (await post('/api/v1/projects/local-folder/choose', {})).json().selection;
    const local = await post('/api/v1/projects/local-folder/create', {
      name: 'Tree',
      commandKey: 'tree-local',
      selectionToken: selection.token
    });
    expect(local.statusCode, local.body).toBe(200);
    const persisted = await sqliteProjects(runtime.runtime.context.sqliteDatabase).create(
      { tenantId: bootstrap.owner.tenantId, userId: bootstrap.owner.userId },
      { name: 'Tree', description: '', commandKey: 'tree-persisted' }
    );
    expect(persisted.localFolder).toBeUndefined();
    for (const project of [persisted, local.json().project]) {
      const base = `/api/v1/projects/${project.id}/files`;
      const anonymous = await runtime.app.inject({
        url: base + '/changes',
        headers: { host: '127.0.0.1' }
      });
      expect(anonymous.statusCode).toBe(401);
      const observation = (await get(base + '/changes')).json();
      if (project.id === local.json().project.id) {
        expect(['starting', 'watching']).toContain(observation.state);
        expect(observation.revision).toMatch(/^[0-9a-f]+:\d+$/);
        expect(JSON.stringify(observation)).not.toContain(directory);
      } else expect(observation).toEqual({ state: 'periodic', revision: null });

      const empty = await post(base + '/directories', { path: 'src/empty' });
      expect(empty.statusCode, empty.body).toBe(200);
      expect((await get(base + '?prefix=src/empty')).json().entries).toEqual([]);
      const written = await post(base + '/write', {
        path: 'src/a.ts',
        content: 'original',
        expectedVersion: 0
      });
      expect(written.statusCode, written.body).toBe(200);
      const oldVersion = written.json().file.version;
      const observe = async (path: string) => {
        const response = await get(base + '/node?path=' + encodeURIComponent(path));
        expect(response.statusCode, response.body).toBe(200);
        return response.json().revision as string;
      };
      const observed = await observe('src');
      await post(base + '/directories', { path: 'src/later' });
      expect(
        (
          await post(base + '/move', {
            path: 'src',
            destination: 'lib',
            expectedRevision: observed
          })
        ).statusCode
      ).toBe(409);
      const fresh = await observe('src');
      const moved = await post(base + '/move', {
        path: 'src',
        destination: 'lib',
        expectedRevision: fresh
      });
      expect(moved.statusCode, moved.body).toBe(200);
      expect((await get(base + '/entry?path=lib/a.ts')).json().text).toBe('original');
      expect((await get(base + '?prefix=lib/empty')).json().entries).toEqual([]);
      expect((await get(base + '/entry?path=src/a.ts')).statusCode).toBe(404);
      await post(base + '/write', {
        path: 'src/a.ts',
        content: 'new resource',
        expectedVersion: 0
      });
      expect(
        (
          await post(base + '/write', {
            path: 'src/a.ts',
            content: 'stale edit',
            expectedVersion: oldVersion
          })
        ).statusCode
      ).toBe(409);
      const destination = await observe('lib/a.ts');
      expect(
        (
          await post(base + '/move', {
            path: 'lib/a.ts',
            destination: 'src/a.ts',
            expectedRevision: destination
          })
        ).statusCode
      ).toBe(409);
      expect((await get(base + '/entry?path=src/a.ts')).json().text).toBe('new resource');
      const copyRevision = await observe('lib');
      const copy = await post(base + '/copy', {
        path: 'lib',
        destination: 'duplicate',
        expectedRevision: copyRevision
      });
      expect(copy.statusCode, copy.body).toBe(200);
      expect(copy.json()).toMatchObject({
        source: 'lib',
        destination: 'duplicate',
        kind: 'directory'
      });
      expect((await get(base + '/entry?path=duplicate/a.ts')).json().text).toBe('original');
      expect((await get(base + '?prefix=duplicate/empty')).json().entries).toEqual([]);
      expect(await observe('lib')).toBe(copyRevision);
      if (project.id === persisted.id) {
        const db = runtime.runtime.context.sqliteDatabase;
        const rows = (
          await db.query(
            "SELECT id,path FROM project_files WHERE project_id=? AND path IN ('lib/a.ts','duplicate/a.ts') AND deleted_at IS NULL",
            [project.id]
          )
        ).rows;
        expect(rows).toHaveLength(2);
        expect(rows[0]!.id).not.toBe(rows[1]!.id);
        for (const row of rows)
          expect(row.id).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
          );
        await db.query(
          "CREATE TEMP TRIGGER reject_copy BEFORE INSERT ON project_files WHEN NEW.path='failed-copy/a.ts' BEGIN SELECT RAISE(ABORT, 'isolated copy failure'); END"
        );
        try {
          expect(
            (
              await post(base + '/copy', {
                path: 'lib',
                destination: 'failed-copy',
                expectedRevision: copyRevision
              })
            ).statusCode
          ).toBe(500);
          expect((await get(base + '/node?path=failed-copy')).statusCode).toBe(404);
          expect(
            (
              await db.query(
                "SELECT id FROM project_directories WHERE project_id=? AND path LIKE 'failed-copy%'",
                [project.id]
              )
            ).rows
          ).toEqual([]);
        } finally {
          await db.query('DROP TRIGGER reject_copy');
        }
      }

      expect(
        (
          await post(base + '/copy', {
            path: 'lib',
            destination: 'duplicate',
            expectedRevision: copyRevision
          })
        ).statusCode
      ).toBe(409);
      expect(
        (
          await post(base + '/copy', {
            path: 'lib',
            destination: 'lib/nested',
            expectedRevision: copyRevision
          })
        ).statusCode
      ).toBe(400);
      const duplicateVersion = (await get(base + '/entry?path=duplicate/a.ts')).json().file.version;
      await post(base + '/remove', { path: 'duplicate/a.ts', expectedVersion: duplicateVersion });
      const recopy = await post(base + '/copy', {
        path: 'lib/a.ts',
        destination: 'duplicate/a.ts',
        expectedRevision: await observe('lib/a.ts')
      });
      expect(recopy.statusCode, recopy.body).toBe(200);
      expect(
        (
          await post(base + '/write', {
            path: 'duplicate/a.ts',
            content: 'stale editor',
            expectedVersion: duplicateVersion
          })
        ).statusCode
      ).toBe(409);
      const beforeDelete = await observe('lib');
      await post(base + '/write', { path: 'lib/new.ts', content: 'later', expectedVersion: 0 });
      expect(
        (await post(base + '/remove-node', { path: 'lib', expectedRevision: beforeDelete }))
          .statusCode
      ).toBe(409);
      expect(
        (
          await post(base + '/copy', {
            path: 'lib',
            destination: 'stale-copy',
            expectedRevision: beforeDelete
          })
        ).statusCode
      ).toBe(409);
      expect((await get(base + '/node?path=stale-copy')).statusCode).toBe(404);
      const deleted = await post(base + '/remove-node', {
        path: 'lib',
        expectedRevision: await observe('lib')
      });
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect(
        (await get(base)).json().entries.map((entry: { name: string }) => entry.name)
      ).not.toContain('lib');
      expect(
        (
          await runtime.app.inject({
            method: 'POST',
            url: base + '/directories',
            payload: { path: 'unauthorized' }
          })
        ).statusCode
      ).toBe(403);
    }
    expect(await readFile(join(directory, 'src/a.ts'), 'utf8')).toBe('new resource');
    await writeFile(join(directory, 'src/.env'), 'private');
    const protectedNode = await get(
      `/api/v1/projects/${local.json().project.id}/files/node?path=src`
    );
    expect(protectedNode.statusCode).toBe(400);
    await runtime.close();
    runtime = await startPersonalLocal(config, options);
    await expect.poll(() => hostPluginBinding(runtime!, 'projects')).toBeTruthy();
    const base = `/api/v1/projects/${persisted.id}`;
    const migrated = (await get(base)).json().project;
    expect(migrated.localFolder).toBeDefined();
    expect(await readFile(join(migrated.localFolder.path, 'src/a.ts'), 'utf8')).toBe(
      'new resource'
    );
    const again = await get(`${base}/files/entry?path=src/a.ts`);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().text).toBe('new resource');
    expect((await get(`${base}/files/entry?path=duplicate/a.ts`)).json().text).toBe('original');
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);
