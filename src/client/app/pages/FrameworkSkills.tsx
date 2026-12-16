import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { installedSkillCatalogKey } from '@keeco/shared/api/installedSkillCatalog';
import { useEffect, useId, useRef, useState } from 'react';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, ChoiceInput, ContentState, Modal, Select } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { externalAgentIcons } from '@keeco/shared/assets/logos/coding-agents';
import { FolderSearch } from 'lucide-react';
import type { PluginPackage } from './pluginLibraryPresentation';
import './FrameworkSkills.css';

type SkillPackage =
  | Pick<PluginPackage, 'packageId' | 'components'>
  | { skillId: string; revisionId: string; name?: string };
const revisionKey = (detail?: SkillPackage) =>
  detail && ('packageId' in detail ? detail.packageId : detail.revisionId);
const skillComponents = (detail?: SkillPackage) =>
  detail && 'components' in detail
    ? detail.components.filter((c) => c.kind === 'agent-skill')
    : undefined;

const root = '/api/v1/standard-plugins/frameworks';
type Target = { key: string; label: string; projects: boolean };
type Project = { id: string; path: string };
type Candidate = {
  key: string;
  name: string;
  description: string;
  scope: string;
  pluginId: string | null;
  path: string;
  state: string;
  enabled: boolean;
};
type InstallStatus = 'waiting' | 'installing' | 'installed' | 'failed';
type InstallItem = { key: string; name: string; status: InstallStatus; error?: string };
const installStatusLabel = (status: InstallStatus) =>
  copy(
    (
      {
        waiting: '等待安装',
        installing: '正在安装',
        installed: '已安装',
        failed: '安装失败'
      } as Record<InstallStatus, string>
    )[status]
  );
function installSummary(items: InstallItem[]) {
  if (items.length < 2) return null;
  const installed = items.filter((item) => item.status === 'installed').length;
  const failed = items.filter((item) => item.status === 'failed').length;
  if (installed + failed < items.length)
    return copy('正在安装 {{current}} / {{total}}', {
      current: Math.min(installed + failed + 1, items.length),
      total: items.length
    });
  if (failed === 0) return copy('已安装 {{count}} 个', { count: installed });
  if (installed === 0) return copy('{{count}} 个安装失败', { count: failed });
  return copy('{{installed}} 个已安装，{{failed}} 个失败', { installed, failed });
}
function FrameworkInstallDialog({
  items,
  onClose,
  onRescan
}: {
  items: InstallItem[];
  onClose: () => void;
  onRescan: () => void;
}) {
  const running = items.some((item) => item.status === 'waiting' || item.status === 'installing');
  const summary = installSummary(items);
  return (
    <Modal
      open
      title={copy('安装到 KeeCo')}
      closable={false}
      mask={{ closable: !running }}
      keyboard={!running}
      onCancel={() => {
        if (!running) onClose();
      }}
      footer={
        <>
          {!running && items.some((item) => item.status === 'failed') && (
            <Button onClick={onRescan}>{copy('重新扫描')}</Button>
          )}
          <Button
            type="primary"
            disabled={running}
            onClick={() => {
              if (!running) onClose();
            }}
          >
            {copy('关闭')}
          </Button>
        </>
      }
    >
      {summary && (
        <StatusNotice as="p" tone="info" className="framework-install-summary" role="status">
          {summary}
        </StatusNotice>
      )}
      <ul className="framework-install-progress" aria-label={copy('安装进度')}>
        {items.map((item) => (
          <li key={item.key} aria-busy={item.status === 'installing'}>
            <span className="framework-install-name">{item.name}</span>
            <span
              className={
                item.status === 'failed'
                  ? 'framework-install-status is-failed'
                  : 'framework-install-status'
              }
              role={items.length === 1 ? 'status' : undefined}
            >
              {installStatusLabel(item.status)}
            </span>
            {item.error && (
              <StatusNotice as="p" tone="error" role="alert">
                {item.error}
              </StatusNotice>
            )}
          </li>
        ))}
      </ul>
    </Modal>
  );
}
const scopeLabel = (scope: string) =>
  copy(
    ({ repo: '项目', user: '用户', system: '系统', admin: '管理员' } as Record<string, string>)[
      scope
    ] ?? scope
  );
