import { EnterpriseResult } from './EnterpriseResult';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { FileSearch, ListRestart, RefreshCw, ScrollText } from 'lucide-react';
import {
  Button,
  ContentState,
  Drawer,
  IconButton,
  ListItemButton,
  Skeleton,
  Disclosure
} from '@keeco/components/basic';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { FieldGrid, ProPageContainer } from '@keeco/components/advanced';
import { ListToolbar, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { ApiError, auditApi, type AuditEntry } from '@keeco/shared/api';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import { formatFullDateTime } from '@keeco/shared/domain';
import { useMembersGovernance } from '@keeco/shared/hooks';
import {
  auditRecordTitle,
  auditResourceTypeLabel
} from '@keeco/plugins/libraries/console/client/pages/shared/auditDisplay';
import { withRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import './EnterpriseAuditPage.css';

const PAGE_SIZE = 50;
const MAX_OFFSET = 100000;

type Failure = 'unauthorized' | 'forbidden' | 'invalid' | 'unavailable';

function failureOf(error: unknown): Failure | undefined {
  if (!error) return;
  if (error instanceof ApiError) {
    if (error.status === 401) return 'unauthorized';
    if (error.status === 403) return 'forbidden';
    if (error.status === 400) return 'invalid';
  }
  return 'unavailable';
}

const COVERAGE =
  '成员邀请、团队与成员归属、预算配额、企业角色、服务账号和 API Key 等身份与授权事件。';
const NOT_COVERED = '成员停用与删除、资源授权和登录设置的修改不在此记录。';

const actionTitles: Record<string, string> = {
  'account.management_session.issue': '进入管理控制台',
  'account.management_session.revoke': '退出管理控制台',
  'host.management_session.issue': '签发管理会话',
  'host.management_session.revoke': '撤销管理会话',
  'account.personal_space.create': '创建个人空间',
  'account.context.leave': '退出企业',
  'account.closure.leave': '注销账号并退出企业',
  'host.owner.initialize': '初始化本机所有者',
  'peer.session.request': '对端会话请求',
  'enterprise_code.issue': '生成成员邀请',
  'enterprise_code.revoke': '撤销成员邀请',
  'enterprise_code.redeem': '使用邀请加入企业',
  'team.create': '创建团队',
  'team.update': '修改团队',
  'team.delete': '删除团队',
  'team.member.add': '添加团队成员',
  'team.member.remove': '移出团队成员',
  'team.member.primary': '设置主团队',
  'team_space.create': '创建团队空间',
  'team_space.invite': '邀请团队成员',
  'team_space.invitation.revoke': '撤销团队邀请',
  'team_space.join': '加入团队空间',
  'team_space.member.role': '修改团队成员角色',
  'team_space.member.remove': '移出团队空间成员',
  'creator_review.submit': '提交创作审核',
  'creator_review.approve': '通过创作审核',
  'creator_review.return': '退回创作审核',
  'creator_review.publish': '发布创作审核',
  'creator_review.approve-code': '批准代码创作审核',
  'creator_review.withdraw': '撤回创作审核',
  'quota.tenant.update': '修改企业预算',
  'quota.policy.upsert': '修改配额策略',
  'quota.action': '处理配额超限',
  'quota.usage.reset': '重置配额用量',
  'monthly_quota.reconciliation.retry': '重试月度用量对账',
  'model.routing.update': '修改模型路由',
  'model.video.create': '创建视频任务',
  'model.video.transition': '更新视频任务进度',
  'model.video.cancel': '取消视频任务',
  'gateway.tenant_api_key.create': '创建 API Key',
  'gateway.tenant_api_key.revoke': '吊销 API Key',
  'gateway.tenant_api_key.rotate': '轮换 API Key',
  'gateway.tenant_api_key.copy': '复制 API Key',
  'gateway.personal_api_key.copy': '复制个人 API Key',
  'gateway.tenant_api_key.rotation_link_rejected': 'API Key 轮换关联被拒绝',
  'identity.roles.replace': '修改企业角色',
  'identity.tenant_role.define': '更新企业角色',
  'identity.tenant_role.assign': '分配企业角色',
  'identity.channel_binding.bind': '绑定外部渠道账号',
  'identity.channel_binding.fail': '外部渠道绑定失败',
  'identity.service_accounts.create': '创建服务账号',
  'identity.service_accounts.update': '修改服务账号'
};
const resourceTypes: Record<string, string> = {
  management_session: '管理会话',
  monthly_quota: '月度配额',
  enterprise_creator_review: '创作审核'
};

function actionTitle(action: string) {
  return actionTitles[action] ?? auditRecordTitle(action);
}

interface Directory {
  people: Map<string, { name: string; email: string }>;
  teams: Map<string, string>;
}

function useDirectory(): Directory {
  const members = useMembersGovernance({ retry: false, refetchOnWindowFocus: false });
  return useMemo(() => {
    const people = new Map<string, { name: string; email: string }>();
    for (const member of members.data?.members ?? []) {
      const person = { name: member.displayName || member.email, email: member.email };
      people.set(member.id, person);
      if (member.accountId) people.set(member.accountId, person);
    }
    return {
      people,
      teams: new Map((members.data?.teams ?? []).map((team) => [team.id, team.name]))
    };
  }, [members.data]);
}

function actorOf(entry: AuditEntry, directory: Directory) {
  const person = entry.actorId ? directory.people.get(entry.actorId) : undefined;
  const email = entry.actorEmail?.trim() || person?.email || '';
  return { name: person?.name || email || '未记录', email };
}

function resourceName(entry: AuditEntry, directory: Directory) {
  const id = entry.resourceId?.trim();
  if (!id) return '';
  if (entry.resourceType === 'team') return directory.teams.get(id) ?? '';
  if (entry.resourceType === 'user') return directory.people.get(id)?.name ?? '';
  return '';
}

function resourceLabel(type: string | undefined) {
  const exact = type?.trim();
  if (!exact) return '未记录';
  if (resourceTypes[exact]) return resourceTypes[exact];
  const label = auditResourceTypeLabel(exact);
  if (!label || label === '关联对象' || label === exact) return exact;
  return label;
}

function shortId(value: string | undefined) {
  const exact = value?.trim() ?? '';
  if (!exact) return { exact: '', short: '未记录' };
  return {
    exact,
    short: exact.length > 12 ? `${exact.slice(0, 4)}…${exact.slice(-4)}` : exact
  };
}

function listTime(value: string) {
  const full = formatFullDateTime(value);
  const matched = /^(\d{4})-(\d{2}-\d{2} \d{2}:\d{2}:\d{2})$/.exec(full);
  return { full, short: matched ? matched[2]! : full };
}

function eventText(entry: AuditEntry) {
  if (entry.action === 'enterprise_code.issue') {
    const expires = formatFullDateTime(entry.expiresAt);
    return expires === '—' ? '生成成员邀请。' : `生成成员邀请；有效至 ${expires.slice(0, 16)}。`;
  }
  if (entry.action === 'enterprise_code.revoke') return '撤销成员邀请。';
  if (entry.action === 'enterprise_code.redeem') return '使用成员邀请加入企业。';
  return '审计记录只保存动作和对象，不展示修改前后的内容。';
}

function ActionFilter({ value, onApply }: { value: string; onApply: (action: string) => void }) {
  const suggestionsId = useId();
  const [draft, setDraft] = useState(value);
  const [synced, setSynced] = useState(value);
  if (synced !== value) {
    setSynced(value);
    if (draft.trim() !== value) setDraft(value);
  }
  useEffect(() => {
    if (draft.trim() === value) return;
    const timer = window.setTimeout(() => onApply(draft), 400);
    return () => window.clearTimeout(timer);
  }, [draft, value, onApply]);
  return (
    <>
      <UnifiedSearchInput
        className="enterprise-audit-search"
        aria-label="动作代码（完整匹配）"
        placeholder="按动作代码筛选"
        maxLength={160}
        list={suggestionsId}
        value={draft}
        onChange={setDraft}
        onSearch={onApply}
        showSearchButton={false}
      />
      <datalist id={suggestionsId}>
        {Object.entries(actionTitles).map(([code, title]) => (
          <option key={code} value={code} label={title} />
        ))}
      </datalist>
    </>
  );
}

export default function EnterpriseAuditPage() {
  const [search, setSearch] = useSearchParams();
  const { pathname } = useLocation();
  const challenge = useAuthChallenge();
  const askedLogin = useRef(false);
  const pendingFocus = useRef('');
  const recordId = search.get('auditRecord')?.trim() || undefined;
  const appliedAction = search.get('auditAction')?.trim() ?? '';
  const offsetText = search.get('auditOffset');
  const parsedOffset = Number(offsetText ?? 0);
  const offsetInvalid =
    offsetText !== null &&
    (!Number.isInteger(parsedOffset) || parsedOffset < 0 || parsedOffset > MAX_OFFSET);
  const offset = offsetInvalid ? 0 : parsedOffset;
  const listParams = {
    limit: PAGE_SIZE,
    offset,
    ...(appliedAction ? { action: appliedAction } : {})
  };
  const list = useQuery({
    queryKey: ['audit', 'tenant', search.get('tid'), 'list', listParams],
    enabled: !offsetInvalid,
    queryFn: () => auditApi.tenant(listParams)
  });
  const detail = useQuery({
    queryKey: ['audit', 'tenant', search.get('tid'), 'record', recordId],
    enabled: Boolean(recordId),
    queryFn: () => auditApi.tenant({ id: recordId, limit: 1 })
  });
  const failure = offsetInvalid ? 'invalid' : failureOf(list.error);
  const detailFailure = failureOf(detail.error);
  const rows = list.isSuccess ? (list.data?.data ?? []) : [];
  const entry = detail.isSuccess ? detail.data?.data.find((row) => row.id === recordId) : undefined;
  const busy = list.isFetching;
  const refetch = list.refetch;
  const directory = useDirectory();

  useEffect(() => {
    if (challenge.loginOpen) askedLogin.current = true;
    if (!challenge.loginOpen && askedLogin.current && failure === 'unauthorized') {
      askedLogin.current = false;
      void refetch();
    }
  }, [challenge.loginOpen, failure, refetch]);

  useEffect(() => {
    const id = pendingFocus.current;
    if (!id || recordId || !list.isSuccess || list.isFetching) return;
    pendingFocus.current = '';
    [...document.querySelectorAll<HTMLElement>('[data-audit-row]')]
      .find((element) => element.dataset.auditRow === id)
      ?.focus();
  }, [list.isFetching, list.isSuccess, recordId, rows]);

  const apply = useCallback(
    (action: string) => {
      const copy = new URLSearchParams(search);
      const value = action.trim();
      if (value) copy.set('auditAction', value);
      else copy.delete('auditAction');
      copy.delete('auditOffset');
      copy.delete('auditRecord');
      setSearch(copy, { replace: true });
    },
    [search, setSearch]
  );
  const changePage = (next: number) => {
    const copy = new URLSearchParams(search);
    if (next) copy.set('auditOffset', String(next));
    else copy.delete('auditOffset');
    copy.delete('auditRecord');
    setSearch(copy);
  };
  const openRecord = (id: string) => {
    const copy = new URLSearchParams(search);
    copy.set('auditRecord', id);
    setSearch(copy);
  };
  const closeRecord = () => {
    pendingFocus.current = recordId ?? '';
    const copy = new URLSearchParams(search);
    copy.delete('auditRecord');
    setSearch(copy);
  };
  const shownPage = Math.floor(offset / PAGE_SIZE) + 1;
  const nextOffset = offset + PAGE_SIZE;
  const nextExceeds = nextOffset > MAX_OFFSET;
  const hasMore = Boolean(list.data?.hasMore);
  const showFilter = failure !== 'forbidden' && failure !== 'unauthorized';
  const filtered = Boolean(appliedAction);
  const clearFilters = () => {
    const copy = new URLSearchParams(search);
    copy.delete('auditAction');
    copy.delete('auditOffset');
    copy.delete('auditRecord');
    setSearch(copy);
  };
  const tid = search.get('tid')?.trim();
  const home = withRouteQuery(pathname.replace(/\/audit\/?$/, '') || '/', tid ? { tid } : {});

  if (failure === 'forbidden')
    return (
      <ProPageContainer surface="admin">
        {' '}
        <EnterpriseResult
          title="无法查看审计记录"
          description="当前账号没有该企业的审计查看权限。请联系企业管理员核对角色。"
          actions={
            <Link className="enterprise-audit-link" to={home}>
              返回首页
            </Link>
          }
        />
      </ProPageContainer>
    );
  return (
    <ProPageContainer surface="admin">
      <div className="enterprise-audit" aria-busy={busy || undefined}>
        <PageHeader
          title="审计日志"
          description="本企业身份与授权事件的只读记录，不能修改或删除。"
          actions={
            <IconButton
              label="刷新"
              icon={<RefreshCw size={16} aria-hidden />}
              loading={busy}
              disabled={offsetInvalid}
              onClick={() => void refetch()}
            />
          }
        />
        <PagePanel
          title="操作记录"
          flush
          aria-busy={busy}
          extra={
            showFilter && (
              <ListToolbar className="enterprise-audit-filters" filters={false}>
                <ActionFilter value={appliedAction} onApply={apply} />
                {filtered && (
                  <IconButton
                    label="清除筛选"
                    icon={<ListRestart size={16} />}
                    onClick={clearFilters}
                  />
                )}
              </ListToolbar>
            )
          }
        >
          <Disclosure className="enterprise-audit-coverage">
            <Disclosure.Summary>记录范围</Disclosure.Summary>
            <p>
              包括{COVERAGE}
              {NOT_COVERED}
            </p>
          </Disclosure>
          {failure === 'unauthorized' ? (
            <ContentState
              tone="warning"
              title="登录已过期"
              description="请重新登录。重新验证权限后恢复原查询。"
              actions={
                <Button
                  type="primary"
                  onClick={() => {
                    askedLogin.current = true;
                    challenge.requestLogin('manual');
                  }}
                >
                  重新登录
                </Button>
              }
            />
          ) : failure === 'invalid' ? (
            <ContentState
              tone="error"
              title="查询条件无效"
              description="请检查动作代码和页码后再查询。"
              actions={<Button onClick={clearFilters}>清除筛选</Button>}
            />
          ) : failure === 'unavailable' ? (
            <ContentState
              tone="error"
              title="审计记录加载失败"
              description="未能读取当前页；这不表示没有审计记录。"
              actions={
                <Button loading={busy} onClick={() => void refetch()}>
                  重试
                </Button>
              }
            />
          ) : !list.isSuccess ? (
            <div role="status" aria-label="正在读取审计记录" className="enterprise-audit-loading">
              <Skeleton active title={false} paragraph={{ rows: 5 }} />
            </div>
          ) : rows.length === 0 ? (
            <ContentState
              icon={<FileSearch size={32} aria-hidden />}
              title="暂无匹配记录"
              description={
                appliedAction
                  ? '当前企业、当前动作下没有返回记录。'
                  : `当前企业没有返回记录。这里记录${COVERAGE}`
              }
              actions={
                appliedAction ? <Button onClick={() => apply('')}>清除动作筛选</Button> : undefined
              }
            />
          ) : (
            <>
              <div className="enterprise-audit-table-wrap">
                <table className="enterprise-audit-table" aria-label="操作记录">
                  <thead>
                    <tr>
                      <th scope="col">动作</th>
                      <th scope="col">操作人</th>
                      <th scope="col">对象</th>
                      <th scope="col">时间</th>
                      <th scope="col">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => {
                      const stamp = listTime(row.createdAt);
                      const title = actionTitle(row.action);
                      const resource = shortId(row.resourceId);
                      const named = resourceName(row, directory);
                      const actor = actorOf(row, directory);
                      return (
                        <tr
                          key={row.id}
                          data-selected={row.id === recordId || undefined}
                          onClick={() => openRecord(row.id)}
                        >
                          <td>
                            <ListItemButton
                              variant="cell"
                              data-audit-row={row.id}
                              onClick={(event) => {
                                event.stopPropagation();
                                openRecord(row.id);
                              }}
                            >
                              <ScrollText size={17} aria-hidden /> {title}
                            </ListItemButton>
                            {title !== row.action && (
                              <span className="enterprise-audit-code">{row.action}</span>
                            )}
                          </td>
                          <td className="enterprise-audit-actor" title={actor.email || undefined}>
                            <span className="enterprise-audit-field" aria-hidden>
                              操作人：
                            </span>
                            {actor.name}
                          </td>
                          <td className="enterprise-audit-resource" title={resource.exact}>
                            <span className="enterprise-audit-field" aria-hidden>
                              对象：
                            </span>
                            {named || resourceLabel(row.resourceType)}
                            <span className="enterprise-audit-code">
                              {named ? resourceLabel(row.resourceType) : resource.short}
                            </span>
                          </td>
                          <td className="enterprise-audit-time">
                            <time dateTime={row.createdAt} title={stamp.full}>
                              {stamp.short}
                            </time>
                          </td>
                          <td className="enterprise-audit-view">
                            <Button
                              inline
                              type="link"
                              aria-haspopup="dialog"
                              onClick={(event) => {
                                event.stopPropagation();
                                openRecord(row.id);
                              }}
                            >
                              查看详情
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {offset === 0 && !hasMore && (
                <div className="enterprise-record-count">当前显示 {rows.length} 条记录</div>
              )}
              {(offset > 0 || hasMore) && (
                <div className="enterprise-audit-paging">
                  <span>
                    当前第 {shownPage} 页 · 每页最多 {PAGE_SIZE} 条
                    {hasMore && nextExceeds ? ' · 已到查询范围上限，请缩小查询条件。' : ''}
                  </span>
                  <div className="enterprise-audit-actions">
                    <Button
                      size="small"
                      disabled={offset === 0 || busy}
                      onClick={() => changePage(Math.max(0, offset - PAGE_SIZE))}
                    >
                      上一页
                    </Button>
                    <Button
                      size="small"
                      disabled={!hasMore || nextExceeds || busy}
                      onClick={() => changePage(nextOffset)}
                    >
                      下一页
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </PagePanel>
      </div>
      <Drawer
        overlaySize="standard"
        title={
          <div className="enterprise-audit-heading">
            <span className="enterprise-detail-icon">
              <ScrollText size={21} aria-hidden />
            </span>
            <div role="heading" aria-level={2}>
              审计记录详情{entry && <small>{actionTitle(entry.action)}</small>}
            </div>
          </div>
        }
        footer={
          <div className="enterprise-audit-actions">
            <Button onClick={closeRecord}>取消</Button>
            <Button type="primary" onClick={closeRecord}>
              完成
            </Button>
          </div>
        }
        open={Boolean(recordId)}
        destroyOnHidden
        onClose={closeRecord}
      >
        {detailFailure ? (
          <ContentState
            tone="error"
            title={detailFailure === 'forbidden' ? '无法查看审计记录' : '审计记录加载失败'}
            actions={
              detailFailure === 'unavailable' ? (
                <Button loading={detail.isFetching} onClick={() => void detail.refetch()}>
                  重试
                </Button>
              ) : undefined
            }
          />
        ) : detail.isSuccess ? (
          entry ? (
            <AuditRecord entry={entry} directory={directory} />
          ) : (
            <ContentState title="没有这条记录" description="当前企业下没有这条审计记录。" />
          )
        ) : (
          <div role="status" aria-label="正在读取审计记录">
            <Skeleton active title={false} paragraph={{ rows: 6 }} />
          </div>
        )}
      </Drawer>
    </ProPageContainer>
  );
}

function AuditRecord({ entry, directory }: { entry: AuditEntry; directory: Directory }) {
  const actor = actorOf(entry, directory);
  const named = resourceName(entry, directory);
  return (
    <>
      <p className="enterprise-audit-event">
        {entry.tenantName} · {resourceLabel(entry.resourceType)}
      </p>
      <div className="enterprise-detail-facts">
        <FieldGrid
          columns={1}
          items={[
            { label: '操作人', value: actor.name },
            { label: '邮箱', value: actor.email },
            { label: '对象', value: named || resourceLabel(entry.resourceType) },
            { label: '变更内容', value: eventText(entry) },
            { label: '发生时间', value: formatFullDateTime(entry.createdAt) },
            { label: '管理企业', value: entry.tenantName?.trim() },
            { label: '动作代码', value: entry.action, copy: true },
            { label: '账号 ID', value: entry.actorId?.trim(), copy: true },
            { label: '对象 ID', value: entry.resourceId?.trim(), copy: true },
            { label: '记录 ID', value: entry.id, copy: true }
          ]}
        />
        {entry.action.startsWith('enterprise_code.') && (
          <p className="enterprise-audit-note">邀请密钥原文不在审计详情中展示。</p>
        )}
      </div>
    </>
  );
}
