import { pgProjectFiles } from '@keeco/session';
import { checkProjectFileStore } from './helpers/project-file-store-contract.js';
import { checkSharedProjectFile } from '../scripts/acceptance/project-file-contract.mjs';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { createProjectFileToolsAccess, pgProjectFileToolStorage } from '@keeco/execution-plane';
import { buildApp } from '../apps/api/src/app.js';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
describePg('project file workspace: conditional writes, search and tool access', () => {
  it('enforces path/size bounds, versioned conflicts and per-call ownership', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw Error('Dedicated test database required');
    const schema = 'pfiles_' + randomBytes(8).toString('hex');
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-pfiles-'));
    const connection = new URL(config.database.connectionString);
    connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
    const database = { ...config.database, schema, connectionString: connection.toString() };
    const pool = createPool(database, () => {});
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await migrateTestSchema(pool, schema);
      api = await buildApp(
        configSchema.parse({
          database,
          artifacts: { directory },
          identity: { cookieName: 'keeco_' + schema },
          secrets: { masterKey: randomBytes(32).toString('base64') },
          logging: { level: 'silent' }
        })
      );
      const app = api.app;
      async function register(email: string) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'Isolated-files-password-123' }
        });
        expect(response.statusCode, response.body).toBe(201);
        const cookies = response.headers['set-cookie'];
        const cookie = (Array.isArray(cookies) ? cookies[0] : cookies)!.split(';')[0]!;
        const {
          rows: [user]
        } = await pool.query<{ id: string; tenant_id: string }>(
          'SELECT id,tenant_id FROM identity_users WHERE email=$1',
          [email]
        );
        return { headers: { cookie }, actor: { tenantId: user!.tenant_id, userId: user!.id } };
      }
      const owner = await register('files-owner@example.test');
      const other = await register('files-other@example.test');
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: owner.headers,
        payload: { name: '编码项目', description: '文件工作区', commandKey: 'create' }
      });
      expect(created.statusCode, created.body).toBe(200);
      const project = created.json().project;
      const base = '/api/v1/projects/' + project.id + '/files';

      async function startSession(text: string, withProject = true) {
        const draft = await app.inject({
          method: 'POST',
          url: '/api/v1/session-drafts',
          headers: owner.headers
        });
        expect(draft.statusCode).toBe(201);
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/session-inputs',
          headers: owner.headers,
          payload: {
            submissionToken: draft.json().submissionToken,
            ...(withProject ? { projectId: project.id } : {}),
            text,
            kind: 'context'
          }
        });
        expect(response.statusCode, response.body).toBe(200);
        return response.json().sessionId as string;
      }
      const currentSession = await startSession('当前会话');

      const write = (payload: Record<string, unknown>, headers = owner.headers) =>
        app.inject({ method: 'POST', url: base + '/write', headers, payload });
      const readEntry = (query: string, headers = owner.headers) =>
        app.inject({ url: base + '/entry?' + query, headers });
      const listing = (query = '', headers = owner.headers) =>
        app.inject({ url: base + (query ? '?' + query : ''), headers });

      const node = async (path: string) => {
        const response = await app.inject({
          url: base + '/node?path=' + encodeURIComponent(path),
          headers: owner.headers
        });
        expect(response.statusCode, response.body).toBe(200);
        return response.json().revision as string;
      };
      const treeCommand = (suffix: string, payload: object) =>
        app.inject({ method: 'POST', url: base + suffix, headers: owner.headers, payload });
      expect((await treeCommand('/directories', { path: 'empty/nested' })).statusCode).toBe(200);
      expect((await listing('prefix=empty/nested')).json().entries).toEqual([]);
      const before = await node('empty');
      await treeCommand('/directories', { path: 'empty/new' });
      expect(
        (
          await treeCommand('/move', {
            path: 'empty',
            destination: 'renamed',
            expectedRevision: before
          })
        ).statusCode
      ).toBe(409);
      expect(
        (
          await treeCommand('/move', {
            path: 'empty',
            destination: 'renamed',
            expectedRevision: await node('empty')
          })
        ).statusCode
      ).toBe(200);
      const initialPath = await write({
        path: 'renamed/a.ts',
        content: 'identity',
        expectedVersion: 0
      });
      expect(initialPath.statusCode, initialPath.body).toBe(200);
      const oldId = (
        await pool.query('SELECT id FROM project_files WHERE project_id=$1 AND path=$2', [
          project.id,
          'renamed/a.ts'
        ])
      ).rows[0]!.id;
      expect(
        (
          await treeCommand('/move', {
            path: 'renamed/a.ts',
            destination: 'renamed/b.ts',
            expectedRevision: await node('renamed/a.ts')
          })
        ).statusCode
      ).toBe(200);
      expect(
        (
          await pool.query('SELECT id FROM project_files WHERE project_id=$1 AND path=$2', [
            project.id,
            'renamed/b.ts'
          ])
        ).rows[0]!.id
      ).toBe(oldId);
      await write({ path: 'renamed/a.ts', content: 'new', expectedVersion: 0 });
      expect(
        (
          await write({
            path: 'renamed/a.ts',
            content: 'stale',
            expectedVersion: initialPath.json().file.version
          })
        ).statusCode
      ).toBe(409);
      const copyRevision = await node('renamed');
      const copied = await treeCommand('/copy', {
        path: 'renamed',
        destination: 'duplicate',
        expectedRevision: copyRevision
      });
      expect(copied.statusCode, copied.body).toBe(200);
      expect((await listing('prefix=duplicate/nested')).json().entries).toEqual([]);
      expect((await readEntry('path=duplicate/b.ts')).json().text).toBe('identity');
      const copiedId = (
        await pool.query('SELECT id FROM project_files WHERE project_id=$1 AND path=$2', [
          project.id,
          'duplicate/b.ts'
        ])
      ).rows[0]!.id;
      expect(copiedId).not.toBe(oldId);
      expect(copiedId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      expect(await node('renamed')).toBe(copyRevision);
      expect(
        (
          await treeCommand('/copy', {
            path: 'renamed',
            destination: 'duplicate',
            expectedRevision: copyRevision
          })
        ).statusCode
      ).toBe(409);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: base + '/copy',
            headers: other.headers,
            payload: { path: 'renamed', destination: 'denied', expectedRevision: copyRevision }
          })
        ).statusCode
      ).toBe(403);
      await treeCommand('/remove-node', {
        path: 'duplicate',
        expectedRevision: await node('duplicate')
      });
      expect(
        (
          await treeCommand('/remove-node', {
            path: 'renamed',
            expectedRevision: await node('renamed')
          })
        ).statusCode
      ).toBe(200);
      // Unauthenticated reads never reach the store.
      expect((await app.inject({ url: base })).statusCode).toBe(401);

      // Create, read back, digest.
      const first = await write({ path: 'README.md', content: '# 项目\n说明', expectedVersion: 0 });
      expect(first.statusCode, first.body).toBe(200);
      const readme = first.json().file;
      expect(readme).toMatchObject({ path: 'README.md', version: 1, lifecycle: 'alive' });
      const read = await readEntry('path=README.md');
      expect(read.statusCode, read.body).toBe(200);
      const entry = read.json();
      expect(entry.formatClass).toBe('text');
      expect(entry.text).toBe('# 项目\n说明');
      expect(entry.totalCharacters).toBe(7);
      expect(entry.file.digest).toBe(readme.digest);

      // Nested paths imply directories; one level per listing.
      expect(
        (
          await write({
            path: 'src/index.ts',
            content: 'const a = 1;\n// TODO: fix\nconst b = 2;\n',
            expectedVersion: 0
          })
        ).statusCode
      ).toBe(200);
      expect(
        (
          await write({
            path: 'src/lib/util.ts',
            content: 'export const x = 1;\n',
            expectedVersion: 0
          })
        ).statusCode
      ).toBe(200);
      const root = await listing();
      expect(root.statusCode).toBe(200);
      expect(root.json().entries).toEqual([
        { name: 'README.md', kind: 'file', version: 1, sizeBytes: 15 },
        { name: 'src', kind: 'directory', version: null, sizeBytes: null }
      ]);
      const src = await listing('prefix=src');
      expect(src.json().entries.map((e: { name: string }) => e.name)).toEqual(['index.ts', 'lib']);
      expect((await listing('prefix=src/lib')).json().entries[0]).toMatchObject({
        name: 'util.ts',
        kind: 'file',
        version: 1
      });

      // Invalid paths are rejected without any write.
      for (const bad of ['../escape.txt', '/abs.txt', 'src//x.ts', 'bad\\path', 'src/x/', '.']) {
        const response = await write({ path: bad, content: 'x', expectedVersion: 0 });
        expect(response.statusCode, `${bad}: ${response.body}`).toBe(400);
      }

      // Conditional writes: 0 must be new, N must be current.
      const exists = await write({ path: 'README.md', content: 'other', expectedVersion: 0 });
      expect(exists.statusCode).toBe(409);
      expect(exists.json().error.code).toBe('project_file_exists');
      const updated = await write({
        path: 'README.md',
        content: '# 项目\n新说明',
        expectedVersion: 1
      });
      expect(updated.statusCode, updated.body).toBe(200);
      expect(updated.json().file).toMatchObject({ path: 'README.md', version: 2 });
      const stale = await write({ path: 'README.md', content: 'stale', expectedVersion: 1 });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error.code).toBe('project_file_version_conflict');
      expect(stale.json().error.message).toContain('当前版本 2');
      const missing = await write({ path: 'new.txt', content: 'x', expectedVersion: 3 });
      expect(missing.statusCode).toBe(404);
      // Concurrent creates of one path: exactly one wins.
      const concurrent = await Promise.all([
        write({ path: 'race.txt', content: 'winner', expectedVersion: 0 }),
        write({ path: 'race.txt', content: 'winner', expectedVersion: 0 })
      ]);
      expect(concurrent.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      // Per-file size cap.
      const large = await write({
        path: 'large.txt',
        content: 'x'.repeat(1_048_577),
        expectedVersion: 0
      });
      expect(large.statusCode).toBe(413);

      // Anchor edits: unique, ambiguous, replaceAll, no match, stale version.
      const edit = (payload: Record<string, unknown>) =>
        app.inject({ method: 'POST', url: base + '/edit', headers: owner.headers, payload });
      const unique = await edit({
        path: 'src/index.ts',
        oldString: 'const a = 1;',
        newString: 'const a = 2;',
        expectedVersion: 1,
        replaceAll: false
      });
      expect(unique.statusCode, unique.body).toBe(200);
      expect(unique.json()).toMatchObject({ replacements: 1, file: { version: 2 } });
      await write({ path: 'dups.txt', content: 'x=1\ny=2\nx=1\n', expectedVersion: 0 });
      const ambiguous = await edit({
        path: 'dups.txt',
        oldString: 'x=1',
        newString: 'x=2',
        expectedVersion: 1,
        replaceAll: false
      });
      expect(ambiguous.statusCode).toBe(409);
      expect(ambiguous.json().error.code).toBe('project_file_edit_ambiguous');
      expect(ambiguous.json().error.message).toContain('2 次');
      const all = await edit({
        path: 'dups.txt',
        oldString: 'x=1',
        newString: 'x=2',
        expectedVersion: 1,
        replaceAll: true
      });
      expect(all.json()).toMatchObject({ replacements: 2, file: { version: 2 } });
      expect((await readEntry('path=dups.txt')).json().text).toBe('x=2\ny=2\nx=2\n');
      expect(
        (
          await edit({
            path: 'dups.txt',
            oldString: '不存在',
            newString: 'y',
            expectedVersion: 2,
            replaceAll: false
          })
        ).json().error.code
      ).toBe('project_file_edit_no_match');
      expect(
        (
          await edit({
            path: 'dups.txt',
            oldString: 'x=2',
            newString: 'x=3',
            expectedVersion: 1,
            replaceAll: false
          })
        ).json().error.code
      ).toBe('project_file_version_conflict');

      // Search: case-insensitive, line/column, prefix scoping, literal %.
      await write({ path: 'notes.md', content: '进度 50% 完成\n', expectedVersion: 0 });
      const hits = await app.inject({
        url: base + '/search?query=' + encodeURIComponent('todo'),
        headers: owner.headers
      });
      expect(hits.statusCode, hits.body).toBe(200);
      const search = hits.json();
      expect(search.hits).toHaveLength(1);
      expect(search.hits[0]).toMatchObject({
        path: 'src/index.ts',
        line: 2,
        column: 4,
        excerpt: '// TODO: fix'
      });
      const literal = await app.inject({
        url: base + '/search?query=' + encodeURIComponent('50% 完成'),
        headers: owner.headers
      });
      expect(literal.json().hits).toEqual([
        { path: 'notes.md', line: 1, column: 4, excerpt: '进度 50% 完成' }
      ]);
      const scoped = await app.inject({
        url: base + '/search?query=' + encodeURIComponent('x=2') + '&prefix=src',
        headers: owner.headers
      });
      expect(scoped.json().hits).toHaveLength(0);

      // Read paging follows material bodies: bounded pages with nextOffset.
      await write({ path: 'long.txt', content: 'y'.repeat(25_000), expectedVersion: 0 });
      const page1 = await readEntry('path=long.txt');
      expect(page1.json().text).toHaveLength(20_000);
      expect(page1.json().nextOffset).toBe(20_000);
      const page2 = await readEntry('path=long.txt&offset=20000');
      expect(page2.json().text).toHaveLength(5_000);
      expect(page2.json().nextOffset).toBeNull();

      // Tombstone remove stays idempotent and keeps versions monotonic.
      const removed = await app.inject({
        method: 'POST',
        url: base + '/remove',
        headers: owner.headers,
        payload: { path: 'README.md', expectedVersion: 2 }
      });
      expect(removed.statusCode, removed.body).toBe(200);
      expect(removed.json().file).toMatchObject({
        path: 'README.md',
        lifecycle: 'deleted',
        version: 3
      });
      const removedAgain = await app.inject({
        method: 'POST',
        url: base + '/remove',
        headers: owner.headers,
        payload: { path: 'README.md', expectedVersion: 3 }
      });
      expect(removedAgain.statusCode).toBe(200);
      expect((await readEntry('path=README.md')).statusCode).toBe(404);
      expect((await listing()).json().entries.map((e: { name: string }) => e.name)).not.toContain(
        'README.md'
      );
      const recreated = await write({ path: 'README.md', content: '重建', expectedVersion: 0 });
      expect(recreated.json().file).toMatchObject({ version: 4, lifecycle: 'alive' });

      // Tools: session-scoped access, honest conflicts, no cross-identity reach.
      const tools = createProjectFileToolsAccess(pgProjectFileToolStorage(pool));
      await checkProjectFileStore(
        pgProjectFiles(pool),
        tools,
        owner.actor,
        project.id,
        currentSession
      );
      const toolContext = { actor: owner.actor, sessionId: currentSession };
      await tools.mkdir({ ...toolContext, path: 'tool-tree/empty' });
      await tools.write({
        ...toolContext,
        path: 'tool-tree/main.ts',
        content: 'tool bytes',
        expectedVersion: 0
      });
      const toolSource = await tools.observe({ ...toolContext, path: 'tool-tree' });
      await tools.copy({
        ...toolContext,
        path: 'tool-tree',
        destination: 'tool-copy',
        expectedRevision: toolSource.revision
      });
      expect((await tools.list({ ...toolContext, prefix: 'tool-copy' })).entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'empty', kind: 'directory' }),
          expect.objectContaining({ name: 'main.ts', kind: 'file' })
        ])
      );
      await expect(
        tools.copy({
          ...toolContext,
          actor: other.actor,
          path: 'tool-tree',
          destination: 'denied-copy',
          expectedRevision: toolSource.revision
        })
      ).rejects.toThrow();
      await tools.mkdir({ ...toolContext, path: 'tool-tree/new' });
      await expect(
        tools.remove_node({
          ...toolContext,
          path: 'tool-tree',
          expectedRevision: toolSource.revision
        })
      ).rejects.toThrow('project_file_version_conflict');
      const toolCopy = await tools.observe({ ...toolContext, path: 'tool-copy' });
      await tools.move({
        ...toolContext,
        path: 'tool-copy',
        destination: 'tool-moved',
        expectedRevision: toolCopy.revision
      });
      expect(
        await tools.read({ ...toolContext, path: 'tool-moved/main.ts', offset: 0 })
      ).toMatchObject({ text: 'tool bytes' });
      for (const path of ['tool-tree', 'tool-moved']) {
        const current = await tools.observe({ ...toolContext, path });
        await tools.remove_node({ ...toolContext, path, expectedRevision: current.revision });
        await expect(tools.observe({ ...toolContext, path })).rejects.toThrow(
          'project_file_not_found'
        );
      }
      const toolList = await tools.list({
        actor: owner.actor,
        sessionId: currentSession,
        prefix: 'src'
      });
      expect(toolList).toMatchObject({ projectId: project.id });
      expect((toolList.entries as { name: string }[]).map((entry) => entry.name)).toEqual([
        'index.ts',
        'lib'
      ]);
      const toolRead = await tools.read({
        actor: owner.actor,
        sessionId: currentSession,
        path: 'src/index.ts',
        offset: 0
      });
      expect(toolRead).toMatchObject({ formatClass: 'text' });
      if (toolRead.formatClass !== 'text') throw new Error('Expected text file');
      expect(toolRead.text as string).toContain('const a = 2;');
      const toolWrite = await tools.write({
        actor: owner.actor,
        sessionId: currentSession,
        path: 'src/new.ts',
        content: 'export const z = 3;\n',
        expectedVersion: 0
      });
      expect((toolWrite.file as { version: number }).version).toBe(1);
      await expect(
        tools.write({
          actor: owner.actor,
          sessionId: currentSession,
          path: 'src/new.ts',
          content: 'conflict',
          expectedVersion: 0
        })
      ).rejects.toThrow('project_file_exists');
      const unlinked = await startSession('未关联会话', false);
      await expect(
        tools.read({ actor: owner.actor, sessionId: unlinked, path: 'README.md', offset: 0 })
      ).rejects.toThrow('project_session_required');
      await expect(tools.list({ actor: other.actor, sessionId: currentSession })).rejects.toThrow(
        'project_session_required'
      );

      // Ownership on the API surface: the second account sees nothing.
      expect((await listing('', other.headers)).statusCode).toBe(403);
      expect(
        (await write({ path: 'their.txt', content: 'x', expectedVersion: 0 }, other.headers))
          .statusCode
      ).toBe(403);

      // Cross-project copy uses separate ownership checks and new destination identities.
      const targetResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: owner.headers,
        payload: { name: '复制目标', commandKey: 'transfer-destination' }
      });
      expect(targetResponse.statusCode, targetResponse.body).toBe(200);
      const target = targetResponse.json().project;
      await treeCommand('/directories', { path: 'transfer/empty' });
      await write({ path: 'transfer/a.txt', content: 'original', expectedVersion: 0 });
      const sourceRevision = await node('transfer');
      const transfer = (destination: string, headers = owner.headers) =>
        app.inject({
          method: 'POST',
          url: base + '/copy-to-project',
          headers,
          payload: {
            path: 'transfer',
            destination,
            targetProjectId: target.id,
            expectedRevision: sourceRevision
          }
        });
      expect((await transfer('copied', other.headers)).statusCode).toBe(403);
      const foreignTarget = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: other.headers,
        payload: { name: '另一个账号的项目', commandKey: 'foreign-transfer-target' }
      });
      expect(foreignTarget.statusCode).toBe(200);
      const foreignCopy = await app.inject({
        method: 'POST',
        url: base + '/copy-to-project',
        headers: owner.headers,
        payload: {
          path: 'transfer',
          destination: 'denied',
          targetProjectId: foreignTarget.json().project.id,
          expectedRevision: sourceRevision
        }
      });
      expect(foreignCopy.statusCode).toBe(403);
      expect(
        (
          await pool.query('SELECT id FROM project_files WHERE project_id=$1', [
            foreignTarget.json().project.id
          ])
        ).rowCount
      ).toBe(0);
      const imported = await transfer('copied');
      expect(imported.statusCode, imported.body).toBe(200);
      const copiedRows = (
        await pool.query(
          'SELECT id,project_id,path,content FROM project_files WHERE project_id=ANY($1) AND path=ANY($2) AND deleted_at IS NULL',
          [
            [project.id, target.id],
            ['transfer/a.txt', 'copied/a.txt']
          ]
        )
      ).rows;
      expect(copiedRows).toHaveLength(2);
      expect(new Set(copiedRows.map((row) => row.id)).size).toBe(2);
      expect(copiedRows.every((row) => row.content.toString() === 'original')).toBe(true);
      expect(
        (
          await app.inject({
            url: `/api/v1/projects/${target.id}/files?prefix=copied/empty`,
            headers: owner.headers
          })
        ).json().entries
      ).toEqual([]);
      expect((await transfer('copied')).statusCode).toBe(409);
      await write({ path: 'transfer/a.txt', content: 'new source', expectedVersion: 1 });
      expect((await transfer('stale')).statusCode).toBe(409);
      expect(
        (await app.inject({ url: `/api/v1/projects/${target.id}/files`, headers: owner.headers }))
          .json()
          .entries.map((entry: { name: string }) => entry.name)
      ).toEqual(['copied']);

      const client = async (url: string, body?: Record<string, unknown>) => {
        const response = await app.inject(
          body === undefined
            ? { url, headers: owner.headers }
            : { method: 'POST', url, headers: owner.headers, payload: body }
        );
        return { status: response.statusCode, data: response.json() };
      };
      await checkSharedProjectFile(project.id, client, client);

      // Archived projects refuse writes but keep reads.
      const archived = await app.inject({
        method: 'POST',
        url: '/api/v1/projects/' + project.id + '/update',
        headers: owner.headers,
        payload: {
          expectedRevision: project.revision,
          name: '编码项目',
          description: '文件工作区',
          lifecycle: 'archived'
        }
      });
      expect(archived.statusCode, archived.body).toBe(200);
      const blocked = await write({ path: 'after.txt', content: 'x', expectedVersion: 0 });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().error.message).toContain('归档');
      expect((await listing()).statusCode).toBe(200);
      expect((await readEntry('path=README.md')).statusCode).toBe(200);
      await expect(
        tools.write({
          actor: owner.actor,
          sessionId: currentSession,
          path: 'after.txt',
          content: 'x',
          expectedVersion: 0
        })
      ).rejects.toThrow('project_archived');

      // Account closure purges the workspace alongside the project.
      const closed = await app.inject({
        method: 'POST',
        url: '/api/v1/account/close',
        headers: owner.headers,
        payload: { currentPassword: 'Isolated-files-password-123', confirmation: 'close-account' }
      });
      expect(closed.statusCode, closed.body).toBe(200);
      expect(
        (await pool.query('SELECT 1 FROM project_files WHERE tenant_id=$1', [owner.actor.tenantId]))
          .rowCount
      ).toBe(0);
    } finally {
      try {
        await api?.app.close();
      } finally {
        try {
          await pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
        } finally {
          await pool.end();
          rmSync(directory, { recursive: true, force: true });
        }
      }
    }
  }, 120_000);
});
