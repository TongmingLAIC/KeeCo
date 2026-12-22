import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  ArrowUp,
  X,
  ChevronRight,
  Globe,
  MessageSquare,
  RefreshCw,
  ShieldCheck
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { SessionItemView, SessionPluginSelection, SessionSummary } from '@keeco/contracts';
import {
  Button,
  Drawer,
  IconButton,
  ListItemButton,
  Modal,
  Select,
  TextArea
} from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type { ExecutionPluginCatalogItemView } from '@keeco/shared/api/types';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { apiGet } from '@keeco/shared/api/client';
import { interactionsApi } from '@keeco/shared/api/interactions';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { record, decodeCallValue as decode } from '@keeco/shared/pluginUI/callValues';
import './PluginSessionWorkspace.css';

export type Fields = Record<string, unknown>;
export function fields(value: unknown): Fields {
  return record(value) ?? {};
}
export function objects(value: unknown): Fields[] {
  return Array.isArray(value) ? value.map(fields) : [];
}
export function label(value: unknown) {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}
export type SessionReceipt = {
  id: string;
  operation: string;
  status: string;
  tool: string;
  output: Fields;
};

export function sessionReceipts(
  items: SessionItemView[],
  sessionId: string,
  operations: readonly string[]
) {
  const receipts: SessionReceipt[] = [];
  for (const row of items) {
    if (row.kind !== 'call' || row.sessionId !== sessionId) continue;
    const payload = fields(row.payload);
    const receipt = fields(decode(payload.receipt ?? payload.detail));
    const tool = label(payload.tool);
    const operation = label(fields(decode(receipt.parameters)).operation) || tool;
    if (!operations.includes(operation)) continue;
    const decoded = decode(receipt.output);
    const result = fields(decoded);
    const value = result.isError === false ? decode(result.value) : decoded;
    const structured =
      fields(fields(value).structuredContent).result ?? fields(value).structuredContent ?? value;
    const output = Array.isArray(structured) ? { items: structured } : fields(structured);
    receipts.push({
      id: row.itemId,
      operation,
      tool,
      status: result.isError ? 'failed' : label(payload.status),
      output: result.isError ? {} : output
    });
  }
  return receipts.reverse();
}

