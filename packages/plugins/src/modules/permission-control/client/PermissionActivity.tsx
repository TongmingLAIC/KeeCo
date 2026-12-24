import { ChevronRight, FileText, Folder, ShieldCheck } from 'lucide-react';
import { PermissionLevels } from './PermissionLevels';
import { agentPermissionOptions } from './options';
import './activity.css';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  type UseQueryResult
} from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Button,
  ConfirmActionButton,
  ContentState,
  ListItemButton,
  LoadFailure,
  Modal,
  Select
} from '@keeco/components/basic';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { ListRow, ListToolbar, PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { ProPageContainer } from '@keeco/components/advanced/ProPageContainer';
import { apiQuery, apiCommand } from '@keeco/shared/api/client';
import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useAuth } from '@keeco/shared/auth';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { authSubjectId } from '@keeco/shared/auth/subject';

export type OperationApproval = 'pending' | 'rejected' | 'allowed' | 'policy' | 'cancelled';
export type OperationReason =
  'mandatory-confirmation' | 'delegation-required' | 'operation-confirmation';
/** One tool call of the selected conversation. The host states facts; this view names them. */
export interface OperationFact {
  id: string;
  runId?: string;
  callId?: string;
  at?: string;
  action: string;
  /** Null when the call left no approval record. */
  approval: OperationApproval | null;
  reason: OperationReason | null;
  outcome: {
    status:
      | 'succeeded'
      | 'completed'
      | 'failed'
      | 'cancelled'
      | 'waiting'
      | 'running'
      | 'unknown'
      | 'superseded';
    summary?: string;
  };
}
interface ActivitySource {
  sessions(
    cursor?: string
  ): Promise<{ sessions: { id: string; title: string }[]; nextCursor?: string }>;
  history(
    sessionId: string,
    before: number | undefined,
    signal: AbortSignal
  ): Promise<{ rows: OperationFact[]; before?: number }>;
  /** Names the host gives its built-in capabilities; the account snapshot is read first. */
  operationName?: (capability: string) => string | undefined;
}
type Tab = 'grants' | 'records';
type Tone = 'warning' | 'error';
type Rule =
  'authority' | 'delegation' | 'mandatory' | 'session-owned' | 'task-grant' | 'mode' | 'review';
const ruleNames: Record<Rule, string> = {
  authority: '资源权限',
  delegation: '需要补充授权',
  mandatory: '强制逐次确认',
  'session-owned': '会话内部操作',
  'task-grant': '已有任务授权',
  mode: '会话权限级别',
  review: '风险审查'
};
/** Rules that follow from the conversation's permission level, shown beside the rule. */
const levelRules: ReadonlySet<Rule> = new Set(['mode', 'review']);
const reasonNames: Record<OperationReason, string> = {
  'mandatory-confirmation': '要求逐次确认',
  'delegation-required': '需要补充授权',
  'operation-confirmation': '操作确认'
};
const approvalNames: Record<OperationApproval, { label: string; tone?: Tone }> = {
  pending: { label: '待确认', tone: 'warning' },
  rejected: { label: '已拒绝', tone: 'error' },
  allowed: { label: '已允许' },
  policy: { label: '按策略放行' },
  cancelled: { label: '已取消' }
};
const verdicts: Record<'allow' | 'ask' | 'deny', { label: string; tone?: Tone }> = {
  allow: { label: '自动放行' },
  ask: { label: '要求确认', tone: 'warning' },
  deny: { label: '拒绝执行', tone: 'error' }
};
const outcomeNames: Record<OperationFact['outcome']['status'], string> = {
  succeeded: '调用成功',
  completed: '调用完成',
  failed: '调用失败',
  cancelled: '已取消',
  waiting: '等待处理',
  running: '进行中',
  unknown: '结果未知',
  superseded: '已被替代'
};
const outcomeTones: Partial<Record<OperationFact['outcome']['status'], Tone>> = {
  failed: 'error',
  waiting: 'warning',
  unknown: 'warning'
};
const usageNames: Record<string, string> = {
  'task-full-access': '任务的完全访问授权',
  'application-declaration': '插件声明'
};
const documentNames: Record<string, string> = {
  pptx: '演示文稿',
  docx: '文档',
  xlsx: '表格',
  pdf: 'PDF',
  markdown: 'Markdown 文档',
  text: '文本文档',
  code: '源代码'
};
interface JournalRow {
  id: string;
  runId: string;
  sessionId: string | null;
  callId: string;
  capability: string;
  executorKey: string;
  mode: import('@keeco/contracts').ToolApprovalMode;
  rule: Rule;
  decision: 'allow' | 'ask' | 'deny';
  createdAt: string;
}
interface Delegation {
  id: string;
  capability: string;
  scopeKind: 'folder-read' | 'consultation' | 'operation';
  runId: string;
  sessionId: string | null;
  sourceCallId: string;
  status: string;
  revokedAt: string | null;
  expiresAt: string | null;
}
interface DocumentGrant {
  id: string;
  title: string;
  format: string;
  expiresAt: string;
  revokedAt: string | null;
}
interface UsageRecord {
  id: string;
  runId: string;
  callId: string;
  capability: string;
  executorKey: string;
  basis: string;
  createdAt: string;
}
interface AccountAccess {
  capabilities: { id: string; title: string }[];
  executorNames: Record<string, string>;
  taskDelegations?: Delegation[];
  taskConfirmations?: DocumentGrant[];
  records: UsageRecord[];
}
type Access = UseQueryResult<AccountAccess>;
type Titles = ReadonlyMap<string, string>;

