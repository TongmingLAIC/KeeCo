import { useContext, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PendingResourceRequest } from '@keeco/contracts';
import { Link, useLocation } from 'react-router-dom';
import { ChevronRight, Plus, RefreshCw } from 'lucide-react';
import {
  Alert,
  App,
  Button,
  ContentState,
  IconButton,
  ListItemButton,
  Modal,
  Select,
  Segmented,
  Skeleton,
  Tag,
  TextArea,
  UnifiedSearchInput
} from '@keeco/components/basic';
import { ProPageContainer } from '@keeco/components/advanced';
import { ListToolbar, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import {
  apiGet,
  apiCommand,
  ApiError,
  useActiveTenantScope,
  type GrantView
} from '@keeco/shared/api';
import { useCan } from '@keeco/shared/auth';
import { formatFullDateTime } from '@keeco/shared/domain';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import {
  ManagementToolbarContext,
  ManagementScopeContext
} from '@keeco/shared/auth/ManagementScopeContext';
import {
  useCatalog,
  useCreateGrant,
  useDeleteGrant,
  useGrants,
  useTeams,
  useUsers
} from '@keeco/shared/hooks';
import { rebaseAdminHref, tenantRoute } from '@keeco/shared/menu/consoleRoutes';
import { integrationConfirmation, useIntegrationNavigation } from './EnterpriseIntegrationLayout';
import './TenantListToolbar.css';
import './EnterpriseAccessSettings.css';

const endpoint = '/api/v1/enterprise-resource-grants';
const types = {
  Model: '模型',
  Agent: '智能体',
  Skill: '技能',
  Plugin: '插件',
  Mcp: 'MCP',
  Workflow: '工作流'
};
const labels = { user: '指定成员', team: '指定团队', tenant: '全体有效成员' };
type Kind = keyof typeof types;
type Scope = GrantView['scope'];
type Target = { scope: Scope; subjectId: string };
type Grant = Target & { id: string };
type Resource = {
  kind: Kind;
  id: string;
  name: string;
  binding?: string;
  description?: string | undefined;
};
type OtherKind = Exclude<Kind, 'Model'>;
type Directory = {
  tenantId: string;
  resources: (Resource & { kind: OtherKind })[];
  grants: (Grant & { kind: OtherKind; resourceId: string })[];
};
type Row = Resource & { grants: Grant[]; disabled?: boolean };
type Subject = { value: string; label: string; active: boolean; href: string };
type Subjects = Record<'user' | 'team', Subject[]>;

function summary(grants: Grant[]) {
  if (!grants.length) return '未授权';
  const teams = grants.filter((item) => item.scope === 'team').length;
  const members = grants.filter((item) => item.scope === 'user').length;
  return [
    grants.some((item) => item.scope === 'tenant') && labels.tenant,
    teams && teams + ' 个团队',
    members && members + ' 名成员'
  ]
    .filter(Boolean)
    .join('、');
}

export default function EnterpriseAccessSettings() {
  const tenantId = useActiveTenantScope();
  const models = useCan('model.grant');
  const resources = useCan('capability.policy.manage');
  const { params, navigate } = useIntegrationNavigation();
  const reviewing = params.get('requests') === 'pending' || params.has('requestId');
  return (
    <ProPageContainer surface="admin">
      {!tenantId || (!models && !resources) ? (
        <ContentState title={tenantId ? '需要资源授权管理权限' : '请先选择企业'} />
      ) : reviewing && !resources ? (
        <ContentState
          title="需要资源授权管理权限"
          actions={
            <Button onClick={() => navigate({ requests: null, requestId: null }, true)}>
              返回资源授权
            </Button>
          }
        />
      ) : reviewing ? (
        <PendingRequests key={tenantId} tenantId={tenantId} />
      ) : (
        <AccessList key={tenantId} tenantId={tenantId} models={models} resources={resources} />
      )}
    </ProPageContainer>
  );
}

type PendingList = { items: PendingResourceRequest[] };
const pendingKey = (tenantId: string) => ['grants', 'enterprise-requests', tenantId];

function usePendingRequests(tenantId: string, enabled = true) {
  return useQuery({
    queryKey: pendingKey(tenantId),
    enabled,
    refetchOnMount: 'always',
    queryFn: ({ signal }) =>
      apiGet<PendingList>(endpoint + '/requests', {
        query: { tenantId },
        signal
      })
  });
}

function AccessList({
  tenantId,
  models,
  resources
}: {
  tenantId: string;
  models: boolean;
  resources: boolean;
}) {
  const { params, navigate } = useIntegrationNavigation();
  const { pathname } = useLocation();
  const organization = useContext(ManagementScopeContext)?.kind === 'organization';
  const canOpenUsers = useCan('user.create');
  const kind = params.get('kind');
  const query = params.get('q') || '';
  const modelQuery = useCatalog({ enabled: models });
  const modelGrants = useGrants({ enabled: models });
  const directory = useQuery({
    queryKey: ['grants', 'enterprise-resources', tenantId],
    enabled: resources,
    queryFn: async ({ signal }) => {
      const data = await apiGet<Directory>(endpoint, { query: { tenantId }, signal });
      if (data.tenantId !== tenantId) throw new Error('企业已切换，请刷新后重试。');
      return data;
    }
  });
  const users = useUsers();
  const teams = useTeams();
  const subjects: Subjects = {
    user: (users.data ?? [])
      .filter((u) => u.tenantId === tenantId)
      .map((u) => ({
        value: u.id,
        label: [u.displayName, u.email].filter(Boolean).join(' · '),
        active: u.status === 'active',
        href:
          organization && canOpenUsers
            ? rebaseAdminHref(
                tenantRoute(tenantId, 'users', { users_member: u.id, users_q: u.email }),
                pathname
              )
            : ''
      })),
    team: (teams.data ?? []).map((team) => ({
      value: team.id,
      label: team.name,
      active: team.status === 'active',
      href: organization
        ? rebaseAdminHref(tenantRoute(tenantId, 'teams', { team: team.id }), pathname)
        : ''
    }))
  };
  const modelRows = models
    ? (modelGrants.data ?? []).filter((g) => g.tenantId === tenantId && g.status === 'enabled')
    : [];
  const grantsByResource = new Map<string, Grant[]>();
  const collect = (kind: Kind, id: string, grant: Grant) => {
    const key = kind + ':' + id;
    const existing = grantsByResource.get(key);
    if (existing) existing.push(grant);
    else grantsByResource.set(key, [grant]);
  };
  for (const grant of modelRows) collect('Model', grant.modelCatalogId, grant);
  const rows: Row[] = models
    ? (modelQuery.data ?? [])
        .filter((model) => model.tenantId === tenantId)
        .map((model) => ({
          kind: 'Model',
          id: model.id,
          name: model.displayName || model.modelId,
          description: model.displayName !== model.modelId ? model.modelId : undefined,
          disabled: model.status !== 'enabled',
          grants: grantsByResource.get('Model:' + model.id) ?? []
        }))
    : [];
  if (resources && directory.data?.tenantId === tenantId) {
    const { resources, grants } = directory.data;
    for (const grant of grants) collect(grant.kind, grant.resourceId, grant);
    for (const resource of resources)
      rows.push({
        ...resource,
        grants: grantsByResource.get(resource.kind + ':' + resource.id) ?? []
      });
  }
  const legacyGrant = modelRows.find((grant) => grant.id === params.get('grant'));
  const selectedId = params.get('resource') ?? legacyGrant?.modelCatalogId;
  const selectedKind = params.get('resourceKind') ?? kind;
  const selected = rows.find((r) => r.kind === selectedKind && r.id === selectedId);
  const detail = !!selectedId || params.has('grant');
  const requests = usePendingRequests(tenantId, resources && !detail);
  const filter = detail ? selectedKind : kind;
  const queries = [
    ...(models && (!filter || filter === 'Model') ? [modelQuery, modelGrants] : []),
    ...(resources && filter !== 'Model' ? [directory] : []),
    users,
    teams
  ];
  const failed = queries.some((q) => q.isError);
  const pending = queries.some((q) => q.isPending);
  const reload = () => {
    if (resources && !detail) void requests.refetch();
    void Promise.all(queries.map((q) => q.refetch()));
  };
  const refresh = (
    <IconButton
      label="刷新"
      icon={<RefreshCw size={16} aria-hidden />}
      onClick={reload}
      loading={requests.isFetching || queries.some((q) => q.isFetching)}
    />
  );
  const state = failed ? (
    <ContentState
      tone="error"
      title="资源授权读取失败"
      description="请检查当前企业的管理权限，或重新读取。"
      actions={<Button onClick={reload}>重新读取</Button>}
    />
  ) : pending ? (
    <div role="status" aria-label="正在读取资源授权" className="org-list-loading">
      <Skeleton active title={false} paragraph={{ rows: 4 }} />
    </div>
  ) : null;
  const table = useRef<HTMLDivElement>(null);
  const previous = useRef<string | null>(null);
  useEffect(() => {
    if (detail || failed || pending || !previous.current) return;
    Array.from(table.current?.querySelectorAll<HTMLButtonElement>('button[data-resource]') ?? [])
      .find((button) => button.dataset.resource === previous.current)
      ?.focus();
    previous.current = null;
  }, [detail, failed, pending]);
  if (detail) {
    const back = () => navigate({ resource: null, resourceKind: null, grant: null }, true);
    return (
      state ??
      (selected ? (
        <GrantDetail
          key={JSON.stringify([selected.kind, selected.id, selected.binding])}
          resource={selected}
          subjects={subjects}
          tenantId={tenantId}
          back={back}
          refresh={selected.kind === 'Model' ? modelGrants.refetch : directory.refetch}
        />
      ) : (
        <ContentState
          title="资源已不可用或授权不存在"
          actions={<Button onClick={back}>返回资源授权</Button>}
        />
      ))
    );
  }
  const filtered = rows.filter(
    (row) =>
      (!kind || row.kind === kind) &&
      [row.name, row.description, row.id, types[row.kind]].some((text) =>
        text?.toLowerCase().includes(query.trim().toLowerCase())
      )
  );
  const clear = () => navigate({ q: null, kind: null }, true);
  return (
    <div className="org-page resource-access">
      <PageHeader
        title="资源授权"
        actions={refresh}
        primaryAction={
          resources && (
            <Button onClick={() => navigate({ requests: 'pending' })}>
              待审批申请
              {requests.data && !requests.isError && '（' + requests.data.items.length + '）'}
            </Button>
          )
        }
      />
      <PagePanel flush aria-label="资源列表">
        <ListToolbar
          className="tenant-list-toolbar"
          filters={false}
          actions={
            <UnifiedSearchInput
              className="tenant-list-search"
              presentation="console-toolbar"
              aria-label="搜索资源"
              placeholder="搜索资源名称"
              allowClear
              value={query}
              onChange={(value) => navigate({ q: value || null }, true)}
            />
          }
        >
          <Select
            className="resource-access-kind"
            aria-label="资源类型"
            value={kind || ''}
            onChange={(value) => navigate({ kind: value || null }, true)}
            options={[
              { value: '', label: '全部类型' },
              ...Object.entries(types)
                .filter(([key]) => (key === 'Model' ? models : resources))
                .map(([value, label]) => ({ value, label }))
            ]}
          />
        </ListToolbar>
        {state ??
          (filtered.length ? (
            <div ref={table} className="org-list resource-access-list">
              <div className="org-list-row org-list-head" aria-hidden>
                <span>资源名称</span>
                <span>类型</span>
                <span>授权对象</span>
                <span>操作</span>
              </div>
              {filtered.map((row) => {
                const key = row.kind + ':' + row.id;
                return (
                  <ListItemButton
                    variant="row"
                    key={key}
                    data-resource={key}
                    className="org-list-row"
                    onClick={() => {
                      previous.current = key;
                      navigate({ resourceKind: row.kind, resource: row.id });
                    }}
                  >
                    <span className="org-list-name">
                      <strong title={row.name}>{row.name}</strong>
                      {row.description && <small title={row.description}>{row.description}</small>}
                    </span>
                    <span>
                      {types[row.kind]}
                      {row.disabled && ' · 已停用'}
                    </span>
                    <span className="resource-access-count">{summary(row.grants)}</span>
                    <span className="resource-access-manage">
                      管理授权
                      <ChevronRight size={15} aria-hidden />
                    </span>
                  </ListItemButton>
                );
              })}
            </div>
          ) : (
            <ContentState
              title={query || kind ? '没有匹配的资源' : '暂无可授权的资源'}
              actions={(query || kind) && <Button onClick={clear}>清除筛选</Button>}
            />
          ))}
        <p className="org-list-footnote">按资源分配使用权限，资源内的工具继承授权。</p>
      </PagePanel>
    </div>
  );
}

function PendingRequests({ tenantId }: { tenantId: string }) {
  const { params, navigate } = useIntegrationNavigation();
  const requests = usePendingRequests(tenantId);
  const id = params.get('requestId');
  const items = requests.data?.items ?? [];
  const selected = items.find((item) => item.id === id);
  const back = () => navigate({ requests: id === null ? null : 'pending', requestId: null }, true);
  const reload = () => void requests.refetch();
  return (
    <div className="org-page resource-access">
      <PageHeader
        title={id === null ? '待审批申请' : '授权申请详情'}
        back={{ label: id === null ? '返回资源授权' : '返回待审批申请', onBack: back }}
        actions={
          <IconButton
            label="刷新"
            icon={<RefreshCw size={16} aria-hidden />}
            onClick={reload}
            loading={requests.isFetching}
          />
        }
      />
      <PagePanel flush={id === null}>
        {requests.isError ? (
          <ContentState
            tone="error"
            title="授权申请读取失败"
            description="请检查当前企业的管理权限，或重新读取。"
            actions={<Button onClick={reload}>重新读取</Button>}
          />
        ) : requests.isPending ? (
          <div role="status" aria-label="正在读取授权申请" className="org-list-loading">
            <Skeleton active title={false} paragraph={{ rows: 4 }} />
          </div>
        ) : selected ? (
          <RequestReview
            key={JSON.stringify([
              selected.id,
              selected.subjectId,
              selected.kind,
              selected.resourceId
            ])}
            tenantId={tenantId}
            request={selected}
            back={back}
          />
        ) : id !== null ? (
          <ContentState
            title="申请已处理或不存在"
            actions={<Button onClick={back}>查看待审批申请</Button>}
          />
        ) : items.length ? (
          <div className="org-list resource-access-list">
            <div className="org-list-row org-list-head" aria-hidden>
              <span>申请资源</span>
              <span>申请人</span>
              <span>申请时间</span>
              <span>操作</span>
            </div>
            {items.map((item) => (
              <ListItemButton
                key={item.id}
                variant="row"
                className="org-list-row"
                onClick={() => navigate({ requestId: item.id })}
              >
                <span className="org-list-name">
                  <strong title={item.name}>{item.name}</strong>
                  <small>{types[item.kind]}</small>
                </span>
                <span className="resource-request-applicant" title={item.applicant}>
                  {item.applicant}
                </span>
                <span className="resource-access-count">{formatFullDateTime(item.createdAt)}</span>
                <span className="resource-access-manage">
                  查看申请
                  <ChevronRight size={15} aria-hidden />
                </span>
              </ListItemButton>
            ))}
          </div>
        ) : (
          <ContentState title="暂无待审批申请" />
        )}
      </PagePanel>
    </div>
  );
}

function RequestReview({
  tenantId,
  request,
  back
}: {
  tenantId: string;
  request: PendingResourceRequest;
  back: () => void;
}) {
  const tenantName = useContext(ManagementToolbarContext)?.name;
  const isTeam = useContext(ManagementScopeContext)?.kind === 'team';
  const { message } = App.useApp();
  const client = useQueryClient();
  const [decision, setDecision] = useState<'approve' | 'reject'>();
  const [reason, setReason] = useState('');
  const reject = decision === 'reject';
  const valid = !reject || (!!reason.trim() && reason.length <= 500);
  const refresh = () => {
    void client.invalidateQueries({ queryKey: pendingKey(tenantId) });
    void client.invalidateQueries({
      queryKey: ['grants', 'enterprise-resources', tenantId],
      refetchType: 'all'
    });
  };
  const submit = useMutation({
    mutationFn: (action: 'approve' | 'reject') =>
      apiCommand(
        endpoint + '/requests/decide',
        {
          tenantId,
          id: request.id,
          decision: action,
          ...(action === 'reject' ? { reason: reason.trim() } : {})
        },
        { query: { tenantId } }
      ),
    onSuccess: () => {
      client.setQueryData<PendingList>(
        pendingKey(tenantId),
        (data) => data && { items: data.items.filter((item) => item.id !== request.id) }
      );
      refresh();
    }
  });
  const busy = submit.isPending;
  const guard = useManagementDraft(!!decision && (busy || !!reason), busy);
  const confirm = () => {
    if (!decision || !valid || busy) return;
    submit.mutate(decision, {
      onSuccess: () => {
        void message.success(reject ? '已拒绝申请' : '已通过申请，仅授权给申请人');
        if (guard) guard.navigate(back);
        else back();
      },
      onError: (cause) => {
        if (cause instanceof ApiError && (cause.isConflict || cause.isNotFound)) {
          setDecision(undefined);
          void message.warning('申请已变化，请核对最新信息后重试。');
          refresh();
        }
      }
    });
  };
  const open = (action: 'approve' | 'reject') => {
    submit.reset();
    setReason('');
    setDecision(action);
  };
  const target = [
    tenantName && { label: isTeam ? '团队空间' : '企业', value: tenantName },
    { label: types[request.kind], value: request.name },
    { label: '资源标识', value: request.resourceId, copy: true },
    { label: '申请人', value: request.applicant },
    { label: '成员标识', value: request.subjectId, copy: true }
  ];
  const scope = '本次仅向申请人授权，范围包括这项资源及其包含的工具。';
  return (
    <>
      <div className="enterprise-integration-editor">
        <FieldGrid
          items={[
            ...target,
            { label: '申请时间', value: formatFullDateTime(request.createdAt) },
            {
              label: '申请用途',
              value: <span className="resource-request-reason">{request.reason}</span>,
              wide: true
            }
          ]}
        />
        <p>{scope}</p>
      </div>
      <footer className="enterprise-detail-actions">
        <Button danger disabled={busy} onClick={() => open('reject')}>
          拒绝申请
        </Button>
        <Button type="primary" disabled={busy} onClick={() => open('approve')}>
          通过申请
        </Button>
      </footer>
      {decision && (
        <Modal
          open
          title={reject ? '拒绝这项申请？' : '通过这项申请？'}
          {...(reject ? integrationConfirmation : { centered: true })}
          okText={reject ? '确认拒绝' : '确认通过'}
          cancelText="取消"
          okButtonProps={{ danger: reject, disabled: !valid }}
          confirmLoading={busy}
          onCancel={() => {
            if (!busy) setDecision(undefined);
          }}
          onOk={confirm}
        >
          <div className="enterprise-integration-editor">
            <FieldGrid columns={1} items={target} />
            {reject ? (
              <label className="enterprise-integration-field">
                <span>拒绝原因（必填，最多 500 字）</span>
                <TextArea
                  required
                  aria-label="拒绝原因"
                  maxLength={500}
                  rows={4}
                  disabled={busy}
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                />
              </label>
            ) : (
              <p>{scope}</p>
            )}
            {submit.isError && (
              <Alert
                type="error"
                title={
                  submit.error instanceof ApiError && submit.error.status === 403
                    ? '当前无权审批申请，请检查管理权限。'
                    : submit.error.message || '操作失败，请重试。'
                }
              />
            )}
          </div>
        </Modal>
      )}
    </>
  );
}

function GrantDetail({
  resource,
  subjects,
  tenantId,
  back,
  refresh
}: {
  resource: Row;
  subjects: Subjects;
  tenantId: string;
  back: () => void;
  refresh: () => Promise<unknown>;
}) {
  const { message } = App.useApp();
  const tenantName = useContext(ManagementToolbarContext)?.name;
  const isTeam = useContext(ManagementScopeContext)?.kind === 'team';
  const create = useCreateGrant();
  const remove = useDeleteGrant();
  const [dialog, setDialog] = useState<'add' | Grant>();
  const [scope, setScope] = useState<Scope>('user');
  const [subjectId, setSubjectId] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const selected = scope === 'tenant' ? tenantId : subjectId;
  const model = resource.kind === 'Model';
  const choices = scope === 'tenant' ? [] : subjects[scope].filter((item) => item.active);
  const duplicate = resource.grants.some((g) => g.scope === scope && g.subjectId === selected);
  const valid =
    !resource.disabled &&
    !duplicate &&
    (scope === 'tenant' || choices.some((item) => item.value === selected));
  const name = (grant: Grant) =>
    grant.scope === 'tenant'
      ? labels.tenant
      : subjects[grant.scope].find((s) => s.value === grant.subjectId)?.label ||
        (grant.scope === 'user' ? '成员已不可用' : '团队已不可用');
  const revoke = dialog && dialog !== 'add' ? dialog : undefined;
  useManagementDraft(!!dialog && (busy || !!subjectId || scope !== 'user'), busy);
  const open = (target: 'add' | Grant) => {
    setScope('user');
    setSubjectId(undefined);
    setError('');
    setDialog(target);
  };
  const submit = async () => {
    if (!dialog || busy) return;
    setBusy(true);
    setError('');
    try {
      if (dialog === 'add') {
        if (!selected || !valid) return;
        const target = { scope, subjectId: selected };
        if (model) await create.mutateAsync({ modelCatalogId: resource.id, ...target });
        else
          await apiCommand(
            endpoint,
            {
              tenantId,
              kind: resource.kind,
              resourceId: resource.id,
              ...(resource.binding ? { binding: resource.binding } : {}),
              ...target
            },
            { query: { tenantId } }
          );
      } else {
        if (model) await remove.mutateAsync(dialog.id);
        else
          await apiCommand(
            endpoint + '/revoke',
            { tenantId, id: dialog.id },
            { query: { tenantId } }
          );
      }
      await refresh();
      setDialog(undefined);
      void message.success(dialog === 'add' ? '已添加授权' : '此项授权已撤销');
    } catch (cause) {
      if (cause instanceof ApiError && cause.isConflict) {
        setDialog(undefined);
        void message.warning('资源或授权已变化，请核对最新信息后重试。');
        await refresh();
      } else {
        setError(
          cause instanceof ApiError && cause.status === 403
            ? '当前无权管理这项资源，请检查管理权限。'
            : cause instanceof Error
              ? cause.message
              : '操作失败，请重试。'
        );
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="org-page resource-access">
      <PageHeader
        title={resource.name}
        description={resource.description}
        meta={<Tag>{types[resource.kind]}</Tag>}
        back={{ label: '返回资源授权', onBack: back }}
        primaryAction={
          <Button
            type="primary"
            icon={<Plus size={16} aria-hidden />}
            disabled={resource.disabled || busy}
            onClick={() => open('add')}
          >
            添加授权
          </Button>
        }
      />
      <PagePanel flush aria-label="授权对象">
        {resource.disabled && <Alert type="warning" title="模型已停用，启用后可添加授权。" />}
        {resource.grants.length ? (
          <div className="org-list resource-access-targets">
            <div className="org-list-row org-list-head" aria-hidden>
              <span>授权对象</span>
              <span>类型</span>
              <span>操作</span>
            </div>
            {resource.grants.map((grant) => {
              const subject =
                grant.scope !== 'tenant' &&
                subjects[grant.scope].find((s) => s.value === grant.subjectId);
              return (
                <div key={grant.id} className="org-list-row">
                  <span className="org-list-name">
                    {subject && subject.href ? (
                      <Link to={subject.href}>{subject.label}</Link>
                    ) : (
                      name(grant)
                    )}
                  </span>
                  <span>
                    {grant.scope === 'tenant'
                      ? isTeam
                        ? '全空间'
                        : '全企业'
                      : grant.scope === 'team'
                        ? '团队'
                        : '成员'}
                  </span>
                  <Button
                    type="text"
                    danger
                    disabled={busy}
                    aria-label={'撤销 ' + name(grant) + ' 的授权'}
                    onClick={() => open(grant)}
                  >
                    撤销
                  </Button>
                </div>
              );
            })}
          </div>
        ) : (
          <ContentState title="暂未授权" description="添加授权后，授权对象会显示在这里。" />
        )}
        <p className="org-list-footnote">
          {model
            ? '成员还需满足模型服务的访问策略才能使用该模型。'
            : '授权对象可使用这项资源及其包含的工具。'}
        </p>
      </PagePanel>
      {dialog && (
        <Modal
          open
          title={revoke ? '撤销这项授权？' : '添加授权'}
          {...(revoke ? integrationConfirmation : { centered: true })}
          okText={revoke ? '确认撤销' : '确认授权'}
          cancelText="取消"
          okButtonProps={{ danger: !!revoke, disabled: !revoke && !valid }}
          confirmLoading={busy}
          onCancel={() => {
            if (!busy) setDialog(undefined);
          }}
          onOk={() => void submit()}
        >
          <div className="enterprise-integration-editor">
            <FieldGrid
              columns={1}
              items={[
                ...(tenantName
                  ? [{ key: 'tenant', label: isTeam ? '团队空间' : '企业', value: tenantName }]
                  : []),
                { key: 'resource', label: types[resource.kind], value: resource.name },
                ...(revoke ? [{ key: 'subject', label: '授权对象', value: name(revoke) }] : [])
              ]}
            />
            {revoke ? (
              <p>仅撤销此项授权。成员通过其他团队或个人授权获得的权限仍然有效。</p>
            ) : (
              <>
                <div className="enterprise-integration-field">
                  <span>授权范围</span>
                  <Segmented<Scope>
                    block
                    aria-label="授权范围"
                    value={scope}
                    disabled={busy}
                    options={(Object.keys(labels) as Scope[]).map((value) => ({
                      label: labels[value],
                      value
                    }))}
                    onChange={(value: Scope) => {
                      setScope(value);
                      setSubjectId(undefined);
                      setError('');
                    }}
                  />
                </div>
                {scope !== 'tenant' && (
                  <label className="enterprise-integration-field">
                    <span>{scope === 'team' ? '团队' : '成员'}</span>
                    <Select
                      aria-label="授权对象"
                      showSearch
                      optionFilterProp="label"
                      value={subjectId}
                      disabled={busy}
                      placeholder={scope === 'team' ? '选择团队' : '选择成员'}
                      onChange={(value: string) => {
                        setSubjectId(value);
                        setError('');
                      }}
                      options={choices.map(({ value, label }) => ({ value, label }))}
                    />
                  </label>
                )}
                {duplicate && <Alert type="info" title="已存在相同授权，无需重复分配。" />}
                {model && scope === 'team' && <p>子团队未单独配置模型池时，继承此团队的模型池。</p>}
                {model && scope === 'tenant' && <p>已配置团队模型池的成员以团队模型池为准。</p>}
              </>
            )}
            {error && <Alert type="error" title={error} />}
          </div>
        </Modal>
      )}
    </div>
  );
}
