import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { ContentState } from '@keeco/components/basic/ContentState';
import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { LockKeyhole, RefreshCw, ShieldCheck } from 'lucide-react';
import { EnterpriseDetailHeader } from './EnterpriseDetailHeader';
import {
  Button,
  FormActions,
  Grid,
  Select,
  Skeleton,
  Switch,
  Table,
  Tag
} from '@keeco/components/basic';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { ProPageContainer } from '@keeco/components/advanced';
import {
  DetailSection,
  FieldGrid,
  type DetailField
} from '@keeco/components/advanced/DetailLayout';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import './CapabilityPolicyPage.css';
import { capabilityCopy, matchesCapability, type CapabilityItem } from './capabilityCopy';
import { apiGet, apiCommand, useActiveTenantScope } from '@keeco/shared/api';

interface Policy {
  capability: string;
  allowUse: boolean;
  allowDelegation: boolean;
  allowPersistent: boolean;
  requireConfirmation?: boolean;
  revision: number;
}
interface Catalog {
  tenantId: string;
  capabilities: CapabilityItem[];
  policies: Policy[];
}
type RuleKey = 'allowUse' | 'allowDelegation' | 'allowPersistent' | 'requireConfirmation';
type Screen = { kind: 'list' } | { kind: 'edit'; id: string } | { kind: 'saved'; id: string };
const endpoint = '/api/v1/capability-permission-policies';
const defaults = (id: string): Policy => ({
  capability: id,
  allowUse: true,
  allowDelegation: true,
  allowPersistent: true,
  requireConfirmation: false,
  revision: 0
});
function sameRules(left: Policy, right: Policy) {
  return (
    left.allowUse === right.allowUse &&
    left.allowDelegation === right.allowDelegation &&
    left.allowPersistent === right.allowPersistent &&
    Boolean(left.requireConfirmation) === Boolean(right.requireConfirmation)
  );
}
function resourceLabel(enterprise: string, domain: string) {
  const resource = domain === '知识' ? '知识库' : domain || '资源';
  return `${enterprise || '本企业'}提供的${resource}`;
}
function ruleColor(policy: Policy) {
  if (!policy.allowUse) return 'error';
  if (!policy.allowDelegation || policy.requireConfirmation || !policy.allowPersistent)
    return 'warning';
  return 'success';
}
function ruleLabel(policy: Policy) {
  if (!policy.allowUse) return '禁止使用';
  if (!policy.allowDelegation) return '不允许委托';
  if (policy.requireConfirmation) return '每次使用确认';
  if (!policy.allowPersistent) return '不允许保留企业资源授权';
  return '允许成员授权';
}
function effectFacts(policy: Policy): DetailField[] {
  const facts: DetailField[] = [{ label: '允许使用', value: policy.allowUse ? '允许' : '禁止' }];
  if (!policy.allowUse) return facts;
  facts.push(
    { label: '允许成员委托执行', value: policy.allowDelegation ? '允许' : '禁止' },
    { label: '允许保留企业资源授权', value: policy.allowPersistent ? '允许' : '禁止' },
    { label: '每次使用都需确认', value: policy.requireConfirmation ? '需要' : '不需要' }
  );
  return facts;
}
function normalize(policy: Policy): Policy {
  return { ...policy, requireConfirmation: Boolean(policy.requireConfirmation) };
}

export default function CapabilityPolicyPage() {
  const tenantId = useActiveTenantScope();
  return <EnterprisePolicy key={tenantId ?? ''} tenantId={tenantId} />;
}