/** Journal rows carry the bare call id; conversation calls may be prefixed with their kind. */
function callKey(runId: string | undefined, callId: string | undefined) {
  return runId && callId ? `${runId}|${callId.replace(/^tool:/, '')}` : '';
}
function sessionPath(sessionId: string) {
  return '/session/' + encodeURIComponent(sessionId);
}
function instant(at: string | null) {
  const value = at ? Date.parse(at) : 0;
  return Number.isFinite(value) ? value : 0;
}
function capabilityTitle(
  access: AccountAccess | undefined,
  operationName: ActivitySource['operationName'],
  id: string
) {
  return access?.capabilities.find((entry) => entry.id === id)?.title ?? operationName?.(id);
}

export default function PermissionActivity(props: ActivitySource) {
  const { user } = useAuth();
  const subject = authSubjectId(user);
  const back = usePermissionBack();
  const [params] = useSearchParams();
  return (
    <ProPageContainer
      className="permission-activity"
      title={false}
      breadcrumbRender={false}
      scrollable
    >
      <PageHeader back={back} title={copy(params.get('session') ? '授权记录' : '权限许可')} />
      {subject ? (
        <Activity key={subject} {...props} subject={subject} />
      ) : (
        <GuestAccessEmpty description={copy('请先登录')} />
      )}
    </ProPageContainer>
  );
}

/**
 * Returns the way the reader came: the conversation or plugin detail recorded by the link,
 * the previous page, or the catalog that lists the plugin when the page was opened directly.
 */
function usePermissionBack() {
  const location = useLocation();
  const navigate = useNavigate();
  const origin = location.state?.marketReturnTo;
  const fromConversation =
    typeof origin?.pathname === 'string' && /^\/session\/[^/]+$/.test(origin.pathname);
  // Only pages of this application are followed back to.
  const hasOrigin =
    typeof origin?.pathname === 'string' &&
    !origin.pathname.includes('..') &&
    (origin.pathname.startsWith('/market/') || fromConversation);
  return {
    label: copy(hasOrigin ? (fromConversation ? '返回会话' : '返回目录') : '返回'),
    onBack: () => {
      if (hasOrigin)
        navigate(
          { pathname: origin.pathname, search: origin.search },
          { replace: true, state: origin.state }
        );
      // A page opened directly has nothing behind it in its own tab.
      else if (location.key === 'default') navigate('/market/plugins', { replace: true });
      else navigate(-1);
    }
  };
}

