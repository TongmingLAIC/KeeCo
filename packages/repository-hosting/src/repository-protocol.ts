import type { RepositoryHostingProtocol } from './protocol.js';
import {
  repositoryPageSchema,
  repositoryRefSchema,
  repositoryBranchesQuerySchema,
  repositorySegmentSchema,
  type RemoteRepositoryView
} from '@keeco/contracts';
import { ConnectorInvokeError, type ConnectorOperation } from '@keeco/connections';

const object = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const invalid = () =>
  new ConnectorInvokeError('repository_invalid_response', '仓库服务返回了无法识别的数据。');
const text = (value: unknown, max = 200) => (typeof value === 'string' ? value.slice(0, max) : '');
const externalId = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : typeof value === 'string' && /^[0-9]+$/.test(value)
      ? value
      : '';
const oid = (value: unknown) =>
  typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) ? value : null;
function statusError(status: number, headers?: Record<string, unknown>) {
  if (status === 401)
    return new ConnectorInvokeError(
      'repository_token_invalid',
      '访问令牌已失效，请更新此连接的凭据。',
      true,
      true
    );
  if (status === 429 || (status === 403 && String(headers?.['x-ratelimit-remaining']) === '0'))
    return new ConnectorInvokeError(
      'repository_rate_limited',
      '仓库服务的请求额度已用完，请稍后重试。'
    );
  if (status === 403)
    return new ConnectorInvokeError(
      'repository_access_denied',
      '访问令牌没有此操作的权限，或组织尚未授权访问。'
    );
  if (status === 404)
    return new ConnectorInvokeError('repository_not_found', '仓库不存在，或此连接无权访问。');
  if (status >= 300 && status < 400)
    return new ConnectorInvokeError(
      'repository_redirect_refused',
      '仓库地址已重定向，请核对提供方及仓库名称后重试。'
    );
  return new ConnectorInvokeError('repository_unavailable', '仓库服务暂时不可用，请稍后重试。');
}
function repository(protocol: RepositoryHostingProtocol, value: unknown): RemoteRepositoryView {
  const provider = protocol.id;
  const row = object(value),
    owner = object(row?.owner);
  // Gitee's owner is the account managing the repository. Organization repositories
  // use the namespace path in their API, web and clone URLs.
  const ownerPath =
    protocol.ownerField === 'namespace'
      ? (object(row?.namespace)?.path ?? owner?.login)
      : owner?.login;
  const ownerName = repositorySegmentSchema.safeParse(ownerPath),
    name = repositorySegmentSchema.safeParse(row?.path ?? row?.name);
  if (
    !row ||
    !ownerName.success ||
    !name.success ||
    !externalId(row.id) ||
    typeof row.private !== 'boolean'
  )
    throw invalid();
  const fullName = `${ownerName.data}/${name.data}`;
  const webUrl = `${protocol.web}/${encodeURIComponent(ownerName.data)}/${encodeURIComponent(name.data)}`;
  return {
    provider,
    externalId: externalId(row.id),
    owner: ownerName.data,
    name: name.data,
    fullName,
    description: text(row.description, 2000),
    private: row.private,
    archived: row.archived === true,
    defaultBranch:
      typeof row.default_branch === 'string' && row.default_branch.length <= 255
        ? row.default_branch
        : null,
    webUrl,
    cloneUrl: `${webUrl}.git`,
    updatedAt:
      typeof row.updated_at === 'string' && Number.isFinite(Date.parse(row.updated_at))
        ? row.updated_at
        : null
  };
}
const pageProperties = {
  page: { type: 'integer', minimum: 1, maximum: 10000, description: 'Page number, starting at 1.' },
  perPage: {
    type: 'integer',
    minimum: 1,
    maximum: 100,
    description: 'Entries per page (1-100).'
  }
};
const refProperties = {
  owner: { type: 'string', description: 'Repository owner (user or organization name).' },
  repo: { type: 'string', description: 'Repository name, without the owner prefix.' }
};

export { repository as parseRemoteRepository, statusError as repositoryStatusError };

