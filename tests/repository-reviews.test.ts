import { repositoryProtocol } from '@keeco/plugins/composition/repository-protocols';
import { afterEach, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { newEntityId } from '@keeco/ids';
import { InMemoryCredentialStore } from '@keeco/credentials';
import { ConnectionsService } from '@keeco/connections';
import {
  createRepositoryHostingConnector,
  type RepositoryHostingTransport
} from '@keeco/repository-hosting';
import { registerConnectorRoutes } from '../apps/api/src/connectors.js';

const cleanup: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const head = 'a'.repeat(40),
  base = 'b'.repeat(40);
const pull = {
  number: 12,
  title: '修复文件同步',
  body: '<script>unsafe()</script>',
  state: 'open',
  user: { login: 'owner' },
  head: { ref: 'feature/files', sha: head },
  base: { ref: 'main', sha: base },
  html_url: 'https://evil.invalid',
  updated_at: '2026-10-21T00:00:00Z'
};
const patch = '@@ -1,2 +1,2 @@\n before\n-old\n+new\n';
const operations = ['pull-requests', 'pull-request', 'pull-files'];
async function fixture(provider: 'github' | 'gitee' = 'github', grants = operations) {
  const get = vi.fn<RepositoryHostingTransport['get']>(async ({ url }) => {
    const path = new URL(url).pathname;
    if (path === '/user' || path === '/api/v5/user')
      return { status: 200, json: { id: 1, login: 'owner' } };
    if (path.endsWith('/files'))
      return {
        status: 200,
        json:
          provider === 'github'
            ? [
                {
                  filename: 'src/中文 file.ts',
                  status: 'renamed',
                  previous_filename: 'src/old.ts',
                  patch,
                  additions: 1,
                  deletions: 1
                }
              ]
            : [
                {
                  filename: 'src/中文 file.ts',
                  status: null,
                  patch: {
                    diff: patch,
                    new_path: 'src/中文 file.ts',
                    old_path: 'src/old.ts',
                    renamed_file: true
                  },
                  additions: '1',
                  deletions: '1'
                }
              ]
      };
    return { status: 200, json: path.endsWith('/pulls') ? [pull] : pull };
  });
  const adapter = createRepositoryHostingConnector(repositoryProtocol(provider), {
    transport: { get }
  });
  const owner = newEntityId(),
    other = newEntityId();
  const service = new ConnectionsService({
    store: new InMemoryCredentialStore(),
    resolveAccountId: async (_tenant, user) => (user === 'owner' ? owner : other)
  });
  service.registerAdapter(adapter);
  cleanup.push(() => service.close());
  const connection = await service.connect({
    tenantId: 'isolated',
    userId: 'owner',
    connectorId: provider,
    visibility: 'personal',
    account: { accessToken: 'fixture-token', operations: grants }
  });
  const selection = { connectorId: provider, connectionId: connection.connectionId, operations };
  const invoke = (
    operation: string,
    input: Record<string, unknown> = { owner: 'org', repo: 'app', number: 12, head, base }
  ) => service.invoke('isolated', 'owner', selection, operation, input);
  return { get, service, connection, invoke, selection };
}
it('applies operation choices to the live grant and requires the owner for each change', async () => {
  const { service, connection, get } = await fixture();
  const id = connection.connectionId;
  const read = () =>
    service.invoke(
      'isolated',
      'owner',
      { connectorId: 'github', connectionId: id, operations: ['pull-requests'] },
      'pull-requests',
      { owner: 'org', repo: 'app' }
    );
  await expect(
    service.grantOperations('isolated', 'other', id, ['pull-requests'], false)
  ).rejects.toMatchObject({ code: 'connector_unauthorized' });
  await service.grantOperations('isolated', 'owner', id, ['pull-requests'], false);
  get.mockClear();
  await expect(read()).rejects.toMatchObject({ code: 'connector_scope_insufficient' });
  expect(get).not.toHaveBeenCalled();
  await service.grantOperations('isolated', 'owner', id, ['pull-requests']);
  await expect(read()).resolves.toMatchObject({ pulls: [{ number: 12 }] });
});

it.each(['github', 'gitee'] as const)(
  '%s reads normalized lists/details and the real file response shape at a stable revision',
  async (provider) => {
    const f = await fixture(provider);
    const list = await f.invoke('pull-requests', {
      owner: 'org',
      repo: 'app',
      state: 'all',
      page: 2,
      perPage: 1
    });
    expect(list).toMatchObject({
      page: 2,
      hasMore: true,
      pulls: [{ number: 12, head: { sha: head }, base: { sha: base } }]
    });
    const detail = await f.invoke('pull-request', { owner: 'org', repo: 'app', number: 12 });
    expect(detail).toMatchObject({
      pull: {
        webUrl: `https://${provider}.com/org/app/${provider === 'github' ? 'pull' : 'pulls'}/12`,
        body: pull.body
      }
    });
    const result = await f.invoke('pull-files');
    expect(result).toMatchObject({
      head,
      base,
      incomplete: false,
      hasMore: false,
      files: [
        {
          path: 'src/中文 file.ts',
          previousPath: 'src/old.ts',
          status: 'renamed',
          additions: 1,
          deletions: 1,
          patchIncomplete: false
        }
      ]
    });
    expect(String((result.files as { patch: string }[])[0]!.patch)).toContain(
      '--- "a/src/old.ts"\n+++ "b/src/中文 file.ts"'
    );
    const requests = f.get.mock.calls.slice(-3).map(([call]) => new URL(call.url));
    expect(requests.map((url) => url.pathname.split('/').at(-1))).toEqual(['12', 'files', '12']);
    expect(requests[1]!.searchParams.has('page')).toBe(provider === 'github');
    expect(JSON.stringify(result)).not.toMatch(/fixture-token|evil.invalid/);
  }
);
it('requires a specific connection grant, owner identity and current authorization after the network read', async () => {
  const f = await fixture('github', ['repositories']);
  await expect(f.invoke('pull-files')).rejects.toMatchObject({
    code: 'connector_scope_insufficient'
  });
  await f.service.grantOperations('isolated', 'owner', f.connection.connectionId, operations);
  await expect(
    f.service.invoke('isolated', 'other', f.selection, 'pull-request', {
      owner: 'org',
      repo: 'app',
      number: 12
    })
  ).rejects.toMatchObject({ code: 'connector_unauthorized' });
  f.get.mockImplementationOnce(async () => {
    await f.service.disconnect('isolated', 'owner', f.connection.connectionId);
    return { status: 200, json: pull };
  });
  await expect(
    f.invoke('pull-request', { owner: 'org', repo: 'app', number: 12 })
  ).rejects.toMatchObject({ code: 'connector_revoked' });
});
it.each([
  ['head', 'before'],
  ['head', 'during'],
  ['base', 'before'],
  ['base', 'during']
] as const)('refuses file diffs if the %s changes %s reading', async (ref, when) => {
  const f = await fixture();
  const original = f.get.getMockImplementation()!;
  let changed = when === 'before';
  f.get.mockImplementation(async (input) => {
    const result = await original(input);
    if (input.url.endsWith('/12') && changed)
      return { status: 200, json: { ...pull, [ref]: { ref: 'feature', sha: 'c'.repeat(40) } } };
    if (input.url.includes('/files')) changed = true;
    return result;
  });
  await expect(f.invoke('pull-files')).rejects.toMatchObject({
    code: 'repository_review_changed'
  });
  if (when === 'before')
    expect(f.get.mock.calls.some(([call]) => call.url.includes('/files'))).toBe(false);
});
it('uses explicit GitHub pagination without following provider links and exposes the file cap', async () => {
  const f = await fixture();
  const original = f.get.getMockImplementation()!;
  f.get.mockImplementation(async (input) =>
    input.url.includes('/files')
      ? {
          status: 200,
          headers: { link: '<https://untrusted.invalid/secret>; rel="next"' },
          json: [{ filename: 'page.ts', status: 'modified', additions: 1, deletions: 1, patch }]
        }
      : original(input)
  );
  expect(
    await f.invoke('pull-files', {
      owner: 'org',
      repo: 'app',
      number: 12,
      head,
      base,
      page: 2,
      perPage: 100
    })
  ).toMatchObject({ page: 2, hasMore: true, incomplete: false });
  expect(f.get.mock.calls.every(([call]) => new URL(call.url).hostname === 'api.github.com')).toBe(
    true
  );
  expect(f.get.mock.calls.some(([call]) => call.url.endsWith('/files?page=2&per_page=100'))).toBe(
    true
  );
  expect(
    await f.invoke('pull-files', {
      owner: 'org',
      repo: 'app',
      number: 12,
      head,
      base,
      page: 30,
      perPage: 100
    })
  ).toMatchObject({ page: 30, hasMore: false, incomplete: true });
});
it.each(['github', 'gitee'] as const)(
  '%s marks incomplete context even when addition and deletion counts match',
  async (provider) => {
    const f = await fixture(provider);
    const original = f.get.getMockImplementation()!;
    const partial = '@@ -1,3 +1,3 @@\n before\n-old\n+new\n';
    f.get.mockImplementation(async (input) =>
      input.url.includes('/files')
        ? {
            status: 200,
            json: [
              {
                filename: 'partial.ts',
                status: 'modified',
                additions: 1,
                deletions: 1,
                patch: provider === 'github' ? partial : { diff: partial }
              }
            ]
          }
        : original(input)
    );
    expect(await f.invoke('pull-files')).toMatchObject({
      files: [{ path: 'partial.ts', patchIncomplete: true }]
    });
  }
);
it('preserves Gitee additions, deletions and metadata-only renames without fabricating text', async () => {
  const f = await fixture('gitee');
  const original = f.get.getMockImplementation()!;
  f.get.mockImplementation(async (input) =>
    input.url.endsWith('/files')
      ? {
          status: 200,
          json: [
            {
              filename: 'new.ts',
              additions: '1',
              deletions: '0',
              patch: { new_file: true, diff: '@@ -0,0 +1 @@\n+new\n' }
            },
            {
              filename: 'old.ts',
              additions: '0',
              deletions: '1',
              patch: { deleted_file: true, diff: '@@ -1 +0,0 @@\n-old\n' }
            },
            {
              filename: 'new.png',
              additions: '0',
              deletions: '0',
              patch: { renamed_file: true, new_path: 'new.png', old_path: 'old.png', diff: '' }
            }
          ]
        }
      : original(input)
  );
  expect(await f.invoke('pull-files')).toMatchObject({
    files: [
      { status: 'added', patch: expect.stringContaining('--- /dev/null'), patchIncomplete: false },
      {
        status: 'removed',
        patch: expect.stringContaining('+++ /dev/null'),
        patchIncomplete: false
      },
      { status: 'renamed', previousPath: 'old.png', patch: null, patchIncomplete: true }
    ]
  });
});
it('preserves missing/truncated patches and marks the Gitee file cap instead of inventing an empty complete diff', async () => {
  const f = await fixture('gitee');
  const original = f.get.getMockImplementation()!;
  f.get.mockImplementation(async (input) =>
    input.url.endsWith('/files')
      ? {
          status: 200,
          json: Array.from({ length: 300 }, (_, index) => ({
            filename: `src/${index}.ts`,
            status: 'modified',
            additions: '2',
            deletions: '1',
            patch: index ? null : { diff: patch, too_large: true }
          }))
        }
      : original(input)
  );
  const result = await f.invoke('pull-files');
  expect(result).toMatchObject({ incomplete: true, hasMore: false });
  expect(
    (result.files as { patchIncomplete: boolean }[]).every((file) => file.patchIncomplete)
  ).toBe(true);
});
it('validates file page inputs, paths and provider replies without following supplied URLs', async () => {
  const f = await fixture('gitee');
  const before = f.get.mock.calls.length;
  await expect(
    f.invoke('pull-files', { owner: 'org', repo: 'app', number: 12, head, base, page: 2 })
  ).rejects.toMatchObject({ code: 'repository_invalid_input' });
  expect(f.get).toHaveBeenCalledTimes(before);
  await expect(
    f.invoke('pull-request', { owner: '../org', repo: 'app', number: 12 })
  ).rejects.toMatchObject({ code: 'repository_invalid_input' });
  f.get.mockResolvedValueOnce({ status: 200, json: { ...pull, number: 99 } });
  await expect(
    f.invoke('pull-request', { owner: 'org', repo: 'app', number: 12 })
  ).rejects.toMatchObject({ code: 'repository_invalid_response' });
});
it('routes authenticated review requests and reports changed revisions as conflict', async () => {
  const f = await fixture();
  const app = Fastify();
  cleanup.push(() => app.close());
  registerConnectorRoutes(app, {
    connections: f.service,
    resolveActor: (request) =>
      request.headers.authorization
        ? { tenantId: 'isolated', userId: String(request.headers.authorization) }
        : null
  });
  const params = new URLSearchParams({
    provider: 'github',
    connectionId: f.connection.connectionId,
    owner: 'org',
    repo: 'app',
    number: '12',
    head,
    base
  });
  const url = `/api/v1/repositories/pull-files?${params}`;
  expect((await app.inject({ url })).statusCode).toBe(401);
  expect((await app.inject({ url, headers: { authorization: 'other' } })).statusCode).toBe(403);
  expect((await app.inject({ url, headers: { authorization: 'owner' } })).statusCode).toBe(200);
  params.set('head', 'c'.repeat(40));
  const changed = await app.inject({
    url: `/api/v1/repositories/pull-files?${params}`,
    headers: { authorization: 'owner' }
  });
  expect(changed.statusCode, changed.body).toBe(409);
});
