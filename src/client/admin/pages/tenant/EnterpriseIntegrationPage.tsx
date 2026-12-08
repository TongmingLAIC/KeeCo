import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Fragment, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ChevronRight, Copy } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  App,
  ContentState,
  ListItemButton,
  Button,
  Input,
  Modal,
  QueryState,
  Tag,
  TextArea,
  copyTextToClipboard
} from '@keeco/components/basic';
import { ProPageContainer } from '@keeco/components/advanced';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { DetailSection, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import type { EnterpriseAuthSettings } from '@keeco/shared/api';
import { useCan } from '@keeco/shared/auth';
import {
  useEnterpriseAuthSettings,
  useReplaceTenantEmailDomains,
  useTenantEmailDomains,
  useUpdateEnterpriseAuthSettings
} from '@keeco/shared/hooks';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '../../routing';
import EnterpriseAccessSettings from './EnterpriseAccessSettings';
import { IntegrationView, useIntegrationNavigation } from './EnterpriseIntegrationLayout';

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
function syncStatus(provider: Provider, setting?: EnterpriseAuthSettings) {
  if (unavailableReason[provider]) return '暂不可用';
  return isBound(setting) ? '可发起同步' : '绑定后可用';
}
function BindingStatusTag({ provider, bound }: { provider: Provider; bound: boolean }) {
  if (unavailableReason[provider])
    return (
      <Tag bordered={false} color={bound ? 'warning' : 'default'}>
        {bound ? '登录不可用' : '暂不可用'}
      </Tag>
    );
  return (
    <Tag bordered={false} color={bound ? 'success' : 'default'}>
      {bound ? '已绑定' : '未绑定'}
    </Tag>
  );
}

export default function EnterpriseIntegrationPage() {
  const { t } = useTranslation();
  const { tid: tenantId, section } = useAdminRouteQuery();
  const canManage = useCan('user.create');
  const canGrant = useCan('model.grant');
  return (
    <ProPageContainer surface="admin">
      {!tenantId ? (
        <IntegrationView title="企业集成">
          <PagePanel>
            <ContentState title={t('settings.tenantScopeRequired')} />
          </PagePanel>
        </IntegrationView>
      ) : section === 'identity' ? (
        <IdentitySettings key={tenantId} tenantId={tenantId} canManage={canManage} />
      ) : (
        <EnterpriseAccessSettings key={tenantId} tenantId={tenantId} canManage={canGrant} />
      )}
    </ProPageContainer>
  );
}

function IdentitySettings({ tenantId, canManage }: { tenantId: string; canManage: boolean }) {
  const { params, navigate } = useIntegrationNavigation();
  const { message } = App.useApp();
  const settings = useEnterpriseAuthSettings();
  const domains = useTenantEmailDomains({ retry: false });
  const editingProvider = providers.find((provider) => provider === params.get('provider'));
  const editingDomains = params.get('view') === 'domains';
  const byProvider = (provider: Provider) =>
    settings.data?.find((item) => item.tenantId === tenantId && item.provider === provider);
  const back = () => navigate({ view: null, provider: null }, true);
  const refresh = (
    <Button
      loading={settings.isFetching || domains.isFetching}
      onClick={() => void Promise.all([settings.refetch(), domains.refetch()])}
    >
      刷新
    </Button>
  );
  if (editingProvider && canManage && settings.data)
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
  if (editingDomains && canManage && domains.data)
    return (
      <DomainEditor
        initial={domains.data}
        readFailed={Boolean(domains.error)}
        onBack={back}
        refresh={refresh}
      />
    );
  const openProvider = (provider: Provider) => navigate({ provider });
  const domainsReady = domains.data && !domains.error;
  return (
    <IntegrationView title="企业集成" tab="identity" actions={refresh}>
      <PagePanel title="企业登录地址" description="成员通过此地址登录本企业。">
        <div className="org-actions">
          <code className="enterprise-integration-origin">{window.location.origin}</code>
          <Button
            icon={<Copy size={14} aria-hidden />}
            onClick={async () => {
              if (await copyTextToClipboard(window.location.origin))
                void message.success('登录地址已复制');
              else void message.error('复制失败，请手动复制地址');
            }}
          >
            复制地址
          </Button>
        </div>
      </PagePanel>
      <PagePanel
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
                <span>平台</span>
                <span>状态</span>
                <span>企业标识</span>
                <span>在线组织同步</span>
                <span />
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
                    <span>
                      <BindingStatusTag provider={provider} bound={bound} />
                    </span>
                    <span data-wide>
                      <span className="org-list-label">企业标识：</span>
                      {bound ? setting?.corpId : '—'}
                    </span>
                    <span data-wide>
                      <span className="org-list-label">在线组织同步：</span>
                      {syncStatus(provider, setting)}
                    </span>
                    {openable ? <ChevronRight size={16} aria-hidden /> : <span />}
                  </div>
                );
              })}
            </div>
          )}
        </QueryState>
      </PagePanel>
      <PagePanel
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
        ) : (
          <QueryState
            retainDataOnError={false}
            isLoading={domains.isLoading}
            data={domains.data}
            error={domains.error}
            errorMessage={
              domains.error?.status === 503 ? '邮箱域规则暂不可用' : '邮箱域规则读取失败'
            }
            onRetry={() => void domains.refetch()}
            isEmpty={() => false}
          >
            {(values) =>
              values.length ? (
                <div className="org-actions">
                  {values.map((domain) => (
                    <Tag key={domain} bordered={false}>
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
  const bound = isBound(setting);
  const [draft, setDraft] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const corpId = draft ?? (bound ? (setting?.corpId ?? '') : '');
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
      onBack();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试。');
    }
  }
  if (reason && !bound)
    return (
      <IntegrationView
        title={name + '企业绑定'}
        meta={<BindingStatusTag provider={provider} bound={false} />}
        back={{ onBack, label: '返回登录与企业绑定' }}
      >
        <PagePanel>
          <ContentState
            title={`暂不能新建${name}企业绑定`}
            description={reason}
            actions={<Button onClick={onBack}>返回登录与企业绑定</Button>}
          />
        </PagePanel>
      </IntegrationView>
    );
  return (
    <IntegrationView
      title={name + '企业绑定'}
      meta={<BindingStatusTag provider={provider} bound={bound} />}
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
      <PagePanel>
        <div className="org-detail">
          <DetailSection
            title="企业标识"
            description={`用于识别本企业的${name}组织；不授予外部应用数据权限。`}
          >
            <div className="enterprise-integration-editor">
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
                  <FieldGrid
                    items={[{ key: 'corp', label: '企业标识', value: corpId, copy: true }]}
                  />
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
          </DetailSection>
          <DetailSection title="组织同步">
            <FieldGrid
              items={[
                {
                  key: 'sync',
                  label: '同步入口',
                  value:
                    !reason && bound ? (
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
                      syncStatus(provider, setting)
                    )
                }
              ]}
            />
          </DetailSection>
          {bound && (
            <DetailSection
              title="解除企业绑定"
              description="解除后停用该企业绑定，在线组织同步不可用。已有团队、成员和同步记录保留。"
            >
              <div className="org-actions">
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
            </DetailSection>
          )}
        </div>
      </PagePanel>
      <Modal
        title={'解除' + name + '企业绑定？'}
        open={confirm}
        overlaySize="compact"
        okText="解除绑定"
        cancelText="取消"
        okButtonProps={{ danger: true, disabled: readFailed }}
        confirmLoading={update.isPending}
        onCancel={() => {
          if (!update.isPending) setConfirm(false);
        }}
        onOk={() => void save(false)}
      >
        <StatusNotice as="p" tone="warning">
          解除后停用该企业绑定，在线组织同步不可用。已有团队、成员和同步记录保留。
        </StatusNotice>
        <p>不会解除个人账号自己的{name}登录方式。</p>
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
  async function save() {
    if (replace.isPending || readFailed) return;
    try {
      await replace.mutateAsync(next);
      void message.success('允许登录邮箱域已保存');
      onBack();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败，请重试。');
    }
  }
  return (
    <IntegrationView
      title="允许登录邮箱域"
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
      <PagePanel
        title="邮箱域名列表"
        description="每行一个域名，不含 @。清空表示不限制邮箱域；身份验证和成员权限仍需校验。"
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
          <TextArea
            aria-label="邮箱域名列表"
            className="enterprise-integration-domains"
            rows={4}
            disabled={replace.isPending}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        </div>
      </PagePanel>
      <PagePanel title="变更">
        <dl className="org-properties">
          {changes.map(({ label, items }) => (
            <Fragment key={label}>
              <dt>{label}</dt>
              <dd>{items.join('、') || '无'}</dd>
            </Fragment>
          ))}
        </dl>
      </PagePanel>
    </IntegrationView>
  );
}
