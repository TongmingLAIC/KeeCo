import { createRepositoryReadConnector } from './repository-native.js';
import type { RepositoryHostingProtocol } from './protocol.js';
import {
  repositorySegmentSchema,
  repositoryCloneRequestSchema,
  repositoryProjectCloneOperationSchema,
  type RepositoryProjectCloneRequest,
  type RepositoryCloneRequest,
  type RepositoryCloneView,
  type RepositoryProvider,
  type RemoteRepositoryView
} from '@keeco/contracts';
import {
  ConnectorInvokeError,
  personalOperations,
  type PersonalConnectorDefinition,
  type ConnectorInvokeContext
} from '@keeco/connections';
import { createHttpRequestConnector, type HttpRequestConnectorOptions } from '@keeco/connections';
import {
  parseRemoteRepository as repository,
  repositoryStatusError as statusError,
  repositoryReadOperations,
  invokeRepositoryRead
} from './repository-protocol.js';
import { createConnectorPlugin } from '@keeco/connections';
import { repositoryWriteOperations, invokeRepositoryWrite } from './repository-create.js';
import type { RepositorySubmissions } from './repository-submissions.js';
import {
  invokeRepositoryPush,
  repositoryPushOperations,
  repositoryFetchOperation,
  repositoryIntegrationOperations,
  repositoryComparisonOperations,
  type RepositoryPushHost
} from './repository-pushing.js';
import { repositoryReviewOperations, invokeRepositoryReview } from './repository-reviews.js';
import {
  invokeRepositoryCloneJob,
  repositoryCloneJobOperations,
  repositoryCloneRecoveryOperations,
  repositoryCloneResult,
  type RepositoryCloneJobs
} from './repository-clone-jobs.js';
import { scopeRepositoryRequests, scopedRepositoryPage } from './repository-access.js';
import {
  refreshRepositoryOAuth,
  repositoryOAuthConsent,
  repositoryOAuthMode,
  type RepositoryAccess,
  type RepositoryOAuthApp,
  type RepositoryOAuthTokens
} from './repository-oauth.js';

