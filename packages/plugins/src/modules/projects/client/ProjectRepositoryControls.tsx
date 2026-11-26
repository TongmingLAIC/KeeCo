import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Input } from '@keeco/components/basic';
import { apiCommand, apiGet } from '@keeco/shared/api';
import {
  repositoryBranchNameSchema,
  type ProjectView,
  type RemoteRepositoryView
} from '@keeco/contracts';

export const projectRepositoryQuery = (id: string) => ({
  queryKey: ['project-repository', id],
  retry: false as const,
  queryFn: ({ signal }: { signal: AbortSignal }) =>
    apiGet<{ project: ProjectView }>(`/api/v1/projects/${encodeURIComponent(id)}`, { signal })
});

export function ProjectRepositoryControls({
  projectId,
  repository,
  connectionId
}: {
  projectId: string;
  repository: RemoteRepositoryView;
  connectionId: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const client = useQueryClient();
  const current = useQuery(projectRepositoryQuery(projectId));
  const saved = current.data?.project.repository;
  const same = saved?.connectionId === connectionId && saved.externalId === repository.externalId;
  const [branch, setBranch] = useState<string | undefined>();
  const value = branch ?? (same ? saved?.branch : repository.defaultBranch) ?? '';
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(remove = false) {
    if (!current.data || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await apiCommand<{ project: ProjectView }>(
        `/api/v1/projects/${encodeURIComponent(projectId)}/repository`,
        {
          expectedRevision: current.data.project.revision,
          repository: remove
            ? null
            : {
                provider: repository.provider,
                connectionId,
                externalId: repository.externalId,
                owner: repository.owner,
                repo: repository.name,
                branch: value || null
              }
        }
      );
      client.setQueryData(['project-repository', projectId], result);
      void client.invalidateQueries({ queryKey: ['projects'] });
      setBranch(undefined);
      setEditing(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法保存仓库关联。');
      await current.refetch();
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="repository-project-link">
      {current.isError && (
        <LoadFailure title={current.error.message} onRetry={current.refetch} />
      )}
      {current.data && (
        <>
          <div className="repository-project-link-summary">
            <span>
              {same
                ? interfaceCopy('已关联此项目')
                : saved
                  ? interfaceCopy('当前关联：{{v0}}/{{v1}}', { v0: saved.owner, v1: saved.repo })
                  : interfaceCopy('尚未关联项目仓库')}
            </span>
            {same && !editing && (
              <>
                <small>
                  {interfaceCopy('常用分支：')}
                  {saved?.branch ?? interfaceCopy('每次选择')}
                </small>
                <Button onClick={() => setEditing(true)}>{interfaceCopy('管理关联')}</Button>
              </>
            )}
            {!same && (
              <Button disabled={busy} onClick={() => void save()}>
                {saved ? interfaceCopy('改为关联此仓库') : interfaceCopy('关联到此项目')}
              </Button>
            )}
          </div>
          {same && editing && (
            <>
              <label>
                {interfaceCopy('常用远端分支')}
                <Input
                  aria-label={interfaceCopy('常用远端分支')}
                  value={value}
                  placeholder={interfaceCopy('每次选择')}
                  disabled={busy}
                  onChange={(event) => setBranch(event.target.value)}
                />
              </label>
              <div className="repository-browser-actions">
                <Button
                  disabled={
                    busy ||
                    (!!value && !repositoryBranchNameSchema.safeParse(value).success) ||
                    value === (saved?.branch ?? '')
                  }
                  onClick={() => void save()}
                >
                  {interfaceCopy('保存分支')}
                </Button>
                <Button disabled={busy} onClick={() => void save(true)}>
                  {interfaceCopy('取消关联')}
                </Button>
                <Button
                  disabled={busy}
                  onClick={() => {
                    setBranch(undefined);
                    setEditing(false);
                  }}
                >
                  {interfaceCopy('收起')}
                </Button>
              </div>
            </>
          )}
        </>
      )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
    </div>
  );
}

/** Clearing unavailable metadata must not require the revoked external connection. */
export function ProjectRepositoryUnlink({
  projectId,
  onDone
}: {
  projectId: string;
  onDone(): void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const client = useQueryClient();
  const current = useQuery(projectRepositoryQuery(projectId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function remove() {
    if (!current.data || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await apiCommand<{ project: ProjectView }>(
        `/api/v1/projects/${encodeURIComponent(projectId)}/repository`,
        {
          expectedRevision: current.data.project.revision,
          repository: null
        }
      );
      client.setQueryData(['project-repository', projectId], result);
      void client.invalidateQueries({ queryKey: ['projects'] });
      onDone();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法取消仓库关联。');
      await current.refetch();
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {current.data?.project.repository && (
        <Button disabled={busy} onClick={() => void remove()}>
          {interfaceCopy('取消项目仓库关联')}
        </Button>
      )}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
    </>
  );
}