function websiteHost(url?: string) {
  try {
    const u = new URL(url ?? '');
    return ['https:', 'http:'].includes(u.protocol) ? u.host : '';
  } catch {
    return '';
  }
}
export function usePluginSession(
  packageKey: string,
  operations: readonly string[],
  { browser = false } = {}
) {
  useInterfaceLanguage();
  const { user } = useAuth();
  const owner = [authSubjectId(user), user?.tenantId];
  const [params, setParams] = useSearchParams();
  const go = useNavigate();
  const sessionId = params.get('session') ?? '';
  const view = params.get('view') ?? '';
  function change(values: Record<string, string>) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(values)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next);
  }
  const list = useInfiniteQuery({
    queryKey: ['plugin-session-list', ...owner],
    enabled: !!user,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      apiGet<{ sessions: SessionSummary[]; nextCursor?: string }>('/api/v1/sessions', {
        query: { limit: '50', ...(pageParam ? { cursor: pageParam } : {}) },
        signal
      }),
    getNextPageParam: (page) => page.nextCursor,
    retry: false
  });
  const sessions = list.data?.pages.flatMap((page) => page.sessions) ?? [];
  const listed = sessions.find((s) => s.sessionId === sessionId);
  const selected = useQuery({
    queryKey: ['plugin-session-title', ...owner, sessionId],
    enabled: !!sessionId && !!user && list.isSuccess && !listed,
    queryFn: ({ signal }) =>
      apiGet<{ session: Pick<SessionSummary, 'title'> }>(
        '/api/v1/sessions/' + encodeURIComponent(sessionId),
        { signal, query: { limit: '1', pendingOnly: 'true' } }
      ),
    retry: false
  });
  const session = listed ?? selected.data?.session;
  const options = sessions.map((s) => ({
    value: s.sessionId,
    label: s.title || copy('未命名会话')
  }));
  if (sessionId && !listed)
    options.unshift({ value: sessionId, label: session?.title || copy('打开原会话') });
  const history = useInfiniteQuery({
    queryKey: ['plugin-session-calls', ...owner, packageKey, sessionId],
    enabled: !!user && !!sessionId,
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam, signal }) =>
      apiGet<{ items: SessionItemView[]; hasMore?: boolean; before?: number }>(
        '/api/v1/sessions/' + encodeURIComponent(sessionId) + '/items',
        {
          query: {
            limit: '150',
            history: '1',
            ...(pageParam ? { before: String(pageParam) } : {})
          },
          signal,
          cache: 'no-store'
        }
      ),
    getNextPageParam: (page) => (page.hasMore ? page.before : undefined),
    retry: false,
    gcTime: 0
  });
  const receipts =
    history.data?.pages.flatMap((page) => sessionReceipts(page.items, sessionId, operations)) ?? [];
  const tabs = useQuery({
    queryKey: ['plugin-session-tabs', authSubjectId(user), user?.tenantId, sessionId],
    queryFn: ({ signal }) => interactionsApi.listResources('browser', sessionId, signal),
    enabled: !!sessionId && !!user && browser,
    retry: false,
    gcTime: 0
  });
  const resources = tabs.isSuccess
    ? tabs.data.resources.filter((row) => row.kind === 'browser')
    : [];
  const tab = resources.find((r) => r.resourceId === params.get('tab'));
  const original = sessionId ? '/session/' + encodeURIComponent(sessionId) : '/session';
  const destination = tab
    ? original + '?browserResource=' + encodeURIComponent(tab.resourceId)
    : original;
  const details =
    '/market/plugins?plugin=' + encodeURIComponent(params.get('generated') || packageKey);
  const selector = (
    <div className="plugin-session-selector">
      <MessageSquare size={19} aria-hidden />
      <Select
        aria-label={copy('选择会话')}
        placeholder={copy('新会话')}
        allowClear
        showSearch
        optionFilterProp="label"
        value={sessionId || undefined}
        loading={list.isPending || selected.isFetching}
        options={options}
        onChange={(value?: string) =>
          change({ session: value ?? '', tab: '', call: '', mapping: '' })
        }
      />
      {list.hasNextPage && (
        <Button
          type="text"
          loading={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
        >
          {copy('加载更多')}
        </Button>
      )}
      {!!sessionId && (
        <IconButton
          icon={<RefreshCw size={16} />}
          label={copy('刷新记录')}
          loading={history.isFetching}
          onClick={() => void history.refetch()}
        />
      )}
      {(list.isError || history.isError) && (
        <StatusNotice
          tone="warning"
          actions={
            <Button onClick={() => void (list.isError ? list.refetch() : history.refetch())}>
              {copy('重试')}
            </Button>
          }
        >
          {copy('会话读取失败，请检查访问权限。')}
        </StatusNotice>
      )}
      {history.hasNextPage && (
        <Button
          type="text"
          onClick={() => void history.fetchNextPage()}
          loading={history.isFetchingNextPage}
        >
          {copy('加载更早记录')}
        </Button>
      )}
    </div>
  );
  return {
    packageKey,
    sessionId,
    session,
    view,
    receipts,
    selector,
    tabs,
    resources,
    tab,
    target: websiteHost(tab?.url),
    params,
    change,
    details,
    show: (view: string) => change({ view, call: '' }),
    back: () => go(details),
    open: () => go(destination),
    draft: (launchPrompt: string, plugin?: SessionPluginSelection) =>
      go(destination, { state: { launchPrompt, ...(plugin ? { sessionPlugins: [plugin] } : {}) } })
  };
}

export type PluginSession = ReturnType<typeof usePluginSession>;