export interface RepositoryHostingTransport {
  post?(request: {
    url: string;
    token: string;
    body: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<{ status: number; json?: unknown; headers?: Record<string, unknown> }>;
  get(request: {
    url: string;
    token: string;
    signal?: AbortSignal;
  }): Promise<{ status: number; json?: unknown; headers?: Record<string, unknown> }>;
}
export interface RepositoryHostingOptions {
  resolveAddresses?: NonNullable<HttpRequestConnectorOptions['resolveAddresses']>;
  oauth?: RepositoryOAuthApp;
  cloneJobs?: RepositoryCloneJobs;
  push?: RepositoryPushHost;
  submissions?: RepositorySubmissions;
  /** Trusted host test seam. No endpoint/transport override is accepted through HTTP or tool input. */
  transport?: RepositoryHostingTransport;
  /** Trusted desktop host port; omitted hosts do not advertise local clone support. */
  clone?: (input: {
    request: RepositoryCloneRequest;
    repository: RemoteRepositoryView;
    token: string;
    login: string;
    authority: NonNullable<ConnectorInvokeContext['authority']>;
  }) => Promise<RepositoryCloneView>;
  /** Trusted project host; target directories are allocated by its file owner. */
  cloneProject?: (input: {
    request: RepositoryProjectCloneRequest;
    repository: RemoteRepositoryView;
    token: string;
    login: string;
    authority: NonNullable<ConnectorInvokeContext['authority']>;
  }) => Promise<RepositoryCloneView>;
}
interface Credential {
  provider: RepositoryProvider;
  token: string;
  externalAccountId: string;
  login: string;
  access?: RepositoryAccess;
  oauth?: Omit<RepositoryOAuthTokens, 'accessToken'> & { clientId: string };
}
const object = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const invalid = () =>
  new ConnectorInvokeError('repository_invalid_response', '仓库服务返回了无法识别的数据。');
const externalId = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : typeof value === 'string' && /^[0-9]+$/.test(value)
      ? value
      : '';
const oid = (value: unknown) =>
  typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) ? value : null;
function credentialOf(value: unknown, provider: RepositoryProvider): Credential {
  const record = object(value);
  if (
    record?.provider !== provider ||
    typeof record.token !== 'string' ||
    !record.token ||
    typeof record.login !== 'string' ||
    typeof record.externalAccountId !== 'string'
  )
    throw new ConnectorInvokeError('repository_invalid_credential', '此连接不能用于当前仓库服务。');
  return record as unknown as Credential;
}
const refProperties = { owner: { type: 'string' }, repo: { type: 'string' } };
export function createRepositoryHostingApi(
  protocol: RepositoryHostingProtocol,
  options: Pick<RepositoryHostingOptions, 'transport' | 'resolveAddresses'> = {}
) {
  const endpoint = protocol;
  const http = createHttpRequestConnector({
    ...(options.resolveAddresses && { resolveAddresses: options.resolveAddresses }),
    protocolHeaders: protocol.headers
  });
  const transport: RepositoryHostingTransport = options.transport ?? {
    async post({ url, token, body, signal }) {
      const response = await http.personalGrant.invoke(
        'post',
        { kind: 'bearer', token, audience: endpoint.origin },
        { url, body },
        signal ? { signal } : {}
      );
      return { status: Number(response.status), json: response.json };
    },
    async get({ url, token, signal }) {
      const response = await http.personalGrant.invoke(
        'get',
        { kind: 'bearer', token, audience: endpoint.origin },
        { url },
        signal ? { signal } : {}
      );
      return {
        status: Number(response.status),
        json: response.json,
        headers: object(response.headers) ?? {}
      };
    }
  };
  const get = async (token: string, path: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    let result;
    try {
      result = await transport.get({
        url: `${endpoint.origin}${endpoint.prefix}${path}`,
        token,
        ...(signal ? { signal } : {})
      });
    } catch (cause) {
      if (signal?.aborted)
        throw new ConnectorInvokeError('repository_canceled', '仓库请求已取消。');
      if (
        cause instanceof ConnectorInvokeError &&
        ['http_request_dns_failed', 'http_request_blocked_host'].includes(cause.code)
      )
        throw new ConnectorInvokeError(
          'repository_dns_failed',
          '仓库服务的域名未解析到可用的公网地址，请检查网络或 DNS 设置。'
        );
      throw new ConnectorInvokeError(
        'repository_unavailable',
        '无法连接仓库服务，请检查网络后重试。'
      );
    }
    signal?.throwIfAborted();
    if (result.status !== 200) throw statusError(result.status, result.headers);
    return result;
  };
  const account = async (token: string, signal?: AbortSignal) => {
    const value = object((await get(token, '/user', signal)).json);
    if (!value || !externalId(value.id) || !repositorySegmentSchema.safeParse(value.login).success)
      throw invalid();
    return { externalAccountId: externalId(value.id), login: value.login as string };
  };
  return { transport, get, account };
}

/** Fixed-provider protocol adapter; credential and arbitrary URL dispatch remain unavailable to models. */
export function createRepositoryHostingConnector(
  protocol: RepositoryHostingProtocol,
  options: RepositoryHostingOptions = {}
): PersonalConnectorDefinition {
  const provider = protocol.id;
  const endpoint = protocol;
  const { transport, get, account } = createRepositoryHostingApi(protocol, options);
  const mode = repositoryOAuthMode(provider, options.oauth);
  const renewal = (oauth: Credential['oauth']) => {
    if (
      !oauth?.refreshToken ||
      !options.oauth ||
      oauth.clientId !== options.oauth.clientId ||
      (oauth.refreshExpiresAt !== undefined && oauth.refreshExpiresAt <= Date.now())
    )
      return;
    return {
      app: options.oauth,
      refreshToken: oauth.refreshToken,
      refreshExpiresAt: oauth.refreshExpiresAt
    };
  };
  const needsAuthorization = () =>
    new ConnectorInvokeError(
      'repository_access_denied',
      '请通过网页重新授权此仓库连接。',
      false,
      true
    );
  return {
    id: provider,
    provider,
    version: '1.0.0',
    async invoke(operation, input, exec) {
      if (mode || exec.authority.runId === null) throw needsAuthorization();
      const reads = createRepositoryReadConnector(protocol);
      if (!reads.operations.some((op) => op.id === operation)) throw needsAuthorization();
      return reads.invoke(operation, input, exec);
    },
    resultFailure(operation, value) {
      const output = object(value) ?? {};
      if (operation === 'integrate') {
        const result = object(output.result);
        if (result?.state === 'complete') return null;
        if (result?.state === 'paused')
          return {
            code: 'repository_integration_paused',
            message:
              '合入尚未完成，请核对源代码管理中的合并状态，解决冲突并完成提交，或明确取消合并。不要重复合入。'
          };
        return {
          code: 'repository_integration_unconfirmed',
          outcome: 'external-unknown',
          message: '合入结果尚未确认，请核对源代码管理和同步冲突中的文件与提交，不要重复合入。'
        };
      }
      if (operation === 'push') {
        const submission = object(output.submission);
        if (submission?.status === 'succeeded') return null;
        return {
          code:
            submission?.status === 'rejected'
              ? 'repository_submission_rejected'
              : 'repository_submission_unconfirmed',
          outcome: submission?.status === 'rejected' ? 'failed' : 'external-unknown',
          message: '推送尚未确认完成。请查询原推送记录，不要重新提交。'
        };
      }
      if (operation !== 'create-pull') return null;
      const submission = object(output.submission);
      if (submission?.status === 'succeeded' && object(submission.pull)) return null;
      return submission?.status === 'rejected'
        ? {
            code: 'repository_submission_rejected',
            message: '合并请求未创建，请查看提交记录中的原因。'
          }
        : {
            code: 'repository_submission_unconfirmed',
            outcome: 'external-unknown',
            message: '合并请求创建结果未确认。请查询原提交记录和远端列表，不要重新提交。'
          };
    },
    operations: personalOperations(provider, [
      ...(options.cloneJobs ? repositoryCloneJobOperations : []),
      ...(options.cloneJobs?.reviewRecovery && options.cloneJobs.recover
        ? repositoryCloneRecoveryOperations
        : []),
      ...(options.push ? repositoryPushOperations : []),
      ...(options.push?.integrate && options.push?.integrateReview
        ? repositoryIntegrationOperations
        : []),
      ...(options.push?.fetch ? [repositoryFetchOperation] : []),
      ...(options.push?.compare && options.push?.patch ? repositoryComparisonOperations : []),
      ...repositoryReviewOperations,
      ...(options.submissions && transport.post ? repositoryWriteOperations : []),
      ...(options.clone
        ? [
            {
              id: 'clone',
              title: '克隆仓库到已选择的本机目录',
              effect: 'idempotent' as const,
              version: '1.0.0',
              description:
                'Clone into a new child directory using a short-lived native folder selection. Returns admission of a durable job, not completion. Use clone-status until projectReady=true. Never overwrites an existing directory; reuse the same commandKey when checking an uncertain submission.',
              inputSchema: {
                type: 'object',
                properties: {
                  ...refProperties,
                  directoryName: {
                    type: 'string',
                    description: 'New child directory name created under the selected folder.'
                  },
                  selectionToken: {
                    type: 'string',
                    description:
                      'Short-lived token from the native folder selection; one clone per token.'
                  },
                  commandKey: {
                    type: 'string',
                    description:
                      'Idempotency key for this clone; reuse it verbatim when admission is uncertain.'
                  }
                },
                required: ['owner', 'repo', 'directoryName', 'selectionToken', 'commandKey'],
                additionalProperties: false
              }
            }
          ]
        : []),
      ...(options.cloneProject
        ? [
            {
              id: 'clone-project',
              title: '从仓库创建项目',
              effect: 'idempotent' as const,
              version: '1.1.0',
              description:
                'Clone a repository into a new managed project. The trusted host allocates its directory and returns admission of a durable job, not completion. Use clone-status until projectReady=true. Reuse the same commandKey for uncertain admission. No client filesystem path is accepted.',
              inputSchema: {
                type: 'object',
                properties: {
                  ...refProperties,
                  projectName: {
                    type: 'string',
                    minLength: 1,
                    maxLength: 120,
                    description: 'Name for the new managed KeeCo project.'
                  },
                  commandKey: {
                    type: 'string',
                    minLength: 8,
                    maxLength: 160,
                    description:
                      'Idempotency key for this clone; reuse it verbatim when admission is uncertain.'
                  }
                },
                required: ['owner', 'repo', 'projectName', 'commandKey'],
                additionalProperties: false
              }
            }
          ]
        : []),
      ...repositoryReadOperations
    ]),
    personalGrant: {
      title: endpoint.title,
      defaultAuthorizationMethod: options.oauth ? 'oauth' : 'access-token',
      ...(options.oauth ? { sessionAuthorization: 'oauth' as const } : {}),
      accountSubject: (value) => credentialOf(value, provider).externalAccountId,
      async connect(input) {
        const consent = repositoryOAuthConsent(input);
        if (
          options.oauth &&
          (consent?.clientId !== options.oauth.clientId || consent?.access?.kind !== mode)
        )
          throw needsAuthorization();
        const token = consent?.tokens.accessToken ?? input.accessToken;
        if (
          typeof token !== 'string' ||
          token.length < 8 ||
          token.length > 4096 ||
          /\s/.test(token)
        )
          throw new ConnectorInvokeError('repository_invalid_token', '请输入有效的访问令牌。');
        const verified = await account(token);
        if (!consent) return { provider, token, ...verified } satisfies Credential;
        const { accessToken: _token, ...rotation } = consent.tokens;
        return {
          provider,
          token,
          ...verified,
          ...(consent.access && { access: consent.access }),
          oauth: { ...rotation, clientId: consent.clientId }
        } satisfies Credential;
      },
      async updateCredential(value, input) {
        const previous = credentialOf(value, provider);
        const updated = credentialOf(await this.connect(input), provider);
        if (previous.access && !updated.access) throw needsAuthorization();
        if (previous.externalAccountId !== updated.externalAccountId)
          throw new ConnectorInvokeError(
            'repository_account_mismatch',
            '授权账号与原连接不一致，请使用原账号重新授权。'
          );
        return updated;
      },
      accountLabel(value) {
        return `${endpoint.title} · ${credentialOf(value, provider).login}`;
      },
      authorizationExpired(value) {
        const { oauth } = credentialOf(value, provider);
        return oauth?.expiresAt !== undefined && oauth.expiresAt <= Date.now() && !renewal(oauth);
      },
      async refresh(value) {
        const credential = credentialOf(value, provider);
        const renew = async () => {
          const grant = renewal(credential.oauth);
          if (!grant) return { kind: 'expired' } as const;
          const tokens = await refreshRepositoryOAuth(protocol, grant.app, grant.refreshToken);
          if (!tokens) return { kind: 'expired' } as const;
          const { accessToken, ...rotation } = tokens;
          const verified = await account(accessToken);
          if (verified.externalAccountId !== credential.externalAccountId)
            return { kind: 'expired' } as const;
          return {
            kind: 'refreshed',
            credential: {
              ...credential,
              ...verified,
              token: accessToken,
              oauth: {
                ...(tokens.refreshToken
                  ? {}
                  : {
                      refreshToken: grant.refreshToken,
                      ...(grant.refreshExpiresAt !== undefined && {
                        refreshExpiresAt: grant.refreshExpiresAt
                      })
                    }),
                ...rotation,
                clientId: grant.app.clientId
              }
            } satisfies Credential
          } as const;
        };
        if (credential.oauth?.expiresAt !== undefined && credential.oauth.expiresAt <= Date.now())
          return renew();
        try {
          const verified = await account(credential.token);
          if (verified.externalAccountId !== credential.externalAccountId)
            return { kind: 'expired' };
          return { kind: 'refreshed', credential: { ...credential, ...verified } };
        } catch (error) {
          if (error instanceof ConnectorInvokeError && error.code === 'repository_token_invalid')
            return renew();
          throw error;
        }
      },
      async invoke(operation, value, input, context: ConnectorInvokeContext) {
        const credential = credentialOf(value, provider);
        if (
          mode &&
          (credential.access?.kind !== mode ||
            credential.oauth?.clientId !== options.oauth?.clientId)
        )
          throw needsAuthorization();
        if (credential.oauth?.expiresAt !== undefined && credential.oauth.expiresAt <= Date.now())
          throw statusError(401);
        const getWithCredential = (path: string, signal = context.signal) =>
          get(credential.token, path, signal);
        const repositoryGet = credential.access
          ? scopeRepositoryRequests(protocol, credential.access, getWithCredential)
          : getWithCredential;
        if (credential.access && operation === 'repositories') {
          const result = await scopedRepositoryPage(
            protocol,
            credential.access,
            input,
            getWithCredential
          );
          await context.authority?.revalidate();
          return { ...result };
        }
        if (
          repositoryIntegrationOperations.some((item) => item.id === operation) ||
          repositoryPushOperations.some((item) => item.id === operation) ||
          operation === 'fetch' ||
          repositoryComparisonOperations.some((item) => item.id === operation)
        ) {
          if (!options.push)
            throw new ConnectorInvokeError('repository_unavailable', '当前宿主未接入项目推送。');
          return invokeRepositoryPush(
            operation,
            input,
            context,
            provider,
            options.push,
            async (target) => {
              const result = await repositoryGet(
                `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`,
                context.signal
              );
              const resolved = repository(protocol, result.json);
              if (resolved.owner !== target.owner || resolved.name !== target.repo)
                throw new ConnectorInvokeError(
                  'repository_review_changed',
                  '仓库身份已变化，请重新选择仓库。'
                );
              return { repository: resolved, token: credential.token, login: credential.login };
            },
            async (target, expectedRepository, branch, signal) => {
              await context.authority?.revalidate();
              const path = `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`;
              const response = object(
                (await repositoryGet(`${path}/branches/${encodeURIComponent(branch)}`, signal)).json
              );
              const commit = oid(object(response?.commit)?.sha);
              if (response?.name !== branch || !commit)
                throw new ConnectorInvokeError(
                  'repository_invalid_response',
                  '远端未返回可核验的分支提交。'
                );
              const current = repository(protocol, (await repositoryGet(path, signal)).json);
              if (
                current.externalId !== expectedRepository.externalId ||
                current.fullName !== expectedRepository.fullName
              )
                throw new ConnectorInvokeError(
                  'repository_review_changed',
                  '核验期间仓库身份发生变化，请重新选择仓库。'
                );
              await context.authority?.revalidate();
              return commit.toLowerCase();
            }
          );
        }
        if (repositoryWriteOperations.some((item) => item.id === operation)) {
          if (!options.submissions || !transport.post)
            throw new ConnectorInvokeError('repository_unavailable', '当前宿主未接入远端提交。');
          return invokeRepositoryWrite(
            protocol,
            operation,
            input,
            context,
            options.submissions,
            async (path) => {
              await context.authority?.revalidate();
              return repositoryGet(path);
            },
            async (path, body) => {
              if (credential.access) {
                const root = path.slice(0, path.lastIndexOf('/'));
                await repositoryGet(root);
                await context.authority?.revalidate();
              }
              return transport.post!({
                url: `${endpoint.origin}${endpoint.prefix}${path}`,
                token: credential.token,
                body,
                ...(context.signal ? { signal: context.signal } : {})
              });
            }
          );
        }
        if (repositoryReviewOperations.some((item) => item.id === operation)) {
          const result = await invokeRepositoryReview(protocol, operation, input, async (path) => {
            await context.authority?.revalidate();
            return repositoryGet(path);
          });
          await context.authority?.revalidate();
          return result;
        }
        if (operation === 'clone') {
          const parsed = repositoryCloneRequestSchema.safeParse(input);
          if (!parsed.success || !options.clone || !context.authority)
            throw new ConnectorInvokeError(
              'repository_invalid_input',
              '当前无法克隆仓库，请重新选择目标文件夹。'
            );
          const result = await repositoryGet(
            `/repos/${encodeURIComponent(parsed.data.owner)}/${encodeURIComponent(parsed.data.repo)}`,
            context.signal
          );
          return repositoryCloneResult(
            await options.clone({
              request: parsed.data,
              repository: repository(protocol, result.json),
              token: credential.token,
              login: credential.login,
              authority: context.authority
            })
          );
        }
        if (operation === 'clone-project') {
          const parsed = repositoryProjectCloneOperationSchema.safeParse(input);
          if (!parsed.success || !options.cloneProject || !context.authority)
            throw new ConnectorInvokeError(
              'repository_invalid_input',
              '当前无法从仓库创建项目，请检查项目名称和连接授权。'
            );
          const result = await repositoryGet(
            `/repos/${encodeURIComponent(parsed.data.owner)}/${encodeURIComponent(parsed.data.repo)}`,
            context.signal
          );
          context.signal?.throwIfAborted();
          await context.authority.revalidate();
          const { projectName, ...request } = parsed.data;
          return repositoryCloneResult(
            await options.cloneProject({
              request: { ...request, name: projectName },
              repository: repository(protocol, result.json),
              token: credential.token,
              login: credential.login,
              authority: context.authority
            })
          );
        }
        if (
          [...repositoryCloneJobOperations, ...repositoryCloneRecoveryOperations].some(
            (item) => item.id === operation
          )
        ) {
          if (!options.cloneJobs)
            throw new ConnectorInvokeError(
              'repository_unavailable',
              '当前宿主未接入仓库克隆任务。'
            );
          return invokeRepositoryCloneJob(operation, input, context, provider, options.cloneJobs);
        }
        const result = await invokeRepositoryRead(protocol, operation, input, repositoryGet);
        if (credential.access) await context.authority?.revalidate();
        return result;
      }
    }
  };
}
export function createRepositoryHostingPlugin(
  protocol: RepositoryHostingProtocol,
  options: RepositoryHostingOptions = {}
) {
  return createConnectorPlugin(createRepositoryHostingConnector(protocol, options));
}
