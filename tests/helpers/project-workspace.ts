import { spawn, execFileSync } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { cleanupProjectSandboxes } from '../../packages/execution-plane/src/project-sandbox.js';
import { boundedTestDatabase, migrateTestSchema } from './bounded-test-database.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  ProjectWorkspaceManager,
  createProjectGitToolsAccess,
  createProjectProcessToolsAccess,
  projectWorkspaceDirectory,
  workspaceGitAvailable
} from '@keeco/execution-plane';
import { pgProjectFiles, pgProjects } from '@keeco/plugins/sessions';
import { projectWorkspaceFacts } from '@keeco/session';
import { buildApp } from '../../apps/api/src/app.js';
import { mkDockerMountableDir } from './docker-mountable.js';
import type { RunRecord } from '@keeco/agent-runtime';
import { gitWorkbenchTools } from '../../packages/plugins/src/modules/git/git-workbench-tools.js';

const describePg = existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
  ? describe
  : describe.skip;
const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const execPath = 'node'; // Executables belong to the project runtime image, not the API host.

export type ProjectWorkspaceGroup = 'files' | 'git' | 'recovery';

const workspaceScenarioNames = {
  files: 'materializes and syncs the database-authoritative tree with guarded recovery',
  git: 'keeps API and native Git operations on the database-authoritative tree',
  recovery: 'recovers interrupted commands and preserves authorized execution history'
};

