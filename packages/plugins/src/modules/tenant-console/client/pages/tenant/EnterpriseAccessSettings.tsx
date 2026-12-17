import { EnterpriseResult } from './EnterpriseResult';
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
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { KeyRound, Plug } from 'lucide-react';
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
import { rebaseAdminHref, tenantRoute } from '@keeco/shared/menu/consoleRoutes';
import {
  integrationConfirmation,
  IntegrationPanel,
  IntegrationView,
  useIntegrationNavigation
} from './EnterpriseIntegrationLayout';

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
      className="enterprise-grant-refresh"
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
    <ContentState
      tone="error"
      title="权限信息读取失败"
      actions={<Button onClick={retryAll}>重新读取</Button>}
    />
  ) : pending ? (
    <div role="status" aria-label="正在读取成员与权限">
      <Skeleton active title={false} paragraph={{ rows: 4 }} />
    </div>
  ) : null;
  if (!canManage || queries.some((query) => query.error?.status === 403))
    return (
      <IntegrationView title="企业集成">
        <EnterpriseResult
          title="需要模型授权管理权限"
          description="请联系企业管理员申请权限，或查看登录与企业绑定。"
          actions={
            <>
              <Button onClick={() => navigate({ section: 'identity', grant: null, view: null })}>
                查看登录与企业绑定
              </Button>
              {canManage && refresh}
            </>
          }
        />
      </IntegrationView>
    );

  if (editing)
    return (
      <IntegrationView
        title="分配权限"
        description="只授予所选企业模型的使用权限，不包含管理权限。"
        aside={!loadState && <GrantScope tenantName={tenantName} scope={scope} />}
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
        {loadState ?? (
          <div className="enterprise-integration-editor enterprise-access-editor">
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
            {!duplicate && !error && (
              <StatusNotice as="p" tone="info">
                成员还需满足模型服务的访问策略才能使用该模型。
              </StatusNotice>
            )}
            {duplicate && (
              <StatusNotice as="p" tone="info" role="status">
                已存在相同授权，无需重复分配。
              </StatusNotice>
            )}
            {scope === 'team' && <p>团队沿用最近配置层的模型池；子团队未单独配置时继承此池。</p>}
            {scope === 'tenant' && (
              <p>授权适用于当前有效成员；已配置团队模型池的成员以团队模型池为准。</p>
            )}
          </div>
        )}
      </IntegrationView>
    );
  if (grantId) {
    const revoked = Boolean(
      selected && (selectedReceipt?.revoked || !grantActive(selected.status))
    );
    return (
      <IntegrationView
        title={
          selected ? `${subjectName(selected)} · ${modelName(selected.modelCatalogId)}` : '模型授权'
        }
        aside={
          !loadState && selected && <GrantScope tenantName={tenantName} scope={selected.scope} />
        }
        description={
          selected &&
          (selectedReceipt?.revoked
            ? remaining.length
              ? remaining.some((item) => item.scope === 'tenant')
                ? '此项授权已撤销，仍有全企业授权。'
                : `此项授权已撤销，${modelName(selected.modelCatalogId)}仍可能通过其他授权可用。`
              : '此项授权已撤销。'
            : selected.scope === 'user'
              ? '此项是成员直接授权；有效访问仍需综合其他授权及当前资源策略判断。'
              : '有效访问仍需综合其他授权及当前资源策略判断。')
        }
        back={{ onBack: list, label: '返回授权列表' }}
        meta={selected && <GrantStatusTag active={!revoked} />}
        actions={
          <>
            {revoked ? (
              <Button type="primary" disabled={busy || failed || pending} onClick={start}>
                重新分配
              </Button>
            ) : (
              refresh
            )}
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
        {loadState ??
          (selected ? (
            <>
              <FieldGrid
                columns={1}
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
                  ...(revoked ? [] : [{ key: 'entry', label: '适用入口', value: entryScope }]),
                  { key: 'id', label: '授权 ID', value: selected.id, copy: true }
                ]}
              />
              {selectedReceipt && !selectedReceipt.revoked && (
                <StatusNotice
                  as="div"
                  tone="success"
                  role="status"
                  className="enterprise-grant-saved"
                >
                  已保存，成员可按最新授权和资源策略使用该模型。
                </StatusNotice>
              )}
              <Modal
                title="撤销模型使用权限？"
                open={revoking}
                {...integrationConfirmation}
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
                  如仍有成员、团队或全企业授权，资源仍可能可用。设备连接、个人资料和已有记录保留。
                </p>
                <FieldGrid
                  columns={1}
                  items={[
                    { key: 'subject', label: scopes[selected.scope], value: subjectName(selected) },
                    { key: 'model', label: '模型', value: modelName(selected.modelCatalogId) }
                  ]}
                />
                {error && <Alert type="error" title={error} />}
              </Modal>
            </>
          ) : (
            <ContentState title="此授权已不可用" description="授权可能已被撤销或删除。" />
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
      className="enterprise-grant-assign"
      disabled={pending || failed}
      onClick={start}
    >
      分配权限
    </Button>
  );
  return (
    <IntegrationView title="企业集成" actions={refresh} primaryAction={assign}>
      <IntegrationPanel
        tab="access"
        filters={
          <>
            <UnifiedSearchInput
              className="org-list-search"
              aria-label="授权对象或模型"
              placeholder="搜索授权对象或模型"
              value={search}
              allowClear
              onChange={(value) => navigate({ q: value || null }, true)}
            />
            {search && filtered.length > 0 && (
              <Button type="text" onClick={() => navigate({ q: null }, true)}>
                清除筛选
              </Button>
            )}
          </>
        }
      >
        {loadState ||
          (filtered.length ? (
            <div ref={listTable} className="org-list enterprise-grants" aria-label="模型授权">
              <div className="org-list-row org-list-head" aria-hidden>
                <span>企业模型</span>
                <span>授权对象</span>
                <span>授权范围</span>
                <span className="enterprise-grant-entry">适用入口</span>
                <span>状态</span>
              </div>
              {filtered.map((grant) => (
                <div key={grant.id} className="org-list-row" onClick={() => open(grant.id)}>
                  <span className="enterprise-grant-model">
                    <Plug size={17} aria-hidden />
                    <strong>{modelName(grant.modelCatalogId)}</strong>
                  </span>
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
                  <span data-wide>
                    <span className="org-list-label">授权范围：</span>
                    {scopes[grant.scope]}
                  </span>
                  <span data-wide className="enterprise-grant-entry">
                    <span className="org-list-label">适用入口：</span>
                    {entryScope}
                  </span>
                  <span className="enterprise-grant-state">
                    <GrantStatusTag active={grantActive(grant.status)} />
                  </span>
                </div>
              ))}
            </div>
          ) : search ? (
            <EnterpriseResult
              empty
              title="没有匹配的授权"
              description="请检查授权对象或模型名称，也可以清除筛选查看全部授权。"
              actions={
                <Button type="primary" onClick={() => navigate({ q: null }, true)}>
                  清除筛选
                </Button>
              }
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
          ))}
        {!loadState && filtered.length > 0 && (
          <p className="org-list-footnote">当前显示 {filtered.length} 条记录</p>
        )}
      </IntegrationPanel>
    </IntegrationView>
  );
}

function GrantStatusTag({ active }: { active: boolean }) {
  return (
    <Tag
      className="tenant-list-badge"
      data-tone={active ? 'success' : 'error'}
      variant="filled"
      color={active ? 'success' : 'default'}
    >
      {active ? '有效' : '已撤销'}
    </Tag>
  );
}

function GrantScope({ tenantName, scope }: { tenantName: string; scope: GrantView['scope'] }) {
  return (
    <PagePanel title="适用范围" className="enterprise-detail-facts">
      <FieldGrid
        columns={1}
        items={[
          { key: 'tenant', label: '适用企业', value: tenantName },
          { key: 'entry', label: '适用入口', value: entryScope },
          { key: 'type', label: '授权范围', value: scopes[scope] }
        ]}
      />
    </PagePanel>
  );
}
