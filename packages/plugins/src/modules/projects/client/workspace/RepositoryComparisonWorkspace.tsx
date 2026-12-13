import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { RepositoryIntegrateDialog } from './RepositoryIntegrateDialog';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  RepositoryComparisonReference,
  RepositoryComparison,
  RepositoryComparisonPatch
} from '@keeco/contracts';
import { apiGet } from '@keeco/shared/api';
import { Button } from '@keeco/components/basic/Controls';
import {
  ChangeFileNavigator,
  changeLabels
} from '@keeco/components/advanced/fileExplorer/ChangeFileNavigator';
import { ProjectDiffViewer } from '@keeco/components/advanced/fileExplorer/ProjectDiffViewer';
import './RepositoryReviewWorkspace.css';
export function RepositoryComparisonWorkspace({
  reference
}: {
  reference: RepositoryComparisonReference;
}) {
  useInterfaceLanguage();
  const client = useQueryClient();
  const [integrating, setIntegrating] = useState(false);
  const [path, setPath] = useState<string | null>();
  const query = useQuery({
    queryKey: ['repository-comparison', reference],
    retry: false,
    staleTime: 0,
    refetchOnMount: 'always',
    queryFn: ({ signal }) =>
      apiGet<{ comparison: RepositoryComparison }>('/api/v1/repositories/compare', {
        query: reference,
        signal
      })
  });
  const comparison = query.data?.comparison;
  const selected =
    path === null
      ? undefined
      : (comparison?.files.find((file) => file.path === path) ?? comparison?.files[0]);
  const patch = useQuery({
    queryKey: ['repository-comparison-file', reference, comparison?.revision, selected?.path],
    enabled: !!selected && !!comparison && !query.isFetching && !query.isError,
    retry: false,
    staleTime: 0,
    refetchOnMount: 'always',
    queryFn: ({ signal }) =>
      apiGet<RepositoryComparisonPatch>('/api/v1/repositories/compare-file', {
        query: { ...reference, path: selected!.path, expectedRevision: comparison!.revision },
        signal
      })
  });
  const reload = () => {
    void query.refetch();
    void client.invalidateQueries({ queryKey: ['repository-comparison-file', reference] });
  };
  if (query.isError)
    return (
      <StatusNotice as="section" tone="error" className="repository-review-message" role="alert">
        {query.error.message}
        <Button onClick={reload}>{interfaceCopy('重新核验')}</Button>
      </StatusNotice>
    );
  if (!comparison || query.isFetching)
    return (
      <ContentState
        busy
        title={interfaceCopy('正在读取远端文件变更…')}
        className="repository-review-message"
      />
    );
  return (
    <section className="repository-review" aria-label={interfaceCopy('远端文件差异审阅')}>
      {integrating && (
        <RepositoryIntegrateDialog
          reference={reference}
          comparisonRevision={comparison.revision}
          onClose={() => setIntegrating(false)}
        />
      )}
      <header className="repository-review-heading">
        <div>
          <span>
            {reference.owner}/{reference.repo} · {reference.branch}
          </span>
          <h3>{interfaceCopy('远端文件变更')}</h3>
        </div>
        <div className="repository-review-actions">
          <Button onClick={() => setIntegrating(true)}>{interfaceCopy('合入项目…')}</Button>
          <Button onClick={reload}>{interfaceCopy('刷新审阅')}</Button>
        </div>
        <p>
          {comparison.mode === 'incoming'
            ? interfaceCopy('共同祖先')
            : comparison.mode === 'initial'
              ? interfaceCopy('空项目')
              : interfaceCopy('项目提交')}{' '}
          <code>{comparison.baseCommit?.slice(0, 10)}</code> {interfaceCopy(' → 远端')}{' '}
          <code>{comparison.remoteCommit.slice(0, 10)}</code>
        </p>
        {comparison.mode === 'unrelated' && (
          <StatusNotice as="p" tone="info" role="status">
            {interfaceCopy('两端没有共同历史，当前显示两棵文件树的直接差异，不代表可直接合并。')}
          </StatusNotice>
        )}
        {comparison.truncated && (
          <StatusNotice as="p" tone="info" role="status">
            {interfaceCopy('仅显示前 500 个变更文件，审阅范围不完整。')}
          </StatusNotice>
        )}
      </header>
      <div className="repository-review-files">
        <ChangeFileNavigator
          files={comparison.files}
          selectedPath={selected?.path}
          onSelect={setPath}
          onRefresh={reload}
          onReturn={() => setPath(null)}
          emptyText={interfaceCopy('没有远端文件变更。')}
          preview={
            <div className="repository-review-diff">
              {selected ? (
                <>
                  <div className="repository-review-file-heading">
                    <span>
                      {changeLabels[selected.status]}
                      {selected.kind === 'symlink'
                        ? interfaceCopy(' · 符号链接')
                        : selected.kind === 'submodule'
                          ? interfaceCopy(' · 子模块')
                          : ''}
                    </span>
                    {selected.previousPath && (
                      <span>
                        {interfaceCopy('原路径：')}
                        {selected.previousPath}
                      </span>
                    )}
                  </div>
                  {patch.isError ? (
                    <StatusNotice
                      as="p"
                      tone="error"
                      className="repository-review-message"
                      role="alert"
                    >
                      {patch.error.message}
                      <Button onClick={() => void patch.refetch()}>
                        {interfaceCopy('重新读取差异')}
                      </Button>
                    </StatusNotice>
                  ) : patch.isFetching || !patch.data ? (
                    <ContentState
                      busy
                      title={interfaceCopy('正在读取文件差异…')}
                      className="repository-review-message"
                    />
                  ) : patch.data.patch ? (
                    <ProjectDiffViewer patch={patch.data.patch} />
                  ) : (
                    <StatusNotice
                      as="p"
                      tone="warning"
                      className="repository-review-message"
                      role="status"
                    >
                      {patch.data.unavailableReason}
                    </StatusNotice>
                  )}
                </>
              ) : (
                <StatusNotice
                  as="p"
                  tone="info"
                  className="repository-review-message"
                  role="status"
                >
                  {interfaceCopy('没有远端文件变更。')}
                </StatusNotice>
              )}
            </div>
          }
        />
      </div>
    </section>
  );
}