export function SessionEntry({
  websiteScope,
  configured,
  title,
  subtitle,
  action,
  to
}: {
  title: string;
  subtitle: string;
  action: string;
  websiteScope?: string;
  configured?: boolean;
  to: string;
}) {
  const go = useNavigate();
  const location = useLocation();
  return (
    <section className="plugin-accounts-section plugin-session-entry">
      <h2>{copy('连接与授权')}</h2>
      <div className="plugin-access-summary">
        {websiteScope ? <Globe size={20} aria-hidden /> : <ShieldCheck size={20} aria-hidden />}
        <div>
          <strong>{title}</strong>
          {websiteScope && <span className="plugin-guide-badge">{websiteScope}</span>}
          {configured && (
            <span className="plugin-guide-badge" data-configured>
              {copy('已配置')}
            </span>
          )}
          <p>{subtitle}</p>
        </div>
        <Button variant="outlined" onClick={() => go(to, { state: location.state })}>
          {action}
        </Button>
      </div>
    </section>
  );
}

export function WorkspaceLink({ to, children }: { to: string; children: ReactNode }) {
  const go = useNavigate();
  return (
    <Button type="primary" onClick={() => go(to)}>
      {children}
    </Button>
  );
}

export const workspaceModal = {
  rootClassName: 'plugin-stage-overlay',
  overlaySize: 'prompt',
  classNames: {
    container: 'plugin-stage-container',
    mask: 'plugin-stage-mask',
    header: 'plugin-stage-header',
    title: 'plugin-stage-title',
    body: 'plugin-stage-body',
    footer: 'plugin-stage-footer',
    close: 'plugin-stage-close'
  }
} as const;

export function WorkspaceForm({
  description,
  children,
  actions
}: {
  description: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="plugin-stage-form">
      <p>{description}</p>
      <div className="plugin-stage-fields">{children}</div>
      {actions && <div className="plugin-workspace-actions">{actions}</div>}
    </div>
  );
}

export function WorkspaceDialog({
  title,
  drawer,
  children,
  footer,
  onCancel
}: {
  title: string;
  drawer?: boolean;
  children: ReactNode;
  footer?: ReactNode;
  onCancel: () => void;
}) {
  if (drawer)
    return (
      <Drawer
        open
        title={title}
        onClose={onCancel}
        overlaySize="standard"
        rootClassName="plugin-stage-overlay plugin-stage-drawer"
        closable={{ placement: 'end', closeIcon: <X size={18} /> }}
        classNames={workspaceModal.classNames}
        footer={footer && <div className="plugin-workspace-actions">{footer}</div>}
      >
        {children}
      </Drawer>
    );
  return (
    <Modal {...workspaceModal} open title={title} onCancel={onCancel} footer={footer ?? null}>
      {children}
    </Modal>
  );
}

export function WorkspaceHome({
  workspace,
  title,
  description,
  children,
  aside
}: {
  workspace: PluginSession;
  title: string;
  description: string;
  children: ReactNode;
  aside: ReactNode;
}) {
  const [draft, setDraft] = useState('');
  return (
    <div className="plugin-workspace-columns plugin-workspace-home">
      <div>
        {workspace.selector}
        <p className="plugin-session-description">{description}</p>
        <div className="plugin-workspace-card">
          <h3>{title}</h3>
          {children}
        </div>
        <div className="plugin-session-compose">
          <TextArea
            variant="borderless"
            rows={2}
            aria-label={copy('会话草稿')}
            placeholder={copy('继续这段会话')}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          <div className="plugin-workspace-title">
            <Button type="link" onClick={workspace.open}>
              {copy(workspace.sessionId ? '打开原会话' : '新会话')}
            </Button>
            <IconButton
              label={copy('到会话中确认')}
              icon={<ArrowUp size={19} />}
              disabled={!draft.trim()}
              onClick={() => workspace.draft(draft.trim())}
            />
          </div>
        </div>
      </div>
      <aside>{aside}</aside>
    </div>
  );
}

