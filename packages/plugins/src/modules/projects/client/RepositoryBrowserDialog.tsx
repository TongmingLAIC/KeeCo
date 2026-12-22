import { ContentState } from '@keeco/components/basic/ContentState';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { RepositoryAuthorization } from './RepositoryAuthorization';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { formatDateTime } from '@keeco/shared/dateTime';
import { RepositoryFetchControls } from './RepositoryFetchControls';
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiGet } from '@keeco/shared/api';
import { CopyableText, Modal, Select, Tabs, UnifiedSearchInput } from '@keeco/components/basic';
import { Button } from '@keeco/components/basic/Controls';
import { ArrowLeft, BookMarked, ChevronRight, GitBranch, LockKeyhole, Plus } from 'lucide-react';
import {
  connectionDirectorySchema,
  repositoryRefSchema,
  type ManagedConnection,
  type RemoteRepositoryPage,
  type RemoteRepositoryView,
  type RemoteBranchPage,
  type RepositoryProvider
} from '@keeco/contracts';
import { RepositoryCloneControls, RepositoryCloneJobs } from './RepositoryCloneControls';
import { ConnectServiceForm } from '@keeco/plugins/connections/client/ConnectServiceForm';
import { RepositoryVersions } from './RepositoryVersions';
import { RepositoryPullList } from './RepositoryPullList';
import { RepositoryPushControls, useRepositoryPushCapability } from './RepositoryPushControls';
import {
  ProjectRepositoryControls,
  ProjectRepositoryUnlink,
  projectRepositoryQuery
} from './ProjectRepositoryControls';
import type { ProjectRepositoryLink } from '@keeco/contracts';
import './RepositoryBrowserDialog.css';