function EnterprisePolicy({ tenantId }: { tenantId: string | null }) {
  const enterprise = useContext(ManagementToolbarContext)?.name ?? '';
  const { lg: wideTable } = Grid.useBreakpoint();
  const root = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useSearchParams();
  const [data, setData] = useState<Catalog>();
  const [screen, setScreen] = useState<Screen>({ kind: 'list' });
  const [draft, setDraft] = useState<Policy>();
  const [baseline, setBaseline] = useState<Policy>();
  const [latest, setLatest] = useState<Policy>();
  const [error, setError] = useState('');
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const filter = { term: search.get('q') ?? '', domain: search.get('domain') || 'all' };
  const setFilter = (next: { term: string; domain: string }) => {
    const copy = new URLSearchParams(search);
    if (next.term) copy.set('q', next.term);
    else copy.delete('q');
    if (next.domain !== 'all') copy.set('domain', next.domain);
    else copy.delete('domain');
    setSearch(copy, { replace: true });
  };
  const load = useCallback(async () => {
    const next = await apiGet<Catalog>(endpoint, { query: { tenantId } });
    if (next.tenantId !== tenantId) throw new Error('企业范围已变更');
    setData({ ...next, policies: next.policies.map(normalize) });
    setError('');
    return next;
  }, [tenantId]);
  const policyFor = useCallback(
    (id: string, source = data) =>
      normalize(source?.policies.find((policy) => policy.capability === id) ?? defaults(id)),
    [data]
  );
  const urlCapability = search.get('capability') ?? '';
  const setUrlCapability = (id: string) => {
    const copy = new URLSearchParams(search);
    if (id) copy.set('capability', id);
    else copy.delete('capability');
    setSearch(copy, { replace: !id });
  };
  const show = (id: string, change?: RuleKey) => {
    const policy = policyFor(id);
    setDraft(change ? { ...policy, [change]: !policy[change] } : policy);
    setBaseline(policy);
    setLatest(undefined);
    setConflict(false);
    setFailure('');
    setError('');
    setScreen({ kind: 'edit', id });
  };
  const open = (id: string, change?: RuleKey) => {
    setUrlCapability(id);
    show(id, change);
  };
  const shownId = screen.kind === 'list' ? '' : screen.id;
  useEffect(() => {
    if (busy) return;
    if (!urlCapability && shownId) {
      setDraft(undefined);
      setConflict(false);
      setFailure('');
      setScreen({ kind: 'list' });
    } else if (urlCapability && urlCapability !== shownId && data) show(urlCapability);
  }, [urlCapability, data]);
  const refresh = async (reread = false) => {
    setBusy(true);
    try {
      const next = await load();
      if (screen.kind === 'edit' && draft) {
        const current = normalize(
          next.policies.find((policy) => policy.capability === draft.capability) ??
            defaults(draft.capability)
        );
        if (reread) {
          setDraft({ ...draft, revision: current.revision });
          setBaseline(current);
          setLatest(current);
          setConflict(false);
          setFailure('');
        } else if (current.revision !== draft.revision) {
          setConflict(true);
          setLatest(current);
        } else if (baseline && sameRules(draft, baseline)) {
          setDraft(current);
          setBaseline(current);
        }
      }
    } catch (reason) {
      if (denied(reason)) {
        setData(undefined);
        setDraft(undefined);
        setScreen({ kind: 'list' });
      }
      setError(readFailure(reason));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void load().catch((reason: unknown) => setError(readFailure(reason)));
  }, [load]);
  useEffect(() => {
    if (screen.kind !== 'list')
      root.current?.querySelector<HTMLElement>('.enterprise-detail-header h1')?.focus();
  }, [screen]);
  const catalog = data?.tenantId === tenantId ? data : undefined;
  const selectedId = screen.kind === 'list' ? undefined : screen.id;
  const capability = catalog?.capabilities.find((item) => item.id === selectedId);
  const savedPolicy = selectedId ? policyFor(selectedId) : undefined;
  useManagementDraft(
    screen.kind === 'edit' && (busy || Boolean(draft && baseline && !sameRules(draft, baseline))),
    busy
  );
  const save = async () => {
    if (!catalog || !draft || !capability || busy || conflict) return;
    if (capability.registered === false && draft.allowUse) return;
    const changes = commitRules(draft, capability.registered !== false);
    setBusy(true);
    setFailure('');
    setError('');
    try {
      const result = await apiCommand<{ revision: number }>(endpoint, { ...changes, tenantId });
      const saved = { ...changes, revision: result.revision };
      setData({
        ...catalog,
        policies: [
          ...catalog.policies.filter((policy) => policy.capability !== saved.capability),
          saved
        ]
      });
      setDraft(undefined);
      setBaseline(saved);
      setLatest(undefined);
      setScreen({ kind: 'saved', id: saved.capability });
    } catch (reason) {
      const status =
        reason && typeof reason === 'object' && 'status' in reason ? reason.status : undefined;
      if (status === 401 || status === 403) {
        setData(undefined);
        setDraft(undefined);
        setScreen({ kind: 'list' });
        setError('无权修改企业策略。');
      } else if (status === 409) {
        setConflict(true);
        setLatest(undefined);
        setFailure('');
        await refresh();
      } else setFailure('策略未保存，请重试。当前修改仍保留。');
    } finally {
      setBusy(false);
    }
  };
  const refreshButton = (
    <Button
      size={screen.kind === 'list' ? 'middle' : 'small'}
      icon={<RefreshCw size={16} aria-hidden />}
      loading={busy}
      onClick={() => {
        if (catalog) void refresh(false);
        else {
          setError('');
          void load().catch((reason: unknown) => setError(readFailure(reason)));
        }
      }}
    >
      刷新
    </Button>
  );
  const description = '设置本企业能力的使用、委托和确认规则。';
  if (!catalog)
    return (
      <ProPageContainer surface="admin">
        <div className="capability-policy-page">
          <PageHeader title="能力策略" description={description} actions={refreshButton} />
          <PagePanel>
            {error ? (
              <ContentState
                tone="error"
                title={error}
                description="未读取到策略时不显示默认规则。"
                actions={
                  <Button
                    type="primary"
                    onClick={() => {
                      setError('');
                      void load().catch((reason: unknown) => setError(readFailure(reason)));
                    }}
                  >
                    重试
                  </Button>
                }
              />
            ) : (
              <div role="status" aria-label="正在读取企业授权策略">
                <Skeleton active title={false} paragraph={{ rows: 5 }} />
              </div>
            )}
          </PagePanel>
        </div>
      </ProPageContainer>
    );
  const title = capability ? capabilityCopy(capability).title || capability.title : '能力策略';
  const scope = capability ? resourceLabel(enterprise, capability.domain) : '';
  const registered = Boolean(capability && capability.registered !== false);
  const leave = () => {
    if (!busy) setUrlCapability('');
  };
  const editing = screen.kind === 'edit' && draft && capability;
  return (
    <ProPageContainer surface="admin">
      <div ref={root} className="capability-policy-page" aria-label="企业能力授权策略">
        {screen.kind === 'list' && (
          <PageHeader title="能力策略" description={description} actions={refreshButton} />
        )}
        {screen.kind === 'list' ? (
          <PolicyList
            catalog={catalog}
            wide={Boolean(wideTable)}
            filter={filter}
            error={error}
            policyFor={(id) => policyFor(id)}
            onFilter={setFilter}
            onOpen={open}
            onRetry={() => void refresh()}
          />
        ) : capability && savedPolicy && (screen.kind === 'saved' || draft) ? (
          <div
            className={
              conflict
                ? 'enterprise-detail-grid capability-policy-conflict'
                : 'enterprise-detail-grid'
            }
          >
            <PagePanel>
              <EnterpriseDetailHeader
                icon={ShieldCheck}
                title={title}
                meta={
                  <Tag color={registered ? 'success' : 'default'} variant="filled">
                    {registered ? '可用' : '尚未启用'}
                  </Tag>
                }
                description={capabilityCopy(capability).purpose}
              />
              {screen.kind === 'saved' ? (
                <>
                  <StatusNotice
                    as="div"
                    tone="success"
                    role="status"
                    className="capability-policy-notice"
                  >
                    企业策略已保存
                  </StatusNotice>
                  <PolicyReceipt
                    policy={savedPolicy}
                    onEdit={() => show(capability.id)}
                    onLeave={leave}
                  />
                </>
              ) : editing ? (
                <PolicyEditor
                  capability={capability}
                  title={title}
                  draft={draft}
                  latest={latest}
                  conflict={conflict}
                  failure={failure}
                  busy={busy}
                  onDraft={setDraft}
                  actions={
                    <footer className="enterprise-detail-actions">
                      <Button type="text" disabled={busy} onClick={leave}>
                        取消
                      </Button>
                      {conflict ? (
                        <Button type="primary" loading={busy} onClick={() => void refresh(true)}>
                          重新读取
                        </Button>
                      ) : (
                        <Button
                          type="primary"
                          disabled={capability.registered === false && Boolean(draft.allowUse)}
                          loading={busy}
                          onClick={() => void save()}
                        >
                          保存策略
                        </Button>
                      )}
                    </footer>
                  }
                />
              ) : null}
            </PagePanel>
            <PagePanel
              title="相关信息"
              extra={refreshButton}
              className="enterprise-detail-facts capability-policy-aside"
            >
              <FieldGrid columns={1} items={identityFields(capability, scope, savedPolicy)} />
            </PagePanel>
          </div>
        ) : (
          <PagePanel>
            <ContentState
              tone="error"
              title="这项能力已不在当前企业范围。"
              actions={<Button onClick={leave}>返回能力策略</Button>}
            />
          </PagePanel>
        )}
      </div>
    </ProPageContainer>
  );
}

