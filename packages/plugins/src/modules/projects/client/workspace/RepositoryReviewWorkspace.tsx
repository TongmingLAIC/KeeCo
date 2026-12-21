import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type {
  RepositoryPullFile,
  RepositoryPullFiles,
  RepositoryPullView,
  RepositoryReviewReference
} from '@keeco/contracts';
import { apiGet } from '@keeco/shared/api';
import { Button } from '@keeco/components/basic/Controls';
import {
  ChangeFileNavigator,
  changeLabels as statusLabel
} from '@keeco/components/advanced/fileExplorer/ChangeFileNavigator';
import { ProjectDiffViewer } from '@keeco/components/advanced/fileExplorer/ProjectDiffViewer';
import { repositoryReviewKey } from './repositoryReviewKey';
import './RepositoryReviewWorkspace.css';

export const pullStateLabel = (pull: RepositoryPullView) =>
  pull.state === 'merged'
    ? interfaceCopy('已合并')
    : pull.state === 'closed'
      ? interfaceCopy('已关闭')
      : pull.draft
        ? interfaceCopy('草稿')
        : interfaceCopy('待合并');
export function RepositoryReviewWorkspace({ reference }: { reference: RepositoryReviewReference }) {
  useInterfaceLanguage();
  const [refresh, setRefresh] = useState(0);
  const query = useQuery({
    queryKey: ['repository-pull', reference],
    retry: false,
    staleTime: 0,
    refetchOnMount: 'always',
    queryFn: ({ signal }) =>
      apiGet<{ pull: RepositoryPullView }>('/api/v1/repositories/pull', {
        query: reference,
        signal
      })
  });
  const reload = () => {
    // A fast detail response can be batched without ever unmounting the file view.
    // Every explicit refresh starts a fresh traversal, even at the same commits.
    setRefresh((value) => value + 1);
    void query.refetch();
  };
  if (query.isError)
    return (
      <StatusNotice as="section" tone="error" className="repository-review-message" role="alert">
        {query.error.message}
        <Button onClick={reload}>{interfaceCopy('重新读取合并请求')}</Button>
      </StatusNotice>
    );
  if (!query.data || query.isFetching)
    return (
      <ContentState
        busy
        title={interfaceCopy('正在读取合并请求…')}
        className="repository-review-message"
      />
    );
  const pull = query.data.pull;
  return (
    <section className="repository-review" aria-label={interfaceCopy('合并请求审阅')}>
      <header className="repository-review-heading">
        <div>
          <span>
            {reference.owner}/{reference.repo} · #{pull.number} · {pullStateLabel(pull)}
          </span>
          <h3>{pull.title}</h3>
        </div>
        <div className="repository-review-actions">
          <Button onClick={reload}>{interfaceCopy('刷新审阅')}</Button>
          <a href={pull.webUrl} target="_blank" rel="noreferrer">
            {interfaceCopy('在仓库中打开')}
          </a>
        </div>
        <p>
          {pull.head.ref || interfaceCopy('源分支不可用')} <code>{pull.head.sha?.slice(0, 8)}</code>{' '}
          → {pull.base.ref || interfaceCopy('目标分支不可用')}{' '}
          <code>{pull.base.sha?.slice(0, 8)}</code>
        </p>
        {pull.updatedAt && (
          <p>
            {interfaceCopy('最近更新：')}
            <time dateTime={pull.updatedAt}>{formatDateTime(pull.updatedAt)}</time>
          </p>
        )}
        {/* The pull list always names the author; the detail must keep it even
            when there is no description to disclose. */}
        <p>{interfaceCopy('作者 · {{v0}}', { v0: pull.author || interfaceCopy('未知作者') })}</p>
        {pull.body && (
          <Disclosure>
            <Disclosure.Summary>{interfaceCopy('查看说明')}</Disclosure.Summary>
            <p className="repository-review-body">{pull.body}</p>
            {pull.bodyTruncated && <p>{interfaceCopy('说明较长，完整内容请在仓库中查看。')}</p>}
          </Disclosure>
        )}
      </header>
      {pull.head.sha && pull.base.sha ? (
        <ReviewFiles
          key={`${repositoryReviewKey(reference)}:${pull.head.sha}:${pull.base.sha}:${refresh}`}
          reference={reference}
          head={pull.head.sha}
          base={pull.base.sha}
          reload={reload}
        />
      ) : (
        <StatusNotice as="p" tone="warning" className="repository-review-message" role="status">
          {interfaceCopy('源或目标提交不可用，无法核对文件差异。请在仓库中检查分支状态。')}
        </StatusNotice>
      )}
    </section>
  );
}
function ReviewFiles({
  reference,
  head,
  base,
  reload
}: {
  reference: RepositoryReviewReference;
  head: string;
  base: string;
  reload(): void;
}) {
  useInterfaceLanguage();
  const [page, setPage] = useState(1);
  const [files, setFiles] = useState<RepositoryPullFile[]>([]);
  const [path, setPath] = useState<string | null>();
  const query = useQuery({
    queryKey: ['repository-pull-files', reference, head, base, page],
    retry: false,
    staleTime: 0,
    refetchOnMount: 'always',
    queryFn: ({ signal }) =>
      apiGet<RepositoryPullFiles>('/api/v1/repositories/pull-files', {
        query: { ...reference, head, base, page, perPage: 50 },
        signal
      })
  });
  useEffect(() => {
    if (!query.data || query.isFetching || query.isError) return;
    setFiles((current) => [
      ...new Map([...current, ...query.data.files].map((file) => [file.path, file])).values()
    ]);
  }, [query.data, query.isFetching, query.isError]);
  const selected =
    path === null ? undefined : (files.find((file) => file.path === path) ?? files[0]);
  if (query.isError)
    return (
      <StatusNotice as="section" tone="error" className="repository-review-message" role="alert">
        {query.error.message}
        <Button onClick={reload}>{interfaceCopy('重新读取详情和差异')}</Button>
      </StatusNotice>
    );
  if (query.isFetching && page === 1)
    return (
      <ContentState
        busy
        title={interfaceCopy('正在读取文件差异…')}
        className="repository-review-message"
      />
    );
  return (
    <>
      {query.data?.incomplete && (
        <StatusNotice as="p" tone="info" className="repository-review-message" role="status">
          {interfaceCopy('文件列表达到提供方上限，当前审阅范围不完整，请在仓库中核对剩余变更。')}
        </StatusNotice>
      )}
      <div className="repository-review-files">
        <ChangeFileNavigator
          files={files}
          selectedPath={selected?.path}
          onSelect={setPath}
          onRefresh={reload}
          notice={
            query.isFetching ? (
              <ContentState busy title={interfaceCopy('正在读取文件差异…')} />
            ) : query.data?.hasMore ? (
              <Button onClick={() => setPage(page + 1)}>{interfaceCopy('加载更多文件')}</Button>
            ) : undefined
          }
          onReturn={() => setPath(null)}
          emptyText={interfaceCopy('没有可显示的文件变更。')}
          preview={
            <div className="repository-review-diff">
              {selected ? (
                <>
                  <div className="repository-review-file-heading">
                    <span>
                      {statusLabel[selected.status]}
                      {selected.additions !== null ? ` · +${selected.additions}` : ''}
                      {selected.deletions !== null ? ` −${selected.deletions}` : ''}
                    </span>
                    {selected.previousPath && (
                      <span>
                        {interfaceCopy('原路径：')}
                        {selected.previousPath}
                      </span>
                    )}
                  </div>
                  {selected.patch ? (
                    <ProjectDiffViewer
                      patch={selected.patch}
                      truncated={selected.patchIncomplete}
                    />
                  ) : (
                    <StatusNotice
                      as="p"
                      tone="info"
                      role="status"
                      className="repository-review-message"
                    >
                      {interfaceCopy(
                        '提供方未返回可显示的文本差异。文件可能为二进制、仅元数据变更或超出读取范围，请在仓库中查看。'
                      )}
                    </StatusNotice>
                  )}
                </>
              ) : (
                <StatusNotice
                  as="p"
                  tone={query.isPending ? 'loading' : 'info'}
                  role="status"
                  className="repository-review-message"
                >
                  {query.isPending
                    ? interfaceCopy('正在读取文件差异…')
                    : interfaceCopy('没有可显示的文件变更。')}
                </StatusNotice>
              )}
            </div>
          }
        />
      </div>
    </>
  );
}
