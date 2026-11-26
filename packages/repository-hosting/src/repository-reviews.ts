import type { RepositoryHostingProtocol } from './protocol.js';
import {
  repositoryPullListSchema,
  repositoryPullRefSchema,
  repositoryPullFilesSchema,
  parseProjectDiff,
  type RepositoryPullView,
  type RepositoryPullFile
} from '@keeco/contracts';
import { ConnectorInvokeError, type ConnectorOperation } from '@keeco/connections';

const ref = {
  owner: { type: 'string', description: 'Repository owner (user or organization name).' },
  repo: { type: 'string', description: 'Repository name, without the owner prefix.' }
};
const numbered = {
  ...ref,
  number: { type: 'integer', minimum: 1, description: 'Pull request number.' }
};
const pagination = {
  page: { type: 'integer', minimum: 1, maximum: 10000, description: 'Page number, starting at 1.' },
  perPage: {
    type: 'integer',
    minimum: 1,
    maximum: 100,
    description: 'Entries per page (1-100).'
  }
};
export const repositoryReviewOperations: ConnectorOperation[] = [
  {
    id: 'pull-requests',
    title: '读取合并请求列表',
    effect: 'none',
    version: '1.0.0',
    inputSchema: {
      type: 'object',
      properties: {
        ...ref,
        ...pagination,
        state: {
          type: 'string',
          enum: ['open', 'closed', 'all'],
          description: 'Filter by pull request state; defaults to open.'
        }
      },
      required: ['owner', 'repo'],
      additionalProperties: false
    }
  },
  {
    id: 'pull-request',
    title: '读取合并请求详情',
    effect: 'none',
    version: '1.0.0',
    inputSchema: {
      type: 'object',
      properties: numbered,
      required: ['owner', 'repo', 'number'],
      additionalProperties: false
    }
  },
  {
    id: 'pull-files',
    title: '读取合并请求文件差异',
    effect: 'none',
    version: '1.0.0',
    description:
      'Read a page of changed files at the exact head and base returned by pull-request. A changed revision requires reloading the review. Check incomplete and patchIncomplete before claiming full coverage.',
    inputSchema: {
      type: 'object',
      properties: {
        ...numbered,
        ...pagination,
        head: {
          type: 'string',
          description: 'Exact head commit from pull-request; a mismatch refuses the call.'
        },
        base: {
          type: 'string',
          description: 'Exact base commit from pull-request; a mismatch refuses the call.'
        }
      },
      required: ['owner', 'repo', 'number', 'head', 'base'],
      additionalProperties: false
    }
  }
];
type Response = { json?: unknown; headers?: Record<string, unknown> };
const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const invalid = () =>
  new ConnectorInvokeError('repository_invalid_response', '合并请求返回了无法识别的数据。');
const changed = () =>
  new ConnectorInvokeError(
    'repository_review_changed',
    '合并请求的提交已变化，请重新读取详情和文件差异。'
  );
const sha = (value: unknown) =>
  typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value)
    ? value.toLowerCase()
    : null;
const text = (value: unknown, max: number) =>
  typeof value === 'string' ? value.slice(0, max) : '';
function count(value: unknown): number | null {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof number === 'number' && Number.isSafeInteger(number) && number >= 0 ? number : null;
}
export function parseRepositoryPull(
  protocol: RepositoryHostingProtocol,
  owner: string,
  repo: string,
  raw: unknown
): RepositoryPullView {
  const row = object(raw);
  const number = count(row?.number);
  if (
    !row ||
    !number ||
    typeof row.title !== 'string' ||
    !['open', 'closed', 'merged'].includes(String(row.state))
  )
    throw invalid();
  const head = object(row.head),
    base = object(row.base);
  return {
    number,
    title: row.title.slice(0, 1000),
    body: text(row.body, 64_000),
    bodyTruncated: typeof row.body === 'string' && row.body.length > 64_000,
    state:
      row.merged === true || row.merged_at || row.state === 'merged'
        ? 'merged'
        : (row.state as 'open' | 'closed'),
    draft: row.draft === true,
    author: text(object(row.user)?.login, 200),
    webUrl: `${protocol.web}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${protocol.pullPath}/${number}`,
    updatedAt:
      typeof row.updated_at === 'string' && Number.isFinite(Date.parse(row.updated_at))
        ? row.updated_at
        : null,
    head: { ref: text(head?.label ?? head?.ref ?? row.head, 512), sha: sha(head?.sha) },
    base: { ref: text(base?.label ?? base?.ref ?? row.base, 512), sha: sha(base?.sha) }
  };
}
function path(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value.length ||
    value.length > 4096 ||
    value.includes('\0') ||
    value.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw invalid();
  return value;
}
function file(raw: unknown): RepositoryPullFile {
  const row = object(raw);
  if (!row) throw invalid();
  const nested = object(row.patch);
  const name = path(nested?.new_path ?? row.filename);
  const previous = row.previous_filename ?? nested?.old_path;
  const previousPath = previous == null ? null : path(previous);
  const status: RepositoryPullFile['status'] =
    nested?.new_file === true
      ? 'added'
      : nested?.deleted_file === true
        ? 'removed'
        : nested?.renamed_file === true
          ? 'renamed'
          : ['added', 'modified', 'removed', 'renamed', 'copied'].includes(String(row.status))
            ? (row.status as RepositoryPullFile['status'])
            : nested && typeof nested.diff === 'string'
              ? 'modified'
              : 'changed';
  const source = nested?.diff ?? row.patch;
  const additions = count(row.additions),
    deletions = count(row.deletions);
  let patch: string | null = null;
  let patchIncomplete = row.truncated === true || nested?.too_large === true;
  if (typeof source === 'string' && source.length && source.startsWith('@@ ')) {
    const bounded = source.slice(0, 262_144);
    const lines = bounded.split('\n');
    patchIncomplete ||=
      source.length > bounded.length ||
      (additions !== null && lines.filter((line) => line.startsWith('+')).length !== additions) ||
      (deletions !== null && lines.filter((line) => line.startsWith('-')).length !== deletions);
    const before = JSON.stringify(`a/${previousPath ?? name}`),
      after = JSON.stringify(`b/${name}`);
    patch = `diff --git ${before} ${after}\n--- ${status === 'added' ? '/dev/null' : before}\n+++ ${status === 'removed' ? '/dev/null' : after}\n${bounded}`;
    // Add/delete totals alone cannot detect a patch missing unchanged context.
    const parsed = parseProjectDiff(patch);
    patchIncomplete ||=
      parsed.length !== 1 ||
      parsed[0]!.metadata.length !== 2 ||
      parsed[0]!.hunks.length === 0 ||
      parsed[0]!.hunks.some((hunk) => {
        const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hunk.heading)!;
        const oldLines = hunk.lines.filter(
          (line) => line.kind === 'context' || line.kind === 'removed'
        ).length;
        const newLines = hunk.lines.filter(
          (line) => line.kind === 'context' || line.kind === 'added'
        ).length;
        return oldLines !== Number(range[2] ?? 1) || newLines !== Number(range[4] ?? 1);
      });
  } else patchIncomplete = true;
  return {
    path: name,
    previousPath: previousPath !== name ? previousPath : null,
    status,
    additions,
    deletions,
    patch,
    patchIncomplete
  };
}
const hasMore = (
  protocol: RepositoryHostingProtocol,
  response: Response,
  length: number,
  size: number
) =>
  protocol.pagedPullFiles && typeof response.headers?.link === 'string'
    ? /rel="next"/.test(response.headers.link)
    : length === size;

