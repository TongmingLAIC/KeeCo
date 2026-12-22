import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ManagedConnection,
  RemoteRepositoryView,
  RemoteBranchPage,
  RepositoryPullCreate as PullInput,
  RepositoryPullSubmission
} from '@keeco/contracts';
import { apiGet, apiCommand, createClientIdempotencyKey } from '@keeco/shared/api';
import { Button, Checkbox, Input, Select } from '@keeco/components/basic';

const operations = ['create-pull', 'pull-submissions'];
export function RepositoryPullCreate({
  repository,
  connection,
  onOpen
}: {
  repository: RemoteRepositoryView;
  connection: ManagedConnection;
  onOpen(number: number): void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const client = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [granted, setGranted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [head, setHead] = useState('');
  const [base, setBase] = useState(repository.defaultBranch ?? '');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [draft, setDraft] = useState(true);
  const [submitted, setSubmitted] = useState<PullInput>();
  const [result, setResult] = useState<RepositoryPullSubmission>();
  const allowed = granted || operations.every((op) => connection.grantedOperations.includes(op));
  const selection = {
    provider: repository.provider,
    connectionId: connection.connectionId,
    owner: repository.owner,
    repo: repository.name
  };
  const records = useQuery({
    queryKey: ['repository-submissions', connection.connectionId, repository.fullName],
    enabled: allowed,
    retry: false,
    queryFn: ({ signal }) =>
      apiGet<{ submissions: RepositoryPullSubmission[] }>('/api/v1/repositories/pull-submissions', {
        query: selection,
        signal
      })
  });
  const branches = useInfiniteQuery({
    queryKey: ['repository-create-branches', connection.connectionId, repository.fullName],
    enabled: expanded && allowed,
    retry: false,
    initialPageParam: 1,
    queryFn: ({ signal, pageParam }) =>
      apiGet<RemoteBranchPage>('/api/v1/repositories/branches', {
        query: { ...selection, page: pageParam, perPage: 100 },
        signal
      }),
    getNextPageParam: (last) => (last.hasMore ? last.page + 1 : undefined)
  });
  const choices = [
    ...new Map(
      branches.data?.pages.flatMap((page) => page.branches).map((branch) => [branch.name, branch])
    ).values()
  ];
  const source = choices.find((branch) => branch.name === head),
    target = choices.find((branch) => branch.name === base);
  async function grant() {
    setBusy(true);
    setError('');
    try {
      await apiCommand(
        `/api/v1/connections/${encodeURIComponent(connection.connectionId)}/operations`,
        { operations }
      );
      setGranted(true);
      void client.invalidateQueries({ queryKey: ['repository-connections'] });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法更新连接授权。');
    } finally {
      setBusy(false);
    }
  }
  async function submit() {
    if (busy || (!submitted && (!source || !target || head === base || !title.trim()))) return;
    const input = submitted ?? {
      owner: repository.owner,
      repo: repository.name,
      head,
      base,
      headCommit: source!.commit,
      baseCommit: target!.commit,
      title: title.trim(),
      body,
      draft,
      commandKey: createClientIdempotencyKey('repository-pull')
    };
    setSubmitted(input);
    setBusy(true);
    setError('');
    try {
      const response = await apiCommand<{ submission: RepositoryPullSubmission }>(
        '/api/v1/repositories/pulls',
        { ...selection, ...input }
      );
      setResult(response.submission);
      void records.refetch();
      void client.invalidateQueries({
        queryKey: ['repository-pulls', connection.connectionId, repository.fullName]
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法确认提交结果，请查询后再操作。');
      const code = (cause as { code?: string })?.code;
      if (
        ['invalid_request', 'repository_invalid_input', 'repository_review_changed'].includes(
          code ?? ''
        )
      )
        setSubmitted(undefined);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="repository-pull-create" aria-label={interfaceCopy('创建合并请求')}>
      <div className="repository-browser-actions">
        <Button disabled={repository.archived} onClick={() => setExpanded(!expanded)}>
          {expanded ? interfaceCopy('收起创建表单') : interfaceCopy('创建合并请求')}
        </Button>
      </div>
      {expanded &&
        (!allowed ? (
          <>
            <p>{interfaceCopy('允许此连接创建合并请求。提交前可以检查分支、标题和说明。')}</p>
            <Button type="primary" loading={busy} onClick={() => void grant()}>
              {interfaceCopy('允许创建合并请求')}
            </Button>
          </>
        ) : (
          <div className="repository-pull-form">
            <div className="repository-pull-branches">
              <label>
                {interfaceCopy('来源分支')}
                <Select
                  aria-label={interfaceCopy('来源分支')}
                  showSearch
                  optionFilterProp="label"
                  value={head || undefined}
                  placeholder={interfaceCopy('选择已推送的分支')}
                  disabled={!!submitted}
                  loading={branches.isFetching}
                  options={choices.map((branch) => ({ value: branch.name, label: branch.name }))}
                  onChange={setHead}
                />
              </label>
              <span aria-hidden="true">→</span>
              <label>
                {interfaceCopy('目标分支')}
                <Select
                  aria-label={interfaceCopy('目标分支')}
                  showSearch
                  optionFilterProp="label"
                  value={base || undefined}
                  disabled={!!submitted}
                  options={choices.map((branch) => ({ value: branch.name, label: branch.name }))}
                  onChange={setBase}
                />
              </label>
            </div>
            <small className="repository-pull-revisions">
              {source ? `${head} · ${source.commit.slice(0, 10)}` : interfaceCopy('选择来源分支')} →{' '}
              {target ? `${base} · ${target.commit.slice(0, 10)}` : interfaceCopy('选择目标分支')}
            </small>
            {!submitted && (
              <div className="repository-browser-actions">
                <Button disabled={branches.isFetching} onClick={() => void branches.refetch()}>
                  {interfaceCopy('刷新分支')}
                </Button>
                {branches.hasNextPage && (
                  <Button
                    disabled={branches.isFetching}
                    onClick={() => void branches.fetchNextPage()}
                  >
                    {interfaceCopy('加载更多分支')}
                  </Button>
                )}
              </div>
            )}
            {branches.error && (
              <StatusNotice as="p" tone="error" role="alert">
                {branches.error.message}
              </StatusNotice>
            )}
            <label>
              {interfaceCopy('标题')}
              <Input
                aria-label={interfaceCopy('合并请求标题')}
                maxLength={256}
                value={title}
                disabled={!!submitted}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            <label>
              {interfaceCopy('说明')}
              <Input.TextArea
                aria-label={interfaceCopy('合并请求说明')}
                maxLength={60_000}
                autoSize={{ minRows: 4, maxRows: 12 }}
                value={body}
                disabled={!!submitted}
                onChange={(event) => setBody(event.target.value)}
                placeholder={interfaceCopy('说明改动原因、内容和验证结果')}
              />
            </label>
            <Checkbox
              checked={draft}
              disabled={!!submitted}
              onChange={(event) => setDraft(event.target.checked)}
            >
              {interfaceCopy('先创建为草稿')}
            </Checkbox>
            {head && head === base && (
              <StatusNotice as="p" tone="warning" role="alert">
                {interfaceCopy('来源分支和目标分支不能相同。')}
              </StatusNotice>
            )}
            {!result || ['pending', 'unknown'].includes(result.status) ? (
              <Button
                type="primary"
                loading={busy}
                disabled={!submitted && (!source || !target || head === base || !title.trim())}
                onClick={() => void submit()}
              >
                {submitted
                  ? interfaceCopy('查询提交结果')
                  : draft
                    ? interfaceCopy('创建草稿合并请求')
                    : interfaceCopy('提交合并请求')}
              </Button>
            ) : result.status === 'rejected' ? (
              <Button
                variant="outlined"
                onClick={() => {
                  setSubmitted(undefined);
                  setResult(undefined);
                  setError('');
                  void branches.refetch();
                }}
              >
                {interfaceCopy('修改后重新提交')}
              </Button>
            ) : (
              <Button onClick={() => onOpen(result.pull!.number)}>
                {interfaceCopy('打开合并请求 #{{v0}}', { v0: result.pull!.number })}
              </Button>
            )}
            {result && (
              <StatusNotice
                as="p"
                tone={
                  result.message != null
                    ? 'info'
                    : result.status === 'succeeded'
                      ? 'info'
                      : 'neutral'
                }
                role="status"
              >
                {result.message ??
                  (result.status === 'succeeded'
                    ? interfaceCopy('已创建 #{{v0}}', { v0: result.pull?.number })
                    : interfaceCopy(
                        '提交结果尚未确认，请稍后查询或查看远端合并请求列表；不会自动重发。'
                      ))}
              </StatusNotice>
            )}
          </div>
        ))}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {allowed && (
        <div className="repository-submissions">
          {records.error && (
            <StatusNotice as="p" tone="error" role="alert">
              {records.error.message}
            </StatusNotice>
          )}
          {!!records.data?.submissions.length && (
            <>
              <div className="repository-browser-actions">
                <span>{interfaceCopy('最近提交')}</span>
                <Button disabled={records.isFetching} onClick={() => void records.refetch()}>
                  {interfaceCopy('刷新提交记录')}
                </Button>
              </div>
              {records.data.submissions.map((record) => (
                <div key={record.id} className="repository-submission">
                  <strong>{record.title}</strong>
                  <small>
                    {record.head} → {record.base}
                  </small>
                  <small>
                    {interfaceCopy('创建于：')}
                    <time dateTime={record.createdAt}>{formatDateTime(record.createdAt)}</time>
                  </small>
                  {record.status === 'succeeded' && record.pull ? (
                    <Button onClick={() => onOpen(record.pull!.number)}>
                      {interfaceCopy('打开 #{{v0}}', { v0: record.pull.number })}
                    </Button>
                  ) : (
                    <span>
                      {record.status === 'rejected'
                        ? interfaceCopy('远端未创建')
                        : interfaceCopy('提交结果未确认')}
                    </span>
                  )}
                  {(record.message || record.status !== 'succeeded') && (
                    <small>
                      {record.message ?? interfaceCopy('请检查远端合并请求列表，不要重复创建。')}
                    </small>
                  )}
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </section>
  );
}