export function WorkspaceTitle({
  title,
  subtitle,
  back,
  onBack
}: {
  title: string;
  subtitle?: string;
  back?: string;
  onBack?: () => void;
}) {
  return (
    <div className="plugin-workspace-title">
      <div>
        <h2>{title}</h2>
        {subtitle && <p>{subtitle}</p>}
      </div>
      {back && onBack && (
        <Button type="link" icon={<ChevronRight size={16} />} iconPlacement="end" onClick={onBack}>
          {back}
        </Button>
      )}
    </div>
  );
}

export function WorkspaceRow({
  title,
  subtitle,
  icon,
  onClick
}: {
  title: string;
  subtitle?: string;
  icon?: ReactNode;
  onClick: () => void;
}) {
  return (
    <ListItemButton variant="row" className="plugin-workspace-row" onClick={onClick}>
      {icon}
      <strong>{title}</strong>
      <span>{subtitle}</span>
      <ChevronRight size={16} aria-hidden />
    </ListItemButton>
  );
}

export function SessionTabs({
  workspace,
  compact = false
}: {
  workspace: PluginSession;
  compact?: boolean;
}) {
  const { sessionId, change, tabs, resources, tab } = workspace;
  return (
    <div className="plugin-workspace-panel">
      <h3>
        <Globe size={18} aria-hidden />
        {copy('当前会话的网站标签')}
        {compact && (
          <Button className="plugin-tab-open" type="link" onClick={workspace.open}>
            {copy(tab ? '打开原网页' : '打开原会话')}
          </Button>
        )}
      </h3>
      {sessionId && tabs.isError ? (
        <StatusNotice
          tone="warning"
          actions={<Button onClick={() => void tabs.refetch()}>{copy('重试')}</Button>}
        >
          {copy('网站标签读取失败')}
        </StatusNotice>
      ) : (
        <Select
          aria-label={copy('选择网站标签')}
          allowClear
          loading={tabs.isFetching}
          placeholder={copy(sessionId ? '选择网站标签' : '请先选择会话')}
          disabled={!resources.length}
          options={resources.map((r) => ({
            value: r.resourceId,
            label: [r.title, websiteHost(r.url)].filter(Boolean).join(' · ') || copy('网站标签')
          }))}
          value={tab?.resourceId}
          onChange={(id?: string) => {
            change({ tab: id ?? '' });
          }}
        />
      )}
      {!compact && (
        <>
          <p>{copy('网站和项目的访问权限在原会话中核对，选择标签不会授予权限。')}</p>
          <Button variant="outlined" onClick={workspace.open}>
            {copy(tab ? '打开原网页' : '打开原会话')}
          </Button>
        </>
      )}
    </div>
  );
}

