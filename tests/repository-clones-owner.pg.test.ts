import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  ContainerRepositoryCloneRunner,
  ContainerRepositoryGitRuntime,
  ProjectRepositoryClones,
  ProjectWorkspaceManager,
  projectWorkspaceDirectory,
  repositoryCloneAuthorityReader,
  type ProjectRepositoryCloneStart
} from '@keeco/execution-plane';
import { pgProjectFiles, pgProjects, projectOwnerAccount } from '@keeco/plugins/sessions';
import type { RepositoryCloneRunner } from '@keeco/plugins/project-files';
import { accountWorld } from './helpers/account-world.js';
import { mkDockerMountableDir } from './helpers/docker-mountable.js';
import type { StorageTransaction } from '@keeco/storage';

// These owner tests supply their own authority; real connection grants are
// exercised by repository-clone-server.pg.test.ts.
const authorityReader = (tx: StorageTransaction) =>
  repositoryCloneAuthorityReader(tx, { holdRecord: async () => undefined });

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '8.8.8.8' }] }));
const testPg = existsSync('.local/test-database.yaml') ? it : it.skip;
const execute = promisify(execFile);

testPg(
  'publication revalidates on its own connection while an account update waits in a three-connection pool',
  async () => {
    const cleanup: (() => Promise<unknown>)[] = [];
    const root = await realpath(mkDockerMountableDir('clone-owner-pool'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    try {
      const world = await accountWorld(cleanup, 'clone_owner_pool');
      world.pool.options.max = 3;
      const registered = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'clone-pool@example.test', password: 'Isolated-clone-pool-123' }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const user = (
        await world.pool.query(
          "SELECT id,tenant_id FROM identity_users WHERE email='clone-pool@example.test'"
        )
      ).rows[0]!;
      const actor = { tenantId: String(user.tenant_id), userId: String(user.id) };
      const accountId = (await projectOwnerAccount(pgProjects(world.pool), actor))!;
      let transactionalChecks = 0,
        accountUpdateBlocked = false;
      let accountUpdate: Promise<void> = Promise.resolve();
      const owner = new ProjectRepositoryClones(world.pool, {
        directory: join(root, 'workspaces'),
        runner: {
          run: async ({ destination }) => {
            await writeFile(join(destination, 'main.ts'), 'export {};');
          }
        },
        authorityReader: (tx) => ({
          ...authorityReader(tx),
          resolveAccountId: async (tenantId, userId) => {
            transactionalChecks++;
            if (transactionalChecks === 2) {
              // Project insertion holds an account FK lock. A real competing
              // account update occupies the last pool connection until COMMIT.
              const competing = await world.pool.connect();
              const pid = (await competing.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
                .rows[0]!.pid;
              accountUpdate = competing
                .query('SELECT id FROM identity_accounts WHERE id=$1 FOR UPDATE', [accountId])
                .then(() => {})
                .finally(() => competing.release());
              for (let attempt = 0; attempt < 100; attempt++) {
                const waiting = await tx.query(
                  'SELECT cardinality(pg_blocking_pids(?))>0 AS blocked',
                  [pid]
                );
                if (waiting.rows[0]!['blocked'] === 1) {
                  accountUpdateBlocked = true;
                  break;
                }
                await delay(10);
              }
              expect(accountUpdateBlocked).toBe(true);
            }
            return authorityReader(tx).resolveAccountId!(tenantId, userId);
          }
        })
      });
      cleanup.push(async () => {
        await owner.dispose();
        await accountUpdate;
      });
      const job = await owner.start({
        name: 'Connection bounded clone',
        commandKey: 'clone-pool-command',
        login: 'owner',
        token: 'fixture',
        repository: {
          provider: 'github',
          externalId: '42',
          owner: 'owner',
          name: 'app',
          fullName: 'owner/app',
          description: '',
          private: true,
          archived: false,
          defaultBranch: 'main',
          updatedAt: null,
          webUrl: 'https://github.com/owner/app',
          cloneUrl: 'https://github.com/owner/app.git'
        },
        authority: {
          ...actor,
          accountId,
          connectionId: newEntityId(),
          lifetime: new AbortController().signal,
          revalidate: async (reader) => {
            const current = reader
              ? await reader.resolveAccountId!(actor.tenantId, actor.userId)
              : await projectOwnerAccount(pgProjects(world.pool), actor);
            expect(current).toBe(accountId);
          }
        }
      });
      await vi.waitFor(
        async () => {
          const state = await owner.get(actor, job.id);
          expect(state.status).toBe('completed');
        },
        { timeout: 10_000, interval: 50 }
      );
      expect(transactionalChecks).toBe(2);
      expect(accountUpdateBlocked).toBe(true);
      await accountUpdate;
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  },
  30_000
);

testPg(
  'server clone owner publishes a real Git download, preserves failed downloads and observes remote cancellation',
  async () => {
    const cleanup: (() => Promise<unknown>)[] = [];
    const root = await realpath(mkDockerMountableDir('clone-owner'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    try {
      const world = await accountWorld(cleanup, 'clone_owner', {
        secrets: { masterKey: randomBytes(32).toString('base64') }
      });
      const response = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'clone-owner@example.test', password: 'Isolated-clone-owner-123' }
      });
      expect(response.statusCode, response.body).toBe(201);
      const user = (
        await world.pool.query(
          "SELECT id,tenant_id FROM identity_users WHERE email='clone-owner@example.test'"
        )
      ).rows[0]!;
      const actor = { tenantId: String(user.tenant_id), userId: String(user.id) };
      const input: ProjectRepositoryCloneStart = {
        name: 'Cloned project',
        commandKey: 'clone-owner-complete',
        login: 'owner',
        token: 'isolated-clone-token',
        repository: {
          provider: 'github',
          externalId: '42',
          owner: 'owner',
          name: 'app',
          fullName: 'owner/app',
          description: 'Fixture',
          private: true,
          archived: false,
          defaultBranch: 'main',
          updatedAt: null,
          webUrl: 'https://github.com/owner/app',
          cloneUrl: 'https://github.com/owner/app.git'
        },
        authority: {
          ...actor,
          accountId: (await projectOwnerAccount(pgProjects(world.pool), actor))!,
          connectionId: newEntityId(),
          lifetime: new AbortController().signal,
          revalidate: vi.fn(async () => {})
        }
      };
      const source = join(root, 'source');
      await mkdir(source);
      const env = {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.test',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.test'
      };
      const git = (cwd: string, args: string[]) => execute('git', args, { cwd, env });
      await git(source, ['init', '-b', 'main']);
      await writeFile(join(source, 'main.ts'), 'export const answer = 42;\n');
      await writeFile(join(source, 'image.bin'), Buffer.from([0, 1, 255]));
      await mkdir(join(source, '.vscode'));
      await mkdir(join(source, 'build'));
      await writeFile(join(source, '.vscode/settings.json'), '{"editor":false}\n');
      await writeFile(join(source, 'build/recipe.sh'), 'echo original\n');
      await git(source, ['add', '.']);
      await git(source, ['commit', '-qm', 'Initial']);
      const commit = (await git(source, ['rev-parse', 'HEAD'])).stdout.trim();
      await git(source, ['switch', '-c', 'feature']);
      await mkdir(join(source, 'dist'));
      await writeFile(join(source, 'dist/branch-template.txt'), 'feature branch template');
      await git(source, ['add', '.']);
      await git(source, ['commit', '-qm', 'Add branch template']);
      await git(source, ['switch', 'main']);
      let downloads = 0;
      const runner = new ContainerRepositoryCloneRunner({
        runtime: async (destination) => {
          const container = await ContainerRepositoryGitRuntime.create({
            temporaryRoot: destination,
            objectDirectory: destination,
            maximumTimeoutMs: 600_000
          });
          let control = '';
          return {
            temporaryDirectory: async () => {
              control = await container.temporaryDirectory();
              await cp(source, join(control, 'fixture'), { recursive: true });
              return control;
            },
            run: async (command, network) => {
              if (command.args.includes('clone')) downloads++;
              return container.run(
                {
                  ...command,
                  args: [
                    '-c',
                    'protocol.file.allow=always',
                    ...command.args.map((arg) =>
                      arg === input.repository.cloneUrl && command.args.includes('clone')
                        ? join(control, 'fixture')
                        : arg
                    )
                  ]
                },
                network
              );
            }
          };
        }
      });
      const directory = join(root, 'workspaces');
      const owner = new ProjectRepositoryClones(world.pool, { directory, runner, authorityReader });
      const observer = new ProjectRepositoryClones(world.pool, {
        directory,
        runner,
        authorityReader
      });
      cleanup.push(
        () => owner.dispose(),
        () => observer.dispose()
      );
      const terminal = async (host: ProjectRepositoryClones, id: string) => {
        const deadline = Date.now() + 30_000;
        for (;;) {
          const view = await host.get(actor, id);
          if (!['queued', 'running', 'canceling'].includes(view.status)) return view;
          if (Date.now() > deadline)
            throw new Error(`Clone did not finish: ${JSON.stringify(view)}`);
          await delay(30);
        }
      };
      const admitted = await owner.start(input);
      expect(await observer.start(input)).toMatchObject({ id: admitted.id });
      const complete = await terminal(observer, admitted.id);
      expect(complete).toMatchObject({ status: 'completed', phase: 'finished' });
      expect(downloads).toBe(1);
      const projectId = complete.projectId!;
      const destination = projectWorkspaceDirectory(directory, actor.tenantId, projectId);
      expect((await git(destination, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(commit);
      expect((await git(destination, ['remote', 'get-url', 'origin'])).stdout.trim()).toBe(
        input.repository.cloneUrl
      );
      const files = pgProjectFiles(world.pool);
      const main = await files.read(actor, projectId, 'main.ts');
      expect('text' in main && main.text).toContain('answer = 42');
      expect((await files.read(actor, projectId, 'image.bin')).formatClass).toBe('binary');
      // First normal workspace access must preserve the downloaded history and a clean index.
      await ProjectWorkspaceManager.forPostgres(world.pool, { directory }).withWorkspace(
        actor,
        projectId,
        async () => {}
      );
      expect((await git(destination, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(commit);
      expect(
        (await git(destination, ['status', '--porcelain', '--untracked-files=no'])).stdout
      ).toBe('');
      expect(await files.read(actor, projectId, '.vscode/settings.json')).toMatchObject({
        text: '{"editor":false}\n'
      });
      await files.store(actor, projectId, {
        path: '.vscode/settings.json',
        content: Buffer.from('{"editor":true}\n'),
        expectedVersion: 1
      });
      const synchronized = await ProjectWorkspaceManager.forPostgres(world.pool, {
        directory
      }).withWorkspace(actor, projectId, async (session) => {
        const result = await session.runCommand([
          'node',
          '-e',
          `const fs=require('fs'); if(!JSON.parse(fs.readFileSync('.vscode/settings.json')).editor)throw Error('editor save missing'); fs.writeFileSync('build/recipe.sh','echo changed\\n'); fs.writeFileSync('.vscode/cache.json','generated'); fs.writeFileSync('build/cache.bin','generated');`
        ]);
        expect(result.exitCode).toBe(0);
      });
      expect(synchronized.sync.changed).toContain('build/recipe.sh');
      expect(await files.read(actor, projectId, 'build/recipe.sh')).toMatchObject({
        text: 'echo changed\n'
      });
      expect(
        (await files.list(actor, projectId, '.vscode')).entries.map((entry) => entry.name)
      ).toEqual(['settings.json']);
      expect(
        (await files.list(actor, projectId, 'build')).entries.map((entry) => entry.name)
      ).toEqual(['recipe.sh']);
      const gitChanges = (await git(destination, ['status', '--porcelain', '--untracked-files=no']))
        .stdout;
      expect(gitChanges).toContain('.vscode/settings.json');
      expect(gitChanges).toContain('build/recipe.sh');
      const newlyTracked = await ProjectWorkspaceManager.forPostgres(world.pool, {
        directory
      }).withWorkspace(actor, projectId, async (session) => {
        const result = await session.runCommand([
          'node',
          '-e',
          `const fs=require('fs'); fs.mkdirSync('dist',{recursive:true}); fs.writeFileSync('dist/template.txt','tracked template'); fs.writeFileSync('dist/cache.bin','unmanaged'); fs.writeFileSync('.vscode/launch.json','tracked launch'); require('child_process').execFileSync('git',['add','-f','--','dist/template.txt','.vscode/launch.json']);`
        ]);
        expect(result.exitCode).toBe(0);
      });
      expect(newlyTracked.sync.created).toEqual(
        expect.arrayContaining(['dist/template.txt', '.vscode/launch.json'])
      );
      expect(await files.read(actor, projectId, 'dist/template.txt')).toMatchObject({
        text: 'tracked template'
      });
      expect(
        (await files.list(actor, projectId, 'dist')).entries.map((entry) => entry.name)
      ).toEqual(['template.txt']);
      const branchWorkspace = ProjectWorkspaceManager.forPostgres(world.pool, { directory });
      const switched = await branchWorkspace.withWorkspace(actor, projectId, async (session) => {
        expect(
          (
            await session.runCommand([
              'git',
              'switch',
              '-c',
              'feature',
              '--track',
              'origin/feature'
            ])
          ).exitCode
        ).toBe(0);
      });
      expect(switched.sync.created).toContain('dist/branch-template.txt');
      expect(await files.read(actor, projectId, 'dist/branch-template.txt')).toMatchObject({
        text: 'feature branch template'
      });
      const returned = await branchWorkspace.withWorkspace(actor, projectId, async (session) => {
        expect((await session.runCommand(['git', 'switch', 'main'])).exitCode).toBe(0);
      });
      expect(returned.sync.removed).toContain('dist/branch-template.txt');
      expect(
        (await files.list(actor, projectId, 'dist')).entries.map((entry) => entry.name)
      ).toEqual(['template.txt']);
      await owner.dispose();
      expect(await observer.start(input)).toMatchObject({ id: admitted.id, status: 'completed' });
      expect(downloads).toBe(1);

      let downloadTarget = '';
      const large: RepositoryCloneRunner = {
        run: async (run) => {
          downloadTarget = run.destination;
          await mkdir(join(run.destination, '.git'));
          await writeFile(join(run.destination, 'large.bin'), Buffer.alloc(1_048_577));
        }
      };
      const failing = new ProjectRepositoryClones(world.pool, {
        directory,
        runner: large,
        authorityReader
      });
      cleanup.push(() => failing.dispose());
      const failed = await terminal(
        failing,
        (await failing.start({ ...input, commandKey: 'clone-owner-large' })).id
      );
      expect(failed.status).toBe('failed');
      expect(failed.error).toContain('1 MiB');
      expect(failed.projectId).toBeNull();
      expect((await readFile(join(downloadTarget, 'large.bin'))).length).toBe(1_048_577);
      expect((await pgProjects(world.pool).list(actor)).projects).toHaveLength(1);

      let began!: () => void;
      const started = new Promise<void>((resolve) => {
        began = resolve;
      });
      let stopped = false;
      const blocking: RepositoryCloneRunner = {
        run: async (run) => {
          downloadTarget = run.destination;
          await writeFile(join(run.destination, 'partial'), 'downloaded');
          began();
          try {
            await delay(60_000, undefined, { signal: run.signal });
          } finally {
            stopped = true;
          }
        }
      };
      const canceling = new ProjectRepositoryClones(world.pool, {
        directory,
        runner: blocking,
        authorityReader
      });
      cleanup.push(() => canceling.dispose());
      const pending = await canceling.start({ ...input, commandKey: 'clone-owner-cancel' });
      await started;
      expect((await observer.cancel(actor, pending.id)).status).toBe('canceling');
      expect((await terminal(observer, pending.id)).status).toBe('canceled');
      expect(stopped).toBe(true);
      expect(await readFile(join(downloadTarget, 'partial'), 'utf8')).toBe('downloaded');
      expect((await pgProjects(world.pool).list(actor)).projects).toHaveLength(1);
      // Revocation during a running download must stop further publication, even
      // when no browser remains connected to the request that admitted the job.
      let revoked = false,
        revocationStarted!: () => void;
      const revocationReady = new Promise<void>((resolve) => {
        revocationStarted = resolve;
      });
      let revocationStopped = false;
      const revocationOwner = new ProjectRepositoryClones(world.pool, {
        authorityReader,
        directory,
        runner: {
          run: async (run) => {
            await writeFile(join(run.destination, 'partial'), 'before revocation');
            revocationStarted();
            try {
              await delay(60_000, undefined, { signal: run.signal });
            } finally {
              revocationStopped = true;
            }
          }
        }
      });
      cleanup.push(() => revocationOwner.dispose());
      const revocationJob = await revocationOwner.start({
        ...input,
        commandKey: 'clone-owner-revoked',
        authority: {
          ...input.authority,
          revalidate: async () => {
            if (revoked) throw new Error('authorization revoked');
          }
        }
      });
      await revocationReady;
      revoked = true;
      expect((await terminal(observer, revocationJob.id)).status).toBe('failed');
      expect(revocationStopped).toBe(true);
      expect((await pgProjects(world.pool).list(actor)).projects).toHaveLength(1);

      // Shutdown also drains admissions that have not yet inserted their durable
      // claim. Otherwise a late admission could escape the host's lifecycle.
      let releaseAdmission!: () => void, admissionStarted!: () => void;
      const admissionReady = new Promise<void>((resolve) => {
        admissionStarted = resolve;
      });
      const admissionGate = new Promise<void>((resolve) => {
        releaseAdmission = resolve;
      });
      const neverRun = vi.fn(async () => {});
      const closing = new ProjectRepositoryClones(world.pool, {
        authorityReader,
        directory,
        runner: { run: neverRun }
      });
      cleanup.push(() => closing.dispose());
      const lateAdmission = closing.start({
        ...input,
        commandKey: 'clone-owner-shutdown',
        authority: {
          ...input.authority,
          revalidate: async () => {
            admissionStarted();
            await admissionGate;
          }
        }
      });
      await admissionReady;
      const closingWork = closing.dispose();
      releaseAdmission();
      const lateJob = await lateAdmission;
      await closingWork;
      expect((await observer.get(actor, lateJob.id)).status).toBe('interrupted');
      expect(neverRun).not.toHaveBeenCalled();
      // A committed publication with a lost response is still success. It must
      // not be overwritten with failure or trigger another download on retry.
      const uncertain = new ProjectRepositoryClones(world.pool, {
        directory,
        runner,
        authorityReader
      });
      cleanup.push(() => uncertain.dispose());
      const publish = uncertain.store.publish.bind(uncertain.store);
      vi.spyOn(uncertain.store, 'publish').mockImplementation(async (...args) => {
        await publish(...args);
        throw new Error('simulated response loss after committed publication');
      });
      const uncertainInput = { ...input, commandKey: 'clone-owner-lost-publication' };
      const uncertainJob = await uncertain.start(uncertainInput);
      const confirmed = await terminal(observer, uncertainJob.id);
      expect(confirmed.status).toBe('completed');
      await uncertain.dispose();
      expect(await observer.start(uncertainInput)).toMatchObject({
        id: uncertainJob.id,
        status: 'completed'
      });
      expect(downloads).toBe(2);
      expect((await pgProjects(world.pool).list(actor)).projects).toHaveLength(2);
      const rows = (await world.pool.query('SELECT record FROM repository_clone_jobs')).rows;
      expect(JSON.stringify(rows)).not.toContain(input.token);
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  },
  120_000
);
