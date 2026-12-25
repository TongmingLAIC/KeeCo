import { repositoryProtocol } from '@keeco/plugins/composition/repository-protocols';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  createRepositoryHostingConnector,
  type RepositoryPushHost
} from '@keeco/repository-hosting';
const commit = 'b'.repeat(40),
  branch = 'feature/文件';
for (const provider of ['github', 'gitee'] as const) {
  it.each([
    'match',
    'wrong-branch',
    'malformed',
    'not-found',
    'identity-change',
    'redirect'
  ] as const)(
    `${provider} verifies through its fixed provider API and handles %s conservatively`,
    async (mode) => {
      let identity = 42;
      const paths: string[] = [];
      const verify = vi.fn<RepositoryPushHost['verify']>(async (input) => {
        expect(input).not.toHaveProperty('token');
        const sha = await input.readHead(branch, input.signal);
        const submissionId = newEntityId();
        return {
          id: submissionId,
          commandKey: input.request.commandKey,
          projectId: input.request.projectId,
          provider,
          repository: 'owner/app',
          externalRepositoryId: '42',
          branch,
          sourceCommit: commit,
          remoteCommit: null,
          status: 'unknown',
          writeAttempt: 'may-have-started',
          message: null,
          createdAt: new Date().toISOString(),
          verification: {
            id: newEntityId(),
            submissionId,
            observedCommit: sha,
            matches: sha === commit,
            checkedAt: new Date().toISOString()
          }
        };
      });
      const unavailable = async (): Promise<never> => {
        throw new Error('unexpected write');
      };
      const adapter = createRepositoryHostingConnector(repositoryProtocol(provider), {
        push: { verify, review: unavailable, push: unavailable, list: unavailable },
        transport: {
          get: async ({ url, token }) => {
            expect(token).toBe('fixture-provider-token');
            const target = new URL(url);
            expect(target.origin).toBe(
              provider === 'github' ? 'https://api.github.com' : 'https://gitee.com'
            );
            const path = target.pathname.replace('/api/v5', '');
            paths.push(path);
            if (path === '/user') return { status: 200, json: { id: 1, login: 'owner' } };
            if (path.includes('/branches/')) {
              expect(path).toBe(`/repos/owner/app/branches/${encodeURIComponent(branch)}`);
              if (mode === 'not-found') return { status: 404 };
              if (mode === 'redirect')
                return { status: 301, headers: { location: 'https://other.invalid' } };
              if (mode === 'identity-change') identity = 43;
              return {
                status: 200,
                json: {
                  name: mode === 'wrong-branch' ? 'main' : branch,
                  commit: { sha: mode === 'malformed' ? 'short' : commit.toUpperCase() }
                }
              };
            }
            return {
              status: 200,
              json: {
                id: identity,
                owner: { login: 'owner' },
                name: 'app',
                private: true,
                default_branch: 'main'
              }
            };
          }
        }
      });
      const credential = await adapter.personalGrant.connect({
        accessToken: 'fixture-provider-token'
      });
      const call = adapter.personalGrant.invoke(
        'verify-push',
        credential,
        {
          owner: 'owner',
          repo: 'app',
          projectId: newEntityId(),
          commandKey: 'exact-original-command'
        },
        {
          signal: new AbortController().signal,
          authority: {
            accountId: newEntityId(),
            tenantId: 'tenant',
            userId: 'user',
            connectionId: newEntityId(),
            lifetime: new AbortController().signal,
            revalidate: async () => {}
          }
        }
      );
      if (mode === 'match') {
        const result = await call;
        expect(result).toMatchObject({
          submission: { status: 'unknown', verification: { matches: true, observedCommit: commit } }
        });
        expect(adapter.resultFailure?.('verify-push', result)).toBeNull();
        expect(JSON.stringify(result)).not.toContain('fixture-provider-token');
      } else
        await expect(call).rejects.toMatchObject({
          code:
            mode === 'identity-change'
              ? 'repository_review_changed'
              : mode === 'not-found'
                ? 'repository_not_found'
                : mode === 'redirect'
                  ? 'repository_redirect_refused'
                  : 'repository_invalid_response'
        });
      expect(paths.filter((path) => path.includes('/branches/'))).toHaveLength(1);
      expect(verify).toHaveBeenCalledOnce();
    }
  );
}

for (const provider of ['github', 'gitee'] as const) {
  it.each([false, true])(
    `${provider} rechecks repository identity before publishing fetched observations (changed=%s)`,
    async (changed) => {
      let identity = 42;
      const unavailable = async (): Promise<never> => {
        throw Error('unexpected write');
      };
      const fetch = vi.fn<NonNullable<RepositoryPushHost['fetch']>>(async (input) => {
        expect(input.repository.externalId).toBe('42');
        expect(input.request.expectedRepositoryId).toBe('42');
        if (changed) identity = 43;
        await input.verifyRepository();
        return {
          projectId: input.request.projectId,
          provider,
          repository: 'owner/app',
          externalRepositoryId: '42',
          branch,
          commit,
          previousCommit: null,
          localCommit: commit,
          ahead: 0,
          behind: 0,
          related: true,
          commits: [],
          truncated: false,
          fetchedAt: new Date().toISOString()
        };
      });
      const adapter = createRepositoryHostingConnector(repositoryProtocol(provider), {
        push: {
          fetch,
          verify: unavailable,
          review: unavailable,
          push: unavailable,
          list: unavailable
        },
        transport: {
          get: async ({ url }) => {
            const target = new URL(url);
            expect(target.origin).toBe(
              provider === 'github' ? 'https://api.github.com' : 'https://gitee.com'
            );
            return {
              status: 200,
              json: target.pathname.endsWith('/user')
                ? { id: 1, login: 'owner' }
                : {
                    id: identity,
                    owner: { login: 'owner' },
                    name: 'app',
                    private: true,
                    default_branch: 'main'
                  }
            };
          }
        }
      });
      expect(adapter.operations.find((operation) => operation.id === 'fetch')?.effect).toBe(
        'idempotent'
      );
      const credential = await adapter.personalGrant.connect({
        accessToken: 'fixture-provider-token'
      });
      const call = adapter.personalGrant.invoke(
        'fetch',
        credential,
        {
          owner: 'owner',
          repo: 'app',
          projectId: newEntityId(),
          branch,
          expectedRepositoryId: '42'
        },
        {
          signal: new AbortController().signal,
          authority: {
            accountId: newEntityId(),
            tenantId: 'tenant',
            userId: 'user',
            connectionId: newEntityId(),
            lifetime: new AbortController().signal,
            revalidate: async () => {}
          }
        }
      );
      if (changed) await expect(call).rejects.toMatchObject({ code: 'repository_review_changed' });
      else {
        const result = await call;
        expect(result).toMatchObject({ fetched: { commit, ahead: 0, behind: 0 } });
        expect(adapter.resultFailure?.('fetch', result)).toBeNull();
        expect(JSON.stringify(result)).not.toContain('fixture-provider-token');
      }
      expect(fetch).toHaveBeenCalledOnce();
    }
  );
}
