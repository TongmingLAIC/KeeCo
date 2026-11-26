import { repositoryProtocol } from '@keeco/plugins/composition/repository-protocols';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { SqliteDatabase } from '@keeco/storage/local';
import { InMemoryCredentialStore } from '@keeco/credentials';
import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { ConnectionsService } from '@keeco/connections';
import {
  createRepositoryHostingConnector,
  RepositorySubmissions,
  repositorySubmissionsTable,
  type RepositoryHostingTransport
} from '@keeco/repository-hosting';
import { registerConnectorRoutes } from '../apps/api/src/connectors.js';

const cleanup: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const head = 'a'.repeat(40),
  base = 'b'.repeat(40),
  token = 'fixture-never-return-this-token';
async function fixture(provider: 'github' | 'gitee') {
  const root = await mkdtemp(join(tmpdir(), 'keeco-pull-create-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'state.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  await db.migrate('repository-submissions', 1, [{ sql: repositorySubmissionsTable }]);
  await migrateLocalOwnerTables(db, 'repository_submissions', [
    { table: 'repository_pull_submissions', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
  ]);
  const store = new RepositorySubmissions(db, 'sqlite');
  const get = vi.fn<RepositoryHostingTransport['get']>(async ({ url }) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path.endsWith('/user')) return { status: 200, json: { id: 12, login: 'owner' } };
    if (path.includes('/branches/'))
      return {
        status: 200,
        json: {
          name: path.endsWith('/main') ? 'main' : 'feature/文件',
          commit: { sha: path.endsWith('/main') ? base : head }
        }
      };
    return { status: 200, json: { archived: false } };
  });
  const post = vi.fn<NonNullable<RepositoryHostingTransport['post']>>(async ({ body }) => ({
    status: 201,
    json: {
      number: 42,
      title: body.title,
      body: body.body,
      draft: body.draft,
      state: 'open',
      head: { ref: body.head, sha: head },
      base: { ref: body.base, sha: base },
      user: { login: 'owner' },
      html_url: `https://${token}@evil.invalid/`
    }
  }));
  const credentialStore = new InMemoryCredentialStore();
  const service = new ConnectionsService({
    store: credentialStore,
    resolveOwnerId: async (tenantId, userId) =>
      tenantId === owner.tenantId && userId === owner.userId ? owner.ownerId : null
  });
  const adapter = createRepositoryHostingConnector(repositoryProtocol(provider), {
    submissions: store,
    transport: { get, post }
  });
  const unregister = service.registerAdapter(adapter);
  cleanup.push(() => service.close());
  const connection = await service.connect({
    tenantId: owner.tenantId,
    userId: owner.userId,
    connectorId: provider,
    visibility: 'personal',
    account: { accessToken: token, operations: ['repository', 'branches'] }
  });
  const selection = { provider, connectionId: connection.connectionId };
  const input = {
    owner: 'owner',
    repo: 'app',
    head: 'feature/文件',
    base: 'main',
    headCommit: head,
    baseCommit: base,
    title: '修复保存',
    body: '验证通过\n不要自动合并',
    draft: true,
    commandKey: 'create-first-request'
  };
  const app = Fastify();
  cleanup.push(() => app.close());
  registerConnectorRoutes(app, {
    connections: service,
    resolveActor: (request) =>
      request.headers['x-test-user']
        ? { tenantId: owner.tenantId, userId: String(request.headers['x-test-user']) }
        : null
  });
  const send = (payload = input, user = owner.userId) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/repositories/pulls',
      headers: { 'x-test-user': user },
      payload: { ...selection, ...payload }
    });
  const grant = () =>
    service.grantOperations(owner.tenantId, owner.userId, connection.connectionId, [
      'create-pull',
      'pull-submissions'
    ]);
  return {
    adapter,
    owner,
    db,
    store,
    service,
    connection,
    selection,
    input,
    send,
    grant,
    get,
    post,
    app,
    provider,
    unregister,
    filename: join(root, 'state.sqlite')
  };
}
for (const provider of ['github', 'gitee'] as const)
  describe(provider, () => {
    it('requires separate consent and performs one remote write across concurrent requests and service reconstruction', async () => {
      const f = await fixture(provider);
      expect((await f.send()).statusCode).toBe(403);
      expect(f.post).not.toHaveBeenCalled();
      await f.grant();
      const responses = await Promise.all([f.send(), f.send()]);
      expect(responses.every((response) => response.statusCode === 200)).toBe(true);
      expect(f.post).toHaveBeenCalledOnce();
      const result = (await f.send()).json().submission;
      expect(result).toMatchObject({
        status: 'succeeded',
        revisionChanged: false,
        pull: {
          number: 42,
          draft: true,
          webUrl: `https://${provider}.com/owner/app/${provider === 'github' ? 'pull' : 'pulls'}/42`
        }
      });
      expect(JSON.stringify(result)).not.toContain(token);
      expect(f.adapter.resultFailure?.('create-pull', { submission: result })).toBeNull();
      expect(f.post.mock.calls[0]![0]).toMatchObject({
        url: `https://${provider === 'github' ? 'api.github.com' : 'gitee.com/api/v5'}/repos/owner/app/pulls`,
        body: {
          head: 'feature/文件',
          base: 'main',
          title: f.input.title,
          body: f.input.body,
          draft: true
        }
      });
      f.unregister();
      await f.db.close();
      const reopened = await SqliteDatabase.open(f.filename);
      cleanup.push(() => reopened.close());
      f.service.registerAdapter(
        createRepositoryHostingConnector(repositoryProtocol(provider), {
          submissions: new RepositorySubmissions(reopened, 'sqlite'),
          transport: { get: f.get, post: f.post }
        })
      );
      expect((await f.send()).json().submission).toEqual(result);
      expect(f.post).toHaveBeenCalledOnce();
      expect((await f.send({ ...f.input, title: 'changed' })).statusCode).toBe(409);
      expect((await f.send(f.input, 'other')).statusCode).toBe(403);
      const list = await f.app.inject({
        method: 'GET',
        url: `/api/v1/repositories/pull-submissions?${new URLSearchParams({ ...f.selection, owner: 'owner', repo: 'app' })}`,
        headers: { 'x-test-user': f.owner.userId }
      });
      expect(list.json().submissions).toEqual([result]);
    });
    it.each(['network', 'invalid-response', 'server-error', 'permission', 'changed-head'] as const)(
      'preserves the observed %s outcome without replaying the write',
      async (mode) => {
        const f = await fixture(provider);
        await f.grant();
        if (mode === 'network') f.post.mockRejectedValue(new Error(token));
        if (mode === 'invalid-response')
          f.post.mockResolvedValue({ status: 201, json: { secret: token } });
        if (mode === 'server-error')
          f.post.mockResolvedValue({ status: 500, json: { message: token } });
        if (mode === 'permission')
          f.post.mockResolvedValue({ status: 403, json: { message: token } });
        if (mode === 'changed-head') {
          const original = f.post.getMockImplementation()!;
          f.post.mockImplementation(async (input) => {
            const result = await original(input);
            (result.json as { head: { sha: string } }).head.sha = 'c'.repeat(40);
            return result;
          });
        }
        const first = (await f.send()).json().submission;
        expect(first.status).toBe(
          mode === 'permission' ? 'rejected' : mode === 'changed-head' ? 'succeeded' : 'unknown'
        );
        expect(first.revisionChanged).toBe(mode === 'changed-head');
        const failure = f.adapter.resultFailure?.('create-pull', { submission: first });
        if (mode === 'changed-head') expect(failure).toBeNull();
        else
          expect(failure?.code).toBe(
            mode === 'permission'
              ? 'repository_submission_rejected'
              : 'repository_submission_unconfirmed'
          );
        expect(JSON.stringify(first)).not.toContain(token);
        expect((await f.send()).json().submission).toEqual(first);
        expect(f.post).toHaveBeenCalledOnce();
      }
    );
    it('does not repeat a write when saving its result fails', async () => {
      const f = await fixture(provider);
      await f.grant();
      const save = vi.spyOn(f.store, 'finish').mockRejectedValueOnce(new Error('disk unavailable'));
      const interrupted = await f.send();
      expect(interrupted.statusCode).toBe(409);
      expect(interrupted.json().error.code).toBe('connector_effect_unknown');
      expect(interrupted.json().error.message).not.toContain('稍后重试');
      expect((await f.send()).json().submission.status).toBe('pending');
      expect(f.post).toHaveBeenCalledOnce();
      save.mockRestore();
    });

    it('refuses stale branches before any write and rechecks a revoked grant after reads', async () => {
      const f = await fixture(provider);
      await f.grant();
      expect((await f.send({ ...f.input, headCommit: base })).statusCode).toBe(409);
      expect(f.post).not.toHaveBeenCalled();
      const original = f.get.getMockImplementation()!;
      f.get.mockImplementation(async (input) => {
        const result = await original(input);
        if (input.url.includes('/branches/'))
          await f.service.disconnect(f.owner.tenantId, f.owner.userId, f.connection.connectionId);
        return result;
      });
      expect((await f.send()).statusCode).toBe(409);
      expect(f.post).not.toHaveBeenCalled();
    });
  });

it('classifies pending and malformed creation receipts conservatively without changing read operations', () => {
  const adapter = createRepositoryHostingConnector(repositoryProtocol('github'));
  for (const submission of [
    undefined,
    null,
    { status: 'pending' },
    { status: 'succeeded', pull: null }
  ])
    expect(adapter.resultFailure?.('create-pull', { submission })?.code).toBe(
      'repository_submission_unconfirmed'
    );
  expect(
    adapter.resultFailure?.('pull-submissions', { submissions: [{ status: 'unknown' }] })
  ).toBeNull();
});
