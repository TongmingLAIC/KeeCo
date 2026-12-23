import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import { FeishuChannelPermissions } from '@keeco/shared/pluginUI/integrationPermissions';
import { EnterpriseResult } from './EnterpriseResult';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useContext, useEffect, useState } from 'react';
import { Link, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import { CircleCheck, X, ChevronRight, Copy, Globe } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  App,
  ContentState,
  ListItemButton,
  Button,
  IconButton,
  Input,
  Modal,
  QueryState,
  Tag,
  TextArea,
  copyTextToClipboard
} from '@keeco/components/basic';
import { ProPageContainer } from '@keeco/components/advanced';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import type { EnterpriseAuthSettings } from '@keeco/shared/api';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { useCan } from '@keeco/shared/auth';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import {
  useEnterpriseAuthSettings,
  useReplaceTenantEmailDomains,
  useTenantEmailDomains,
  useUpdateEnterpriseAuthSettings
} from '@keeco/shared/hooks';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import {
  integrationConfirmation,
  IntegrationView,
  useIntegrationNavigation
} from './EnterpriseIntegrationLayout';

const providers = ['feishu', 'dingtalk', 'wecom'] as const;
type Provider = (typeof providers)[number];
const providerNames = { feishu: '飞书', dingtalk: '钉钉', wecom: '企业微信' };
/** Enterprise login and directory reads are composed only for Feishu; the others answer 503. */
const unavailableReason: Partial<Record<Provider, string>> = {
  dingtalk: '钉钉企业登录与通讯录同步尚未接入，暂不能新建绑定。',
  wecom: '企业微信企业登录尚未接入，暂不能新建绑定。'
};
const isBound = (setting?: EnterpriseAuthSettings) =>
  Boolean(setting?.enabled && setting.corpId?.trim());
function canSync(provider: Provider, setting?: EnterpriseAuthSettings) {
  return provider === 'feishu' && isBound(setting) && setting?.orgSyncProvider === provider;
}
function syncStatus(provider: Provider, setting?: EnterpriseAuthSettings) {
  if (unavailableReason[provider]) return '暂不可用';
  if (!isBound(setting)) return '绑定后可用';
  return canSync(provider, setting) ? '可发起同步' : '暂不可用';
}
function BindingStatusTag({ provider, bound }: { provider: Provider; bound: boolean }) {
  if (unavailableReason[provider])
    return (
      <Tag variant="filled" color={bound ? 'warning' : 'default'}>
        {bound ? '登录不可用' : '暂不可用'}
      </Tag>
    );
  return (
    <Tag variant="filled" color={bound ? 'success' : 'default'}>
      {bound ? '已绑定' : '未绑定'}
    </Tag>
  );
}

export default function EnterpriseIntegrationPage() {
  const { t } = useTranslation();
  const { tid: tenantId, section } = useAdminRouteQuery();
  const canManage = useCan('user.create');
  const [params] = useSearchParams();
  const { pathname } = useLocation();
  if (section === 'access' || params.get('view') === 'assign' || params.has('grant'))
    return (
      <Navigate
        replace
        to={rebaseAdminHref(
          tenantRoute(tenantId, 'resource-grants', { kind: 'Model', grant: params.get('grant') }),
          pathname
        )}
      />
    );
  return (
    <ProPageContainer surface="admin">
      {!tenantId ? (
        <IntegrationView title="企业集成">
          <PagePanel>
            <ContentState title={t('settings.tenantScopeRequired')} />
          </PagePanel>
        </IntegrationView>
      ) : (
        <IdentitySettings key={tenantId} tenantId={tenantId} canManage={canManage} />
      )}
    </ProPageContainer>
  );
}

