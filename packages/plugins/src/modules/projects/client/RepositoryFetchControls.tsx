import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { useNavigate } from 'react-router-dom';
import { useProjectOpen } from '@keeco/shared/pluginUI/fileNavigation';
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Input } from '@keeco/components/basic';
import { apiCommand } from '@keeco/shared/api';
import {
  repositoryBranchNameSchema,
  type ManagedConnection,
  type RemoteRepositoryView,
  type RepositoryFetchResult
} from '@keeco/contracts';

export function RepositoryFetchControls({
  repository,
  connection,
  project,
  onOpen
}: {
  repository: RemoteRepositoryView;
  connection: ManagedConnection;
  project: { id: string; branch?: string };
  onOpen?(): void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const client = useQueryClient();
  const workspace = useProjectOpen();
  const navigate = useNavigate();
  const [branch, setBranch] = useState(project.branch ?? repository.defaultBranch ?? 'main');
  const [result, setResult] = useState<RepositoryFetchResult>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function fetchBranch() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError('');
    setResult(undefined);
    try {
      if (!connection.grantedOperations.includes('fetch')) {
        await apiCommand(
          `/api/v1/connections/${encodeURIComponent(connection.connectionId)}/operations`,
          { operations: ['fetch'] },
          { signal: controller.signal }
        );
        void client.invalidateQueries({ queryKey: ['repository-connections'] });
      }
      const response = await apiCommand<{ fetched: RepositoryFetchResult }>(
        '/api/v1/repositories/fetch',
        {
          provider: repository.provider,
          connectionId: connection.connectionId,
          owner: repository.owner,
          repo: repository.name,
          projectId: project.id,
          expectedRepositoryId: repository.externalId,
          branch
        },
        { signal: controller.signal }
      );
      if (!controller.signal.aborted) setResult(response.fetched);
    } catch (cause) {
      setError(
        controller.signal.aborted
          ? '已停止等待。已下载的历史会保留，可重新获取当前状态。'
          : cause instanceof Error
            ? cause.message
            : '获取更新未完成，请重试。'
      );
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }
  async function openComparison() {
    if (!result || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setOpening(true);
    setError('');
    try {
      const operations = ['compare', 'compare-file'];
      if (!operations.every((operation) => connection.grantedOperations.includes(operation))) {
        await apiCommand(
          `/api/v1/connections/${encodeURIComponent(connection.connectionId)}/operations`,
          { operations },
          { signal: controller.signal }
        );
        void client.invalidateQueries({ queryKey: ['repository-connections'] });
      }
      if (controller.signal.aborted) return;
      const reference = {
        provider: result.provider,
        connectionId: connection.connectionId,
        owner: repository.owner,
        repo: repository.name,
        projectId: project.id,
        branch: result.branch,
        expectedRepositoryId: result.externalRepositoryId,
        localCommit: result.localCommit,
        remoteCommit: result.commit
      };
      if (workspace?.openRepositoryComparison) workspace.openRepositoryComparison(reference);
      else
        navigate(
          `/session?project=${encodeURIComponent(project.id)}&comparison=${encodeURIComponent(JSON.stringify(reference))}`
        );
      onOpen?.();
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : '无法打开文件审阅。');
    } finally {
      pending.current = null;
      setBusy(false);
      setOpening(false);
    }
  }
  return (
    <section className="repository-fetch" aria-label={interfaceCopy('获取项目远端更新')}>
      <p>{interfaceCopy('获取分支历史，查看项目与远端的提交差异。工作文件和暂存内容保持原样。')}</p>
      <label>
        {interfaceCopy('远端分支')}
        <Input
          aria-label={interfaceCopy('获取更新的远端分支')}
          value={branch}
          disabled={busy}
          onChange={(event) => {
            setBranch(event.target.value);
            setResult(undefined);
          }}
        />
      </label>
      <div className="repository-browser-actions">
        <Button
          disabled={busy || !repositoryBranchNameSchema.safeParse(branch).success}
          onClick={() => void fetchBranch()}
        >
          {busy && !opening ? interfaceCopy('正在获取…') : interfaceCopy('获取远端更新')}
        </Button>
        {busy && !opening && (
          <Button onClick={() => pending.current?.abort()}>{interfaceCopy('停止获取')}</Button>
        )}
      </div>
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
      {result && (
        <>
          <Button disabled={busy} onClick={() => void openComparison()}>
            {opening ? interfaceCopy('正在打开审阅…') : interfaceCopy('审阅文件变更')}
          </Button>
          <StatusNotice as="p" tone="info" role="status">
            {interfaceCopy('已获取 ')}
            {result.branch} · {result.commit.slice(0, 10)}
            {result.previousCommit && result.previousCommit !== result.commit && (
              <>
                {' · '}
                {interfaceCopy('此前观察 ')}
                {result.previousCommit.slice(0, 10)}
              </>
            )}
          </StatusNotice>
          <p>
            {result.localCommit
              ? interfaceCopy(
                  '与项目 {{v0}} 比较：项目独有 {{v1}} 个提交，远端独有 {{v2}} 个提交。',
                  { v0: result.localCommit.slice(0, 10), v1: result.ahead, v2: result.behind }
                )
              : interfaceCopy('项目尚无提交。')}
          </p>
          {result.related === false && (
            <StatusNotice as="p" tone="error" role="alert">
              {interfaceCopy('项目与远端没有共同历史，请核对项目和仓库。')}
            </StatusNotice>
          )}
          <small>
            {interfaceCopy('获取时间：')}
            {new Date(result.fetchedAt).toLocaleString(interfaceLocale())}
          </small>
          {result.commits.length > 0 && (
            <ul className="repository-browser-branches" aria-label={interfaceCopy('远端独有提交')}>
              {result.commits.map((item) => (
                <li key={item.commit}>
                  <code>{item.commit.slice(0, 8)}</code>
                  <span>{item.subject}</span>
                </li>
              ))}
            </ul>
          )}
          {result.truncated && <p>{interfaceCopy('显示最近 100 个远端独有提交。')}</p>}
        </>
      )}
    </section>
  );
}
