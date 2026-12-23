import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  CircleCheck,
  CircleX,
  ClipboardCheck,
  Clock3,
  Link2,
  Package,
  RefreshCw,
  ShieldCheck
} from 'lucide-react';
import type {
  ResourceRequestItem,
  ResourceRequestPreview,
  SessionItemView
} from '@keeco/contracts';
import {
  Button,
  Checkbox,
  ListItemButton,
  StatusNotice,
  SystemCard,
  TextArea
} from '@keeco/components/basic';
import { apiCommand, ApiError } from '@keeco/shared/api';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  catalogRequests,
  reviewRequestsUrl,
  type RequestTarget,
  type SetupLink
} from './catalogRequests';
import { SessionPluginSetup } from './SessionPluginSetup';
import './SessionResourceRequests.css';

const kinds = { Plugin: '插件', Skill: '技能', Mcp: 'MCP', Agent: '智能体' };
const icons = {
  install: Package,
  enable: ClipboardCheck,
  configure: Link2,
  authorize: ShieldCheck,
  request: ShieldCheck,
  pending: Clock3,
  approved: CircleCheck,
  rejected: CircleX,
  review: ShieldCheck
};
type Viewer = { tenantId: string; accountId: string; name: string };
type Queue = Viewer & { scope: string; targets: RequestTarget[]; endpoint: string };
const resourceKey = (item: ResourceRequestItem) =>
  JSON.stringify([item.kind, item.resourceId, item.binding, item.request?.id]);