// Partition only at independent fixture boundaries. Each command/conflict/recovery
// sequence stays ordered inside its own real Docker workspace.
export function projectWorkspaceTests(group: ProjectWorkspaceGroup) {
  describePg('project workspace: materialization, process sync-back, git and facts', () => {
    // Every partition owns its schema, accounts, attachments and Docker workspace.
    // Commands and recovery polls keep their existing deadlines under host load.
    it(
      workspaceScenarioNames[group],
      async () => {
        const config = await loadConfig(
          process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
        );
        if (!config.database) throw Error('Dedicated test database required');
        const schema = 'pws_' + randomBytes(8).toString('hex');
        const directory = mkdtempSync(resolve(tmpdir(), 'keeco-pws-'));
        // Bind-mounted into the project sandbox container, so it must be
        // docker-mountable on this machine — see the helper.
        const workspaceRoot = mkDockerMountableDir('keeco-pws-tree');
        const database = boundedTestDatabase(config.database, schema);
        const pool = createPool(database, () => {});
        let api: Awaited<ReturnType<typeof buildApp>> | undefined;
        try {
          await migrateTestSchema(pool, schema);
          api = await buildApp(
            configSchema.parse({
              database,
              artifacts: { directory },
              projects: { workspacesDirectory: workspaceRoot },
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
              payload: { email, password: 'Isolated-workspace-password-123' }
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
          const owner = await register('workspace-owner@example.test');
          const other = await register('workspace-other@example.test');
          const created = await app.inject({
            method: 'POST',
            url: '/api/v1/projects',
            headers: owner.headers,
            payload: { name: '执行项目', description: '进程与 Git', commandKey: 'create' }
          });
          expect(created.statusCode, created.body).toBe(200);
          const project = created.json().project;

          async function startSession(text: string, headers = owner.headers, withProject = true) {
            const draft = await app.inject({
              method: 'POST',
              url: '/api/v1/session-drafts',
              headers
            });
            expect(draft.statusCode).toBe(201);
            const response = await app.inject({
              method: 'POST',
              url: '/api/v1/session-inputs',
              headers,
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
          const sessionId = await startSession('工作区会话');

          const files = '/api/v1/projects/' + project.id + '/files';
          const writeFile = (path: string, content: string, expectedVersion: number) =>
            app
              .inject({
                method: 'POST',
                url: files + '/write',
                headers: owner.headers,
                payload: { path, content, expectedVersion }
              })
              .then((response) => {
                expect(response.statusCode, response.body).toBe(200);
                return response.json().file;
              });
          await writeFile('README.md', '# 项目\n执行工作区\n', 0);
          await writeFile('src/app.ts', 'export const value = 1;\n', 0);
          await writeFile('AGENTS.md', '# 指令\n根目录说明。\n', 0);
          await writeFile('src/AGENTS.md', '# 指令\nsrc 目录说明。\n', 0);
          await writeFile('conflict.txt', 'base\n', 0);
          await writeFile('delete-me.txt', '删除我\n', 0);

          const workspace = ProjectWorkspaceManager.forPostgres(pool, { directory: workspaceRoot });
          const access = createProjectProcessToolsAccess(workspace);
          const gitAccess = createProjectGitToolsAccess(workspace);
          const call = { actor: owner.actor, sessionId };
          const tree = projectWorkspaceDirectory(workspaceRoot, owner.actor.tenantId, project.id);
          async function waitForMarker(name: string) {
            const deadline = Date.now() + 20_000;
            while (!existsSync(resolve(tree, '.keeco', name))) {
              if (Date.now() > deadline) throw new Error('Command did not start');
              await sleep(50);
            }
          }

          const fileOwner = pgProjectFiles(pool);
          const recoveryUrl = `/api/v1/projects/${project.id}/workspace/recovery`;
          async function recoveryReview() {
            const response = await app.inject({ url: recoveryUrl, headers: owner.headers });
            expect(response.statusCode, response.body).toBe(200);
            return response.json();
          }
          async function recoveryResolve(
            path: string,
            action = 'keep-project',
            extra: Record<string, unknown> = {}
          ) {
            const review = await recoveryReview();
            return app.inject({
              method: 'POST',
              url: recoveryUrl + '/resolve',
              headers: owner.headers,
              payload: { path, action, revision: review.revision, ...extra }
            });
          }

          if (group === 'files') {
            const mkdir = (path: string) =>
              fileOwner.createDirectory(owner.actor, project.id, { path });
            const list = (prefix: string) => fileOwner.list(owner.actor, project.id, prefix);
            await mkdir('empty/nested');
            const directories = await access.run({
              ...call,
              cwd: 'empty',
              command: [
                execPath,
                '-e',
                "const fs=require('fs');if(fs.readdirSync('nested').length)throw Error('not empty');fs.mkdirSync('generated/child',{recursive:true});fs.writeFileSync('generated/output.txt','generated bytes');console.log(process.cwd())"
              ]
            });
            expect(directories.exitCode, directories.stderr.text).toBe(0);
            expect(directories.stdout.text).toContain('/workspace/empty');
            expect(directories.workspace.createdDirectories).toEqual([
              'empty/generated',
              'empty/generated/child'
            ]);
            expect((await list('empty/generated/child')).entries).toEqual([]);
            expect(directories.workspace.createdFiles).toEqual(['empty/generated/output.txt']);
            expect(
              await fileOwner.read(owner.actor, project.id, 'empty/generated/output.txt')
            ).toMatchObject({ text: 'generated bytes' });
            const baselineLog = await gitAccess.gitLog({ ...call, limit: 5 });
            expect(baselineLog.ok, JSON.stringify(baselineLog)).toBe(true);
            expect(baselineLog.entries).toEqual([
              expect.stringContaining('KeeCo workspace baseline')
            ]);
            const directoryRemoved = await access.run({
              ...call,
              command: [execPath, '-e', "require('fs').rmSync('empty',{recursive:true})"]
            });
            expect(directoryRemoved.workspace.removedDirectories).toEqual(
              expect.arrayContaining([
                'empty',
                'empty/nested',
                'empty/generated',
                'empty/generated/child'
              ])
            );
            expect((await list('')).entries.map((entry) => entry.name)).not.toContain('empty');

            // Capture directory identity before a user moves it out and back. Path
            // equality alone must not authorize writes from the earlier execution.
            await mkdir('guarded');
            const baseline = await fileOwner.snapshotForWorkspace(owner.actor, project.id);
            const guarded = await fileOwner.observeNode(owner.actor, project.id, 'guarded');
            await fileOwner.move(owner.actor, project.id, {
              path: 'guarded',
              destination: 'away',
              expectedRevision: guarded.revision
            });
            const away = await fileOwner.observeNode(owner.actor, project.id, 'away');
            await fileOwner.move(owner.actor, project.id, {
              path: 'away',
              destination: 'guarded',
              expectedRevision: away.revision
            });
            await expect(
              fileOwner.store(owner.actor, project.id, {
                path: 'guarded/stale.txt',
                content: Buffer.from('stale'),
                expectedVersion: 0,
                workspaceParents: baseline.directories
              })
            ).rejects.toMatchObject({ code: 'project_file_version_conflict' });
            expect((await list('guarded')).entries).toEqual([]);

            await expect(
              fileOwner.syncWorkspaceDirectory(owner.actor, project.id, {
                path: 'guarded',
                expected: null,
                parents: []
              })
            ).rejects.toMatchObject({ code: 'project_file_exists' });
            await expect(
              fileOwner.syncWorkspaceDirectory(owner.actor, project.id, {
                path: 'guarded/child',
                expected: null,
                parents: baseline.directories
              })
            ).rejects.toMatchObject({ code: 'project_file_version_conflict' });
            expect((await list('guarded')).entries).toEqual([]);
            await writeFile('legacy/entry.txt', 'legacy hierarchy', 0);
            await pool.query('DELETE FROM project_directories WHERE project_id=$1 AND path=$2', [
              project.id,
              'legacy'
            ]);
            const upgradedSnapshot = await fileOwner.snapshotForWorkspace(owner.actor, project.id);
            expect(
              upgradedSnapshot.directories.find((entry) => entry.path === 'legacy')?.id
            ).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
            expect(
              upgradedSnapshot.files
                .find((entry) => entry.path === 'legacy/entry.txt')
                ?.content.toString()
            ).toBe('legacy hierarchy');

            await mkdir('moving');
            const movedRun = access.run({
              ...call,
              command: [
                execPath,
                '-e',
                "const fs=require('fs');fs.writeFileSync('.keeco/moving-started','1');setTimeout(()=>fs.writeFileSync('moving/generated.txt','command output'),2000)"
              ]
            });
            await waitForMarker('moving-started');
            const beforeMove = await fileOwner.observeNode(owner.actor, project.id, 'moving');
            await fileOwner.move(owner.actor, project.id, {
              path: 'moving',
              destination: 'moved',
              expectedRevision: beforeMove.revision
            });
            const movedResult = await movedRun;
            expect(movedResult.workspace.conflicts).toContainEqual({
              path: 'moving',
              reason: 'database_moved'
            });
            expect((await list('')).entries.map((entry) => entry.name)).not.toContain('moving');
            expect((await list('moved')).entries).toEqual([]);
            expect(existsSync(resolve(tree, 'moving/generated.txt'))).toBe(true);
            expect(
              (await app.inject({ url: recoveryUrl, headers: other.headers })).statusCode
            ).toBe(403);
            await expect(
              access.run({ ...call, command: [execPath, '-e', 'process.exit(0)'] })
            ).rejects.toMatchObject({ code: 'project_conflict' });
            const movedPreview = await app.inject({
              url: recoveryUrl + '/entry?path=moving%2Fgenerated.txt',
              headers: owner.headers
            });
            expect(movedPreview.statusCode, movedPreview.body).toBe(200);
            expect(
              (
                await app.inject({
                  url: recoveryUrl + '/entry?path=moving%2Fgenerated.txt',
                  headers: other.headers
                })
              ).statusCode
            ).toBe(403);
            expect(
              (
                await app.inject({
                  method: 'POST',
                  url: recoveryUrl + '/resolve',
                  headers: other.headers,
                  payload: {
                    path: 'moving',
                    revision: movedPreview.json().revision,
                    action: 'keep-project'
                  }
                })
              ).statusCode
            ).toBe(403);
            expect(
              (
                await app.inject({
                  url:
                    recoveryUrl +
                    '/download?path=moving%2Fgenerated.txt&revision=' +
                    movedPreview.json().revision,
                  headers: other.headers
                })
              ).statusCode
            ).toBe(403);

            expect(movedPreview.json().execution.text).toBe('command output');
            const downloaded = await app.inject({
              url:
                recoveryUrl +
                '/download?path=moving%2Fgenerated.txt&revision=' +
                movedPreview.json().revision,
              headers: owner.headers
            });
            expect(downloaded.statusCode).toBe(200);
            expect(downloaded.rawPayload.toString()).toBe('command output');
            expect(
              (
                await recoveryResolve('moving/generated.txt', 'save-copy', {
                  destination: 'recovered-output.txt'
                })
              ).statusCode
            ).toBe(200);
            expect(
              await fileOwner.read(owner.actor, project.id, 'recovered-output.txt')
            ).toMatchObject({
              text: 'command output'
            });
            expect((await recoveryResolve('moving')).statusCode).toBe(200);
            expect((await recoveryReview()).entries).toEqual([]);
            expect(existsSync(resolve(tree, 'moving'))).toBe(false);

            await mkdir('concurrent');
            const deleteDirectory = access.run({
              ...call,
              command: [
                execPath,
                '-e',
                "const fs=require('fs');fs.writeFileSync('.keeco/dir-delete-started','1');setTimeout(()=>fs.rmdirSync('concurrent'),2000)"
              ]
            });
            await waitForMarker('dir-delete-started');
            await writeFile('concurrent/keep.txt', 'user addition', 0);
            const deletion = await deleteDirectory;
            expect(deletion.workspace.conflicts).toContainEqual({
              path: 'concurrent',
              reason: 'database_moved'
            });
            expect((await list('concurrent')).entries.map((entry) => entry.name)).toEqual([
              'keep.txt'
            ]);
            expect((await recoveryResolve('concurrent')).statusCode).toBe(200);

            // A command creates a file; sync-back imports it through the same store.
            const generated = await access.run({
              ...call,
              command: [
                execPath,
                '-e',
                "require('fs').writeFileSync('generated.txt','from process')"
              ]
            });
            expect(generated.exitCode).toBe(0);
            expect(generated.workspace.createdFiles).toEqual(['generated.txt']);
            const generatedRead = await app.inject({
              url: files + '/entry?path=generated.txt',
              headers: owner.headers
            });
            expect(generatedRead.statusCode).toBe(200);
            expect(generatedRead.json().text).toBe('from process');

            // A database write landing mid-command surfaces as an honest conflict.
            const conflictRun = access.run({
              ...call,
              command: [
                execPath,
                '-e',
                "require('fs').writeFileSync('.keeco/edit-started','1');setTimeout(()=>require('fs').writeFileSync('conflict.txt','disk side'),2000)"
              ]
            });
            await waitForMarker('edit-started');
            await writeFile('conflict.txt', 'database moved\n', 1);
            const conflicted = await conflictRun;
            expect(conflicted.exitCode).toBe(0);
            expect(conflicted.workspace.conflicts).toEqual([
              { path: 'conflict.txt', reason: 'database_moved', databaseVersion: 2 }
            ]);

            const conflictPreview = await app.inject({
              url: recoveryUrl + '/entry?path=conflict.txt',
              headers: owner.headers
            });
            expect(conflictPreview.json()).toMatchObject({
              execution: { text: 'disk side' },
              current: { text: 'database moved\n', version: 2 }
            });
            await writeFile('conflict.txt', 'changed after preview', 2);
            const staleRecovery = await recoveryResolve('conflict.txt', 'use-execution', {
              expectedVersion: 2
            });
            expect(staleRecovery.statusCode).toBe(409);
            expect((await recoveryReview()).entries).toHaveLength(1);
            expect(
              (await recoveryResolve('conflict.txt', 'use-execution', { expectedVersion: 3 }))
                .statusCode
            ).toBe(200);
            expect(await fileOwner.read(owner.actor, project.id, 'conflict.txt')).toMatchObject({
              text: 'disk side',
              file: { version: 4 }
            });

            await writeFile('delete-conflict.txt', 'base', 0);
            const deleteConflict = access.run({
              ...call,
              command: [
                execPath,
                '-e',
                "require('fs').writeFileSync('.keeco/delete-started','1');setTimeout(()=>require('fs').unlinkSync('delete-conflict.txt'),2000)"
              ]
            });
            await waitForMarker('delete-started');
            await writeFile('delete-conflict.txt', 'new database version', 1);
            expect((await deleteConflict).workspace.conflicts).toContainEqual({
              path: 'delete-conflict.txt',
              reason: 'database_moved',
              databaseVersion: 2
            });
            expect(
              (
                await app.inject({
                  url: files + '/entry?path=delete-conflict.txt',
                  headers: owner.headers
                })
              ).json().text
            ).toBe('new database version');

            expect((await recoveryResolve('delete-conflict.txt')).statusCode).toBe(200);

            await writeFile('remove-race.txt', 'base', 0);
            const removeRace = access.run({
              ...call,
              command: [
                execPath,
                '-e',
                "require('fs').writeFileSync('.keeco/remove-started','1');setTimeout(()=>require('fs').writeFileSync('remove-race.txt','disk version'),2000)"
              ]
            });
            await waitForMarker('remove-started');
            expect(
              (
                await app.inject({
                  method: 'POST',
                  url: files + '/remove',
                  headers: owner.headers,
                  payload: { path: 'remove-race.txt', expectedVersion: 1 }
                })
              ).statusCode
            ).toBe(200);
            expect((await removeRace).workspace.conflicts).toContainEqual({
              path: 'remove-race.txt',
              reason: 'database_moved'
            });
            expect(
              (
                await app.inject({
                  url: files + '/entry?path=remove-race.txt',
                  headers: owner.headers
                })
              ).statusCode
            ).toBe(404);

            expect(
              (
                await recoveryResolve('remove-race.txt', 'save-copy', {
                  destination: 'recovered-deleted.txt'
                })
              ).statusCode
            ).toBe(200);

            const output = await access.run({
              ...call,
              command: [execPath, '-e', 'process.stdout.write("x".repeat(70000))']
            });
            expect(output.stdout).toEqual({
              text: 'x'.repeat(70000),
              totalBytes: 70000,
              truncated: false
            });

            // Process-side deletion tombstones the database row.
            const removed = await access.run({
              ...call,
              command: [execPath, '-e', "require('fs').unlinkSync('delete-me.txt')"]
            });
            expect(removed.workspace.removedFiles).toEqual(['delete-me.txt']);
            expect(
              (
                await app.inject({
                  url: files + '/entry?path=delete-me.txt',
                  headers: owner.headers
                })
              ).statusCode
            ).toBe(404);

            // Binary process output is stored as non-text and degrades honestly on read.
            const binary = await access.run({
              ...call,
              command: [
                execPath,
                '-e',
                "require('fs').writeFileSync('icon.png',Buffer.from([0x89,0x50,0x4e,0x47,0x00,0x0d,0x0a,0x1a]))"
              ]
            });
            expect(binary.workspace.createdFiles).toContain('icon.png');
            const binaryRead = await app.inject({
              url: files + '/entry?path=icon.png',
              headers: owner.headers
            });
            expect(binaryRead.statusCode).toBe(200);
            expect(binaryRead.json().formatClass).toBe('binary');
            const binarySearch = await app.inject({
              url: files + '/search?query=PNG',
              headers: owner.headers
            });
            expect(binarySearch.statusCode).toBe(200);
            expect(
              binarySearch.json().hits.every((hit: { path: string }) => hit.path !== 'icon.png')
            ).toBe(true);

            // Ignored build directories stay out of the database.
            const ignored = await access.run({
              ...call,
              command: [
                execPath,
                '-e',
                "require('fs').mkdirSync('node_modules/pkg',{recursive:true});require('fs').writeFileSync('node_modules/pkg/index.js','x')"
              ]
            });
            expect(ignored.workspace.createdFiles).not.toContain('node_modules/pkg/index.js');
            const rootList = await app.inject({ url: files, headers: owner.headers });
            expect(
              rootList.json().entries.map((entry: { name: string }) => entry.name)
            ).not.toContain('node_modules');

            // Timeouts kill the tree and are reported as such, never as success.
            const timedOut = await access.run({
              ...call,
              command: [execPath, '-e', 'setTimeout(()=>{},30_000)'],
              timeoutMs: 1_000
            });
            expect(timedOut.timedOut).toBe(true);
            expect(timedOut.exitCode).toBeNull();

            // Nonzero exit codes stay nonzero.
            const failed = await access.run({
              ...call,
              command: [execPath, '-e', 'process.exit(3)']
            });
            expect(failed.exitCode).toBe(3);

            // Workspace facts: AGENTS.md index is bounded and ordered; the last
            // command fact records the most recent recorded invocation.
            const facts = await projectWorkspaceFacts(pgProjects(pool), owner.actor, sessionId);
            expect(facts).not.toBeNull();
            expect(facts && !('unavailable' in facts)).toBe(true);
            if (facts && !('unavailable' in facts)) {
              expect(facts.agentsFiles).toEqual(['AGENTS.md', 'src/AGENTS.md']);
              expect(facts.lastCommand?.exitCode).toBe(3);
              expect(facts.projectId).toBe(project.id);
            }

            // Owner workspace API: recorded state plus live status; unauthenticated
            // and cross-account access are refused before touching the workspace.
            expect(
              (await app.inject({ url: '/api/v1/projects/' + project.id + '/workspace' }))
                .statusCode
            ).toBe(401);
            expect(
              (
                await app.inject({
                  url: '/api/v1/projects/' + project.id + '/workspace',
                  headers: other.headers
                })
              ).statusCode
            ).toBe(403);
            const workspaceView = await app.inject({
              url: '/api/v1/projects/' + project.id + '/workspace',
              headers: owner.headers
            });
            expect(workspaceView.statusCode, workspaceView.body).toBe(200);
            const view = workspaceView.json();
            expect(view.state.lastCommand.command).toContain('process.exit(3)');
            const logView = await app.inject({
              url: '/api/v1/projects/' + project.id + '/workspace/log',
              headers: owner.headers
            });
            expect(logView.statusCode, logView.body).toBe(200);
          }

          if (group === 'git') {
            // Git is a required resource for this partition; unavailable Git must fail.
            expect(workspaceGitAvailable()).toBe(true);
            if (workspaceGitAvailable()) {
              const status = await gitAccess.gitStatus(call);
              expect(status.ok).toBe(true);
              if (typeof status.branch === 'string')
                expect(status.branch.length).toBeGreaterThan(0);
              const modified = await access.run({
                ...call,
                command: [
                  execPath,
                  '-e',
                  "require('fs').writeFileSync('src/app.ts','export const value = 2;\\n')"
                ]
              });
              expect(modified.workspace.changedFiles).toEqual(['src/app.ts']);
              const diff = await gitAccess.gitDiff({ ...call });
              expect(diff.ok).toBe(true);
              expect(String(diff.patch)).toContain('value');
              await writeFile('README.md', '# staged elsewhere', 1);
              expect(
                (await access.run({ ...call, command: ['git', 'add', 'README.md'] })).exitCode
              ).toBe(0);
              const indexUrl = '/api/v1/projects/' + project.id + '/workspace/index';
              const reviewed = await app.inject({ url: indexUrl, headers: owner.headers });
              expect(reviewed.statusCode, reviewed.body).toBe(200);
              expect(reviewed.json().stagePaths).toContain('src/app.ts');
              const staged = await app.inject({
                method: 'POST',
                url: indexUrl,
                headers: owner.headers,
                payload: {
                  action: 'stage',
                  paths: ['src/app.ts'],
                  expectedRevision: reviewed.json().revision
                }
              });
              expect(staged.statusCode, staged.body).toBe(200);
              const stagedDiff = await gitAccess.gitDiff({ ...call, staged: true });
              expect(stagedDiff.ok, JSON.stringify(stagedDiff)).toBe(true);
              expect(String(stagedDiff.patch)).toContain('value = 2');
              const freshIndex = await app.inject({ url: indexUrl, headers: owner.headers });
              expect(freshIndex.statusCode, freshIndex.body).toBe(200);
              const unstaged = await app.inject({
                method: 'POST',
                url: indexUrl,
                headers: owner.headers,
                payload: {
                  action: 'unstage',
                  paths: ['src/app.ts'],
                  expectedRevision: freshIndex.json().revision
                }
              });
              expect(unstaged.statusCode, unstaged.body).toBe(200);
              expect(String((await gitAccess.gitDiff({ ...call, staged: true })).patch)).toContain(
                'staged elsewhere'
              );
              const committed = await gitAccess.gitCommit({
                ...call,
                message: '更新 value',
                paths: ['src/app.ts']
              });
              expect(committed.committed).toBe(true);
              expect(typeof committed.commit).toBe('string');
              expect(committed.before!.dirtyFiles).toBeGreaterThan(0);
              expect(String((await gitAccess.gitDiff({ ...call, staged: true })).patch)).toContain(
                'staged elsewhere'
              );
              const log = await gitAccess.gitLog({ ...call, limit: 5 });
              expect(log.ok).toBe(true);
              expect(log.entries.length).toBeGreaterThanOrEqual(2);
              await access.run({
                ...call,
                command: [
                  'node',
                  '-e',
                  "require('fs').writeFileSync('.keeco/home/.gitconfig','[commit]\\n gpgSign=true\\n')"
                ]
              });
              const signedPreview = await app.inject({
                url: indexUrl.replace('/index', '/commit-preview'),
                headers: owner.headers
              });
              expect(signedPreview.statusCode, signedPreview.body).toBe(200);
              expect(signedPreview.json().unavailableReason, signedPreview.body).toContain('签名');
              await access.run({
                ...call,
                command: ['node', '-e', "require('fs').unlinkSync('.keeco/home/.gitconfig')"]
              });
              const commitPreview = await app.inject({
                url: indexUrl.replace('/index', '/commit-preview'),
                headers: owner.headers
              });
              expect(commitPreview.statusCode, commitPreview.body).toBe(200);
              expect(commitPreview.json().paths).toEqual(['README.md']);
              const commitStaged = await app.inject({
                method: 'POST',
                url: indexUrl.replace('/index', '/commit-staged'),
                headers: owner.headers,
                payload: {
                  expectedRevision: commitPreview.json().revision,
                  message: '保存说明',
                  author: { name: 'Review', email: 'review@example.invalid' }
                }
              });
              expect(commitStaged.statusCode, commitStaged.body).toBe(200);
              expect((await gitAccess.gitLog({ ...call, limit: 1 })).entries[0]).toContain(
                '保存说明'
              );
              const postCommit = await app.inject({
                url: files + '/entry?path=src/app.ts',
                headers: owner.headers
              });
              expect(postCommit.json().text).toBe('export const value = 2;\n');
              const branchUrl = indexUrl.replace('/index', '/branches');
              const branchReview = await app.inject({ url: branchUrl, headers: owner.headers });
              expect(branchReview.statusCode, branchReview.body).toBe(200);
              const originalBranch = branchReview.json().current;
              const createdBranch = await app.inject({
                method: 'POST',
                url: branchUrl,
                headers: owner.headers,
                payload: {
                  action: 'create',
                  name: 'feature/isolated',
                  expectedRevision: branchReview.json().revision
                }
              });
              expect(createdBranch.statusCode, createdBranch.body).toBe(200);
              await writeFile(
                'src/app.ts',
                'export const value = 3;\n',
                postCommit.json().file.version
              );
              const branchCommit = await gitAccess.gitCommit({
                ...call,
                message: 'branch value',
                paths: ['src/app.ts']
              });
              expect(branchCommit.committed, JSON.stringify(branchCommit)).toBe(true);
              const nextReview = await app.inject({ url: branchUrl, headers: owner.headers });
              const switched = await app.inject({
                method: 'POST',
                url: branchUrl,
                headers: owner.headers,
                payload: {
                  action: 'switch',
                  name: originalBranch,
                  expectedRevision: nextReview.json().revision
                }
              });
              expect(switched.statusCode, switched.body).toBe(200);
              expect(switched.json().sync.changed).toContain('src/app.ts');
              expect(switched.json().sync.conflicts).toEqual([]);
              expect(switched.json().sync.rejected, switched.body).toEqual([]);
              expect(switched.json().sync.skippedInvalid, switched.body).toEqual([]);
              expect(switched.json().sync.skippedOversized, switched.body).toEqual([]);
              const restoredFile = await app.inject({
                url: files + '/entry?path=src/app.ts',
                headers: owner.headers
              });
              expect(restoredFile.json().text).toBe('export const value = 2;\n');
              // Conflict reads and explicit resolution use the same database-owned workspace.
              const currentSource = 'export const value = 4;\n' + '// context\n'.repeat(7_000);
              const largeWrite = await access.run({
                ...call,
                command: [
                  'node',
                  '-e',
                  "require('fs').writeFileSync('src/app.ts','export const value = 4;\\n' + '// context\\n'.repeat(7000))"
                ]
              });
              expect(largeWrite.exitCode).toBe(0);
              expect(
                (
                  await gitAccess.gitCommit({
                    ...call,
                    message: 'divergent value',
                    paths: ['src/app.ts']
                  })
                ).committed
              ).toBe(true);
              const merging = await access.run({
                ...call,
                command: [
                  'git',
                  '-c',
                  'user.name=Test',
                  '-c',
                  'user.email=test@example.invalid',
                  'merge',
                  'feature/isolated'
                ]
              });
              expect(merging.exitCode, merging.stderr.text).toBe(1);
              const conflictUrl = indexUrl.replace('/index', '/conflict');
              const conflict = await app.inject({
                url: conflictUrl + '?path=src/app.ts',
                headers: owner.headers
              });
              expect(conflict.statusCode, conflict.body).toBe(200);
              expect(conflict.json().base.text).toBe('export const value = 2;\n');
              expect(conflict.json().current.text).toBe(currentSource);
              expect(conflict.json().incoming.text).toBe('export const value = 3;\n');
              expect(
                (
                  await app.inject({
                    url: conflictUrl + '?path=src/app.ts',
                    headers: other.headers
                  })
                ).statusCode
              ).toBe(403);
              const conflictedFile = await app.inject({
                url: files + '/entry?path=src/app.ts',
                headers: owner.headers
              });
              await writeFile(
                'src/app.ts',
                'export const value = 5;\n',
                conflictedFile.json().file.version
              );
              const resolvePayload = {
                path: 'src/app.ts',
                expectedRevision: conflict.json().revision
              };
              expect(
                (
                  await app.inject({
                    method: 'POST',
                    url: conflictUrl,
                    headers: owner.headers,
                    payload: resolvePayload
                  })
                ).statusCode
              ).toBe(409);
              const freshConflict = await app.inject({
                url: conflictUrl + '?path=src/app.ts',
                headers: owner.headers
              });
              expect(freshConflict.statusCode, freshConflict.body).toBe(200);
              const resolved = await app.inject({
                method: 'POST',
                url: conflictUrl,
                headers: owner.headers,
                payload: { ...resolvePayload, expectedRevision: freshConflict.json().revision }
              });
              expect(resolved.statusCode, resolved.body).toBe(200);
              expect(resolved.json().sync.conflicts).toEqual([]);
              const remaining = await access.run({
                ...call,
                command: ['git', 'ls-files', '--unmerged']
              });
              expect(remaining.stdout.text).toBe('');
              expect(String((await gitAccess.gitDiff({ ...call, staged: true })).patch)).toContain(
                'value = 5'
              );
              const operationUrl = indexUrl.replace('/index', '/operation');
              expect(
                (await app.inject({ url: operationUrl, headers: other.headers })).statusCode
              ).toBe(403);
              const operation = await app.inject({ url: operationUrl, headers: owner.headers });
              expect(operation.statusCode, operation.body).toBe(200);
              expect(operation.json()).toMatchObject({ kind: 'merge', conflicts: [] });
              const continued = await app.inject({
                method: 'POST',
                url: operationUrl,
                headers: owner.headers,
                payload: {
                  action: 'continue',
                  expectedRevision: operation.json().revision,
                  author: { name: 'Reviewer', email: 'reviewer@example.invalid' }
                }
              });
              expect(continued.statusCode, continued.body).toBe(200);
              expect(continued.json()).toMatchObject({
                state: 'complete',
                review: { kind: null },
                sync: { conflicts: [] }
              });
              expect(
                (
                  await access.run({ ...call, command: ['git', 'log', '-1', '--format=%cn <%ce>'] })
                ).stdout.text.trim()
              ).toBe('Reviewer <reviewer@example.invalid>');

              // The native tools must use this same database-authoritative workspace,
              // including sync-back after branch changes and conflict resolution.
              const gitTools = gitWorkbenchTools(() => gitAccess.gitWorkbench);
              const gitRun = {
                id: 'isolated-git-run',
                workspaceId: 'default',
                input: {
                  principal: {
                    tenantId: owner.actor.tenantId,
                    subject: { kind: 'user', id: owner.actor.userId }
                  },
                  sessionContext: { sessionId }
                }
              } as RunRecord;
              const nativeGit = (name: string, args: Record<string, unknown>) =>
                gitTools
                  .find((tool) => tool.id === `git.${name}`)!
                  .run(args, gitRun, undefined, { callId: `isolated-${name}` });
              const nativeCommit = async (message: string) => {
                const index = await nativeGit('review', { view: 'index' });
                await nativeGit('index_update', {
                  action: 'stage',
                  paths: ['native.txt'],
                  expectedRevision: index.revision
                });
                const preview = await nativeGit('review', { view: 'commit' });
                expect(preview.paths).toEqual(['native.txt']);
                return nativeGit('commit_staged', {
                  expectedRevision: preview.revision,
                  message,
                  author: { name: 'Native', email: 'native@example.invalid' }
                });
              };
              await writeFile('native.txt', 'base\n', 0);
              expect(await nativeCommit('native base')).toMatchObject({ paths: ['native.txt'] });
              const nativeBranch = await nativeGit('review', { view: 'branches' });
              await nativeGit('branch_change', {
                action: 'create',
                name: 'feature/native',
                expectedRevision: nativeBranch.revision
              });
              let nativeFile = await fileOwner.read(owner.actor, project.id, 'native.txt');
              await writeFile('native.txt', 'incoming\n', nativeFile.file.version);
              await nativeCommit('native incoming');
              const nativeReturn = await nativeGit('review', { view: 'branches' });
              const returned = await nativeGit('branch_change', {
                action: 'switch',
                name: nativeBranch.current,
                expectedRevision: nativeReturn.revision
              });
              expect(returned).toMatchObject({ sync: { conflicts: [], changed: ['native.txt'] } });
              nativeFile = await fileOwner.read(owner.actor, project.id, 'native.txt');
              expect(nativeFile).toMatchObject({ text: 'base\n' });
              await writeFile('native.txt', 'current\n', nativeFile.file.version);
              await nativeCommit('native current');
              const nativeMerge = await access.run({
                ...call,
                command: [
                  'git',
                  '-c',
                  'user.name=Native',
                  '-c',
                  'user.email=native@example.invalid',
                  'merge',
                  'feature/native'
                ]
              });
              expect(nativeMerge.exitCode).toBe(1);
              const nativeConflict = await nativeGit('review', {
                view: 'conflict',
                path: 'native.txt'
              });
              expect(nativeConflict).toMatchObject({
                current: { text: 'current\n' },
                incoming: { text: 'incoming\n' }
              });
              nativeFile = await fileOwner.read(owner.actor, project.id, 'native.txt');
              await writeFile('native.txt', 'resolved\n', nativeFile.file.version);
              await expect(
                nativeGit('conflict_resolve', {
                  path: 'native.txt',
                  expectedRevision: nativeConflict.revision
                })
              ).resolves.toMatchObject({
                state: 'not_applied',
                reason: expect.stringMatching(/变化/)
              });
              const newConflict = await nativeGit('review', {
                view: 'conflict',
                path: 'native.txt'
              });
              expect(
                await nativeGit('conflict_resolve', {
                  path: 'native.txt',
                  expectedRevision: newConflict.revision
                })
              ).toMatchObject({ sync: { conflicts: [] } });
              const nativeOperation = await nativeGit('review', { view: 'operation' });
              expect(nativeOperation).toMatchObject({ kind: 'merge', conflicts: [] });
              expect(
                await nativeGit('operation', {
                  operation: {
                    action: 'continue',
                    expectedRevision: nativeOperation.revision,
                    author: { name: 'Native', email: 'native@example.invalid' }
                  }
                })
              ).toMatchObject({
                state: 'complete',
                review: { kind: null },
                sync: { conflicts: [] }
              });
              expect(await fileOwner.read(owner.actor, project.id, 'native.txt')).toMatchObject({
                text: 'resolved\n'
              });
              expect(
                (await access.run({ ...call, command: ['git', 'show', 'HEAD:native.txt'] })).stdout
                  .text
              ).toBe('resolved\n');
              await expect(
                gitAccess.gitWorkbench.review({ actor: other.actor, sessionId, view: 'index' })
              ).rejects.toThrow();
            }
          }

          if (group === 'recovery') {
            const executionIdentity = { runId: newEntityId(), callId: 'isolated-review-command' };
            const reviewedCommand = {
              ...call,
              ...executionIdentity,
              command: [
                'node',
                '-e',
                "const fs=require('node:fs');const p='.keeco/review-command-count';fs.writeFileSync(p,String(Number(fs.existsSync(p)?fs.readFileSync(p,'utf8'):0)+1));process.stdout.write('verified output')"
              ]
            };
            expect((await access.run(reviewedCommand)).stdout.text).toBe('verified output');
            const firstExecution = (await access.review(call)).executions[0]!;
            expect(firstExecution).toMatchObject({
              status: 'completed',
              sourceCurrent: true,
              result: { exitCode: 0 }
            });
            expect((await access.run(reviewedCommand)).stdout.text).toBe('verified output');
            expect((await access.review(call)).executions[0]!.id).toBe(firstExecution.id);
            expect(await readFile(resolve(tree, '.keeco/review-command-count'), 'utf8')).toBe('1');
            await expect(
              access.run({ ...reviewedCommand, command: ['node', '--version'] })
            ).rejects.toThrow('execution_invocation_conflict');
            const executionsUrl = '/api/v1/projects/' + project.id + '/workspace/executions';
            const history = await app.inject({ url: executionsUrl, headers: owner.headers });
            expect(history.statusCode, history.body).toBe(200);
            expect(history.json().executions[0]).toMatchObject({
              id: firstExecution.id,
              sourceCurrent: true
            });
            expect(
              (await app.inject({ url: executionsUrl, headers: other.headers })).statusCode
            ).toBe(403);

            // A thrown callback and an actual killed owner must both preserve outputs.
            const manager = ProjectWorkspaceManager.forPostgres(pool, { directory: workspaceRoot });
            await writeFile('interrupted.txt', 'baseline', 0);
            expect(
              (await access.review(call)).executions.find((row) => row.id === firstExecution.id)
                ?.sourceCurrent
            ).toBe(false);
            expect(await access.run(reviewedCommand)).toMatchObject({ sourceCurrent: false });
            // Matching bytes alone cannot upgrade an older receipt's snapshot coverage.
            const currentDigest = (await access.review(call)).sourceDigest;
            await pool.query('UPDATE project_command_executions SET record=$2 WHERE id=$1', [
              firstExecution.id,
              JSON.stringify({
                ...firstExecution,
                sourceSnapshotVersion: undefined,
                sourceDigest: currentDigest
              })
            ]);
            expect(await access.run(reviewedCommand)).toMatchObject({ sourceCurrent: null });
            expect(
              (await access.review(call)).executions.find((row) => row.id === firstExecution.id)
                ?.sourceCurrent
            ).toBeNull();
            expect(await readFile(resolve(tree, '.keeco/review-command-count'), 'utf8')).toBe('1');
            await expect(
              manager.withWorkspace(owner.actor, project.id, async (workspace) => {
                const result = await workspace.runCommand([
                  'node',
                  '-e',
                  "require('node:fs').writeFileSync('interrupted.txt','callback output')"
                ]);
                expect(result.exitCode).toBe(0);
                throw new Error('callback interrupted');
              })
            ).rejects.toThrow('callback interrupted');
            expect(
              (await recoveryReview()).entries.map((entry: { path: string }) => entry.path)
            ).toEqual(['interrupted.txt']);
            await expect(
              manager.withWorkspace(owner.actor, project.id, async () => {
                throw new Error('must not execute');
              })
            ).rejects.toThrow('未处理的执行结果');
            expect(await readFile(resolve(tree, 'interrupted.txt'), 'utf8')).toBe(
              'callback output'
            );
            expect((await recoveryResolve('interrupted.txt')).statusCode).toBe(200);

            const crashInvocation = {
              runId: newEntityId(),
              callId: 'crash-command',
              command: [
                'node',
                '-e',
                "const fs=require('node:fs');fs.writeFileSync('interrupted.txt','crash output');fs.writeFileSync('.keeco/crash-started','ready');setTimeout(()=>fs.writeFileSync('must-not-finish.txt','bad'),60000)"
              ]
            };
            const childSource = `
        import { createPool } from '@keeco/storage';
        import { ProjectWorkspaceManager, createProjectProcessToolsAccess } from '@keeco/execution-plane';
        const { database, actor, sessionId, directory, invocation } = JSON.parse(process.env.KEECO_CRASH_TEST_INPUT);
        const pool = createPool(database, () => {});
        const access = createProjectProcessToolsAccess(ProjectWorkspaceManager.forPostgres(pool, { directory }));
        await access.run({ actor, sessionId, ...invocation });
        await pool.end();
      `;
            const child = spawn(process.execPath, ['--input-type=module', '-e', childSource], {
              cwd: process.cwd(),
              detached: true,
              stdio: ['ignore', 'ignore', 'pipe'],
              env: {
                ...process.env,
                KEECO_CRASH_TEST_INPUT: JSON.stringify({
                  database,
                  actor: owner.actor,
                  sessionId,
                  invocation: crashInvocation,
                  directory: workspaceRoot
                })
              }
            });
            let childError = '';
            child.stderr!.on('data', (chunk: Buffer) => {
              childError = (childError + chunk.toString()).slice(-4096);
            });
            const exited = new Promise<void>((resolveExit, rejectExit) => {
              child.once('exit', () => resolveExit());
              child.once('error', rejectExit);
            });
            const stopChild = () => {
              if (child.exitCode === null && child.signalCode === null && child.pid) {
                try {
                  process.kill(-child.pid, 'SIGKILL');
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
                }
              }
            };
            try {
              await Promise.race([
                waitForMarker('crash-started'),
                exited.then(() => {
                  throw new Error(
                    'Crash test child exited before command: ' +
                      childError.replaceAll(database.connectionString, '[test database]')
                  );
                })
              ]);
              const sandboxIds = () =>
                execFileSync(
                  'docker',
                  [
                    'ps',
                    '-aq',
                    '--filter',
                    `label=keeco.project.workspace=${createHash('sha256').update(tree).digest('hex')}`
                  ],
                  { encoding: 'utf8', timeout: 10000 }
                ).trim();
              expect(sandboxIds()).not.toBe('');
              // Polling the file tab during a live execution must not wait behind it.
              const polled = await Promise.race([
                recoveryReview(),
                sleep(2000).then(() => {
                  throw new Error('recovery poll blocked');
                })
              ]);
              expect(polled.entries).toEqual([]);
              expect(polled.pending).toBe(true);
              expect(child.exitCode).toBeNull();
              const liveExecutions = await Promise.race([
                access.review(call),
                sleep(2000).then(() => {
                  throw new Error('execution history blocked');
                })
              ]);
              expect(liveExecutions.executions[0]!.status).toBe('running');
              stopChild();
              await exited;
              const recovered = await recoveryReview();
              const interrupted = (await access.review(call)).executions[0]!;
              expect(interrupted).toMatchObject({ status: 'interrupted', result: null });
              expect(interrupted.error).toContain('未自动重放');
              expect(sandboxIds()).toBe('');
              expect(recovered.entries.map((entry: { path: string }) => entry.path)).toEqual([
                'interrupted.txt'
              ]);
              expect(await readFile(resolve(tree, 'interrupted.txt'), 'utf8')).toBe('crash output');
              expect(
                (await fileOwner.read(owner.actor, project.id, 'interrupted.txt')).file.version
              ).toBe(1);
              expect(
                (await recoveryResolve('interrupted.txt', 'use-execution', { expectedVersion: 1 }))
                  .statusCode
              ).toBe(200);
              await rm(resolve(tree, '.keeco/crash-started'));
              await expect(
                access.run({ ...call, ...crashInvocation, signal: AbortSignal.timeout(10_000) })
              ).rejects.toThrow('project_execution_result_unconfirmed');
              expect(existsSync(resolve(tree, '.keeco/crash-started'))).toBe(false);
              expect((await access.review(call)).executions[0]).toMatchObject({
                id: interrupted.id,
                status: 'interrupted',
                result: null
              });
              expect(
                (
                  await access.run({
                    ...call,
                    command: [
                      'node',
                      '-e',
                      "process.stdout.write(require('node:fs').readFileSync('interrupted.txt'))"
                    ]
                  })
                ).stdout.text
              ).toBe('crash output');
              expect(existsSync(resolve(tree, 'must-not-finish.txt'))).toBe(false);
              expect(existsSync(`${tree}.execution.json`)).toBe(false);
            } finally {
              stopChild();
              await exited;
              await cleanupProjectSandboxes(tree);
            }

            // Sessions without a project link, or another account's session, get nothing.
            const unlinked = await startSession('未关联', owner.headers, false);
            await expect(
              access.run({
                actor: owner.actor,
                sessionId: unlinked,
                command: [execPath, '--version']
              })
            ).rejects.toThrow(/project_session_required/);
            const otherSession = await startSession('另一账号', other.headers, false);
            await expect(
              access.run({
                actor: other.actor,
                sessionId: otherSession,
                command: [execPath, '--version']
              })
            ).rejects.toThrow(/project_session_required/);
            const seedHistory = async () => {
              // Synthetic historical records exercise reads, not command execution.
              const record = {
                id: newEntityId(),
                projectId: project.id,
                sessionId,
                command: ['node', '--test'],
                cwd: '',
                sourceDigest: 'fixture',
                excluded: [],
                status: 'interrupted',
                startedAt: new Date().toISOString(),
                completedAt: null,
                result: null,
                error: 'isolated history fixture'
              };
              await pool.query(
                `INSERT INTO project_command_executions
          (id,tenant_id,project_id,session_id,request_digest,record) VALUES($1,$2,$3,$4,$5,$6)`,
                [
                  record.id,
                  owner.actor.tenantId,
                  project.id,
                  sessionId,
                  'fixture',
                  JSON.stringify(record)
                ]
              );
              return record.id;
            };
            const ids: string[] = [];
            for (let index = 0; index < 45; index++) ids.push(await seedHistory());
            let page = await access.review(call);
            expect(page.executions).toHaveLength(20);
            expect(page.nextCursor).toBe(page.executions.at(-1)!.id);
            const newer = await seedHistory();
            const seen: string[] = [];
            for (let pages = 0; pages < 10; pages++) {
              seen.push(...page.executions.map((record) => record.id));
              if (!page.nextCursor) break;
              const response = await app.inject({
                url: `${executionsUrl}?before=${page.nextCursor}`,
                headers: owner.headers
              });
              expect(response.statusCode, response.body).toBe(200);
              page = response.json();
            }
            expect(page.nextCursor).toBeNull();
            expect(new Set(seen).size).toBe(seen.length);
            expect(seen).toEqual(expect.arrayContaining(ids));
            expect(seen).not.toContain(newer);
            expect((await access.review(call)).executions[0]!.id).toBe(newer);
            const exact = await access.review({ ...call, executionId: ids[0]! });
            expect(exact.executions).toHaveLength(1);
            expect(exact.executions[0]).toMatchObject({ id: ids[0], sourceCurrent: null });
            expect(exact.nextCursor).toBeNull();
            expect(
              (await access.review({ ...call, executionId: newEntityId() })).executions
            ).toEqual([]);
            for (const query of ['before=not-an-id', `before=${ids[0]}&executionId=${ids[0]}`])
              expect(
                (await app.inject({ url: `${executionsUrl}?${query}`, headers: owner.headers }))
                  .statusCode
              ).toBe(400);
            expect(
              (
                await app.inject({
                  url: `${executionsUrl}?executionId=${ids[0]}`,
                  headers: other.headers
                })
              ).statusCode
            ).toBe(403);
            await pool.query("UPDATE projects SET lifecycle='archived' WHERE id=$1", [project.id]);
            const archivedCommit = await app.inject({
              method: 'POST',
              url: '/api/v1/projects/' + project.id + '/workspace/commit',
              headers: owner.headers,
              payload: { message: 'must not commit', paths: ['README.md'] }
            });
            expect(archivedCommit.statusCode, archivedCommit.body).toBe(403);
          }
        } finally {
          try {
            await api?.app.close();
          } finally {
            try {
              await pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
            } finally {
              await pool.end();
              rmSync(directory, { recursive: true, force: true });
              rmSync(workspaceRoot, { recursive: true, force: true });
            }
          }
        }
      },
      600_000
    );
  });
}