/** Shared protocol declarations; legacy bindings retain their original operation versions. */
export const repositoryReadOperations: readonly ConnectorOperation[] = [
  {
    id: 'repositories',
    title: '读取可访问的仓库',
    effect: 'none',
    version: '1.0.0',
    description:
      'List one page of repositories accessible to the connected account. Pagination is explicit.',
    inputSchema: { type: 'object', properties: pageProperties, additionalProperties: false }
  },
  {
    id: 'repository',
    title: '读取仓库信息',
    effect: 'none',
    version: '1.0.0',
    inputSchema: {
      type: 'object',
      properties: refProperties,
      required: ['owner', 'repo'],
      additionalProperties: false
    }
  },
  ...(
    [
      ['branches', '读取仓库分支'],
      ['tags', '查看版本标签'],
      ['releases', '查看发布版本']
    ] as const
  ).map(([id, title]) => ({
    id,
    title,
    effect: 'none' as const,
    version: '1.0.0',
    inputSchema: {
      type: 'object',
      properties: { ...refProperties, ...pageProperties },
      required: ['owner', 'repo'],
      additionalProperties: false
    }
  }))
];

/** Pure provider protocol; the caller supplies its already authorized HTTP boundary. */
export async function invokeRepositoryRead(
  protocol: RepositoryHostingProtocol,
  operation: string,
  input: Record<string, unknown>,
  get: (path: string) => Promise<{ json?: unknown; headers?: Record<string, unknown> }>
): Promise<Record<string, unknown>> {
  const schema =
    operation === 'repositories'
      ? repositoryPageSchema
      : operation === 'repository'
        ? repositoryRefSchema
        : ['branches', 'tags', 'releases'].includes(operation)
          ? repositoryBranchesQuerySchema
          : null;
  const parsed = schema?.safeParse(input);
  if (!parsed?.success)
    throw new ConnectorInvokeError('repository_invalid_input', '仓库请求参数不合法。');
  const params = parsed.data;
  if (operation === 'repository' && 'owner' in params) {
    const result = await get(
      `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}`
    );
    return { repository: repository(protocol, result.json) };
  }
  const page = 'page' in params ? params.page : 1,
    perPage = 'perPage' in params ? params.perPage : 30;
  const path =
    operation === 'repositories'
      ? '/user/repos'
      : `/repos/${encodeURIComponent((params as { owner: string }).owner)}/${encodeURIComponent((params as { repo: string }).repo)}/${operation}`;
  const query = new URLSearchParams({ page: String(page), per_page: String(perPage) });
  if (operation === 'repositories') {
    query.set('sort', 'updated');
    query.set('direction', 'desc');
  }
  const result = await get(`${path}?${query}`);
  if (!Array.isArray(result.json) || result.json.length > perPage) throw invalid();
  // No arbitrary Link URL is followed. Request the next numbered page only.
  const link = result.headers?.link;
  const hasMore =
    protocol.linkPagination && typeof link === 'string'
      ? /rel="next"/.test(link)
      : result.json.length === perPage;
  if (operation === 'repositories')
    return { repositories: result.json.map((row) => repository(protocol, row)), page, hasMore };
  if (operation === 'releases') {
    const releases = result.json.map((value) => {
      const row = object(value);
      if (!row || !externalId(row.id) || typeof row.tag_name !== 'string' || !row.tag_name)
        throw invalid();
      return {
        id: externalId(row.id),
        tag: text(row.tag_name, 255),
        name: text(row.name, 500),
        notes: text(row.body, 4096),
        notesTruncated: typeof row.body === 'string' && row.body.length > 4096,
        prerelease: row.prerelease === true,
        draft: row.draft === true
      };
    });
    return { releases, page, hasMore };
  }
  return {
    [operation]: result.json.map((value) => {
      const row = object(value),
        commit = oid(
          object(row?.commit)?.sha ??
            (protocol.tagCommit === 'string' && operation === 'tags' ? row?.commit : null)
        );
      if (
        !row ||
        typeof row.name !== 'string' ||
        !row.name.length ||
        row.name.length > 255 ||
        [...row.name].some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
        ) ||
        !commit
      )
        throw invalid();
      return {
        name: row.name,
        commit,
        ...(operation === 'branches' && { protected: row.protected === true })
      };
    }),
    page,
    hasMore
  };
}
