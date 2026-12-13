import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('stages through the authenticated local API, rejects stale/foreign requests and keeps linked worktrees separate', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-tree-api-')));
  const directory = join(root, 'repository');
  await mkdir(directory);
  const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: directory });
  await git('init', '-b', 'main');
  await writeFile(join(directory, 'a.ts'), 'initial');
  let chosenDirectory = directory;
  const key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_tree_api'
    },
    personal: { dataRoot: join(root, 'data') },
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
      chooseProjectDirectory: async () => chosenDirectory
    }
  };
  const runtime = await startPersonalLocal(config, options);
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

    const id = local.json().project.id;
    const url = `/api/v1/projects/${id}/workspace/index`;
    const review = await get(url);
    expect(review.statusCode, review.body).toBe(200);
    const input = { action: 'stage', paths: ['a.ts'], expectedRevision: review.json().revision };
    const denied = await runtime.app.inject({
      method: 'POST',
      url,
      payload: input,
      headers: { host: '127.0.0.1', origin: 'https://foreign.invalid', cookie: headers.cookie }
    });
    expect(denied.statusCode).toBe(403);
    await writeFile(join(directory, 'a.ts'), 'later');
    expect((await post(url, input)).statusCode).toBe(409);
    const fresh = await get(url);
    const staged = await post(url, { ...input, expectedRevision: fresh.json().revision });
    expect(staged.statusCode, staged.body).toBe(200);
    expect((await git('show', ':a.ts')).stdout).toBe('later');
    const previewUrl = url.replace('/index', '/commit-preview');
    const commitUrl = url.replace('/index', '/commit-staged');
    const preview = await get(previewUrl);
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().unavailableReason, preview.body).toBeUndefined();
    const commitInput = {
      expectedRevision: preview.json().revision,
      message: 'initial',
      author: { name: 'Test', email: 'test@example.invalid' }
    };
    const committed = await post(commitUrl, commitInput);
    expect(committed.statusCode, committed.body).toBe(200);
    expect((await git('log', '-1', '--format=%an <%ae>')).stdout.trim()).toBe(
      'Test <test@example.invalid>'
    );
    expect((await post(commitUrl, commitInput)).statusCode).toBe(409);
    const branchesUrl = url.replace('/index', '/branches');
    const branches = await get(branchesUrl);
    expect(branches.statusCode, branches.body).toBe(200);
    const branchInput = {
      action: 'create',
      name: 'feature/api',
      expectedRevision: branches.json().revision
    };
    const forbiddenBranch = await runtime.app.inject({
      method: 'POST',
      url: branchesUrl,
      payload: branchInput,
      headers: { host: '127.0.0.1', origin: 'https://foreign.invalid', cookie: headers.cookie }
    });
    expect(forbiddenBranch.statusCode).toBe(403);
    const createdBranch = await post(branchesUrl, branchInput);
    expect(createdBranch.statusCode, createdBranch.body).toBe(200);
    expect(createdBranch.json().branch).toBe('feature/api');
    expect((await post(branchesUrl, branchInput)).statusCode).toBe(409);
    const back = await post(branchesUrl, {
      action: 'switch',
      name: 'main',
      expectedRevision: (await get(branchesUrl)).json().revision
    });
    expect(back.statusCode, back.body).toBe(200);
    const worktree = join(root, 'linked');
    await git('worktree', 'add', '-b', 'linked', worktree);
    chosenDirectory = worktree;
    {
      const selected = await runtime.app.inject({
        method: 'POST',
        url: '/api/v1/projects/local-folder/choose',
        payload: {},
        headers
      });
      const created = await runtime.app.inject({
        method: 'POST',
        url: '/api/v1/projects/local-folder/create',
        payload: {
          name: 'Linked',
          commandKey: 'git-linked',
          selectionToken: selected.json().selection.token
        },
        headers
      });
      expect(created.statusCode, created.body).toBe(200);
      await writeFile(join(worktree, 'a.ts'), 'linked content');
      const linkedUrl = `/api/v1/projects/${created.json().project.id}/workspace/index`;
      const observed = await runtime.app.inject({ url: linkedUrl, headers });
      expect(observed.statusCode, observed.body).toBe(200);
      const result = await runtime.app.inject({
        method: 'POST',
        url: linkedUrl,
        headers,
        payload: { action: 'stage', paths: ['a.ts'], expectedRevision: observed.json().revision }
      });
      expect(result.statusCode, result.body).toBe(200);
      expect((await promisify(execFile)('git', ['show', ':a.ts'], { cwd: worktree })).stdout).toBe(
        'linked content'
      );
      expect((await git('show', ':a.ts')).stdout).toBe('later');
      const linkedBranches = linkedUrl.replace('/index', '/branches');
      const branchReview = await get(linkedBranches);
      expect(branchReview.statusCode, branchReview.body).toBe(200);
      expect(
        branchReview.json().branches.find((branch: { name: string }) => branch.name === 'main')
          .checkedOutElsewhere
      ).toBe(true);
      const branchResult = await post(linkedBranches, {
        action: 'switch',
        name: 'feature/api',
        expectedRevision: branchReview.json().revision
      });
      expect(branchResult.statusCode, branchResult.body).toBe(200);
      expect((await git('symbolic-ref', '--short', 'HEAD')).stdout.trim()).toBe('main');
      expect((await promisify(execFile)('git', ['show', ':a.ts'], { cwd: worktree })).stdout).toBe(
        'linked content'
      );
    }
    const stoppedReview = await get(url);
    await runtime.runtime.composition.setEnabled('local-workspace-git', false);
    expect((await get(url.replace('/index', '/diff'))).statusCode).toBe(503);
    const stopped = await post(url, {
      action: 'unstage',
      paths: ['a.ts'],
      expectedRevision: stoppedReview.json().revision
    });
    expect(stopped.statusCode, stopped.body).toBe(503);
    expect((await git('show', ':a.ts')).stdout).toBe('later');
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);