function RequestCard({
  state,
  title,
  summary,
  keepMounted,
  children
}: {
  state: keyof typeof icons;
  title: string;
  summary: string;
  keepMounted?: boolean;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(true);
  const id = useId();
  const Icon = icons[state];
  const Chevron = expanded ? ChevronUp : ChevronDown;
  return (
    <SystemCard
      className="sess-grant"
      data-state={state}
      title={
        <ListItemButton
          className="sess-grant-toggle"
          aria-expanded={expanded}
          aria-controls={id}
          aria-labelledby={id + '-title'}
          aria-describedby={id + '-summary'}
          onClick={() => setExpanded((open) => !open)}
        >
          <span className="sess-grant-icon">
            <Icon size={24} aria-hidden />
          </span>
          <span className="sess-grant-heading">
            <span id={id + '-title'} aria-live="polite">
              {title}
            </span>
            <span id={id + '-summary'}>{summary}</span>
          </span>
          <Chevron size={18} aria-hidden />
        </ListItemButton>
      }
    >
      <div id={id} hidden={!expanded} className="sess-grant-body">
        {(expanded || keepMounted) && children}
      </div>
    </SystemCard>
  );
}

function SetupCard({ item }: { item: SetupLink }) {
  const { action, kind, name, url } = item;
  const resource = interfaceCopy(
    { plugin: '插件', skill: '技能', mcp: 'MCP', agent: '智能体' }[kind]
  );
  const [title, status, tip, button] = (
    {
      install: [
        '安装 {{name}}',
        '{{resource}} · 尚未安装',
        '安装后，请让智能体重新检查是否需要启用和授权。',
        '前往安装'
      ],
      enable: [
        '启用 {{name}}',
        '{{resource}} · 已安装，尚未启用',
        '请在详情中启用后，再回到会话继续。',
        '前往启用'
      ],
      configure: [
        '配置 {{name}}',
        '{{resource}} · 需要配置',
        '请查看资源详情，确认还需要哪些设置。',
        '查看配置'
      ],
      authorize:
        kind === 'mcp'
          ? [
              '连接 {{name}}',
              'MCP · 需要完成连接授权',
              '请在连接设置中确认账号和访问范围。',
              '前往连接'
            ]
          : [
              '授权使用 {{name}}',
              '{{resource}} · 尚未授权',
              '请在详情中核对账号和访问范围。',
              '查看授权'
            ]
    } as const
  )[action];
  const fallback = (
    <>
      <span className="sess-grant-meta">{interfaceCopy(tip)}</span>
      <div className="sess-grant-actions">
        <Button type="primary" href={url} target="_blank" rel="noopener noreferrer">
          {interfaceCopy(button)}
          <ArrowUpRight size={16} aria-hidden />
        </Button>
      </div>
    </>
  );
  if (kind === 'plugin' && (action === 'install' || action === 'enable'))
    return (
      <RequestCard state={action} title={name} summary={interfaceCopy('插件设置')} keepMounted>
        <SessionPluginSetup catalogId={item.id} fallback={fallback} />
      </RequestCard>
    );
  return (
    <RequestCard
      state={action}
      title={interfaceCopy(title, { name })}
      summary={interfaceCopy(status, { resource })}
    >
      {fallback}
    </RequestCard>
  );
}

export default function SessionResourceRequests({
  items,
  sessionId,
  viewerId,
  backgroundRunIds,
  ...viewer
}: Viewer & {
  items: readonly SessionItemView[];
  sessionId: string;
  viewerId: string;
  backgroundRunIds?: readonly string[] | undefined;
}) {
  useInterfaceLanguage();
  const { tenantId, accountId } = viewer;
  const lookup = useMemo(
    () => catalogRequests(items, sessionId, viewerId, tenantId),
    [items, sessionId, viewerId, tenantId]
  );
  if (!lookup || backgroundRunIds?.includes(lookup.runId)) return null;
  const scope = JSON.stringify([tenantId, accountId, viewerId, sessionId, lookup.runId]);
  return (
    <>
      {lookup.setup.map((item) => (
        <SetupCard key={JSON.stringify([scope, item.kind, item.id, item.action])} item={item} />
      ))}
      {lookup.review && (
        <RequestCard
          key={'review-' + scope}
          state="review"
          title={interfaceCopy('审批资源授权申请')}
          summary={interfaceCopy('请在企业管理中核对申请人、资源和用途，再通过或拒绝。')}
        >
          <span className="sess-grant-meta">{interfaceCopy('待审批申请仅在企业管理中可见。')}</span>
          <div className="sess-grant-actions">
            <Button
              type="primary"
              href={reviewRequestsUrl(tenantId)}
              target="_blank"
              rel="noopener noreferrer"
            >
              {interfaceCopy('查看待审批申请')}
              <ArrowUpRight size={16} aria-hidden />
            </Button>
          </div>
        </RequestCard>
      )}
      {lookup.targets.length > 0 && (
        <RequestPreview
          key={scope}
          {...viewer}
          scope={scope}
          targets={lookup.targets}
          endpoint={`/api/v1/sessions/${encodeURIComponent(sessionId)}/enterprise-resource-requests`}
        />
      )}
    </>
  );
}

function RequestPreview({ scope, tenantId, accountId, name, targets, endpoint }: Queue) {
  const tracked = useRef<string[]>([]);
  const preview = useQuery({
    queryKey: ['enterprise-resource-requests', scope, targets],
    queryFn: async ({ signal }) => {
      const result = await apiCommand<ResourceRequestPreview>(
        endpoint + '/preview',
        { targets, ...(tracked.current.length ? { pendingIds: tracked.current } : {}) },
        { signal, inheritTenantScope: false }
      );
      if (
        result.tenantId !== tenantId ||
        result.applicantAccountId !== accountId ||
        !result.applicantToken
      )
        return null;
      if (!signal.aborted)
        tracked.current = [
          ...result.items.flatMap(({ request }) =>
            request?.status === 'pending' ? [request.id] : []
          ),
          ...(result.approved ?? []).map(({ id }) => id)
        ].slice(0, 50);
      return result;
    },
    retry: false,
    gcTime: 0,
    refetchInterval: ({ state }) =>
      !state.error && state.data?.items.some(({ request }) => request?.status === 'pending')
        ? 15000
        : false
  });
  const { data, error, isFetching, refetch } = preview;
  if (error instanceof ApiError && [401, 403, 404].includes(error.status)) return null;
  if (data && (data.items.length || data.approved?.length))
    return (
      <RequestForm
        data={data}
        name={name}
        targets={targets}
        endpoint={endpoint}
        refresh={() => refetch()}
        refreshing={isFetching}
        readError={!!error}
      />
    );
  if (!error) return null;
  return (
    <StatusNotice
      tone="error"
      role="alert"
      actions={
        <Button loading={isFetching} onClick={() => void refetch()}>
          {interfaceCopy('重试')}
        </Button>
      }
    >
      {interfaceCopy('无法核对企业授权状态，请重试或联系企业管理员。')}
    </StatusNotice>
  );
}

function RequestForm({
  data,
  name,
  targets,
  endpoint,
  refresh,
  refreshing,
  readError
}: {
  data: ResourceRequestPreview;
  name: string;
  targets: RequestTarget[];
  endpoint: string;
  refresh(): Promise<unknown>;
  refreshing: boolean;
  readError: boolean;
}) {
  const { tenantId, items, canManage, applicantToken, approved = [] } = data;
  const candidates = items.filter(({ request }) => request?.status !== 'pending');
  const pending = items.filter(({ request }) => request?.status === 'pending');
  const [selected, setSelected] = useState(() =>
    candidates.length === 1 && !candidates[0]!.request ? [resourceKey(candidates[0]!)] : []
  );
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const chosen = candidates.filter((item) => selected.includes(resourceKey(item)));
  const sharedPurpose =
    pending.length > 1 &&
    pending.every(({ request }) => request?.reason === pending[0]?.request?.reason)
      ? pending[0]?.request?.reason
      : undefined;
  const review = canManage && pending.length > 0;
  const requestId = pending.length === 1 ? pending[0]!.request?.id : undefined;
  const submit = async () => {
    if (!chosen.length || !reason.trim() || busy || refreshing || readError || failure) return;
    setBusy(true);
    try {
      await apiCommand(
        endpoint,
        {
          applicantToken,
          targets,
          reason: reason.trim(),
          resources: chosen.map(({ kind, resourceId, binding }) => ({ kind, resourceId, binding }))
        },
        { inheritTenantScope: false }
      );
      setReason('');
      setSelected([]);
      await refresh();
    } catch (error) {
      setFailure(
        error instanceof ApiError && error.status === 409
          ? interfaceCopy('资源或成员状态已变更，请刷新后重新选择。')
          : interfaceCopy('未能确认申请是否提交，请先刷新状态。')
      );
    } finally {
      setBusy(false);
    }
  };
  const rejected = candidates.some(({ request }) => request?.status === 'rejected');
  const title = candidates.length
    ? interfaceCopy('申请企业授权')
    : pending.length
      ? interfaceCopy('等待管理员审批')
      : interfaceCopy('授权申请已通过');
  const state = rejected
    ? 'rejected'
    : candidates.length
      ? 'request'
      : pending.length
        ? 'pending'
        : 'approved';
  return (
    <RequestCard
      state={state}
      title={title}
      summary={interfaceCopy('{{name}} · 仅本人可用 · 企业管理员审批', {
        name: name || interfaceCopy('当前账号')
      })}
    >
      <ul className="sess-grant-resources">
        {items.map((item) => {
          const { request, kind, name } = item;
          const key = resourceKey(item);
          const waiting = request?.status === 'pending';
          const reviewReason = request?.status === 'rejected' && request.reviewReason;
          const purpose = waiting && !sharedPurpose && request.reason;
          return (
            <li key={key}>
              {waiting ? (
                <span className="sess-grant-name">{name}</span>
              ) : (
                <Checkbox
                  checked={selected.includes(key)}
                  disabled={busy || !!failure || readError}
                  onChange={({ target }) =>
                    setSelected((prior) =>
                      target.checked ? [...prior, key] : prior.filter((id) => id !== key)
                    )
                  }
                >
                  {name}
                </Checkbox>
              )}
              <span className="sess-grant-type">{interfaceCopy(kinds[kind])}</span>
              <span className="sess-grant-state" data-state={request?.status}>
                {waiting ? (
                  <>
                    <Clock3 size={15} aria-hidden />
                    {interfaceCopy('审批中')}
                  </>
                ) : request?.status === 'rejected' ? (
                  <>
                    <CircleX size={15} aria-hidden />
                    {interfaceCopy('已拒绝')}
                  </>
                ) : (
                  interfaceCopy('待申请')
                )}
              </span>
              {(reviewReason || purpose) && (
                <span className="sess-grant-note">
                  <span>
                    {reviewReason ? interfaceCopy('拒绝原因') : interfaceCopy('申请用途')}
                  </span>
                  <span>{reviewReason || purpose}</span>
                </span>
              )}
            </li>
          );
        })}
        {approved.map(({ id, name, kind }) => (
          <li key={id}>
            <span className="sess-grant-name">{name}</span>
            <span className="sess-grant-type">{interfaceCopy(kinds[kind])}</span>
            <span className="sess-grant-state" data-state="approved">
              <CircleCheck size={15} aria-hidden />
              {interfaceCopy('已通过')}
            </span>
          </li>
        ))}
      </ul>
      {sharedPurpose && (
        <span className="sess-grant-note">
          <span>{interfaceCopy('申请用途')}</span>
          <span>{sharedPurpose}</span>
        </span>
      )}
      {!items.length && approved.length > 0 && !readError && (
        <span className="sess-grant-meta">
          {interfaceCopy('请让智能体重新检查权限后继续任务。')}
        </span>
      )}
      {candidates.length > 0 && (
        <label className="sess-grant-purpose">
          <span>{interfaceCopy('申请用途')}</span>
          <TextArea
            maxLength={500}
            value={reason}
            disabled={busy}
            autoSize={{ minRows: 2, maxRows: 4 }}
            placeholder={interfaceCopy('说明工作用途，企业管理员将看到这段文字。')}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
      )}
      {(readError || failure) && (
        <StatusNotice role="alert" tone="error">
          {readError ? interfaceCopy('无法核对企业授权状态，请重试或联系企业管理员。') : failure}
        </StatusNotice>
      )}
      <div className="sess-grant-actions">
        <Button
          icon={<RefreshCw size={15} aria-hidden />}
          type="text"
          loading={refreshing && !busy}
          disabled={busy}
          onClick={async () => {
            await refresh();
            setFailure('');
          }}
        >
          {interfaceCopy('刷新状态')}
        </Button>
        {review && (
          <Button
            type={candidates.length ? 'default' : 'primary'}
            target="_blank"
            rel="noopener noreferrer"
            href={reviewRequestsUrl(tenantId, requestId)}
          >
            {interfaceCopy('前往审批')}
            <ArrowUpRight size={16} aria-hidden />
          </Button>
        )}
        {candidates.length > 0 && (
          <Button
            type="primary"
            loading={busy}
            disabled={!chosen.length || !reason.trim() || refreshing || readError || !!failure}
            onClick={() => void submit()}
          >
            {chosen.length
              ? interfaceCopy('提交申请（{{count}} 项）', { count: chosen.length })
              : interfaceCopy('提交申请')}
          </Button>
        )}
      </div>
    </RequestCard>
  );
}