function readFailure(reason: unknown) {
  return denied(reason) ? '无权读取企业授权策略。' : '无法读取企业授权策略。';
}

function PolicyList({
  catalog,
  wide,
  filter,
  error,
  policyFor,
  onFilter,
  onOpen,
  onRetry
}: {
  catalog: Catalog;
  wide: boolean;
  filter: { term: string; domain: string };
  error: string;
  policyFor: (id: string) => Policy;
  onFilter: (filter: { term: string; domain: string }) => void;
  onOpen: (id: string, change?: RuleKey) => void;
  onRetry: () => void;
}) {
  const domains = [...new Set(catalog.capabilities.map((item) => item.domain))].sort();
  const filtered = filter.term.trim() !== '' || filter.domain !== 'all';
  const rows = catalog.capabilities.filter(
    (item) =>
      (filter.domain === 'all' || item.domain === filter.domain) &&
      matchesCapability(item, filter.term)
  );
  const metadata = [
    { title: '允许使用', key: 'allowUse' },
    { title: '允许委托', key: 'allowDelegation' },
    { title: '保留授权', key: 'allowPersistent' },
    { title: '每次确认', key: 'requireConfirmation' }
  ] as const;
  function ruleValue(item: CapabilityItem, key: (typeof metadata)[number]['key']) {
    const policy = policyFor(item.id);
    if (
      (key !== 'allowUse' && !policy.allowUse) ||
      (key === 'allowPersistent' && !policy.allowDelegation)
    )
      return <span className="capability-policy-secondary">不适用</span>;
    const label = metadata.find((item) => item.key === key)?.title;
    return (
      <span className="capability-policy-switch">
        <Switch
          aria-label={`${capabilityCopy(item).title || item.title} · ${label}`}
          title="在编辑页核对并保存修改"
          checked={Boolean(policy[key])}
          disabled={item.registered === false || Boolean(error)}
          onClick={(_, event) => event.stopPropagation()}
          onChange={() => onOpen(item.id, key)}
        />
        <span aria-hidden>
          {key === 'requireConfirmation'
            ? policy[key]
              ? '需要'
              : '不需要'
            : policy[key]
              ? '允许'
              : '禁止'}
        </span>
      </span>
    );
  }
  return (
    <>
      {error && (
        <StatusNotice
          as="div"
          tone="error"
          role="alert"
          className="capability-policy-notice"
          actions={
            <Button type="link" onClick={onRetry}>
              重试
            </Button>
          }
        >
          {error.replace(/。$/, '')}，当前列表仍是上次读取的结果。
        </StatusNotice>
      )}
      <StatusNotice
        className="capability-policy-banner"
        icon={<ShieldCheck size={24} aria-hidden />}
      >
        <strong>企业资源使用规则</strong>
        <p>规则只适用于企业资源。开启能力后，成员仍需取得相应资源的访问权限，个人授权不受影响。</p>
      </StatusNotice>
      <PagePanel
        title="企业使用规则"
        flush
        extra={
          <div className="capability-policy-filters">
            <UnifiedSearchInput
              className="capability-policy-search"
              aria-label="搜索能力"
              placeholder="搜索名称、标识或来源"
              value={filter.term}
              onChange={(term) => onFilter({ ...filter, term })}
            />
            <Select
              className="capability-policy-domain"
              aria-label="领域"
              value={filter.domain}
              onChange={(domain: string) => onFilter({ ...filter, domain })}
              options={[
                { value: 'all', label: '全部领域' },
                ...domains.map((value) => ({ value, label: value }))
              ]}
            />
            {filtered && (
              <Button type="text" onClick={() => onFilter({ term: '', domain: 'all' })}>
                清除筛选
              </Button>
            )}
          </div>
        }
      >
        {rows.length === 0 ? (
          <ContentState
            icon={<LockKeyhole size={32} aria-hidden />}
            title={filtered ? '没有匹配的能力' : '当前企业没有可设置策略的能力'}
            description={filtered ? '调整搜索词或领域后再试。' : undefined}
            actions={
              filtered && (
                <Button onClick={() => onFilter({ term: '', domain: 'all' })}>清除筛选</Button>
              )
            }
          />
        ) : (
          <div className="capability-policy-table">
            <Table<CapabilityItem>
              rowKey="id"
              showHeader={wide}
              pagination={{ pageSize: 20, showSizeChanger: false, hideOnSinglePage: true }}
              dataSource={rows}
              onRow={(item) => ({
                onClick: () => onOpen(item.id),
                className: 'capability-policy-row'
              })}
              columns={[
                {
                  title: '能力',
                  render: (_, item) => {
                    const name = capabilityCopy(item).title || item.title;
                    const policy = policyFor(item.id);
                    return (
                      <div className="capability-policy-name">
                        <div className="capability-policy-flags">
                          <Button
                            icon={<ShieldCheck size={16} aria-hidden />}
                            type="text"
                            inline
                            onClick={(event) => {
                              event.stopPropagation();
                              onOpen(item.id);
                            }}
                          >
                            {name}
                          </Button>
                          {item.registered === false && <Tag variant="filled">尚未启用</Tag>}
                          <Tag color={ruleColor(policy)} variant="filled">
                            {ruleLabel(policy)}
                          </Tag>
                        </div>
                        <div className="capability-policy-secondary">
                          {item.domain} · {item.id} · {policy.revision ? '已设置' : '默认策略'}
                        </div>
                        {!wide && (
                          <dl className="capability-policy-record">
                            {metadata.map(({ title, key }) => (
                              <div key={title}>
                                <dt>{title}</dt>
                                <dd>{ruleValue(item, key)}</dd>
                              </div>
                            ))}
                          </dl>
                        )}
                      </div>
                    );
                  }
                },
                ...(wide
                  ? metadata.map(({ title, key }) => ({
                      title,
                      key,
                      render: (_: unknown, item: CapabilityItem) => ruleValue(item, key)
                    }))
                  : [])
              ]}
            />
            {rows.length <= 20 && (
              <div className="enterprise-record-count">当前显示 {rows.length} 条记录</div>
            )}
          </div>
        )}
      </PagePanel>
    </>
  );
}

