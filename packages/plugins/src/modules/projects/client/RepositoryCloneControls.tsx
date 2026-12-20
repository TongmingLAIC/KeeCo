import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Input, PrimaryActionButton } from '@keeco/components/basic';
import { Button } from '@keeco/components/basic/Controls';
import { FolderOpen, Download } from 'lucide-react';
import { RepositoryCloneRecovery } from './RepositoryCloneRecovery';
import { apiCommand, apiGet, createClientIdempotencyKey } from '@keeco/shared/api';
import {
  repositoryCloneDirectorySchema,
  projectCreateSchema,
  type ManagedConnection,
  type RemoteRepositoryView,
  type RepositoryCloneView
} from '@keeco/contracts';

export function useRepositoryCloneCapability(provider?: string) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const catalog = useQuery({
    queryKey: ['connections-catalog'],
    retry: false,
    queryFn: () =>
      apiGet<{ connectors: { connectorId: string; operations: { id: string }[] }[] }>(
        '/api/v1/connectors'
      )
  });
  const connectors =
    catalog.data?.connectors.filter(
      (connector) => !provider || provider === connector.connectorId
    ) ?? [];
  if (
    connectors.some((connector) =>
      connector.operations?.some((operation) => operation.id === 'clone')
    )
  )
    return 'local';
  if (
    connectors.some((connector) =>
      connector.operations?.some((operation) => operation.id === 'clone-project')
    )
  )
    return 'project';
  return null;
}
export function RepositoryCloneControls({
  repository,
  connection
}: {
  repository: RemoteRepositoryView;
  connection: ManagedConnection;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const available = useRepositoryCloneCapability(repository.provider);
  const local = available === 'local';
  const operation = local ? 'clone' : 'clone-project';
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<{ token: string; path: string }>();
  const [name, setName] = useState(repository.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [started, setStarted] = useState(false);
  const command = useRef('');
  const working = useRef(false);
  const requiresGrant = !connection.grantedOperations.includes(operation);
  const validName = (
    local ? repositoryCloneDirectorySchema : projectCreateSchema.shape.name
  ).safeParse(name).success;
  async function choose() {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await apiCommand<{ selection: { token: string; path: string } | null }>(
        '/api/v1/projects/local-folder/choose',
        {}
      );
      if (result.selection) {
        setSelection(result.selection);
        command.current = '';
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法选择文件夹。');
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  async function clone() {
    if (working.current || !available || (local && !selection) || !validName) return;
    working.current = true;
    setBusy(true);
    setError('');
    command.current ||= createClientIdempotencyKey('repository-clone');
    try {
      if (requiresGrant)
        await apiCommand(
          `/api/v1/connections/${encodeURIComponent(connection.connectionId)}/operations`,
          { operations: [operation] }
        );
      await apiCommand<{ clone: RepositoryCloneView }>('/api/v1/repository-clones', {
        provider: repository.provider,
        connectionId: connection.connectionId,
        owner: repository.owner,
        repo: repository.name,
        ...(local
          ? { directoryName: name.trim(), selectionToken: selection!.token }
          : { name: name.trim() }),
        commandKey: command.current
      });
      setStarted(true);
      setOpen(false);
      await Promise.all([
        client.invalidateQueries({ queryKey: ['repository-clones'] }),
        client.invalidateQueries({ queryKey: ['repository-connections'] })
      ]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '未能确认克隆任务，请重试或查看任务状态。');
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  if (!available) return null;
  return (
    <section className="repository-clone-controls">
      {!open ? (
        <Button
          onClick={() => {
            setStarted(false);
            setOpen(true);
            setError('');
          }}
        >
          <Download size={16} />
          {local ? interfaceCopy('克隆到本机') : interfaceCopy('克隆为项目')}
        </Button>
      ) : (
        <>
          <h4>{local ? interfaceCopy('克隆到新文件夹') : interfaceCopy('从仓库创建项目')}</h4>
          {local && (
            <Button variant="outlined" disabled={busy} onClick={() => void choose()}>
              <FolderOpen size={16} />
              {selection ? interfaceCopy('更换保存位置') : interfaceCopy('选择保存位置')}
            </Button>
          )}
          {local && selection && <p className="repository-clone-path">{selection.path}</p>}
          <Input
            aria-label={local ? interfaceCopy('仓库文件夹名称') : interfaceCopy('项目名称')}
            aria-invalid={!validName}
            value={name}
            maxLength={local ? 100 : 120}
            disabled={busy}
            onChange={(event) => {
              setName(event.target.value);
              command.current = '';
            }}
          />
          {!validName && (
            <StatusNotice as="p" tone="error" role="alert">
              {local
                ? interfaceCopy(
                    '请输入有效的文件夹名称，以文字、数字、下划线或连字符开头，不包含路径分隔符或系统保留名称。'
                  )
                : interfaceCopy('请输入 1–120 个字符的项目名称。')}
            </StatusNotice>
          )}
          {requiresGrant && (
            <p>
              {local
                ? interfaceCopy('将允许此连接克隆仓库到你选择的本机目录。')
                : interfaceCopy('将允许此连接下载仓库并创建你的项目。')}
            </p>
          )}
          <p>
            {local
              ? interfaceCopy(
                  '完成后创建项目。已有同名文件夹不会被覆盖。子模块和 Git LFS 内容需另行获取。'
                )
              : interfaceCopy(
                  '文件保存在当前服务的项目目录。支持最多 2000 个文件、合计 32 MiB、单文件 1 MiB；暂不导入链接和子模块，Git LFS 内容需另行获取。'
                )}
          </p>
          {error && (
            <StatusNotice as="p" tone="error" role="alert">
              {error}
            </StatusNotice>
          )}
          <div className="repository-browser-actions">
            <PrimaryActionButton
              loading={busy}
              disabled={(local && !selection) || !validName}
              onClick={() => void clone()}
            >
              {requiresGrant ? interfaceCopy('允许并开始克隆') : interfaceCopy('开始克隆')}
            </PrimaryActionButton>
            <Button disabled={busy} onClick={() => setOpen(false)}>
              {interfaceCopy('取消')}
            </Button>
          </div>
        </>
      )}
      {started && (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('克隆任务已创建，关闭窗口后会继续。')}
        </StatusNotice>
      )}
    </section>
  );
}
const pending = (job: RepositoryCloneView) =>
  ['queued', 'running', 'canceling'].includes(job.status);
const phases: Record<RepositoryCloneView['phase'], string> = {
  preparing: '准备目录',
  receiving: '接收对象',
  resolving: '整理对象',
  checkout: '写入文件',
  binding: '创建项目',
  finished: '已完成'
};
export function RepositoryCloneJobs({ onOpenProject }: { onOpenProject?: () => void } = {}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const available = useRepositoryCloneCapability();
  const client = useQueryClient();
  const [error, setError] = useState('');
  const [canceling, setCanceling] = useState('');
  const jobs = useQuery({
    queryKey: ['repository-clones'],
    enabled: available !== null,
    retry: false,
    queryFn: ({ signal }) =>
      apiGet<{ clones: RepositoryCloneView[] }>('/api/v1/repository-clones', { signal }),
    refetchInterval: (query) => (query.state.data?.clones.some(pending) ? 1000 : false)
  });
  async function cancel(id: string) {
    setCanceling(id);
    setError('');
    try {
      await apiCommand(`/api/v1/repository-clones/${encodeURIComponent(id)}/cancel`, {});
      await jobs.refetch();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法确认取消状态，请刷新检查。');
    } finally {
      setCanceling('');
    }
  }
  if (!available || (!jobs.isError && !jobs.data?.clones.length)) return null;
  return (
    <section className="repository-clone-jobs">
      <h4>{interfaceCopy('克隆任务')}</h4>
      {(error || jobs.isError) && (
        <StatusNotice as="p" tone="error" role="alert">
          {error || interfaceCopy('无法读取克隆任务。')}{' '}
          <Button onClick={() => void jobs.refetch()}>{interfaceCopy('刷新任务')}</Button>
        </StatusNotice>
      )}
      {jobs.data?.clones.map((job) => (
        <article key={job.id}>
          <strong>{job.repository}</strong>
          <small className="repository-clone-path">{job.destination}</small>
          <small>
            {interfaceCopy('创建于：')}
            <time dateTime={job.createdAt}>{formatDateTime(job.createdAt)}</time>
          </small>
          {job.updatedAt !== job.createdAt && (
            <small>
              {interfaceCopy('最近进展：')}
              <time dateTime={job.updatedAt}>{formatDateTime(job.updatedAt)}</time>
            </small>
          )}
          <StatusNotice as="p" tone="error" role="status">
            {job.status === 'canceling'
              ? interfaceCopy('正在停止…')
              : job.status === 'failed'
                ? interfaceCopy('克隆失败')
                : job.status === 'canceled'
                  ? interfaceCopy('已停止')
                  : job.status === 'interrupted'
                    ? interfaceCopy('需要检查')
                    : phases[job.phase]}
            {job.status === 'running' && job.phasePercent !== null ? ` · ${job.phasePercent}%` : ''}
          </StatusNotice>
          {job.error && (
            <StatusNotice as="p" tone="error">
              {job.error}
            </StatusNotice>
          )}
          {['failed', 'canceled', 'interrupted'].includes(job.status) && (
            <RepositoryCloneRecovery
              key={`${job.id}:${job.updatedAt}`}
              job={job}
              onRecovered={async () => {
                await jobs.refetch();
                await client.invalidateQueries({ queryKey: ['projects'] });
                await client.invalidateQueries({ queryKey: ['repository-connections'] });
                window.dispatchEvent(new Event('keeco-projects-changed'));
              }}
            />
          )}
          {job.status === 'completed' && job.projectId && (
            <Link
              to={`/session?project=${encodeURIComponent(job.projectId)}`}
              onClick={() => {
                onOpenProject?.();
                window.dispatchEvent(new Event('keeco-projects-changed'));
                void client.invalidateQueries({ queryKey: ['projects'] });
              }}
            >
              {interfaceCopy('打开项目')}
            </Link>
          )}
          {pending(job) && (
            <Button
              disabled={job.status === 'canceling' || canceling === job.id}
              onClick={() => void cancel(job.id)}
            >
              {interfaceCopy('停止克隆')}
            </Button>
          )}
        </article>
      ))}
    </section>
  );
}
