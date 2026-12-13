import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('reviews and resolves real conflicts through authenticated project routes', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-tree-api-')));
  const directory = join(root, 'repository');
  await mkdir(directory);
  const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: directory });
  await git('init', '-b', 'main');
  await writeFile(join(directory, 'a.ts'), 'initial');
  const chosenDirectory = directory;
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
    await git('config', 'user.name', 'Test');
    await git('config', 'user.email', 'test@example.invalid');
    await git('add', 'a.ts');
    await git('commit', '-qm', 'base');
    await git('checkout', '-b', 'incoming');
    await writeFile(join(directory, 'a.ts'), 'incoming');
    await git('commit', '-qam', 'incoming');
    await git('checkout', 'main');
    await writeFile(join(directory, 'a.ts'), 'current');
    await git('commit', '-qam', 'current');
    await expect(git('merge', 'incoming')).rejects.toBeTruthy();
    const url = `/api/v1/projects/${id}/workspace/conflict`;
    const read = await get(`${url}?path=a.ts`);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({
      path: 'a.ts',
      current: { text: 'current' },
      incoming: { text: 'incoming' },
      hasMarkers: true
    });
    expect(
      (await runtime.app.inject({ url: `${url}?path=a.ts`, headers: { host: '127.0.0.1' } }))
        .statusCode
    ).toBe(401);
    expect((await get(`${url}?path=../outside`)).statusCode).toBe(400);
    let input = { path: 'a.ts', expectedRevision: read.json().revision };
    expect((await post(url, input)).statusCode).toBe(409);
    const denied = await runtime.app.inject({
      method: 'POST',
      url,
      payload: input,
      headers: { ...headers, origin: 'https://foreign.invalid' }
    });
    expect(denied.statusCode).toBe(403);
    await writeFile(join(directory, 'a.ts'), 'resolved');
    expect((await post(url, input)).statusCode).toBe(409);
    const fresh = await get(`${url}?path=a.ts`);
    input = { ...input, expectedRevision: fresh.json().revision };
    const resolved = await post(url, input);
    expect(resolved.statusCode, resolved.body).toBe(200);
    expect((await git('ls-files', '--unmerged')).stdout).toBe('');
    expect((await git('show', ':a.ts')).stdout).toBe('resolved');
    expect((await post(url, input)).statusCode).toBe(409);
    const operationUrl = `/api/v1/projects/${id}/workspace/operation`;
    const operation = await get(operationUrl);
    expect(operation.statusCode, operation.body).toBe(200);
    expect(operation.json()).toMatchObject({
      kind: 'merge',
      conflicts: [],
      affectedPaths: ['a.ts']
    });
    const action = {
      action: 'continue',
      expectedRevision: operation.json().revision,
      author: { name: 'Reviewer', email: 'reviewer@example.invalid' }
    };
    const deniedOperation = await runtime.app.inject({
      method: 'POST',
      url: operationUrl,
      payload: action,
      headers: { ...headers, origin: 'https://foreign.invalid' }
    });
    expect(deniedOperation.statusCode).toBe(403);
    const continued = await post(operationUrl, action);
    expect(continued.statusCode, continued.body).toBe(200);
    expect(continued.json()).toMatchObject({ state: 'complete', review: { kind: null } });
    expect((await git('log', '-1', '--format=%cn <%ce>')).stdout.trim()).toBe(
      'Reviewer <reviewer@example.invalid>'
    );
    expect((await post(operationUrl, action)).statusCode).toBe(409);
    await git('reset', '--hard', 'HEAD~1');
    await expect(git('merge', 'incoming')).rejects.toBeTruthy();
    const abortReview = (await get(operationUrl)).json();
    expect(
      (await post(operationUrl, { action: 'abort', expectedRevision: abortReview.revision }))
        .statusCode
    ).toBe(400);
    const aborted = await post(operationUrl, {
      action: 'abort',
      expectedRevision: abortReview.revision,
      confirmDiscard: true
    });
    expect(aborted.statusCode, aborted.body).toBe(200);
    expect(aborted.json()).toMatchObject({ state: 'complete', review: { kind: null } });
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
