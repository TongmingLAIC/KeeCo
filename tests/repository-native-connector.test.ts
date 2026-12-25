import { repositoryProtocol } from '@keeco/plugins/composition/repository-protocols';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { InMemoryCredentialStore } from '@keeco/credentials';
import { ConnectionsHost, ConnectionInvokeError, type ConnectorExec } from '@keeco/connections';
import { createGithubProviderPlugin } from '../packages/plugins/src/modules/github/provider.js';
import { createGiteeProviderPlugin } from '../packages/plugins/src/modules/gitee/provider.js';
import { createRepositoryHostingConnector } from '../packages/repository-hosting/src/repository-hosting.js';
import {
  repositoryCloneJobOperations,
  repositoryCloneRecoveryOperations
} from '../packages/repository-hosting/src/repository-clone-jobs.js';
import {
  repositoryPushOperations,
  repositoryFetchOperation,
  repositoryIntegrationOperations,
  repositoryComparisonOperations
} from '../packages/repository-hosting/src/repository-pushing.js';
import { repositoryWriteOperations } from '../packages/repository-hosting/src/repository-create.js';
import { shippedDeclaration } from '../packages/plugins/src/composition/host-bundle.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

for (const provider of ['github', 'gitee'] as const) {
  describe(`${provider} native repository protocol`, () => {
    it('ships input declarations matching the host operations, including their descriptions', async () => {
      // Inspect declarations only; no account, network request or clone is used.
      const neverInvoke = async (): Promise<never> => {
        throw new Error('Declaration inspection must not execute a repository operation');
      };
      const adapter = createRepositoryHostingConnector(repositoryProtocol(provider), {
        clone: neverInvoke,
        cloneProject: neverInvoke
      });
      const declared = shippedDeclaration(provider)?.capabilities ?? [];
      for (const operation of [
        ...adapter.operations.filter((operation) =>
          ['clone', 'clone-project'].includes(operation.id)
        ),
        ...repositoryCloneJobOperations,
        ...repositoryCloneRecoveryOperations,
        ...repositoryPushOperations,
        repositoryFetchOperation,
        ...repositoryIntegrationOperations,
        ...repositoryComparisonOperations,
        ...repositoryWriteOperations
      ]) {
        const capability = declared.find((entry) => entry.id === `${provider}.${operation.id}`);
        expect(capability?.input, operation.id).toEqual(operation.inputSchema);
      }
    });
    const origin = provider === 'github' ? 'https://api.github.com' : 'https://gitee.com';
    const prefix = provider === 'github' ? '' : '/api/v5';
    const repository = {
      id: 12,
      name: 'source',
      path: 'source',
      owner: { login: 'org' },
      private: true,
      description: 'Project source',
      default_branch: 'main',
      archived: false,
      clone_url: 'https://private-token@attacker.invalid/repo',
      html_url: 'https://attacker.invalid',
      access_token: 'private-token'
    };
    async function fixture(body: unknown = repository, status = 200, headers: HeadersInit = {}) {
      const context = new Context();
      cleanup.push(() => context.fiber.dispose());
      const host = new ConnectionsHost(context, { store: new InMemoryCredentialStore() });
      await context.plugin(
        provider === 'github' ? createGithubProviderPlugin() : createGiteeProviderPlugin()
      );
      const connector = host.registry.connectorOf(`${provider}-repository`);
      expect(connector, 'provider mounts its native repository entry').not.toBeNull();
      if (!connector) throw new Error('Native repository connector missing');
      const sent: Request[] = [];
      const controller = new AbortController();
      const exec: ConnectorExec = {
        signal: controller.signal,
        authority: { runId: 'isolated-run', callId: 'isolated-call', operationVersion: '2.0.0' },
        markEffectStarted() {
          throw new Error('Read cannot start a write effect');
        },
        async secret() {
          throw new Error('Native repository HTTP must never read a secret');
        },
        fetch: Object.assign(
          async (input: string | URL | Request, init?: RequestInit) => {
            sent.push(new Request(input, init));
            return new Response(JSON.stringify(body), { status, headers });
          },
          { boundOrigins: [origin] }
        )
      };
      return {
        host,
        connector,
        sent,
        exec,
        controller,
        definition: host.registry.providerOf(provider)!
      };
    }

    it('rejects unsafe destinations and oversized bodies during transport preparation', async () => {
      const f = await fixture();
      await expect(
        Promise.resolve(f.definition.transport?.prepare(new Request('https://127.0.0.1/private')))
      ).rejects.toMatchObject({ code: 'http_request_invalid_url' });
      await expect(
        Promise.resolve(
          f.definition.transport?.prepare(
            new Request(`${origin}/oversized`, {
              method: 'POST',
              body: 'x'.repeat(2 * 1024 * 1024 + 1)
            })
          )
        )
      ).rejects.toThrow('https_request_too_large');
    });

    it('routes existing repository references through the same credential-free read protocol', async () => {
      const { host, sent, exec } = await fixture();
      const legacy = host.registry.connectorOf(provider)!;
      expect(legacy).toBe(host.service.personalConnectorOf(provider));
      expect(legacy.needsSecret).not.toBe(true);
      await expect(
        legacy.invoke(
          'repository',
          { owner: 'org', repo: 'source' },
          {
            ...exec,
            authority: { ...exec.authority, operationVersion: '1.0.0' }
          }
        )
      ).resolves.toMatchObject({ repository: { fullName: 'org/source' } });
      expect(sent.map((request) => request.url)).toEqual([`${origin}${prefix}/repos/org/source`]);
    });

    it('reads through authorized fetch and returns normalized repository data without credentials', async () => {
      const f = await fixture();
      const output = await f.connector.invoke(
        'repository',
        { owner: 'org', repo: 'source' },
        f.exec
      );
      expect(output).toMatchObject({
        repository: {
          provider,
          externalId: '12',
          fullName: 'org/source',
          private: true,
          cloneUrl: `https://${provider}.com/org/source.git`
        }
      });
      expect(JSON.stringify(output)).not.toMatch(/attacker|private-token|access_token/);
      expect(f.sent.map((request) => request.url)).toEqual([`${origin}${prefix}/repos/org/source`]);
      expect(f.sent[0]!.headers.has('authorization')).toBe(false);
      expect(f.sent[0]!.method).toBe('GET');
    });

    it('uses numbered pagination without following provider Link URLs', async () => {
      const f = await fixture([repository], 200, {
        link: '<https://attacker.invalid/>; rel="next"'
      });
      expect(
        await f.connector.invoke('repositories', { page: 2, perPage: 1 }, f.exec)
      ).toMatchObject({ page: 2, hasMore: true, repositories: [{ externalId: '12' }] });
      expect(f.sent).toHaveLength(1);
      const url = new URL(f.sent[0]!.url);
      expect(url.origin + url.pathname).toBe(`${origin}${prefix}/user/repos`);
      expect(url.searchParams.get('page')).toBe('2');
      expect(url.searchParams.get('per_page')).toBe('1');
    });

    it('reads tags and release notes using only the numbered page and published fields', async () => {
      const sha = 'a'.repeat(40);
      const input = { owner: 'org', repo: 'source', page: 2, perPage: 1 };
      const tags = await fixture([
        { name: 'v1', commit: provider === 'github' ? { sha } : sha, url: 'private' }
      ]);
      expect(await tags.connector.invoke('tags', input, tags.exec)).toEqual({
        tags: [{ name: 'v1', commit: sha }],
        page: 2,
        hasMore: true
      });
      const notes = 'x'.repeat(4097);
      const releases = await fixture([
        {
          id: 12,
          name: 'First release',
          tag_name: 'v1',
          body: notes,
          prerelease: true,
          author: 'private'
        }
      ]);
      expect(await releases.connector.invoke('releases', input, releases.exec)).toEqual({
        releases: [
          {
            id: '12',
            name: 'First release',
            tag: 'v1',
            notes: notes.slice(0, 4096),
            notesTruncated: true,
            prerelease: true,
            draft: false
          }
        ],
        page: 2,
        hasMore: true
      });
      for (const [operation, f] of [
        ['tags', tags],
        ['releases', releases]
      ] as const) {
        expect(f.sent.map((r) => [r.method, r.url])).toEqual([
          ['GET', origin + prefix + '/repos/org/source/' + operation + '?page=2&per_page=1']
        ]);
      }
    });

    it('reads validated branch commits without accepting arbitrary response fields', async () => {
      const f = await fixture([
        {
          name: 'feature/中文',
          commit: { sha: 'a'.repeat(40), token: 'private-token' },
          protected: true
        }
      ]);
      expect(
        await f.connector.invoke('branches', { owner: 'org', repo: 'source' }, f.exec)
      ).toMatchObject({
        branches: [{ name: 'feature/中文', commit: 'a'.repeat(40), protected: true }]
      });
    });

    it.each([
      ['repository', { owner: '../secret', repo: 'source' }],
      ['repository', { owner: 'org', repo: 'source', url: 'https://attacker.invalid' }],
      ['repositories', { perPage: 101 }],
      ['delete', { owner: 'org', repo: 'source' }]
    ])('refuses invalid %s input before dispatch', async (operation, input) => {
      const f = await fixture();
      await expect(f.connector.invoke(operation as string, input, f.exec)).rejects.toThrow();
      expect(f.sent).toEqual([]);
    });

    it('honors cancellation before outbound work', async () => {
      const f = await fixture();
      f.controller.abort();
      await expect(
        f.connector.invoke('repository', { owner: 'org', repo: 'source' }, f.exec)
      ).rejects.toThrow();
      expect(f.sent).toEqual([]);
    });

    it.each([302, 401, 403, 404, 429, 500])(
      'rejects provider status %s without echoing its body',
      async (status) => {
        const f = await fixture({ error: 'private-token' }, status);
        const pending = f.connector.invoke('repository', { owner: 'org', repo: 'source' }, f.exec);
        await expect(pending).rejects.toThrow();
        await expect(pending).rejects.not.toThrow('private-token');
      }
    );

    it.each([
      ['repository', { owner: 'org', repo: 'source' }, { ...repository, id: null }],
      ['tags', { owner: 'org', repo: 'source' }, [{ name: 'v1', commit: {} }]],
      ['releases', { owner: 'org', repo: 'source' }, [{ id: 1, name: 'Missing tag' }]],
      ['repositories', { perPage: 1 }, [repository, repository]],
      [
        'branches',
        { owner: 'org', repo: 'source' },
        [{ name: 'main', commit: { sha: 'not-a-commit' } }]
      ]
    ])(
      'rejects malformed %s output instead of publishing fabricated data',
      async (operation, input, body) => {
        const f = await fixture(body);
        await expect(f.connector.invoke(operation as string, input, f.exec)).rejects.toThrow();
      }
    );

    it('does not return late provider data after cancellation', async () => {
      const f = await fixture();
      const exec: ConnectorExec = {
        ...f.exec,
        fetch: Object.assign(
          async () => {
            f.controller.abort();
            return new Response(JSON.stringify(repository));
          },
          { boundOrigins: [origin] }
        )
      };
      await expect(
        f.connector.invoke('repository', { owner: 'org', repo: 'source' }, exec)
      ).rejects.toThrow();
    });

    it('preserves an authority refusal from the outbound gateway', async () => {
      const f = await fixture();
      const refusal = new ConnectionInvokeError('connection_reauth', 'Revoked before send');
      const exec: ConnectorExec = {
        ...f.exec,
        fetch: Object.assign(
          async () => {
            throw refusal;
          },
          { boundOrigins: [origin] }
        )
      };
      await expect(
        f.connector.invoke('repository', { owner: 'org', repo: 'source' }, exec)
      ).rejects.toBe(refusal);
    });

    const head = 'a'.repeat(40);
    const base = 'b'.repeat(40);
    const pull = {
      number: 12,
      title: 'Review source',
      body: 'Changed source',
      state: 'open',
      user: { login: 'owner' },
      head: { ref: 'feature', sha: head },
      base: { ref: 'main', sha: base },
      html_url: 'https://attacker.invalid',
      access_token: 'private-token'
    };

    it('lists and reads pull requests through the same bounded fetch capability', async () => {
      const list = await fixture([pull]);
      expect(
        await list.connector.invoke(
          'pull-requests',
          { owner: 'org', repo: 'source', state: 'all', page: 2, perPage: 1 },
          list.exec
        )
      ).toMatchObject({ page: 2, hasMore: true, pulls: [{ number: 12 }] });
      const url = new URL(list.sent[0]!.url);
      expect(url.origin + url.pathname).toBe(`${origin}${prefix}/repos/org/source/pulls`);
      expect(url.searchParams.get('page')).toBe('2');
      expect(url.searchParams.get('state')).toBe('all');
      const detail = await fixture(pull);
      const output = await detail.connector.invoke(
        'pull-request',
        { owner: 'org', repo: 'source', number: 12 },
        detail.exec
      );
      expect(output).toMatchObject({
        pull: { number: 12, head: { sha: head }, base: { sha: base } }
      });
      expect(JSON.stringify(output)).not.toMatch(/private-token|attacker/);
    });

    it.each([false, true])(
      'checks pull revisions before and after reading files (changed=%s)',
      async (changed) => {
        const f = await fixture();
        const sent: string[] = [];
        let readFiles = false;
        const exec: ConnectorExec = {
          ...f.exec,
          fetch: Object.assign(
            async (input: string | URL | Request, init?: RequestInit) => {
              const request = new Request(input, init);
              expect(request.headers.has('authorization')).toBe(false);
              const url = new URL(request.url);
              expect(url.origin).toBe(origin);
              sent.push(url.pathname);
              if (url.pathname.endsWith('/files')) {
                readFiles = true;
                expect(url.searchParams.has('page')).toBe(provider === 'github');
                return Response.json([
                  {
                    filename: 'src/source.ts',
                    status: 'modified',
                    additions: 1,
                    deletions: 1,
                    patch: '@@ -1 +1 @@\n-old\n+new\n'
                  }
                ]);
              }
              expect(url.pathname).toBe(`${prefix}/repos/org/source/pulls/12`);
              return Response.json(
                changed && readFiles
                  ? { ...pull, head: { ref: 'feature', sha: 'c'.repeat(40) } }
                  : pull
              );
            },
            { boundOrigins: [origin] }
          )
        };
        const pending = f.connector.invoke(
          'pull-files',
          { owner: 'org', repo: 'source', number: 12, head, base },
          exec
        );
        if (changed)
          await expect(pending).rejects.toMatchObject({ code: 'repository_review_changed' });
        else
          expect(await pending).toMatchObject({
            head,
            base,
            incomplete: false,
            files: [{ path: 'src/source.ts', patchIncomplete: false }]
          });
        expect(sent).toEqual([
          `${prefix}/repos/org/source/pulls/12`,
          `${prefix}/repos/org/source/pulls/12/files`,
          `${prefix}/repos/org/source/pulls/12`
        ]);
      }
    );
  });
}