function identityFields(capability: CapabilityItem, scope: string, policy: Policy) {
  return [
    { label: '能力标识', value: capability.id, copy: true },
    { label: '资源范围', value: scope },
    {
      label: '策略来源',
      value: policy.revision ? `已设置 · 第 ${policy.revision} 版` : '默认策略'
    }
  ];
}

function PolicyEditor({
  capability,
  title,
  draft,
  latest,
  conflict,
  failure,
  busy,
  onDraft,
  actions
}: {
  capability: CapabilityItem;
  title: string;
  draft: Policy;
  latest?: Policy;
  conflict: boolean;
  failure: string;
  busy: boolean;
  onDraft: (policy: Policy) => void;
  actions: ReactNode;
}) {
  const registered = capability.registered !== false;
  const blocked = registered && !draft.allowUse;
  const delegationBlocked = blocked || !draft.allowDelegation;
  if (conflict) {
    return (
      <>
        <Notice
          tone="error"
          title="策略未保存"
          body="策略已被他人修改。当前草稿保留，请重新读取后核对。"
        />
        <DetailSection title="当前编辑">
          <FieldGrid items={effectFacts(commitRules(draft, registered))} />
        </DetailSection>
        {latest && (
          <DetailSection title="最新规则">
            <FieldGrid items={effectFacts(latest)} />
          </DetailSection>
        )}
        {actions}
      </>
    );
  }
  return (
    <>
      {failure && <Notice tone="error" title="策略未保存" body={failure} />}
      {!registered && (
        <Notice
          title="能力尚未启用"
          body="当前不能调用。保存策略不会自动启用这项能力，也不会授予资源访问。"
        />
      )}
      <DetailSection
        title="使用规则"
        description={
          registered
            ? '成员及其委托执行均不能超出原有资源权限；策略不改变个人授权。'
            : `${title}尚未启用，只能预先设置确认规则。`
        }
      >
        <div className="capability-policy-rules">
          <RuleSelect
            id="policy-allow-use"
            label="允许使用这项企业能力"
            disabled={busy}
            value={draft.allowUse ? 'allow' : 'deny'}
            options={[
              { value: 'allow', label: '允许' },
              { value: 'deny', label: '禁止' }
            ]}
            onChange={(value) => onDraft({ ...draft, allowUse: value === 'allow' })}
          />
          {registered && (
            <RuleSelect
              id="policy-allow-delegation"
              label="允许成员委托执行"
              disabled={busy || blocked}
              value={blocked ? 'na' : draft.allowDelegation ? 'allow' : 'deny'}
              options={choiceOptions(blocked)}
              onChange={(value) => onDraft({ ...draft, allowDelegation: value === 'allow' })}
            />
          )}
          {registered && (
            <RuleSelect
              id="policy-allow-persistent"
              label="允许保留企业资源授权"
              disabled={busy || delegationBlocked}
              value={delegationBlocked ? 'na' : draft.allowPersistent ? 'allow' : 'deny'}
              options={choiceOptions(delegationBlocked)}
              onChange={(value) => onDraft({ ...draft, allowPersistent: value === 'allow' })}
            />
          )}
          <RuleSelect
            id="policy-confirmation"
            label="每次使用都需确认"
            disabled={busy || blocked}
            value={blocked ? 'na' : draft.requireConfirmation ? 'need' : 'skip'}
            options={
              blocked
                ? [{ value: 'na', label: '不适用' }]
                : [
                    { value: 'need', label: '需要' },
                    { value: 'skip', label: '不需要' }
                  ]
            }
            onChange={(value) => onDraft({ ...draft, requireConfirmation: value === 'need' })}
          />
        </div>
        {registered && !draft.allowUse && (
          <Notice
            title="保存后的影响"
            body={`后续使用本企业${title}能力时将被新策略限制。个人资源和个人授权保留。`}
          />
        )}
      </DetailSection>
      {latest && !sameRules(draft, latest) && (
        <DetailSection title="已读取的规则" description="其他管理员最近保存的规则，供核对草稿。">
          <FieldGrid items={effectFacts(latest)} />
        </DetailSection>
      )}
      {actions}
    </>
  );
}