function Activity({
  sessions,
  history,
  operationName,
  subject
}: ActivitySource & { subject: string }) {
  const language = useInterfaceLanguage();
  const mobile = useMobileForm();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const requestedTab = params.get('tab');
  // A conversation link from the composer opens that conversation's records.
  const sessionFilter = params.get('session') ?? '';
  const tab: Tab =
    requestedTab === 'grants' || requestedTab === 'records'
      ? requestedTab
      : sessionFilter
        ? 'records'
        : 'grants';
  const update = (changes: Record<string, string | null>) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        for (const [key, value] of Object.entries(changes))
          if (value === null) next.delete(key);
          else next.set(key, value);
        return next;
      },
      { replace: true, state: location.state }
    );
  const list = useInfiniteQuery({
    queryKey: ['permission-sessions', subject],
    queryFn: ({ pageParam }) => sessions(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor
  });
  const operations = useInfiniteQuery({
    queryKey: ['permission-history', subject, sessionFilter],
    enabled: tab === 'records' && !!sessionFilter,
    queryFn: ({ pageParam, signal }) => history(sessionFilter, pageParam, signal),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (page) => page.before
  });
  const access = useQuery({
    queryKey: ['permission-account', subject],
    queryFn: ({ signal }) =>
      apiQuery<AccountAccess>('/api/v1/account/permission-activity', {
        signal,
        query: { scope: 'all' }
      }),
    refetchInterval: tab === 'grants' ? 15_000 : false
  });
  const journal = useInfiniteQuery({
    queryKey: ['permission-decisions', subject, sessionFilter],
    enabled: tab === 'records',
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      apiQuery<{ rows: JournalRow[]; nextCursor: string | null }>(
        '/api/v1/account/permission-decisions',
        {
          signal,
          query: {
            ...(sessionFilter ? { sessionId: sessionFilter } : {}),
            before: pageParam
          }
        }
      ),
    getNextPageParam: (page) => page.nextCursor ?? undefined
  });
  const revokeTask = useMutation({
    mutationFn: ({ id, sourceCallId }: { id: string; sourceCallId?: string }) =>
      sourceCallId
        ? apiCommand('/api/v1/account/task-delegations/' + encodeURIComponent(id) + '/revoke', {
            sourceCallId
          })
        : apiCommand(
            '/api/v1/account/office-task-authorizations/' + encodeURIComponent(id) + '/revoke',
            {}
          ),
    onSettled: () => access.refetch()
  });
  const titles = useMemo(() => {
    const titles = new Map<string, string>();
    for (const page of list.data?.pages ?? [])
      for (const item of page.sessions) titles.set(item.id, item.title);
    return titles;
  }, [list.data]);
  const decisions = journal.data?.pages.flatMap((page) => page.rows) ?? [];
  const calls = operations.data?.pages.flatMap((page) => page.rows) ?? [];
  const currentGrants = useMemo(
    () => summarizeGrants(access.data, titles, operationName, Date.now()),
    [access.data, access.dataUpdatedAt, titles, operationName, language]
  );
  // Titles come from the conversation roster; keep reading it while a referenced conversation is missing.
  const missingTitles = useMemo(() => {
    const wanted = new Set<string>();
    if (sessionFilter) wanted.add(sessionFilter);
    for (const task of currentGrants.tasks) if (task.sessionId) wanted.add(task.sessionId);
    if (tab === 'records')
      for (const row of decisions) if (row.sessionId) wanted.add(row.sessionId);
    return [...wanted].some((id) => !titles.has(id));
  }, [sessionFilter, currentGrants.tasks, tab, decisions, titles]);
  const rosterPages = list.data?.pages.length ?? 0;
  useEffect(() => {
    if (
      missingTitles &&
      list.hasNextPage &&
      !list.isFetching &&
      !list.isFetchNextPageError &&
      rosterPages < 10
    )
      void list.fetchNextPage();
  }, [
    missingTitles,
    list.hasNextPage,
    list.isFetching,
    list.isFetchNextPageError,
    rosterPages,
    list.fetchNextPage
  ]);
  const sessionOptions = useMemo(
    () => {
      const options = list.data?.pages.flatMap((page) =>
        page.sessions.map((item) => ({ value: item.id, label: item.title || copy('会话') }))
      );
      if (sessionFilter && !options?.some((item) => item.value === sessionFilter))
        options?.push({ value: sessionFilter, label: titles.get(sessionFilter) || copy('会话') });
      return [{ value: '', label: copy('全部会话') }, ...(options ?? [])];
    },
    // Labels follow the interface language as well as the roster.
    [list.data, sessionFilter, titles]
  );
  const failed = journal.isError || operations.isError;
  const tabs = (
    <ViewTabs
      id="permission-activity"
      appearance="segmented"
      value={tab}
      onChange={(next) => update({ tab: next })}
      label={copy('视图')}
      items={[
        { key: 'records', label: copy('记录') },
        { key: 'grants', label: copy('生效中的授权') }
      ]}
    />
  );
  return (
    <div className="permission-activity-body">
      <h2 className="permission-activity-title">
        <ShieldCheck size={21} aria-hidden />
        {tab === 'grants'
          ? copy('生效中的授权')
          : sessionFilter
            ? titles.get(sessionFilter) || copy('会话')
            : copy('全部会话')}
      </h2>
      {mobile && tabs}
      <ListToolbar
        actions={
          tab === 'records' && (
            <Select
              aria-label={copy('选择会话')}
              className="permission-session-picker"
              showSearch
              optionFilterProp="label"
              value={sessionFilter}
              options={sessionOptions}
              onChange={(id) => update({ tab: 'records', session: id || null })}
            />
          )
        }
      >
        {!mobile && tabs}
      </ListToolbar>
      <div
        role="tabpanel"
        id={`permission-activity-${tab}`}
        aria-labelledby={`permission-activity-${tab}-tab`}
      >
        {list.isError && <LoadFailure title={copy('会话列表读取失败')} onRetry={list.refetch} />}
        {tab === 'grants' ? (
          <Grants
            access={access}
            summary={currentGrants}
            busy={revokeTask.isPending}
            openRecords={() => {
              update({ tab: 'records' });
              document.getElementById('permission-activity-records-tab')?.focus();
            }}
            revokeDelegations={async (grants: Delegation[]) => {
              for (const grant of grants) await revokeTask.mutateAsync(grant);
            }}
            revokeDocument={(id) => revokeTask.mutateAsync({ id })}
          />
        ) : (
          <>
            {currentGrants.documents.length > 0 && (
              <ListItemButton
                className="permission-activity-row"
                variant="cell"
                onClick={() => update({ tab: 'grants' })}
              >
                <span className="permission-activity-link">
                  <FileText size={17} aria-hidden />
                  <span>{copy('文档任务授权')}</span>
                  <small>{copy('查看有效授权')}</small>
                  <ChevronRight size={16} aria-hidden />
                </span>
              </ListItemButton>
            )}
            <Records
              key={sessionFilter}
              sessionFilter={sessionFilter}
              access={access}
              titles={titles}
              operationName={operationName}
              decisions={decisions}
              calls={calls}
              pending={journal.isPending || (!!sessionFilter && operations.isPending)}
              failed={failed}
              failure={
                <>
                  {journal.isError && (
                    <LoadFailure title={copy('决策记录读取失败')} onRetry={journal.refetch} />
                  )}
                  {operations.isError && (
                    <LoadFailure title={copy('会话记录读取失败')} onRetry={operations.refetch} />
                  )}
                </>
              }
              more={() =>
                Promise.all(
                  [
                    journal.hasNextPage && journal.fetchNextPage(),
                    operations.hasNextPage && operations.fetchNextPage()
                  ].filter(Boolean)
                )
              }
              hasMore={journal.hasNextPage || operations.hasNextPage}
              loadingMore={journal.isFetchingNextPage || operations.isFetchingNextPage}
            />
            <PermissionLevels canChange compact />
          </>
        )}
      </div>
    </div>
  );
}