const stateLabel = (state: string) =>
  copy(
    (
      {
        installed: '已安装',
        unconfirmed: '已链接 · 请刷新或重启框架后检查',
        exported: '由 KeeCo 管理',
        updated: '有更新',
        unavailable: '无法读取',
        conflict: '同名位置已占用',
        previous: '已链接历史安装包',
        disabled: '已链接 · 框架中已停用',
        'keeco-only': '此版本依赖 KeeCo 运行环境，可在 KeeCo 会话中使用。',
        'other-version': '已链接其他版本'
      } as Record<string, string>
    )[state] ?? state
  );

function frameworkMark(key: string) {
  return Object.hasOwn(externalAgentIcons, key)
    ? externalAgentIcons[key as keyof typeof externalAgentIcons]
    : undefined;
}

export function FrameworkSkillDisclosure({
  owner,
  initiallyOpen,
  detail,
  presentation = 'inline'
}: {
  owner: string;
  initiallyOpen: boolean;
  detail?: SkillPackage | undefined;
  presentation?: 'inline' | 'section';
}) {
  if (presentation === 'section' && !detail) return <FrameworkSkills owner={owner} />;
  return (
    <CollapsibleFrameworkSkills
      owner={owner}
      initiallyOpen={initiallyOpen}
      detail={detail}
      presentation={presentation}
    />
  );
}

