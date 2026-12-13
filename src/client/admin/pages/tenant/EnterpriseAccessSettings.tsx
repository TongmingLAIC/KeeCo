import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import { useContext, useEffect, useRef, useState } from 'react';
import {
  Alert,
  ContentState,
  ListItemButton,
  Button,
  UnifiedSearchInput,
  Modal,
  Select,
  Skeleton,
  Tag
} from '@keeco/components/basic';
import { PageActionsSlot, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { KeyRound, Plus } from 'lucide-react';
import {
  useCatalog,
  useCreateGrant,
  useDeleteGrant,
  useGrants,
  useTeams,
  useUsers
} from '@keeco/shared/hooks';
import { ApiError, type GrantView } from '@keeco/shared/api';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { Link, useLocation } from 'react-router-dom';
import { rebaseAdminHref, tenantRoute } from '../../routing';
import { IntegrationView, useIntegrationNavigation } from './EnterpriseIntegrationLayout';

const scopes = { user: '指定成员', team: '团队', tenant: '全企业' };
const entryScope = 'Web · 已连接设备';
const grantActive = (status: string) => status === 'active' || status === 'enabled';

export default function EnterpriseAccessSettings({
  tenantId,
  canManage
}: {
  tenantId: string;
  canManage: boolean;
}) {
  const tenantName = useContext(ManagementToolbarContext)?.name || tenantId;
  const options = { enabled: Boolean(tenantId) && canManage };
  const catalog = useCatalog(options);
  const grants = useGrants(options);
  const users = useUsers(options);
  const teams = useTeams(options);
  const create = useCreateGrant();
  const remove = useDeleteGrant();
  const { params, navigate } = useIntegrationNavigation();
  const { pathname } = useLocation();
  const [scope, setScope] = useState<GrantView['scope']>('user');
  const [subjectId, setSubjectId] = useState<string>();
  const [modelId, setModelId] = useState<string>();
  const [revoking, setRevoking] = useState(false);
  const [receipt, setReceipt] = useState<{ grant: GrantView; revoked: boolean }>();
  const search = params.get('q') || '';
  const [error, setError] = useState('');
  const queries = [catalog, grants, users, teams];
  const busy = create.isPending || remove.isPending;
  const pending = queries.some((query) => query.isPending);
  const failed = queries.some((query) => query.isError);
  const refresh = (
    <Button
      loading={queries.some((query) => query.isFetching)}
      disabled={busy}
      onClick={() => void Promise.all(queries.map((query) => query.refetch()))}
    >
      刷新
    </Button>
  );
  const rows = (grants.data ?? []).filter((item) => item.tenantId === tenantId);
  const models = (catalog.data ?? []).filter((item) => item.tenantId === tenantId);
  const members = (users.data ?? []).filter((item) => item.tenantId === tenantId);
  const modelName = (id: string) => {
    const model = models.find((item) => item.id === id);
    return model?.displayName || model?.modelId || '模型已不可用';
  };
  const subjectName = (grant: GrantView) => {
    if (grant.scope === 'tenant') return '全体有效成员';
    if (grant.scope === 'team')
      return teams.data?.find((item) => item.id === grant.subjectId)?.name || '团队已不可用';
    const member = members.find((item) => item.id === grant.subjectId);
    return member?.displayName || member?.email || '成员已不可用';
  };
  const subjectHref = (grant: GrantView) => {
    if (grant.scope === 'team' && teams.data?.some((item) => item.id === grant.subjectId))
      return rebaseAdminHref(tenantRoute(tenantId, 'teams', { team: grant.subjectId }), pathname);
    const member = grant.scope === 'user' && members.find((item) => item.id === grant.subjectId);
    return member
      ? rebaseAdminHref(
          tenantRoute(tenantId, 'users', { users_member: member.id, users_q: member.email }),
          pathname
        )
      : undefined;
  };
  const selectedSubject = scope === 'tenant' ? tenantId : subjectId;
  const duplicate = rows.some(
    (item) =>
      grantActive(item.status) &&
      item.scope === scope &&
      item.subjectId === selectedSubject &&
      item.modelCatalogId === modelId
  );
  const editing = params.get('view') === 'assign';
  const draftGuard = useManagementDraft(
    editing && Boolean(modelId || subjectId || scope !== 'user'),
    create.isPending
  );
  const grantId = params.get('grant');
  const lastOpened = useRef<string | undefined>(undefined);
  const listTable = useRef<HTMLDivElement>(null);
  const assignButton = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  useEffect(() => {
    if (grantId || editing) {
      lastOpened.current = grantId ?? 'assign';
    } else if (lastOpened.current && !pending && !failed) {
      const target = Array.from(
        listTable.current?.querySelectorAll('button[data-grant-id]') ?? []
      ).find((button) => button.getAttribute('data-grant-id') === lastOpened.current);
      if (target instanceof HTMLButtonElement) target.focus();
      else assignButton.current?.focus();
      lastOpened.current = undefined;
    }
  }, [grantId, editing, pending, failed]);
  const selectedReceipt = grantId && receipt?.grant.id === grantId ? receipt : undefined;
  const selected =
    rows.find((item) => item.id === grantId) ??
    (selectedReceipt && (selectedReceipt.revoked || grants.isFetching)
      ? selectedReceipt.grant
      : undefined);
  const remaining = selected
    ? rows.filter(
        (item) =>
          item.id !== selected.id &&
          grantActive(item.status) &&
          item.modelCatalogId === selected.modelCatalogId
      )
    : [];
  const list = () => {
    setError('');
    setReceipt(undefined);
    navigate({ grant: null, view: null }, true);
  };
  const start = () => {
    setScope('user');
    setSubjectId(undefined);
    setModelId(undefined);
    setError('');
    setReceipt(undefined);
    navigate({ view: 'assign', grant: null });
  };
  const submit = async () => {
    if (!selectedSubject || !modelId || duplicate || busy || failed || pending) return;
    setError('');
    try {
      const grant = await create.mutateAsync({
        modelCatalogId: modelId,
        scope,
        subjectId: selectedSubject
      });
      setReceipt({ grant, revoked: false });
      const showGrant = () => navigate({ grant: grant.id, view: null }, true);
      if (draftGuard) draftGuard.navigate(showGrant);
      else showGrant();
    } catch (cause) {
      setError(
        cause instanceof ApiError && cause.isConflict
          ? '相同授权已存在。可刷新查看最新授权。'
          : cause instanceof Error
            ? cause.message
            : '分配失败，请重试。'
      );
    }
  };
  const revoke = async () => {
    if (!selected || busy) return;
    setError('');
    try {
      await remove.mutateAsync(selected.id);
      setReceipt({ grant: selected, revoked: true });
      setRevoking(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '撤销失败，请重试。');
    }
  };
  const retryAll = () => void Promise.all(queries.map((query) => query.refetch()));
  const loadState = failed ? (
    <PagePanel>
      <ContentState
        tone="error"
        title="权限信息读取失败"
        actions={<Button onClick={retryAll}>重新读取</Button>}
      />
    </PagePanel>
  ) : pending ? (
    <PagePanel>
      <div role="status" aria-label="正在读取成员与权限">
        <Skeleton active title={false} paragraph={{ rows: 4 }} />
      </div>
    </PagePanel>
  ) : null;
  if (!canManage)
    return (
      <IntegrationView title="企业集成" tab="access">
        <PagePanel>
          <ContentState tone="warning" title="需要模型授权管理权限才能查看和分配企业资源。" />
        </PagePanel>
      </IntegrationView>
    );

  if (editing)
    return (
      <IntegrationView
        title="分配权限"
        back={{ onBack: list, label: '返回授权列表' }}
        actions={
          <>
            {refresh}
            <Button disabled={busy} onClick={list}>
              取消
            </Button>
          </>
        }
        primaryAction={
          <Button
            type="primary"
            loading={create.isPending}
            disabled={!modelId || !selectedSubject || duplicate || failed || pending}
            onClick={() => void submit()}
          >
            保存授权
          </Button>
        }
      >
        {loadState || (
          <PagePanel title="授权内容" description="只授予所选企业模型的使用权限，不包含管理权限。">
            <div className="enterprise-integration-editor">
              {error && (
                <StatusNotice as="p" tone="error" role="alert">
                  {error}
                </StatusNotice>
              )}
              <label className="enterprise-integration-field">
                <span>授权范围</span>
                <Select
                  aria-label="授权范围"
                  value={scope}
                  disabled={busy}
                  onChange={(value) => {
                    setScope(value);
                    setSubjectId(undefined);
                  }}
                  options={[
                    { value: 'user', label: '指定成员' },
                    { value: 'team', label: '指定团队' },
                    { value: 'tenant', label: '全体有效成员' }
                  ]}
                />
              </label>
              {scope !== 'tenant' && (
                <label className="enterprise-integration-field">
                  <span>{scope === 'user' ? '成员' : '团队'}</span>
                  <Select
                    aria-label="授权对象"
                    placeholder={scope === 'user' ? '选择成员' : '选择团队'}
                    showSearch
                    optionFilterProp="label"
                    value={subjectId}
                    disabled={busy}
                    onChange={setSubjectId}
                    options={
                      scope === 'user'
                        ? members
                            .filter((item) => item.status === 'active')
                            .map((item) => ({
                              value: item.id,
                              label: [item.displayName, item.email].filter(Boolean).join(' · ')
                            }))
                        : (teams.data ?? [])
                            .filter((item) => item.status === 'active')
                            .map((item) => ({ value: item.id, label: item.name }))
                    }
                  />
                </label>
              )}
              <label className="enterprise-integration-field">
                <span>企业模型</span>
                <Select
                  aria-label="企业模型"
                  placeholder="选择要授予的模型"
                  showSearch
                  optionFilterProp="label"
                  value={modelId}
                  disabled={busy}
                  onChange={setModelId}
                  options={models
                    .filter((item) => item.status === 'enabled')
                    .map((item) => ({ value: item.id, label: modelName(item.id) }))}
                />
              </label>
              {duplicate && (
                <StatusNotice as="p" tone="info" role="status">
                  已存在相同授权，无需重复分配。
                </StatusNotice>
              )}
              {scope === 'team' && <p>团队沿用最近配置层的模型池；子团队未单独配置时继承此池。</p>}
              {scope === 'tenant' && (
                <p>授权适用于当前有效成员；已配置团队模型池的成员以团队模型池为准。</p>
              )}
              <FieldGrid
                items={[
                  { key: 'tenant', label: '适用企业', value: tenantName },
                  { key: 'entry', label: '适用入口', value: entryScope }
                ]}
              />
            </div>
          </PagePanel>
        )}
      </IntegrationView>
    );
  if (grantId) {
    const revoked = Boolean(
      selected && (selectedReceipt?.revoked || !grantActive(selected.status))
    );
    return (
      <IntegrationView
        title="模型授权"
        back={{ onBack: list, label: '返回授权列表' }}
        meta={selected && <GrantStatusTag active={!revoked} />}
        actions={
          <>
            {selectedReceipt && (
              <StatusNotice
                as="span"
                tone={selectedReceipt.revoked ? 'warning' : 'success'}
                className="enterprise-integration-status"
                role="status"
              >
                {selectedReceipt.revoked ? '此项授权已撤销' : '已保存'}
              </StatusNotice>
            )}
            {refresh}
            {selected && grantActive(selected.status) && !selectedReceipt?.revoked && !failed && (
              <Button
                danger
                variant="outlined"
                onClick={() => {
                  setError('');
                  setRevoking(true);
                }}
              >
                撤销此项授权
              </Button>
            )}
          </>
        }
      >
        {loadState ||
          (selected ? (
            <PagePanel
              title={`${subjectName(selected)} · ${modelName(selected.modelCatalogId)}`}
              description={
                selectedReceipt?.revoked
                  ? remaining.length
                    ? `此项授权已撤销，${modelName(selected.modelCatalogId)}仍可能通过其他授权可用。`
                    : '此项授权已撤销。'
                  : selected.scope === 'user'
                    ? '此项是成员直接授权；有效访问仍需综合其他授权及当前资源策略判断。'
                    : '有效访问仍需综合其他授权及当前资源策略判断。'
              }
            >
              <FieldGrid
                items={[
                  {
                    key: 'subject',
                    label: '授权对象',
                    value: (
                      <>
                        {subjectHref(selected) ? (
                          <Link to={subjectHref(selected)!}>{subjectName(selected)}</Link>
                        ) : (
                          subjectName(selected)
                        )}{' '}
                        · {scopes[selected.scope]}
                      </>
                    )
                  },
                  { key: 'model', label: '企业模型', value: modelName(selected.modelCatalogId) },
                  { key: 'tenant', label: '适用企业', value: tenantName },
                  { key: 'status', label: '状态', value: <GrantStatusTag active={!revoked} /> },
                  { key: 'scope', label: '范围', value: entryScope },
                  { key: 'id', label: '授权 ID', value: selected.id, copy: true }
                ]}
              />
              {selectedReceipt?.revoked && remaining.some((item) => item.scope === 'tenant') && (
                <StatusNotice as="p" tone="info" role="status">
                  仍有全企业授权
                </StatusNotice>
              )}
              <Modal
                title="撤销这项模型权限？"
                open={revoking}
                overlaySize="compact"
                okText="确认撤销"
                cancelText="取消"
                okButtonProps={{ danger: true }}
                confirmLoading={remove.isPending}
                onCancel={() => {
                  if (!busy) setRevoking(false);
                }}
                onOk={() => void revoke()}
              >
                <p>
                  撤销「{subjectName(selected)}」对「{modelName(selected.modelCatalogId)}
                  」的这项授权，后续请求会重新校验。
                </p>
                <p>
                  如仍有成员、团队或全企业授权，资源仍可能可用。设备连接、个人资料和已有记录保留。
                </p>
                {error && <Alert type="error" title={error} />}
              </Modal>
            </PagePanel>
          ) : (
            <PagePanel>
              <ContentState
                title="此授权已不可用"
                description="授权可能已被撤销或删除。"
                actions={<Button onClick={list}>返回授权列表</Button>}
              />
            </PagePanel>
          ))}
      </IntegrationView>
    );
  }
  const filtered = rows.filter((item) =>
    (subjectName(item) + ' ' + modelName(item.modelCatalogId))
      .toLowerCase()
      .includes(search.toLowerCase())
  );
  const open = (id: string) => {
    setReceipt(undefined);
    navigate({ grant: id });
  };
  const assign = (
    <Button
      ref={assignButton}
      type="primary"
      icon={<Plus size={16} aria-hidden />}
      disabled={pending || failed}
      onClick={start}
    >
      分配权限
    </Button>
  );
  return (
    <IntegrationView title="企业集成" tab="access" actions={refresh} primaryAction={assign}>
      {loadState || (
        <PagePanel
          title="模型授权"
          description="使用企业模型时仍校验成员状态、团队模型池与额度；连接设备不增加权限。"
          flush
        >
          <div className="org-list-filters">
            <UnifiedSearchInput
              className="org-list-search"
              aria-label="授权对象或模型"
              placeholder="搜索成员、团队或模型"
              value={search}
              allowClear
              onChange={(value) => navigate({ q: value || null }, true)}
            />
            {search && (
              <Button type="text" onClick={() => navigate({ q: null }, true)}>
                清除筛选
              </Button>
            )}
            <PageActionsSlot />
          </div>
          {filtered.length ? (
            <div ref={listTable} className="org-list enterprise-grants" aria-label="模型授权">
              <div className="org-list-row org-list-head" aria-hidden>
                <span>授权对象</span>
                <span>状态</span>
                <span>企业模型</span>
                <span>授权类型</span>
                <span>范围</span>
              </div>
              {filtered.map((grant) => (
                <div key={grant.id} className="org-list-row" onClick={() => open(grant.id)}>
                  <ListItemButton
                    variant="cell"
                    className="org-list-name"
                    data-grant-id={grant.id}
                    onClick={(event) => {
                      event.stopPropagation();
                      open(grant.id);
                    }}
                  >
                    <strong>{subjectName(grant)}</strong>
                  </ListItemButton>
                  <span>
                    <GrantStatusTag active={grantActive(grant.status)} />
                  </span>
                  <span data-wide>
                    <span className="org-list-label">企业模型：</span>
                    {modelName(grant.modelCatalogId)}
                  </span>
                  <span data-wide>
                    <span className="org-list-label">授权类型：</span>
                    {scopes[grant.scope]}
                  </span>
                  <span data-wide>
                    <span className="org-list-label">范围：</span>
                    {entryScope}
                  </span>
                </div>
              ))}
            </div>
          ) : search ? (
            <ContentState
              title="没有匹配的授权"
              description="换个成员、团队或模型名称再试。"
              actions={<Button onClick={() => navigate({ q: null }, true)}>清除筛选</Button>}
            />
          ) : (
            <ContentState
              icon={<KeyRound size={32} aria-hidden />}
              title="还未分配模型权限"
              description="为成员、团队或全企业授予企业模型的使用权限后，成员即可在应用中使用这些模型。"
              actions={
                <Button type="primary" disabled={pending || failed} onClick={start}>
                  分配权限
                </Button>
              }
            />
          )}
        </PagePanel>
      )}
    </IntegrationView>
  );
}

function GrantStatusTag({ active }: { active: boolean }) {
  return (
    <Tag bordered={false} color={active ? 'success' : 'default'}>
      {active ? '有效' : '已撤销'}
    </Tag>
  );
}