/** Provider responses are data. Never follow their URLs or execute patch contents. */
export async function invokeRepositoryReview(
  protocol: RepositoryHostingProtocol,
  operation: string,
  input: Record<string, unknown>,
  get: (path: string) => Promise<Response>
): Promise<Record<string, unknown>> {
  const schema =
    operation === 'pull-requests'
      ? repositoryPullListSchema
      : operation === 'pull-request'
        ? repositoryPullRefSchema
        : repositoryPullFilesSchema;
  const parsed = schema.safeParse(input);
  if (!parsed.success)
    throw new ConnectorInvokeError('repository_invalid_input', '合并请求参数不合法。');
  const params = parsed.data;
  const root = `/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}/pulls`;
  if (operation === 'pull-requests' && 'state' in params) {
    const query = new URLSearchParams({
      state: params.state,
      page: String(params.page),
      per_page: String(params.perPage),
      sort: 'updated',
      direction: 'desc'
    });
    const response = await get(`${root}?${query}`);
    if (!Array.isArray(response.json) || response.json.length > params.perPage) throw invalid();
    return {
      pulls: response.json.map((row) =>
        parseRepositoryPull(protocol, params.owner, params.repo, row)
      ),
      page: params.page,
      hasMore: hasMore(protocol, response, response.json.length, params.perPage)
    };
  }
  if (!('number' in params)) throw invalid();
  const read = async () => {
    const result = parseRepositoryPull(
      protocol,
      params.owner,
      params.repo,
      (await get(`${root}/${params.number}`)).json
    );
    if (result.number !== params.number) throw invalid();
    return result;
  };
  if (operation === 'pull-request') return { pull: await read() };
  const filesQuery = repositoryPullFilesSchema.parse(input);
  const verify = async () => {
    const current = await read();
    if (current.head.sha !== filesQuery.head || current.base.sha !== filesQuery.base)
      throw changed();
  };
  // Gitee's endpoint has no paging parameters and returns at most 300 files.
  if (!protocol.pagedPullFiles && filesQuery.page !== 1)
    throw new ConnectorInvokeError('repository_invalid_input', '此提供方的文件列表不支持分页。');
  await verify();
  const response = await get(
    `${root}/${params.number}/files${protocol.pagedPullFiles ? `?page=${filesQuery.page}&per_page=${filesQuery.perPage}` : ''}`
  );
  if (
    !Array.isArray(response.json) ||
    response.json.length > (protocol.pagedPullFiles ? filesQuery.perPage : protocol.pullFileLimit)
  )
    throw invalid();
  const files = response.json.map(file);
  if (new Set(files.map((item) => item.path)).size !== files.length) throw invalid();
  await verify();
  const capped = !protocol.pagedPullFiles
    ? files.length >= protocol.pullFileLimit
    : filesQuery.page * filesQuery.perPage >= protocol.pullFileLimit;
  return {
    files,
    page: filesQuery.page,
    hasMore:
      protocol.pagedPullFiles &&
      !capped &&
      hasMore(protocol, response, files.length, filesQuery.perPage),
    incomplete: capped,
    head: filesQuery.head,
    base: filesQuery.base
  };
}