export function ReceiptList({
  workspace,
  names,
  outcome,
  table,
  onSelect
}: {
  workspace: PluginSession;
  names: Record<string, string>;
  table?: boolean;
  outcome?: (receipt: SessionReceipt) => string | undefined;
  onSelect: (receipt: SessionReceipt) => void;
}) {
  const status = (receipt: SessionReceipt) =>
    copy(
      receipt.status === 'succeeded' || receipt.status === 'completed'
        ? (outcome?.(receipt) ?? '已完成')
        : receipt.status === 'running'
          ? '执行中'
          : receipt.status === 'failed'
            ? '执行失败'
            : '待核对'
    );
  if (table && workspace.receipts.length)
    return (
      <table className="plugin-workspace-grid">
        <thead>
          <tr>
            {['调用记录', '来源', '状态', '操作'].map((k) => (
              <th key={k}>{copy(k)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {workspace.receipts.map((r) => (
            <tr key={r.id}>
              <td>{copy(names[r.operation] ?? '调用记录')}</td>
              <td>{workspace.session?.title || copy('原会话')}</td>
              <td>
                <span
                  className="plugin-status"
                  data-tone={
                    r.status === 'failed'
                      ? 'failed'
                      : outcome?.(r) && outcome(r) !== '已完成'
                        ? 'pending'
                        : r.status
                  }
                >
                  {status(r)}
                </span>
              </td>
              <td>
                <Button
                  type="link"
                  aria-label={copy(names[r.operation] ?? '调用记录') + ' · ' + copy('查看详情')}
                  onClick={() => onSelect(r)}
                >
                  {copy('查看详情')}
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  return (
    <div className="plugin-workspace-card">
      {workspace.receipts.length ? (
        workspace.receipts.map((receipt) => (
          <WorkspaceRow
            key={receipt.id}
            title={copy(names[receipt.operation] ?? '调用记录')}
            subtitle={status(receipt)}
            onClick={() => onSelect(receipt)}
          />
        ))
      ) : (
        <p>{copy(workspace.sessionId ? '当前会话暂无相关记录' : '选择会话后查看相关记录。')}</p>
      )}
    </div>
  );
}

export type Plan = {
  title: string;
  prompt: string;
  operations: string[];
  drawer?: boolean;
  description?: string;
  summary?: ReactNode;
};
export function SessionDraft({
  workspace,
  plan,
  onClose,
  selection
}: {
  workspace: PluginSession;
  plan: Plan;
  onClose: () => void;
  selection?: SessionPluginSelection;
}) {
  const { user } = useAuth();
  const [draft, setDraft] = useState(plan.prompt);
  const installs = useQuery({
    queryKey: [...queryKeys.sessionPluginCatalog.current, authSubjectId(user), user?.tenantId],
    queryFn: ({ signal }) =>
      apiGet<{ items: ExecutionPluginCatalogItemView[] }>('/api/v1/session-plugins', {
        signal,
        cache: 'no-store'
      }),
    enabled: !!user && !selection,
    retry: false
  });
  const active = installs.data?.items.filter((row) => {
    const key =
      row.packageKey ??
      (row.selection && 'cordis' in row.selection ? row.selection.cordis.packageKey : undefined);
    return (
      !!workspace.packageKey &&
      key &&
      (key === workspace.packageKey || '@keeco/plugins/' + key === workspace.packageKey) &&
      row.selectable &&
      row.selection &&
      plan.operations.every((op) => row.selection?.operations.includes(op))
    );
  });
  const match = active?.length === 1 ? active[0]?.selection : undefined;
  const plugin = selection ?? (match ? { ...match, operations: plan.operations } : undefined);
  const editor = (
    <TextArea
      aria-label={copy('会话草稿')}
      value={draft}
      rows={plan.description ? 2 : 5}
      onChange={(e) => setDraft(e.target.value)}
    />
  );
  return (
    <WorkspaceDialog
      title={plan.title}
      drawer={!!plan.drawer}
      onCancel={onClose}
      footer={
        <>
          <Button onClick={onClose}>{copy('取消')}</Button>
          <Button
            type="primary"
            disabled={!draft.trim() || installs.isFetching}
            onClick={() => workspace.draft(draft.trim(), plugin)}
          >
            {copy('到会话中确认')}
          </Button>
        </>
      }
    >
      {plan.description && plugin ? (
        <WorkspaceForm description={plan.description}>
          {plan.summary}
          {editor}
        </WorkspaceForm>
      ) : (
        <div className="plugin-workspace-draft">
          {plan.summary}
          {editor}
          {!plugin && !installs.isFetching && (
            <StatusNotice tone="warning">
              {copy('无法自动选择插件，请先在会话中核对安装和启用状态。')}
            </StatusNotice>
          )}
          <StatusNotice tone="info">
            {copy('仅将草稿带到会话，请在发送前核对目标和授权范围。')}
          </StatusNotice>
        </div>
      )}
    </WorkspaceDialog>
  );
}