interface HeldOperation {
  key: string;
  label: string;
  delegations: Delegation[];
}
interface TaskGrants {
  key: string;
  sessionId: string | null;
  title: string;
  operations: HeldOperation[];
}

/** Show grants while they can still be used. Task grants also depend on their run. */
function summarizeGrants(
  data: AccountAccess | undefined,
  titles: Titles,
  operationName: ActivitySource['operationName'],
  now: number
) {
  const isCurrent = (grant: { revokedAt: string | null; expiresAt?: string | null }) =>
    !grant.revokedAt && (!grant.expiresAt || Date.parse(grant.expiresAt) > now);
  const documents = (data?.taskConfirmations ?? []).filter(isCurrent);
  const byConversation = new Map<
    string,
    { sessionId: string | null; operations: Map<string, HeldOperation> }
  >();
  // The host lists the newest delegation first, so groups keep that order.
  for (const grant of data?.taskDelegations ?? []) {
    if (grant.status !== 'running' || !isCurrent(grant)) continue;
    const key = grant.sessionId ?? 'run:' + grant.runId;
    let group = byConversation.get(key);
    if (!group) {
      group = { sessionId: grant.sessionId, operations: new Map() };
      byConversation.set(key, group);
    }
    const operationKey = grant.scopeKind + ':' + grant.capability;
    const existing = group.operations.get(operationKey);
    if (existing) {
      existing.delegations.push(grant);
      continue;
    }
    const label =
      grant.scopeKind === 'folder-read'
        ? copy('读取本任务的项目文件')
        : grant.scopeKind === 'consultation'
          ? copy('交给本次选定的能力处理')
          : (capabilityTitle(data, operationName, grant.capability) ?? copy('插件操作'));
    group.operations.set(operationKey, { key: operationKey, label, delegations: [grant] });
  }
  const tasks: TaskGrants[] = [...byConversation].map(([key, group]) => ({
    key,
    sessionId: group.sessionId,
    title: group.sessionId ? titles.get(group.sessionId) || copy('会话') : copy('未关联会话的任务'),
    operations: [...group.operations.values()]
  }));
  return { documents, tasks };
}
type GrantSummary = ReturnType<typeof summarizeGrants>;