function PolicyReceipt({
  policy,
  onEdit,
  onLeave
}: {
  policy: Policy;
  onEdit: () => void;
  onLeave: () => void;
}) {
  return (
    <>
      <div className="enterprise-detail-facts">
        <FieldGrid columns={1} items={effectFacts(policy)} />
      </div>
      <p className="capability-policy-secondary capability-policy-receipt-note">
        后续使用按新策略检查；此回执不表示已有运行已经停止。
      </p>
      <FormActions>
        <Button type="text" onClick={onEdit}>
          继续修改
        </Button>
        <Button onClick={onLeave}>返回能力策略</Button>
      </FormActions>
    </>
  );
}

function Notice({
  title,
  body,
  tone = 'warning'
}: {
  title: string;
  body: string;
  tone?: 'warning' | 'error';
}) {
  return (
    <StatusNotice
      as="div"
      tone={tone === 'error' ? 'error' : 'warning'}
      className="capability-policy-notice"
      role={tone === 'error' ? 'alert' : 'status'}
    >
      <strong>{title}</strong>
      <p>{body}</p>
    </StatusNotice>
  );
}

function RuleSelect({
  id,
  label,
  value,
  disabled,
  options,
  onChange
}: {
  id: string;
  label: string;
  value: string;
  disabled: boolean;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <div className="capability-policy-field">
      <span id={`${id}-label`}>{label}</span>
      <Select
        id={id}
        aria-labelledby={`${id}-label`}
        disabled={disabled}
        value={value}
        options={options}
        onChange={onChange}
      />
    </div>
  );
}

function choiceOptions(blocked: boolean) {
  return blocked
    ? [{ value: 'na', label: '不适用' }]
    : [
        { value: 'allow', label: '允许' },
        { value: 'deny', label: '禁止' }
      ];
}

function commitRules(draft: Policy, registered: boolean): Policy {
  if (!draft.allowUse)
    return {
      ...draft,
      allowDelegation: false,
      allowPersistent: false,
      requireConfirmation: registered ? false : Boolean(draft.requireConfirmation)
    };
  if (!draft.allowDelegation) return { ...draft, allowPersistent: false };
  return draft;
}

function denied(reason: unknown) {
  return Boolean(
    reason &&
    typeof reason === 'object' &&
    'status' in reason &&
    (reason.status === 403 || reason.status === 401)
  );
}