type RepositoryConnection = ManagedConnection & { connectorId: RepositoryProvider };
type PushProject = { id: string; branch?: string; local?: boolean };
export function RepositoryBrowserDialog({
  open,
  onClose,
  initialConnectionId,
  project
}: {
  open: boolean;
  onClose(): void;
  initialConnectionId?: string | undefined;
  project?: PushProject;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [authorizationBusy, setAuthorizationBusy] = useState(false);
  return (
    <Modal
      title={interfaceCopy('代码仓库')}
      open={open}
      onCancel={() => {
        if (!authorizationBusy) onClose();
      }}
      closable={!authorizationBusy}
      mask={{ closable: !authorizationBusy }}
      footer={null}
      overlaySize="standard"
      destroyOnHidden
    >
      {open && (
        <>
          <ProjectRepositoryBrowser
            onOpenReview={onClose}
            initialConnectionId={initialConnectionId}
            project={project}
            onAuthorizationBusy={setAuthorizationBusy}
          />
          <RepositoryCloneJobs onOpenProject={onClose} />
        </>
      )}
    </Modal>
  );
}
function ProjectRepositoryBrowser({
  onOpenReview,
  onAuthorizationBusy,
  initialConnectionId,
  project
}: {
  onOpenReview(): void;
  onAuthorizationBusy: (busy: boolean) => void;
  initialConnectionId?: string | undefined;
  project?: PushProject;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const current = useQuery({ ...projectRepositoryQuery(project?.id ?? ''), enabled: !!project });
  if (project && current.isPending)
    return <ContentState busy title={interfaceCopy('正在读取项目仓库…')} />;
  if (project && current.isError)
    return <LoadFailure title={current.error.message} onRetry={current.refetch} />;
  return (
    <RepositoryBrowser
      key={project?.id ?? 'catalog'}
      onOpenReview={onOpenReview}
      onAuthorizationBusy={onAuthorizationBusy}
      project={project}
      initialConnectionId={initialConnectionId}
      initialTarget={current.data?.project.repository}
    />
  );
}
function RepositoryBrowser({
  onOpenReview,
  onAuthorizationBusy,
  initialConnectionId,
  project,
  initialTarget
}: {
  onOpenReview(): void;
  onAuthorizationBusy: (busy: boolean) => void;
  initialConnectionId?: string | undefined;
  project?: PushProject;
  initialTarget?: ProjectRepositoryLink;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [connectionId, setConnectionId] = useState(
    initialTarget?.connectionId ?? initialConnectionId ?? ''
  );
  const [formBusy, setFormBusy] = useState(false);
  const [form, setForm] = useState<'connect' | 'update' | null>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<RemoteRepositoryView>();
  const accounts = useQuery({
    queryKey: ['repository-connections'],
    retry: false,
    queryFn: async ({ signal }) => {
      const result = connectionDirectorySchema.parse(
        await apiGet('/api/v1/connections', { signal })
      );
      return result.connections.filter(
        (item): item is RepositoryConnection =>
          'kind' in item && item.kind === 'service' && item.status !== 'revoked'
      );
    }
  });
  const catalog = useQuery({
    queryKey: ['connections-catalog'],
    retry: false,
    queryFn: () =>
      apiGet<{
        connectors: { connectorId: string; title: string; operations: { id: string }[] }[];
      }>('/api/v1/connectors')
  });
  const repositoryConnections = accounts.data?.filter(
    (item) =>
      item.grantedOperations.includes('repositories') ||
      catalog.data?.connectors.some(
        (entry) =>
          entry.connectorId === item.connectorId &&
          entry.operations.some((operation) => operation.id === 'repositories')
      )
  );
  const connection = connectionId
    ? repositoryConnections?.find((item) => item.connectionId === connectionId)
    : repositoryConnections?.[0];
  const [repositories, setRepositories] = useState<RemoteRepositoryView[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const id = connection?.connectionId,
    provider = connection?.connectorId,
    status = connection?.status;
  useEffect(() => {
    setRepositories([]);
    setPage(1);
    setQuery('');
    setSelected(undefined);
    setError('');
  }, [id]);
  useEffect(() => {
    if (!id || !provider || status !== 'active' || form) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void apiGet<RemoteRepositoryPage>('/api/v1/repositories', {
      query: { provider, connectionId: id, page, perPage: 30 },
      signal: controller.signal
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        setRepositories((current) =>
          page === 1
            ? result.repositories
            : [
                ...new Map(
                  [...current, ...result.repositories].map((repo) => [repo.externalId, repo])
                ).values()
              ]
        );
        setHasMore(result.hasMore);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : '无法读取仓库');
          // Keep earlier pages and retry this same page before advancing.
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [id, provider, status, page, reload, form]);
  const namedRequest = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      namedRequest.current?.abort();
    },
    [id, form]
  );
  const restored = useRef(false);
  const restoreRequest = useRef<AbortController | null>(null);
  const chooseRepository = (repository: RemoteRepositoryView) => {
    restored.current = true;
    restoreRequest.current?.abort();
    setLoading(false);
    setError('');
    setSelected(repository);
  };
  useEffect(() => {
    if (!initialTarget || restored.current || !accounts.data) return;
    if (!connection || connection.status !== 'active') {
      setError('关联的仓库账号不可用，请重新授权或选择其他账号。');
      return;
    }
    if (id !== initialTarget.connectionId) {
      restored.current = true;
      return;
    }
    const controller = new AbortController();
    restoreRequest.current = controller;
    setLoading(true);
    void apiGet<{ repository: RemoteRepositoryView }>('/api/v1/repositories/entry', {
      query: {
        provider: initialTarget.provider,
        connectionId: initialTarget.connectionId,
        owner: initialTarget.owner,
        repo: initialTarget.repo
      },
      signal: controller.signal
    })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (
          result.repository.externalId !== initialTarget.externalId ||
          result.repository.provider !== initialTarget.provider ||
          result.repository.fullName !== `${initialTarget.owner}/${initialTarget.repo}`
        )
          throw new Error('关联仓库的身份已变化，请重新选择并确认关联。');
        setSelected(result.repository);
      })
      .catch((cause) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : '无法恢复项目仓库。');
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          restored.current = true;
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [accounts.data, id, connection, initialTarget]);
  const direct = repositoryRefSchema.safeParse({
    owner: query.trim().split('/')[0],
    repo: query.trim().split('/')[1]
  });
  const openNamed = async () => {
    if (!direct.success || !connection || loading) return;
    namedRequest.current?.abort();
    const controller = new AbortController();
    namedRequest.current = controller;
    setLoading(true);
    setError('');
    try {
      const result = await apiGet<{ repository: RemoteRepositoryView }>(
        '/api/v1/repositories/entry',
        {
          query: {
            provider: connection.connectorId,
            connectionId: connection.connectionId,
            ...direct.data
          },
          signal: controller.signal
        }
      );
      if (!controller.signal.aborted) chooseRepository(result.repository);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : '无法读取仓库');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };
  if (form)
    return (
      <>
        <Button disabled={formBusy} onClick={() => setForm(null)}>
          <ArrowLeft size={16} />
          {interfaceCopy('返回仓库')}
        </Button>
        <ConnectServiceForm
          connectorOperation="repositories"
          authorization={RepositoryAuthorization}
          onBusyChange={(busy) => {
            setFormBusy(busy);
            onAuthorizationBusy(busy);
          }}
          initialProvider={connection?.connectorId}
          {...(form === 'update' && connection
            ? {
                connection: {
                  connectionId: connection.connectionId,
                  provider: connection.connectorId,
                  accountLabel: connection.accountLabel
                }
              }
            : {})}
          onConnected={async (connected) => {
            if (connected) {
              setConnectionId(connected.connectionId);
              setPage(1);
            }
            await accounts.refetch();
            setForm(null);
            setReload((value) => value + 1);
          }}
        />
      </>
    );
  if (selected && connection)
    return (
      <RepositoryDetail
        providerTitle={
          catalog.data?.connectors.find((entry) => entry.connectorId === connection.connectorId)
            ?.title ?? connection.connectorId
        }
        key={`${id}:${selected.externalId}`}
        repository={selected}
        connection={connection}
        onBack={() => setSelected(undefined)}
        onOpenReview={onOpenReview}
        project={project}
      />
    );
  const filtered = repositories.filter((repo) =>
    `${repo.fullName} ${repo.description}`
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase())
  );
  return (
    <div className="repository-browser">
      <div className="repository-browser-toolbar">
        <Select
          aria-label={interfaceCopy('仓库服务账号')}
          placeholder={interfaceCopy('选择已连接账号')}
          value={id}
          loading={accounts.isPending}
          disabled={loading}
          options={accounts.data?.map((item) => ({
            value: item.connectionId,
            label: `${item.accountLabel}${item.status === 'active' ? '' : ' · 需要重新授权'}`
          }))}
          onChange={(value) => {
            setConnectionId(value);
            setPage(1);
          }}
        />
        <Button variant="outlined" onClick={() => setForm('connect')}>
          <Plus size={16} />
          {interfaceCopy('连接账号')}
        </Button>
      </div>
      {connection && (
        <div className="repository-browser-actions">
          <Button
            disabled={loading}
            onClick={() => {
              setPage(1);
              setReload((value) => value + 1);
            }}
          >
            {interfaceCopy('刷新仓库')}
          </Button>
          <Button variant="outlined" disabled={loading} onClick={() => setForm('update')}>
            {interfaceCopy('重新授权')}
          </Button>
        </div>
      )}
      <UnifiedSearchInput
        aria-label={interfaceCopy('筛选仓库')}
        placeholder={interfaceCopy('筛选已加载仓库，或输入 owner/repo')}
        value={query}
        onChange={(event) => setQuery(event)}
      />
      {connection?.status !== 'active' && connection && (
        <StatusNotice as="p" tone="warning" role="alert">
          {interfaceCopy('此连接当前不可用，请重新授权。')}
        </StatusNotice>
      )}
      {accounts.isError && (
        <LoadFailure title={interfaceCopy('无法读取连接账号。')} onRetry={accounts.refetch} />
      )}
      {error && (
        <>
          <StatusNotice as="p" tone="error" role="alert">
            {error}
            <Button disabled={loading} onClick={() => setReload((value) => value + 1)}>
              {interfaceCopy('重试')}
            </Button>
          </StatusNotice>
          {project && initialTarget && (
            <ProjectRepositoryUnlink projectId={project.id} onDone={() => setError('')} />
          )}
        </>
      )}
      <ul className="repository-browser-list" aria-label={interfaceCopy('可访问的仓库')}>
        {filtered.map((repo) => (
          <li key={repo.externalId}>
            <Button onClick={() => chooseRepository(repo)}>
              <BookMarked size={16} aria-hidden />
              <span className="repository-browser-entry">
                <strong>{repo.fullName}</strong>
                {repo.description && <small>{repo.description}</small>}
                {repo.updatedAt && (
                  <small>
                    {interfaceCopy('最近更新：')}
                    <time dateTime={repo.updatedAt}>{formatDateTime(repo.updatedAt)}</time>
                  </small>
                )}
              </span>
              {repo.private && <LockKeyhole aria-label={interfaceCopy('私有仓库')} size={14} />}
              {repo.archived && <small>{interfaceCopy('已归档')}</small>}
              <ChevronRight size={15} aria-hidden />
            </Button>
          </li>
        ))}
      </ul>
      {loading && <ContentState busy title={interfaceCopy('正在读取仓库…')} />}
      {!loading && !error && !accounts.isPending && !accounts.isError && !accounts.data?.length && (
        <StatusNotice as="p" tone="neutral">
          {interfaceCopy('暂无已连接账号')}
        </StatusNotice>
      )}
      {!loading && !error && connection?.status === 'active' && !filtered.length && (
        <p>
          {query
            ? interfaceCopy('已加载仓库中没有匹配项。')
            : interfaceCopy('此账号当前没有可读取的仓库。')}
        </p>
      )}
      {direct.success && query.split('/').length === 2 && connection?.status === 'active' && (
        <Button disabled={loading} onClick={() => void openNamed()}>
          {interfaceCopy('打开仓库 ')}
          {query.trim()}
        </Button>
      )}
      {hasMore && connection?.status === 'active' && (
        <Button disabled={loading || !!error} onClick={() => setPage((value) => value + 1)}>
          {interfaceCopy('加载更多仓库')}
        </Button>
      )}
    </div>
  );
}
function RepositoryDetail({
  providerTitle,
  repository,
  connection,
  onBack,
  onOpenReview,
  project
}: {
  providerTitle: string;
  repository: RemoteRepositoryView;
  connection: RepositoryConnection;
  onBack(): void;
  onOpenReview(): void;
  project?: PushProject;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const pushAvailable = useRepositoryPushCapability(repository.provider);
  const fetchAvailable = useRepositoryPushCapability(repository.provider, 'fetch');
  const linkedProject = useQuery({
    ...projectRepositoryQuery(project?.id ?? ''),
    enabled: !!project
  });
  const link = linkedProject.data?.project.repository;
  const pushProject = project && {
    ...project,
    branch:
      link?.connectionId === connection.connectionId && link.externalId === repository.externalId
        ? (link.branch ?? project.branch)
        : project.branch
  };
  const [page, setPage] = useState(1);
  const branches = useQuery({
    queryKey: ['repository-branches', connection.connectionId, repository.externalId, page],
    retry: false,
    queryFn: ({ signal }) =>
      apiGet<RemoteBranchPage>('/api/v1/repositories/branches', {
        query: {
          provider: connection.connectorId,
          connectionId: connection.connectionId,
          owner: repository.owner,
          repo: repository.name,
          page,
          perPage: 30
        },
        signal
      })
  });
  return (
    <div className="repository-browser">
      <Button onClick={onBack}>
        <ArrowLeft size={16} />
        {interfaceCopy('返回仓库')}
      </Button>
      <h3>{repository.fullName}</h3>
      {repository.description && <p>{repository.description}</p>}
      <p>
        {repository.private ? interfaceCopy('私有仓库') : interfaceCopy('公开仓库')}
        {repository.archived ? interfaceCopy(' · 已归档') : ''}
        {interfaceCopy(' · 默认分支：')}
        {repository.defaultBranch ?? interfaceCopy('尚无默认分支')}
      </p>
      {repository.updatedAt && (
        <p>
          {interfaceCopy('最近更新：')}
          <time dateTime={repository.updatedAt}>{formatDateTime(repository.updatedAt)}</time>
        </p>
      )}
      <a href={repository.webUrl} target="_blank" rel="noreferrer">
        {interfaceCopy('在 ')}
        {providerTitle}
        {interfaceCopy(' 打开仓库')}
      </a>
      {repository.cloneUrl && (
        <p>
          {interfaceCopy('克隆地址：')}
          <CopyableText code ellipsis value={repository.cloneUrl} />
        </p>
      )}
      {project && (
        <ProjectRepositoryControls
          projectId={project.id}
          repository={repository}
          connectionId={connection.connectionId}
        />
      )}
      <Tabs
        items={[
          {
            key: 'branches',
            label: interfaceCopy('分支'),
            children: (
              <>
                <RepositoryCloneControls repository={repository} connection={connection} />
                {branches.isPending && <ContentState busy title={interfaceCopy('正在读取分支…')} />}
                {branches.isError && (
                  <LoadFailure title={branches.error.message} onRetry={branches.refetch} />
                )}
                <ul className="repository-browser-branches">
                  {branches.data?.branches.map((branch) => (
                    <li key={branch.name}>
                      <GitBranch size={14} aria-hidden />
                      <span>{branch.name}</span>
                      <small>
                        <code>{branch.commit.slice(0, 8)}</code>
                        {branch.protected ? interfaceCopy(' · 受保护') : ''}
                      </small>
                    </li>
                  ))}
                </ul>
                {!branches.isError && branches.data && !branches.data.branches.length && (
                  <p>{interfaceCopy('当前没有可读取的分支。')}</p>
                )}
                <div className="repository-browser-actions">
                  {page > 1 && (
                    <Button
                      disabled={branches.isFetching}
                      onClick={() => setPage((value) => value - 1)}
                    >
                      {interfaceCopy('上一页')}
                    </Button>
                  )}
                  {branches.data?.hasMore && (
                    <Button
                      disabled={branches.isFetching}
                      onClick={() => setPage((value) => value + 1)}
                    >
                      {interfaceCopy('下一页')}
                    </Button>
                  )}
                </div>
              </>
            )
          },
          ...(['tags', 'releases'] as const).map((kind) => ({
            key: kind,
            label: interfaceCopy(kind === 'tags' ? '版本标签' : '发布版本'),
            children: (
              <RepositoryVersions
                kind={kind}
                connection={connection}
                repository={repository}
                onOpenSettings={onOpenReview}
              />
            )
          })),
          ...(project && fetchAvailable
            ? [
                {
                  key: 'fetch',
                  label: interfaceCopy('获取更新'),
                  children: (
                    <RepositoryFetchControls
                      onOpen={onOpenReview}
                      key={`${connection.connectionId}:${repository.externalId}:${project.id}:${pushProject?.branch ?? ''}`}
                      repository={repository}
                      connection={connection}
                      project={pushProject!}
                    />
                  )
                }
              ]
            : []),
          {
            key: 'pulls',
            label: interfaceCopy('合并请求'),
            children: (
              <RepositoryPullList
                repository={repository}
                connection={connection}
                onOpen={onOpenReview}
              />
            )
          },
          ...(project && pushAvailable
            ? [
                {
                  key: 'push',
                  label: interfaceCopy('推送项目'),
                  children: (
                    <RepositoryPushControls
                      key={`${connection.connectionId}:${repository.externalId}:${project.id}:${pushProject?.branch ?? ''}`}
                      repository={repository}
                      connection={connection}
                      project={pushProject!}
                    />
                  )
                }
              ]
            : [])
        ]}
      />
    </div>
  );
}