function Grants({
  access,
  summary,
  busy,
  openRecords,
  revokeDelegations,
  revokeDocument
}: {
  access: Access;
  summary: GrantSummary;
  busy: boolean;
  openRecords: () => void;
  revokeDelegations: (grants: Delegation[]) => Promise<unknown>;
  revokeDocument: (id: string) => Promise<unknown>;
}) {
  const { documents, tasks } = summary;
  if (access.isPending && !access.data) return <ContentState busy title={copy('正在读取授权…')} />;
  if (access.isError)
    return <LoadFailure title={copy('授权记录读取失败')} onRetry={access.refetch} />;
  if (!access.data) return null;
  if (!tasks.length && !documents.length)
    return (
      <ContentState
        title={copy('当前没有生效中的授权')}
        actions={<Button onClick={openRecords}>{copy('查看记录')}</Button>}
      />
    );

  return (
    <>
      {tasks.length > 0 && (
        <section className="permission-grant-section" aria-label={copy('会话中的任务授权')}>
          <h2>{copy('会话中的任务授权')}</h2>
          <p>{copy('这些操作只在获准的任务运行期间可用，任务结束后授权自动失效。')}</p>
          <ul className="permission-grant-list" role="list">
            {tasks.map((task) => (
              <li key={task.key} className="permission-grant-task">
                <div className="permission-grant-task-header">
                  <h3>{task.title}</h3>
                  <div className="permission-grant-task-actions">
                    {task.sessionId && (
                      <Link
                        className="permission-grant-open"
                        to={sessionPath(task.sessionId)}
                        aria-label={copy('打开会话「{{name}}」', { name: task.title })}
                      >
                        {copy('打开会话')}
                      </Link>
                    )}
                    {task.operations.length > 1 && (
                      <ConfirmActionButton
                        confirmationTone="danger"
                        disabled={busy}
                        aria-label={copy('撤销全部授权：{{name}}', { name: task.title })}
                        confirmTitle={copy('撤销「{{name}}」的全部授权？', { name: task.title })}
                        confirmLabel={copy('撤销全部')}
                        confirmContent={
                          <>
                            <ul className="permission-revoke-list">
                              {task.operations.map((operation) => (
                                <li key={operation.key}>{operation.label}</li>
                              ))}
                            </ul>
                            {copy('撤销后，KeeCo 将不能再使用这些授权。')}
                          </>
                        }
                        describeError={() => copy('撤销未确认，请核对最新状态。')}
                        onConfirm={() =>
                          revokeDelegations(
                            task.operations.flatMap((operation) => operation.delegations)
                          )
                        }
                      >
                        {copy('撤销全部授权')}
                      </ConfirmActionButton>
                    )}
                  </div>
                </div>
                <ul className="permission-grant-list" role="list">
                  {task.operations.map((operation) => (
                    <li key={operation.key}>
                      <ListRow
                        actions={
                          <RevokeGrantButton
                            busy={busy}
                            name={operation.label}
                            onConfirm={() => revokeDelegations(operation.delegations)}
                          />
                        }
                      >
                        <Folder className="permission-item-icon" aria-hidden size={17} />
                        <span className="permission-grant-operation">{operation.label}</span>
                      </ListRow>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </section>
      )}
      {documents.length > 0 && (
        <section className="permission-grant-section" aria-label={copy('文档任务授权')}>
          <h2>{copy('文档任务授权')}</h2>
          <ul className="permission-grant-list" role="list">
            {documents.map((grant) => (
              <li key={grant.id}>
                <ListRow
                  actions={
                    <RevokeGrantButton
                      busy={busy}
                      name={grant.title}
                      onConfirm={() => revokeDocument(grant.id)}
                    />
                  }
                >
                  <FileText className="permission-item-icon" aria-hidden size={17} />
                  <span className="permission-grant-copy">
                    <strong>{grant.title}</strong>
                    <small>
                      {documentNames[grant.format] && (
                        <span>{copy(documentNames[grant.format])}</span>
                      )}
                      <span>{copy('有效至 {{v0}}', { v0: formatDateTime(grant.expiresAt) })}</span>
                    </small>
                  </span>
                </ListRow>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function RevokeGrantButton({
  busy,
  name,
  onConfirm
}: {
  busy: boolean;
  name: string;
  onConfirm: () => Promise<unknown>;
}) {
  return (
    <ConfirmActionButton
      confirmationTone="danger"
      disabled={busy}
      aria-label={copy('撤销授权：{{name}}', { name })}
      confirmTitle={copy('撤销「{{name}}」的授权？', { name })}
      confirmLabel={copy('撤销授权')}
      confirmContent={copy('撤销后，KeeCo 将不能再使用这项授权。')}
      describeError={() => copy('撤销未确认，请核对最新状态。')}
      onConfirm={onConfirm}
    >
      {copy('撤销授权')}
    </ConfirmActionButton>
  );
}

interface RecordRow {
  id: string;
  at: string | null;
  action: string;
  conversation: string | null;
  basis: string | null;
  /** The permission level a level-based rule followed. */
  detail?: string;
  /** What let the call through, oldest first; a call that was asked about lists each step. */
  decisions: { label: string; tone?: Tone }[];
  outcome: { label: string; summary?: string; tone?: Tone } | null;
  executor?: string;
}

function Records({
  sessionFilter,
  access,
  titles,
  operationName,
  decisions,
  calls,
  pending,
  failed,
  failure,
  more,
  hasMore,
  loadingMore
}: {
  sessionFilter: string;
  access: Access;
  titles: Titles;
  operationName: ActivitySource['operationName'];
  decisions: JournalRow[];
  calls: OperationFact[];
  pending: boolean;
  failed: boolean;
  failure: ReactNode;
  more: () => Promise<unknown>;
  hasMore: boolean;
  loadingMore: boolean;
}) {
  const language = useInterfaceLanguage();
  const data = access.data;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const rows = useMemo(() => {
    // Every decision is one row. A conversation call of the same identity adds the label,
    // the human's approval and the result; a usage record names the grant an otherwise
    // unexplained call used.
    const rows = new Map<string, RecordRow>();
    const byCall = new Map<string, string>();
    const usage = new Map<string, UsageRecord>();
    for (const record of data?.records ?? []) {
      const key = callKey(record.runId, record.callId);
      if (key && !usage.has(key)) usage.set(key, record);
    }
    for (const row of decisions) {
      const id = 'decision:' + row.id;
      const key = callKey(row.runId, row.callId);
      // The journal keeps one entry per check of a call. An operation that was asked
      // about and then allowed appears twice: the newest entry names the final basis
      // and the earlier ones stay as steps of the same call, dated by the first check.
      const later = key ? byCall.get(key) : undefined;
      const steps = later ? rows.get(later) : undefined;
      if (steps) {
        rows.set(later!, {
          ...steps,
          at: row.createdAt,
          decisions: [verdicts[row.decision], ...steps.decisions]
        });
        continue;
      }
      rows.set(id, {
        id,
        at: row.createdAt,
        action: capabilityTitle(data, operationName, row.capability) ?? copy('插件操作'),
        conversation: row.sessionId,
        basis: copy(ruleNames[row.rule]),
        detail: levelRules.has(row.rule)
          ? copy(agentPermissionOptions.find((option) => option.value === row.mode)?.label ?? '')
          : undefined,
        decisions: [verdicts[row.decision]],
        outcome: null,
        executor: data?.executorNames[row.executorKey]
      });
      if (key) byCall.set(key, id);
    }
    // A usage record names no conversation, so it stands alone only across every conversation.
    if (!sessionFilter)
      for (const [key, record] of usage)
        if (!byCall.has(key)) {
          const id = 'usage:' + record.id;
          rows.set(id, {
            id,
            at: record.createdAt,
            action: capabilityTitle(data, operationName, record.capability) ?? copy('插件操作'),
            conversation: null,
            basis: copy(usageNames[record.basis] ?? ''),
            decisions: [verdicts.allow],
            outcome: null,
            executor: data?.executorNames[record.executorKey]
          });
          byCall.set(key, id);
        }
    for (const call of calls) {
      const outcome = {
        label: copy(outcomeNames[call.outcome.status] ?? ''),
        summary: call.outcome.summary,
        tone: outcomeTones[call.outcome.status]
      };
      const decision = call.approval ? [approvalNames[call.approval]] : [];
      const key = callKey(call.runId, call.callId);
      const existing = key ? byCall.get(key) : undefined;
      const current = existing ? rows.get(existing) : undefined;
      if (current) {
        rows.set(existing!, {
          ...current,
          at: call.at ?? current.at,
          action: call.action,
          // A call that raised no approval card keeps the decision the journal recorded.
          decisions: decision.length ? decision : current.decisions,
          outcome
        });
      } else {
        const id = 'call:' + call.id;
        const record = key ? usage.get(key) : undefined;
        rows.set(id, {
          id,
          at: call.at ?? null,
          action: call.action,
          conversation: sessionFilter || null,
          basis: record
            ? copy(usageNames[record.basis] ?? '')
            : call.reason
              ? copy(reasonNames[call.reason])
              : null,
          decisions: decision,
          outcome
        });
      }
    }
    // Newest first; calls that recorded no time follow the dated ones.
    return [...rows.values()].sort((a, b) => instant(b.at) - instant(a.at));
    // Row names follow the interface language as well as the loaded facts.
  }, [data, decisions, calls, sessionFilter, operationName, language]);
  // The reader's own assistant is the same on every row until another one appears.
  const selected = rows.find((row) => row.id === selectedId);
  const executors = new Set(rows.flatMap((row) => (row.executor ? [row.executor] : [])));
  return (
    <>
      {failure}
      {pending && !rows.length ? (
        <ContentState busy title={copy('正在读取记录…')} />
      ) : rows.length > 0 ? (
        <table className="permission-records">
          <thead>
            <tr>
              <th scope="col">{copy('时间')}</th>
              <th scope="col">{copy('操作')}</th>
              <th scope="col">{copy('依据')}</th>
              <th scope="col">{copy('决定')}</th>
              {sessionFilter ? (
                <th scope="col">{copy('结果')}</th>
              ) : (
                <th scope="col">{copy('会话')}</th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td className="permission-records-time">{row.at ? formatDateTime(row.at) : '—'}</td>
                <td className="permission-records-action">
                  <Button
                    type="text"
                    inline
                    className="permission-action-detail"
                    aria-haspopup="dialog"
                    onClick={() => setSelectedId(row.id)}
                  >
                    <Folder className="permission-item-icon" size={17} aria-hidden />
                    <span>{row.action}</span>
                    <ChevronRight size={14} aria-hidden />
                  </Button>
                  {executors.size > 1 && row.executor && <small>{row.executor}</small>}
                </td>
                <td data-label={copy('依据')} className="permission-records-basis">
                  <span>{row.basis || '—'}</span>
                  {row.basis && row.detail && <small>{row.detail}</small>}
                </td>
                <td
                  data-label={copy('决定')}
                  data-tone={row.decisions.find((step) => step.tone)?.tone}
                  className="permission-records-decision"
                >
                  {row.decisions.length ? (
                    <span>{row.decisions.map((step) => copy(step.label)).join(' → ')}</span>
                  ) : (
                    '—'
                  )}
                </td>
                {sessionFilter ? (
                  <td
                    data-label={copy('结果')}
                    data-tone={row.outcome?.tone}
                    className="permission-records-outcome"
                  >
                    {row.outcome ? (
                      <>
                        <span>{row.outcome.label}</span>
                        {row.outcome.summary && (
                          <small title={row.outcome.summary}>{row.outcome.summary}</small>
                        )}
                      </>
                    ) : (
                      '—'
                    )}
                  </td>
                ) : (
                  <td className="permission-records-session">
                    {row.conversation ? (
                      <Link to={sessionPath(row.conversation)}>
                        {(row.conversation && titles.get(row.conversation)) || copy('会话')}
                      </Link>
                    ) : (
                      '—'
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        !failed && <ContentState title={copy('暂无记录')} />
      )}
      {selected && (
        <Modal
          open
          title={copy('授权决策详情')}
          onCancel={() => setSelectedId(null)}
          footer={
            <Button type="primary" onClick={() => setSelectedId(null)}>
              {copy('返回记录')}
            </Button>
          }
        >
          <dl className="permission-record-detail">
            {selected.executor && (
              <>
                <dt>{copy('申请执行者')}</dt>
                <dd>{selected.executor}</dd>
              </>
            )}
            <dt>{copy('操作')}</dt>
            <dd>{selected.action}</dd>
            {selected.at && (
              <>
                <dt>{copy('时间')}</dt>
                <dd>{formatDateTime(selected.at)}</dd>
              </>
            )}
            {selected.conversation && (
              <>
                <dt>{copy('会话')}</dt>
                <dd>
                  <Link to={sessionPath(selected.conversation)}>
                    {titles.get(selected.conversation) || copy('会话')}
                  </Link>
                </dd>
              </>
            )}
            {selected.basis && (
              <>
                <dt>{copy('依据')}</dt>
                <dd>{[selected.basis, selected.detail].filter(Boolean).join(' · ')}</dd>
              </>
            )}
            {!!selected.decisions.length && (
              <>
                <dt>{copy('决定')}</dt>
                <dd>{selected.decisions.map((step) => copy(step.label)).join(' → ')}</dd>
              </>
            )}
            {selected.outcome && (
              <>
                <dt>{copy('结果')}</dt>
                <dd>
                  {[selected.outcome.label, selected.outcome.summary].filter(Boolean).join(' · ')}
                </dd>
              </>
            )}
          </dl>
        </Modal>
      )}
      {hasMore && (
        <div className="permission-records-more">
          <Button disabled={loadingMore} onClick={() => void more()}>
            {copy('更早的记录')}
          </Button>
        </div>
      )}
    </>
  );
}