function CollapsibleFrameworkSkills({
  owner,
  initiallyOpen,
  detail,
  presentation
}: {
  owner: string;
  initiallyOpen: boolean;
  detail?: SkillPackage | undefined;
  presentation: 'inline' | 'section';
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const summary = useRef<HTMLElement>(null);
  useEffect(() => {
    if (initiallyOpen) summary.current?.focus();
  }, [initiallyOpen]);
  return (
    <Disclosure
      className={presentation === 'section' ? 'framework-discover' : undefined}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <Disclosure.Summary ref={summary}>
        {copy(detail ? '链接到外部智能体' : '从外部智能体发现')}
      </Disclosure.Summary>
      {open && <FrameworkSkills owner={owner} detail={detail} />}
    </Disclosure>
  );
}

export function useSkillFrameworkTargets(owner?: string) {
  return useQuery({
    queryKey: ['skill-frameworks', owner],
    queryFn: ({ signal }) => apiGet<Target[]>(root, { signal }),
    enabled: !!owner?.startsWith('local-owner:'),
    retry: false
  });
}

export function FrameworkSkills({
  owner,
  detail
}: {
  owner: string;
  detail?: SkillPackage | undefined;
}) {
  const targets = useSkillFrameworkTargets(owner);
  const components = skillComponents(detail);
  if (components && !components.length) return null;
  if (targets.isError)
    return <LoadFailure title={targets.error.message} onRetry={targets.refetch} />;
  if (!detail && targets.isPending) return <ContentState busy title={copy('正在读取目录')} />;
  if (!detail && !targets.data?.length) return <ContentState title={copy('暂无可用的外部框架')} />;
  if (!targets.data?.length) return null;
  return (
    <div className="framework-sources">
      {targets.data.map((target) => (
        <FrameworkTarget
          key={JSON.stringify([target.key, revisionKey(detail)])}
          target={target}
          owner={owner}
          detail={detail}
        />
      ))}
    </div>
  );
}
function FrameworkTarget({
  target,
  owner,
  detail
}: {
  target: Target;
  owner: string;
  detail?: SkillPackage | undefined;
}) {
  const [project, setProject] = useState<Project | null>(null);
  const pick = useMutation({
    mutationFn: () => apiCommand<Project | null>(root + '/project', {}),
    onSuccess: (value) => {
      if (value) setProject(value);
    }
  });
  const packageId = detail && 'packageId' in detail ? detail.packageId : undefined;
  const origin = useQuery({
    queryKey: ['skill-origin', owner, packageId],
    enabled: !!packageId,
    queryFn: () =>
      apiGet<{
        origin: {
          framework: string;
          scope: string;
          plugin: string | null;
          path: string | null;
        } | null;
      }>(root + '/origin/' + packageId)
  });
  const source = origin.data?.origin;
  const heading = useId();
  const mark = frameworkMark(target.key);
  return (
    <section className="framework-source" aria-labelledby={heading}>
      <span className="framework-source-icon" aria-hidden>
        {mark ? <img src={mark} alt="" /> : <FolderSearch />}
      </span>
      <div className="framework-source-copy">
        <h2 id={heading}>
          {detail ? target.label : copy('从 {{name}} 发现技能', { name: target.label })}
        </h2>
        <p>{project ? project.path : copy('本机用户目录')}</p>
        {source?.framework === target.key && (
          <p className="framework-source-origin">
            {copy('发现来源')} · {target.label} · {scopeLabel(source.scope)} {source.plugin}{' '}
            {source.path && <code>{source.path}</code>}
          </p>
        )}
      </div>
      <FrameworkActions
        key={project?.id ?? 'user'}
        owner={owner}
        target={target}
        project={project}
        detail={detail}
        picking={pick.isPending}
        pickError={pick.error}
        onToggleProject={
          target.projects ? () => (project ? setProject(null) : pick.mutate()) : undefined
        }
      />
    </section>
  );
}
function FrameworkActions({
  target,
  owner,
  project,
  detail,
  picking,
  pickError,
  onToggleProject
}: {
  target: Target;
  owner: string;
  project: Project | null;
  detail?: SkillPackage | undefined;
  picking: boolean;
  pickError: Error | null;
  onToggleProject?: () => void;
}) {
  const client = useQueryClient();
  const props = { framework: target.key, ...(project ? { projectId: project.id } : {}) };
  const components = skillComponents(detail) ?? [];
  const [component, setComponent] = useState(components[0]?.id ?? '');
  const link = (action: string) => {
    if (!detail) throw new Error(copy('技能版本不可用。'));
    if ('skillId' in detail)
      return apiCommand<{ state: string }>(root + '/authored/link', {
        ...props,
        skillId: detail.skillId,
        revisionId: detail.revisionId,
        action
      });
    return apiCommand<{ state: string }>(root + '/link', {
      ...props,
      packageId: detail.packageId,
      component,
      action
    });
  };
  const statusKey = ['framework-link', owner, props, revisionKey(detail), component];
  const status = useQuery({
    queryKey: statusKey,
    enabled: !!detail,
    queryFn: () => link('status'),
    retry: false
  });
  const action = useMutation({
    mutationFn: (operation: string) => link(operation),
    onSuccess: (result) => {
      client.setQueryData(statusKey, result);
    },
    onError: () => status.refetch()
  });
  const scan = useMutation({ mutationFn: () => apiCommand<Candidate[]>(root + '/scan', props) });
  const [selected, setSelected] = useState<string[]>([]);
  const refreshInstalled = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['plugin-installations'] }),
      client.invalidateQueries({ queryKey: installedSkillCatalogKey }),
      client.invalidateQueries({ queryKey: ['session-store-skills'] })
    ]);
    scan.mutate();
  };
  const [installProgress, setInstallProgress] = useState<InstallItem[] | null>(null);
  const install = useMutation({
    mutationFn: async (keys: string[]) => {
      const names = new Map((scan.data ?? []).map((row) => [row.key, row.name]));
      const succeeded = new Set<string>();
      setInstallProgress(
        keys.map((key, index) => ({
          key,
          name: names.get(key) ?? key,
          status: index === 0 ? 'installing' : 'waiting'
        }))
      );
      for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index] ?? '';
        if (index > 0)
          setInstallProgress(
            (current) =>
              current?.map((item, itemIndex) =>
                itemIndex === index ? { ...item, status: 'installing' } : item
              ) ?? null
          );
        try {
          await apiCommand(root + '/import', { ...props, key });
          succeeded.add(key);
          setInstallProgress(
            (current) =>
              current?.map((item, itemIndex) =>
                itemIndex === index ? { ...item, status: 'installed' } : item
              ) ?? null
          );
        } catch (error) {
          setInstallProgress(
            (current) =>
              current?.map((item, itemIndex) =>
                itemIndex === index
                  ? {
                      ...item,
                      status: 'failed',
                      ...(error instanceof Error && error.message ? { error: error.message } : {})
                    }
                  : item
              ) ?? null
          );
        }
      }
      if (succeeded.size > 0)
        setSelected((current) => current.filter((key) => !succeeded.has(key)));
    },
    onSettled: () => refreshInstalled()
  });
  const previous = useQuery({
    enabled: !detail,
    queryKey: ['framework-previous-links', owner, props],
    queryFn: () => apiCommand<{ key: string; name: string }[]>(root + '/previous-links', props),
    retry: false
  });
  const removePrevious = useMutation({
    mutationFn: (key: string) => apiCommand(root + '/previous-links/remove', { ...props, key }),
    onSuccess: () => previous.refetch()
  });
  const state = status.data?.state;
  const error =
    action.error ??
    scan.error ??
    status.error ??
    previous.error ??
    removePrevious.error ??
    pickError;
  const installable = (scan.data ?? []).filter((row) =>
    ['available', 'updated'].includes(row.state)
  );
  const installableKeys = installable.map((row) => row.key).join('\0');
  useEffect(() => {
    const allowed = new Set(installableKeys ? installableKeys.split('\0') : []);
    setSelected((current) => {
      const next = current.filter((key) => allowed.has(key));
      return next.length === current.length ? current : next;
    });
  }, [installableKeys]);
  const installing = install.isPending || installProgress !== null;
  const linked = ['installed', 'disabled', 'other-version', 'previous', 'unconfirmed'].includes(
    state ?? ''
  );
  const hasResults = !!scan.data?.length;
  const hasPrevious = !!previous.data?.length;
  const hasBody =
    (detail && components.length > 1) ||
    hasPrevious ||
    hasResults ||
    scan.data?.length === 0 ||
    !!error;
  return (
    <>
      <div className="framework-source-actions">
        {onToggleProject && (
          <Button type="text" loading={picking} onClick={onToggleProject}>
            {copy(project ? '切换到用户目录' : '选择项目目录')}
          </Button>
        )}
        {detail ? (
          <>
            {state && state !== 'available' && (
              <StatusNotice as="span" tone="info" role="status">
                {state === 'installed' ? copy('已链接') : stateLabel(state)}
              </StatusNotice>
            )}
            {linked ? (
              <ConfirmActionButton
                variant="outlined"
                confirmationTone="danger"
                confirmTitle={copy('移除技能链接？')}
                confirmLabel={copy('移除')}
                confirmContent={
                  <>
                    <p>{copy('只移除外部智能体的链接，保留 KeeCo 技能。')}</p>
                    <dl className="capability-import-facts">
                      <div>
                        <dt>{copy('技能')}</dt>
                        <dd>
                          {'skillId' in detail
                            ? detail.name
                            : components.find((item) => item.id === component)?.name}
                        </dd>
                      </div>
                      <div>
                        <dt>{copy('智能体')}</dt>
                        <dd>{target.label}</dd>
                      </div>
                    </dl>
                  </>
                }
                loading={action.isPending}
                onConfirm={() => action.mutateAsync('remove')}
              >
                {copy('移除链接')}
              </ConfirmActionButton>
            ) : (
              <Button
                variant="outlined"
                disabled={state !== 'available'}
                loading={action.isPending}
                onClick={() => action.mutate('install')}
              >
                {copy('链接到 {{name}}', { name: target.label })}
              </Button>
            )}
            {(status.isError || state === 'unconfirmed') && (
              <Button onClick={() => void status.refetch()}>{copy('重试')}</Button>
            )}
          </>
        ) : (
          <Button
            variant="outlined"
            disabled={installing}
            loading={scan.isPending}
            onClick={() => scan.mutate()}
          >
            {copy('扫描 {{name}}', { name: target.label })}
          </Button>
        )}
      </div>
      {hasBody && (
        <div className="framework-source-body">
          {detail && components.length > 1 && (
            <Select
              className="framework-skill-select"
              aria-label={copy('技能')}
              value={component}
              onChange={setComponent}
              options={components.map((c) => ({ value: c.id, label: c.name }))}
            />
          )}
          {hasPrevious && (
            <ul className="framework-scan-list">
              {previous.data?.map((link) => (
                <li key={link.key}>
                  <div className="framework-scan-copy">
                    <strong>{link.name}</strong>
                  </div>
                  <div className="framework-scan-actions">
                    <Button
                      danger
                      disabled={removePrevious.isPending}
                      onClick={() => removePrevious.mutate(link.key)}
                    >
                      {copy('移除旧链接')}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {scan.data?.length === 0 && (
            <StatusNotice as="p" tone="info" role="status">
              {copy('未发现技能')}
            </StatusNotice>
          )}
          {hasResults && (
            <>
              {installable.length > 0 && (
                <div className="framework-scan-toolbar">
                  <ChoiceInput
                    checked={selected.length === installable.length}
                    indeterminate={selected.length > 0 && selected.length < installable.length}
                    disabled={installing || scan.isPending}
                    onChange={(event) =>
                      setSelected(event.target.checked ? installable.map((row) => row.key) : [])
                    }
                  >
                    {copy('全选')}
                  </ChoiceInput>
                  {selected.length > 0 && (
                    <Button
                      variant="outlined"
                      disabled={installing || scan.isPending}
                      loading={install.isPending && (install.variables?.length ?? 0) > 1}
                      onClick={() => install.mutate(selected)}
                    >
                      {copy('安装所选')}
                    </Button>
                  )}
                </div>
              )}
              <ul
                className={
                  installable.length > 0 ? 'framework-scan-list has-checks' : 'framework-scan-list'
                }
              >
                {scan.data?.map((row) => {
                  const ready = ['available', 'updated'].includes(row.state);
                  return (
                    <li key={row.key}>
                      {installable.length > 0 && (
                        <span className="framework-scan-check">
                          {ready && (
                            <ChoiceInput
                              aria-label={row.name}
                              checked={selected.includes(row.key)}
                              disabled={installing || scan.isPending}
                              onChange={(event) =>
                                setSelected((current) =>
                                  event.target.checked
                                    ? [...current, row.key]
                                    : current.filter((key) => key !== row.key)
                                )
                              }
                            />
                          )}
                        </span>
                      )}
                      <div className="framework-scan-copy">
                        <strong>{row.name}</strong>
                        {row.description && <p>{row.description}</p>}
                        <p className="framework-scan-meta">
                          {scopeLabel(row.scope)} · {row.path}
                          {row.pluginId ? ' · ' + row.pluginId : ''}
                        </p>
                        {!row.enabled && (
                          <p className="framework-scan-note">{copy('框架中已停用')}</p>
                        )}
                      </div>
                      <div className="framework-scan-actions">
                        {ready ? (
                          <Button
                            variant="outlined"
                            disabled={installing || scan.isPending}
                            loading={
                              install.isPending &&
                              install.variables?.length === 1 &&
                              install.variables[0] === row.key
                            }
                            onClick={() => install.mutate([row.key])}
                          >
                            {copy(row.state === 'updated' ? '导入新版本' : '安装到 KeeCo')}
                          </Button>
                        ) : (
                          <span>{stateLabel(row.state)}</span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {error && (
            <StatusNotice as="p" tone="error" role="alert">
              {error.message}
            </StatusNotice>
          )}
        </div>
      )}
      {installProgress && (
        <FrameworkInstallDialog
          items={installProgress}
          onClose={() => setInstallProgress(null)}
          onRescan={() => {
            setInstallProgress(null);
            scan.mutate();
          }}
        />
      )}
    </>
  );
}