function IdentitySettings({ tenantId, canManage }: { tenantId: string; canManage: boolean }) {
  const { params, navigate } = useIntegrationNavigation();
  const { pathname } = useLocation();
  const { message } = App.useApp();
  const [feedback, setFeedback] = useState<{ text: string }>();
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 3500);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  const settings = useEnterpriseAuthSettings();
  const domains = useTenantEmailDomains({ retry: false });
  const editingProvider = providers.find((provider) => provider === params.get('provider'));
  const editingDomains = params.get('view') === 'domains';
  const domainFailure = params.get('view') === 'domain-error';
  const byProvider = (provider: Provider) =>
    settings.data?.find((item) => item.tenantId === tenantId && item.provider === provider);
  const back = () => navigate({ view: null, provider: null }, true);
  const refresh = (
    <Button
      loading={settings.isFetching || domains.isFetching}
      onClick={async () => {
        const [binding, rules] = await Promise.all([settings.refetch(), domains.refetch()]);
        if (editingDomains) {
          if (!rules.error) void message.success('邮箱域规则已刷新');
        } else if (!binding.error) {
          if (editingProvider) void message.success('企业绑定已刷新');
          else setFeedback({ text: '登录地址和企业绑定已刷新' });
        }
      }}
    >
      刷新
    </Button>
  );
  if (
    (!canManage && (editingProvider || editingDomains || domainFailure)) ||
    (editingProvider && settings.error?.status === 403) ||
    ((editingDomains || domainFailure) && domains.error?.status === 403)
  )
    return (
      <IntegrationView title="企业集成">
        <EnterpriseResult
          title="当前账号无法访问此页面"
          description="请切换到有权限的企业，或请企业管理员核对你的访问权限。"
          actions={
            <>
              <Button onClick={back}>返回登录与企业绑定</Button>
              <Link to={rebaseAdminHref(tenantRoute(tenantId), pathname)}>返回企业首页</Link>
            </>
          }
        />
      </IntegrationView>
    );
  if (editingProvider && settings.data)
    return (
      <BindingEditor
        key={editingProvider}
        provider={editingProvider}
        setting={byProvider(editingProvider)}
        tenantId={tenantId}
        readFailed={Boolean(settings.error)}
        onBack={back}
        refresh={refresh}
      />
    );
  if (editingDomains && domains.data)
    return (
      <DomainEditor
        initial={domains.data}
        readFailed={Boolean(domains.error)}
        onBack={back}
        refresh={refresh}
      />
    );
  if ((domainFailure || editingDomains) && domains.error && domains.error.status !== 501)
    return (
      <EnterpriseResult
        failure
        title="邮箱域规则读取失败"
        description="现有邮箱域规则仍生效。请检查网络连接，再重新读取。"
        actions={
          <Button
            type="primary"
            loading={domains.isFetching}
            onClick={async () => {
              const rules = await domains.refetch();
              if (!rules.error && domainFailure) back();
            }}
          >
            重新读取
          </Button>
        }
      />
    );
  const openProvider = (provider: Provider) => navigate({ provider });
  const domainsReady = domains.data && !domains.error;
  return (
    <IntegrationView title="企业集成" actions={refresh}>
      {feedback && (
        <div className="enterprise-integration-feedback" role="status">
          <CircleCheck size={20} aria-hidden />
          <span>{feedback.text}</span>
          <Button
            type="text"
            aria-label="关闭提示"
            icon={<X size={16} aria-hidden />}
            onClick={() => setFeedback(undefined)}
          />
        </div>
      )}
      <PagePanel className="enterprise-login-panel" title="登录与企业绑定" flush>
        <div className="org-actions enterprise-login-url">
          <span>企业登录地址</span>
          <code className="enterprise-integration-origin">{window.location.origin}</code>
          <IconButton
            color="primary"
            label="复制地址"
            icon={<Copy size={16} aria-hidden />}
            onClick={async () => {
              if (await copyTextToClipboard(window.location.origin))
                setFeedback({ text: '企业登录地址已复制' });
              else void message.error('复制失败，请手动复制地址');
            }}
          />
        </div>
      </PagePanel>
      <PagePanel
        className="enterprise-bindings-panel"
        title="企业绑定"
        description="绑定飞书企业标识后，成员可用飞书登录本企业，并可在线同步组织。"
        flush
      >
        <QueryState
          isLoading={settings.isLoading}
          error={settings.error}
          data={settings.data}
          isEmpty={() => false}
          onRetry={() => void settings.refetch()}
        >
          {() => (
            <div className="org-list enterprise-bindings" aria-label="企业绑定">
              <div className="org-list-row org-list-head" aria-hidden>
                <span>服务商</span>
                <span>绑定状态</span>
                <span className="enterprise-binding-id">企业标识</span>
                <span>在线组织同步</span>
                <span>操作</span>
              </div>
              {providers.map((provider) => {
                const setting = byProvider(provider);
                const bound = isBound(setting);
                const reason = unavailableReason[provider];
                const openable = canManage && (!reason || bound);
                return (
                  <div
                    key={provider}
                    className="org-list-row"
                    data-clickable={openable || undefined}
                    onClick={openable ? () => openProvider(provider) : undefined}
                  >
                    <div
                      className="enterprise-binding-name"
                      data-provider={provider}
                      title={reason}
                    >
                      <BrandLogoAvatar
                        logo={resolveCommunicationLogo(provider)}
                        className="enterprise-binding-icon"
                        size={28}
                      />
                      {openable ? (
                        <ListItemButton
                          variant="cell"
                          className="org-list-name"
                          onClick={(event) => {
                            event.stopPropagation();
                            openProvider(provider);
                          }}
                        >
                          <strong>{providerNames[provider]}</strong>
                          {reason && <small>{reason}</small>}
                        </ListItemButton>
                      ) : (
                        <span className="org-list-name">
                          <strong>{providerNames[provider]}</strong>
                          {reason && <small>{reason}</small>}
                        </span>
                      )}
                    </div>
                    <span>
                      <BindingStatusTag provider={provider} bound={bound} />
                    </span>
                    <span data-wide className="enterprise-binding-id">
                      <span className="org-list-label">企业标识：</span>
                      {bound ? setting?.corpId : '—'}
                    </span>
                    <span data-wide>
                      <span className="org-list-label">在线组织同步：</span>
                      {canManage && canSync(provider, setting) ? (
                        <Link
                          className="org-text-link"
                          to={rebaseAdminHref(
                            tenantRoute(tenantId, 'teams', { section: 'sync' }),
                            pathname
                          )}
                          onClick={(event) => event.stopPropagation()}
                        >
                          同步组织
                        </Link>
                      ) : (
                        syncStatus(provider, setting)
                      )}
                    </span>
                    <span className="enterprise-binding-action" aria-hidden>
                      <span>{openable ? (bound ? '管理绑定' : '新建绑定') : '暂不可用'}</span>
                      {openable && <ChevronRight size={16} />}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </QueryState>
      </PagePanel>
      <PagePanel
        className="enterprise-domains-panel"
        title="允许登录邮箱域"
        description="按邮箱域限制成员加入与登录本企业；不改变个人账号及其他企业关系。"
        extra={
          canManage &&
          domainsReady && <Button onClick={() => navigate({ view: 'domains' })}>编辑</Button>
        }
      >
        {domains.error?.status === 501 ? (
          <StatusNotice as="p" tone="warning" role="status">
            当前部署未开放邮箱域规则，成员加入与登录不按邮箱域限制。
          </StatusNotice>
        ) : domains.error ? (
          <ContentState
            tone="error"
            title={domains.error.status === 503 ? '邮箱域规则暂不可用' : '邮箱域规则读取失败'}
            description={
              domains.error.status === 403
                ? '请联系企业管理员核对访问权限。'
                : '现有邮箱域规则仍生效。请检查网络连接，再重新读取。'
            }
            actions={
              <Button
                onClick={async () => {
                  const rules = await domains.refetch();
                  if (canManage && rules.error && ![401, 403, 501].includes(rules.error.status))
                    navigate({ view: 'domain-error' });
                }}
                loading={domains.isFetching}
              >
                重新读取
              </Button>
            }
          />
        ) : (
          <QueryState
            isLoading={domains.isLoading}
            data={domains.data}
            error={null}
            isEmpty={() => false}
          >
            {(values) =>
              values.length ? (
                <div className="org-actions">
                  {values.map((domain) => (
                    <Tag className="enterprise-domain" key={domain} variant="filled">
                      <Globe size={16} aria-hidden />
                      {domain}
                    </Tag>
                  ))}
                </div>
              ) : (
                <p className="enterprise-integration-footnote">
                  暂无邮箱域限制，任意邮箱的成员均可加入。
                </p>
              )
            }
          </QueryState>
        )}
      </PagePanel>
    </IntegrationView>
  );
}

type EditorActions = { onBack: () => void; refresh: React.ReactNode; readFailed: boolean };
function BindingEditor({
  provider,
  setting,
  tenantId,
  readFailed,
  onBack,
  refresh
}: { provider: Provider; setting?: EnterpriseAuthSettings; tenantId: string } & EditorActions) {
  const { message } = App.useApp();
  const { pathname } = useLocation();
  const update = useUpdateEnterpriseAuthSettings();
  const tenantName = useContext(ManagementToolbarContext)?.name || tenantId;
  const bound = isBound(setting);
  const [draft, setDraft] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const originalId = bound ? (setting?.corpId ?? '') : '';
  const corpId = draft ?? originalId;
  const guard = useManagementDraft(
    update.isPending || corpId.trim() !== originalId.trim(),
    update.isPending
  );
  const name = providerNames[provider];
  const reason = unavailableReason[provider];
  async function save(enabled: boolean) {
    if (update.isPending || readFailed || (enabled && (reason || !corpId.trim()))) return;
    setError('');
    try {
      await update.mutateAsync({
        provider,
        body: enabled ? { enabled: true, corpId: corpId.trim() } : { enabled: false }
      });
      void message.success(enabled ? `${name}企业绑定已保存` : `${name}企业绑定已解除`);
      if (guard) guard.navigate(onBack);
      else onBack();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试。');
    }
  }
  if (reason && !bound)
    return (
      <IntegrationView
        title={name + '企业绑定'}
        provider={provider}
        meta={<BindingStatusTag provider={provider} bound={false} />}
        back={{ onBack, label: '返回登录与企业绑定' }}
      >
        <ContentState title={`暂不能新建${name}企业绑定`} description={reason} />
      </IntegrationView>
    );
  return (
    <IntegrationView
      title={name}
      provider={provider}
      meta={<BindingStatusTag provider={provider} bound={bound} />}
      description={reason || `绑定企业标识后，成员可使用${name}登录。`}
      aside={
        <PagePanel title="适用范围" className="enterprise-detail-facts">
          <FieldGrid
            columns={1}
            items={[
              { key: 'enterprise', label: '管理企业', value: tenantName },
              { key: 'login', label: '登录方式', value: reason ? '暂不可用' : name + '企业登录' },
              ...(bound
                ? [{ key: 'sync', label: '同步对象', value: reason ? '暂不可用' : '部门与成员' }]
                : [])
            ]}
          />
          {bound && (
            <div className="enterprise-unbind">
              <Button
                danger
                variant="outlined"
                disabled={update.isPending || readFailed}
                onClick={() => {
                  setError('');
                  setConfirm(true);
                }}
              >
                解除企业绑定
              </Button>
            </div>
          )}
        </PagePanel>
      }
      back={{ onBack, label: '返回登录与企业绑定' }}
      actions={
        <>
          {refresh}
          {!reason && (
            <Button disabled={update.isPending} onClick={onBack}>
              取消
            </Button>
          )}
        </>
      }
      primaryAction={
        !reason && (
          <Button
            type="primary"
            disabled={readFailed || !corpId.trim()}
            loading={update.isPending && !confirm}
            onClick={() => void save(true)}
          >
            保存绑定
          </Button>
        )
      }
    >
      <div className="enterprise-integration-editor enterprise-binding-editor">
        {readFailed && (
          <StatusNotice as="p" tone="error" role="alert">
            企业绑定读取失败，请刷新后再保存。
          </StatusNotice>
        )}
        {error && !confirm && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
        {reason ? (
          <>
            <StatusNotice as="p" tone="warning" role="status">
              {reason}已保存的绑定仅供查看，可以解除。
            </StatusNotice>
            <FieldGrid items={[{ key: 'corp', label: '企业标识', value: corpId, copy: true }]} />
          </>
        ) : (
          <label className="enterprise-integration-field">
            <span>企业标识</span>
            <Input
              value={corpId}
              disabled={update.isPending}
              onChange={(event) => setDraft(event.target.value)}
            />
          </label>
        )}
      </div>
      <FieldGrid
        columns={1}
        items={[
          {
            key: 'login',
            label: '企业登录',
            value: <BindingStatusTag provider={provider} bound={bound} />
          },
          { key: 'availability', label: '在线组织同步', value: syncStatus(provider, setting) },
          ...(bound
            ? [
                {
                  key: 'sync',
                  label: '同步入口',
                  value: canSync(provider, setting) ? (
                    <Link
                      className="org-text-link"
                      to={rebaseAdminHref(
                        tenantRoute(tenantId, 'teams', { section: 'sync' }),
                        pathname
                      )}
                    >
                      在团队与成员中同步组织
                      <ChevronRight size={14} aria-hidden />
                    </Link>
                  ) : (
                    '—'
                  )
                }
              ]
            : [])
        ]}
      />
      {provider === 'feishu' && !readFailed && corpId.trim() === originalId.trim() && (
        <FeishuChannelPermissions key={originalId} tenantId={tenantId} />
      )}
      {!reason && (
        <Alert
          showIcon
          type="info"
          title={`修改前请核对${name}企业标识。组织同步需在团队与成员页面单独发起。`}
        />
      )}
      <Modal
        title={'解除' + name + '企业绑定？'}
        open={confirm}
        {...integrationConfirmation}
        okText="解除绑定"
        cancelText="取消"
        okButtonProps={{ danger: true, disabled: readFailed }}
        confirmLoading={update.isPending}
        onCancel={() => {
          if (!update.isPending) setConfirm(false);
        }}
        onOk={() => void save(false)}
      >
        <p>
          解绑后将停用在线组织同步，已有团队、成员和同步记录保留。
          <span>不会解除个人账号自己的{name}登录方式。</span>
        </p>
        <FieldGrid
          columns={1}
          items={[
            { key: 'tenant', label: '管理企业', value: tenantName },
            { key: 'corp', label: '企业标识', value: originalId }
          ]}
        />
        {error && <Alert type="error" title={error} />}
      </Modal>
    </IntegrationView>
  );
}

function DomainEditor({
  initial,
  onBack,
  refresh,
  readFailed
}: { initial: string[] } & EditorActions) {
  const replace = useReplaceTenantEmailDomains();
  const { message } = App.useApp();
  const [draft, setDraft] = useState(initial.join('\n'));
  const [error, setError] = useState('');
  const next = [
    ...new Set(
      draft
        .toLowerCase()
        .split(/[\n,;\s]+/)
        .filter(Boolean)
    )
  ];
  const changes = [
    { label: '保留', items: next.filter((domain) => initial.includes(domain)) },
    { label: '新增', items: next.filter((domain) => !initial.includes(domain)) },
    { label: '移除', items: initial.filter((domain) => !next.includes(domain)) }
  ];
  const changed = changes.slice(1).some(({ items }) => items.length > 0);
  const guard = useManagementDraft(changed || replace.isPending, replace.isPending);
  const tenantName = useContext(ManagementToolbarContext)?.name;
  async function save() {
    if (replace.isPending || readFailed) return;
    try {
      await replace.mutateAsync(next);
      void message.success('允许登录邮箱域已保存');
      if (guard) guard.navigate(onBack);
      else onBack();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试。');
    }
  }
  return (
    <IntegrationView
      title="允许登录邮箱域"
      description="每行一个域名，不含 @。清空表示不限制邮箱域，身份验证和成员权限仍需校验。"
      aside={
        <PagePanel title="适用范围" className="enterprise-detail-facts">
          <FieldGrid
            columns={1}
            items={[
              { label: '适用企业', value: tenantName },
              { label: '变更后', value: next.length ? next.length + ' 个域名' : '不限制邮箱域' },
              { label: '作用范围', value: '成员加入与企业登录' }
            ]}
          />
        </PagePanel>
      }
      back={{ onBack, label: '返回登录与企业绑定' }}
      actions={
        <>
          {refresh}
          <Button disabled={replace.isPending} onClick={onBack}>
            取消
          </Button>
        </>
      }
      primaryAction={
        <Button
          type="primary"
          disabled={readFailed}
          loading={replace.isPending}
          onClick={() => void save()}
        >
          保存邮箱域
        </Button>
      }
    >
      <div className="enterprise-integration-editor">
        {readFailed && (
          <StatusNotice as="p" tone="error" role="alert">
            邮箱域规则读取失败，请刷新后再保存。
          </StatusNotice>
        )}
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
        <label className="enterprise-integration-field">
          <span>允许的邮箱域</span>
          <TextArea
            aria-label="邮箱域名列表"
            className="enterprise-integration-domains"
            rows={4}
            disabled={replace.isPending}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        <FieldGrid
          columns={1}
          items={changes.map(({ label, items }) => ({
            key: label,
            label,
            value: items.join('、') || '无'
          }))}
        />
      </div>
      <Alert
        showIcon
        type="info"
        title="仅影响企业登录范围，不改变个人账号的邮箱或已有成员权限。"
      />
    </IntegrationView>
  );
}
