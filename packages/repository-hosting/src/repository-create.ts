import type { RepositoryHostingProtocol } from './protocol.js';
import {
  repositoryPullCreateSchema,
  repositoryRefSchema,
  type RepositoryPullSubmission
} from '@keeco/contracts';
import {
  ConnectorInvokeError,
  type ConnectorOperation,
  type ConnectorInvokeContext
} from '@keeco/connections';
import { parseRepositoryPull } from './repository-reviews.js';
import type { RepositorySubmissions } from './repository-submissions.js';

export const repositoryWriteOperations: ConnectorOperation[] = [
  {
    id: 'create-pull',
    title: '创建合并请求',
    effect: 'external-unknown',
    effectBoundary: 'explicit',
    version: '1.0.0',
    description:
      'Create a pull request between branches of this repository after explicit authorization. Use the observed branch commits; branches must already exist remotely. Reuse commandKey with identical arguments when checking a lost response. Pending or unknown does not authorize another write.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'Repository owner (user or organization name).' },
        repo: { type: 'string', description: 'Repository name, without the owner prefix.' },
        commandKey: {
          type: 'string',
          description:
            'Idempotency key for this pull request; reuse it verbatim when a response is lost. Never issue a second key for the same write.'
        },
        title: { type: 'string', description: 'Pull request title.' },
        body: { type: 'string', description: 'Optional pull request description.' },
        head: { type: 'string', description: 'Source branch with the changes.' },
        base: { type: 'string', description: 'Target branch to merge into.' },
        headCommit: {
          type: 'string',
          description: 'Exact observed commit of head; the call is refused if it changed.'
        },
        baseCommit: {
          type: 'string',
          description: 'Exact observed commit of base; the call is refused if it changed.'
        },
        draft: { type: 'boolean', description: 'Create as a draft pull request.' }
      },
      required: [
        'owner',
        'repo',
        'commandKey',
        'title',
        'head',
        'base',
        'headCommit',
        'baseCommit'
      ],
      additionalProperties: false
    }
  },
  {
    id: 'pull-submissions',
    title: '查询自己的合并请求提交记录',
    effect: 'none',
    version: '1.0.0',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'Repository owner (user or organization name).' },
        repo: { type: 'string', description: 'Repository name, without the owner prefix.' }
      },
      required: ['owner', 'repo'],
      additionalProperties: false
    }
  }
];
type Response = { status: number; json?: unknown };
const object = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
export async function invokeRepositoryWrite(
  protocol: RepositoryHostingProtocol,
  operation: string,
  input: Record<string, unknown>,
  context: ConnectorInvokeContext,
  store: RepositorySubmissions,
  get: (path: string) => Promise<Response>,
  post: (path: string, body: Record<string, unknown>) => Promise<Response>
) {
  const provider = protocol.id;
  const authority = context.authority;
  if (!authority)
    throw new ConnectorInvokeError('repository_access_denied', '无法核对当前连接授权。');
  await authority.revalidate();
  if (operation === 'pull-submissions') {
    const ref = repositoryRefSchema.parse(input);
    const submissions = await store.list(authority, provider, ref.owner, ref.repo);
    await authority.revalidate();
    return { submissions };
  }
  const parsed = repositoryPullCreateSchema.safeParse(input);
  if (!parsed.success)
    throw new ConnectorInvokeError('repository_invalid_input', '请填写标题并选择不同的远端分支。');
  const request = parsed.data;
  const existing = await store.find(authority, provider, request);
  if (existing) {
    await authority.revalidate();
    return { submission: existing };
  }
  const root = `/repos/${encodeURIComponent(request.owner)}/${encodeURIComponent(request.repo)}`;
  const repository = object((await get(root)).json);
  if (!repository || repository.archived === true)
    throw new ConnectorInvokeError(
      'repository_access_denied',
      '仓库已归档或无法读取，不能创建合并请求。'
    );
  for (const [ref, commit] of [
    [request.head, request.headCommit],
    [request.base, request.baseCommit]
  ]) {
    const branch = object((await get(`${root}/branches/${encodeURIComponent(ref!)}`)).json);
    if (object(branch?.commit)?.sha !== commit)
      throw new ConnectorInvokeError(
        'repository_review_changed',
        '分支提交已变化，请刷新分支后重新检查。'
      );
  }
  context.signal?.throwIfAborted();
  await authority.revalidate();
  const admission = await store.begin(authority, provider, request);
  if (!admission.claimed) {
    await authority.revalidate();
    return { submission: admission.record };
  }
  const record = admission.record;
  let dispatched = false;
  try {
    context.signal?.throwIfAborted();
    await authority.revalidate();
    context.signal?.throwIfAborted();
    context.markEffectStarted?.();
    dispatched = true;
    const response = await post(`${root}/pulls`, {
      title: request.title,
      body: request.body,
      head: request.head,
      base: request.base,
      draft: request.draft
    });
    if (response.status === 201) {
      record.pull = parseRepositoryPull(protocol, request.owner, request.repo, response.json);
      record.status = 'succeeded';
      record.revisionChanged =
        record.pull.head.sha !== request.headCommit || record.pull.base.sha !== request.baseCommit;
      record.message = record.revisionChanged
        ? '已创建；提交期间分支发生变化，请在审阅页重新核对差异。'
        : null;
      if (request.draft && !record.pull.draft)
        record.message = `${record.message ?? '已创建。'}远端返回的请求不是草稿，请核对远端状态。`;
    } else if ([400, 401, 403, 404, 409, 422, 429].includes(response.status)) {
      record.status = 'rejected';
      record.message =
        response.status === 401 || response.status === 403
          ? '远端拒绝创建，请检查令牌的仓库写权限。'
          : response.status === 422 || response.status === 409
            ? '远端拒绝创建，请检查是否已有合并请求、分支是否有差异。'
            : response.status === 429
              ? '远端请求过多，请稍后再提交。'
              : '远端拒绝创建，请核对仓库和分支。';
    } else {
      record.status = 'unknown';
      record.message = '创建结果未确认，请查看远端合并请求列表；不会自动重复提交。';
    }
  } catch {
    record.status = dispatched ? 'unknown' : 'rejected';
    record.message = dispatched
      ? '创建结果未确认。请查看远端合并请求列表；不会自动重复提交。'
      : '发送前操作已停止，请检查当前连接授权。';
  }
  await store.finish(authority, record);
  await authority.revalidate();
  return { submission: record as RepositoryPullSubmission };
}
