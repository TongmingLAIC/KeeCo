import { useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import {
  Alert,
  App,
  Button,
  ContentState,
  CopyButton,
  Form,
  Grid,
  Input,
  Modal,
  Pagination,
  Spin,
  Table,
  Tag,
  Tooltip,
  type TableColumnsType
} from '@keeco/components/basic';
import { ProPageContainer } from '@keeco/components/advanced';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { Globe, Plus, RefreshCw } from 'lucide-react';
import { tableShowSizeChanger } from '@keeco/components/advanced/DataTable';
import { ApiError, type LoginHost } from '@keeco/shared/api';
import { useCreateLoginHost, useLoginHosts } from '@keeco/shared/hooks';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useTranslation } from 'react-i18next';
import { LoginHostBasicDrawer } from './LoginHostBasicDrawer';
import { LoginHostOAuthDrawer } from './LoginHostOAuthDrawer';
import { UNSUPPORTED_REASON } from './loginHostForm';
import './LoginHostsPage.css';

interface CreateHostForm {
  hostname: string;
  displayName: string;
}

// Store the same ASCII host that a browser sends in its Host header, including IDNs.
function canonicalHostname(input: string): string | undefined {
  const value = input.trim().toLowerCase();
  const ipv6 = /^\[[a-f0-9:.]+\]$/.test(value);
  if (!ipv6 && !/^[\p{L}\p{M}\p{N}.-]+$/u.test(value)) return;
  try {
    const hostname = new URL(`http://${value}`).hostname;
    if (ipv6) return hostname;
    if (/^\d+(?:\.\d+){3}$/.test(hostname) && hostname !== value) return;
    if (
      hostname.length <= 253 &&
      hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    )
      return hostname;
  } catch {
    return;
  }
}

export default function LoginHostsPage() {
  const { t } = useTranslation();
  const query = useLoginHosts();
  if (query.error?.status === 401 || query.error?.status === 403) {
    return (
      <ProPageContainer surface="admin" className="login-hosts-page">
        <div className="login-hosts-section">
          <LoginHostsHeader />
          <PagePanel>
            <ContentState
              tone="warning"
              title={t('loginHostsPage.deniedTitle')}
              description="当前账号没有管理登录域名的权限。权限调整后可重新读取。"
              actions={
                <Button onClick={() => void query.refetch()}>{interfaceCopy('重试')}</Button>
              }
            />
          </PagePanel>
        </div>
      </ProPageContainer>
    );
  }
  return <LoginHostsDirectory query={query} />;
}

function LoginHostsHeader({
  actions,
  primaryAction
}: {
  actions?: ReactNode;
  primaryAction?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <PageHeader
      title={t('loginHostsPage.title')}
      description="管理登录域名，以及每个域名可用的登录方式与第三方登录配置。"
      actions={actions}
      primaryAction={primaryAction}
    />
  );
}

function LoginHostsDirectory({ query }: { query: ReturnType<typeof useLoginHosts> }) {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const createFormId = useId();
  const [createForm] = Form.useForm<CreateHostForm>();
  const [createOpen, setCreateOpen] = useState(false);
  const [createError, setCreateError] = useState('');
  const [basicHost, setBasicHost] = useState<LoginHost | null>(null);
  const [oauthHost, setOAuthHost] = useState<LoginHost | null>(null);
  const [current, setCurrent] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const screens = Grid.useBreakpoint();
  const create = useCreateLoginHost();
  const pageDraft = useManagementFormDraft(createOpen, create.isPending);
  const creating = useRef(false);
  const sortedHosts = useMemo(
    () =>
      [...(query.data?.items ?? [])].sort(
        (left, right) =>
          Number(right.isDefault) - Number(left.isDefault) ||
          left.hostname.localeCompare(right.hostname)
      ),
    [query.data?.items]
  );
  const page = Math.min(current, Math.max(1, Math.ceil(sortedHosts.length / pageSize)));
  const visibleHosts = sortedHosts.slice((page - 1) * pageSize, page * pageSize);
  const duplicateMessage = t('loginHostsPage.duplicate');
  const hostHint = t('loginHostsPage.hostnameHelp');
  const openCreate = () => {
    setCreateError('');
    setCreateOpen(true);
  };
  const emptyState = (
    <ContentState
      icon={<Globe size={32} aria-hidden />}
      title={t('loginHostsPage.emptyTitle')}
      description={t('loginHostsPage.emptyDescription')}
      actions={
        <Button type="primary" icon={<Plus size={16} aria-hidden />} onClick={openCreate}>
          {t('loginHostsPage.create')}
        </Button>
      }
    />
  );

  const createHost = async (values: CreateHostForm) => {
    const hostname = canonicalHostname(values.hostname);
    if (!hostname || creating.current) return;
    creating.current = true;
    setCreateError('');
    try {
      const host = await create.mutateAsync({
        hostname,
        displayName: values.displayName.trim(),
        isDefault: sortedHosts.length === 0,
        passwordEnabled: true,
        emailOtpEnabled: false,
        feishuEnabled: false,
        dingtalkEnabled: false,
        wecomEnabled: false,
        smtpHost: '',
        smtpPort: 587,
        smtpUsername: '',
        smtpFromAddress: '',
        smtpFromName: '',
        smtpUseTls: true
      });
      setCreateOpen(false);
      // Land the list on the page that will hold the new record once refetched.
      const index = [...sortedHosts, host]
        .sort(
          (left, right) =>
            Number(right.isDefault) - Number(left.isDefault) ||
            left.hostname.localeCompare(right.hostname)
        )
        .findIndex((item) => item.id === host.id);
      if (index >= 0) setCurrent(Math.floor(index / pageSize) + 1);
      setBasicHost(host);
      message.success(t('loginHostsPage.createSuccess'));
    } catch (reason) {
      if (reason instanceof ApiError && reason.isConflict) {
        createForm.setFields([{ name: 'hostname', errors: [duplicateMessage] }]);
        createForm.focusField('hostname');
      } else {
        setCreateError(
          reason instanceof ApiError ? reason.message : t('loginHostsPage.createError')
        );
      }
    } finally {
      creating.current = false;
    }
  };

  function hostName(host: LoginHost) {
    return (
      <div className="login-hosts-cell">
        <strong>{host.displayName}</strong>
        {host.isDefault && (
          <Tooltip title="登录时按访问域名精确匹配，未登记的域名不会套用默认域名的设置">
            <Tag variant="filled" color="processing">
              {t('loginHostsPage.defaultHost')}
            </Tag>
          </Tooltip>
        )}
      </div>
    );
  }
  function domain(host: LoginHost) {
    return (
      <div className="login-hosts-cell">
        <span>{host.hostname}</span>
        <CopyButton
          value={host.hostname}
          color="primary"
          onCopyError={() => message.error(t('loginHostDetailPage.channelCallbackCopyFailed'))}
        />
      </div>
    );
  }
  function methods(host: LoginHost) {
    const supported = [
      host.passwordEnabled && { label: t('loginHostsPage.methodPassword'), pending: false },
      host.feishuEnabled && {
        label: t('loginHostsPage.methodFeishu'),
        pending: !host.feishuOAuthReady
      }
    ].filter((item): item is { label: string; pending: boolean } => Boolean(item));
    const unsupported = [
      host.emailOtpEnabled && t('loginHostsPage.methodEmailOtp'),
      host.dingtalkEnabled && t('loginHostsPage.methodDingtalk'),
      host.wecomEnabled && t('loginHostsPage.methodWecom')
    ].filter((label): label is string => typeof label === 'string');
    if (!supported.length && !unsupported.length)
      return <span className="login-hosts-muted">{t('loginHostsPage.noMethods')}</span>;
    return (
      <span className="login-hosts-methods">
        {supported.map(({ label, pending }) =>
          pending ? (
            <Tooltip key={label} title="已启用但尚未完成飞书应用配置，用户暂时无法使用此方式登录">
              <Tag variant="filled" color="warning">
                {label} · 待配置
              </Tag>
            </Tooltip>
          ) : (
            <Tag key={label} variant="filled">
              {label}
            </Tag>
          )
        )}
        {unsupported.map((label) => (
          <Tooltip key={label} title={`${UNSUPPORTED_REASON}，登录页不会提供此方式`}>
            <Tag variant="filled" className="login-hosts-unsupported">
              {label} · 暂不支持
            </Tag>
          </Tooltip>
        ))}
        {!supported.length && <span className="login-hosts-muted">无可用登录方式</span>}
      </span>
    );
  }
  function actions(host: LoginHost) {
    return (
      <div className="login-hosts-cell">
        <Button type="text" onClick={() => setBasicHost(host)}>
          {t('loginHostsPage.basicInfoAction')}
        </Button>
        <Button type="text" onClick={() => setOAuthHost(host)}>
          {t('loginHostsPage.oauthAction')}
        </Button>
      </div>
    );
  }
  const methodTitle = t('loginHostsPage.enabledMethods');
  const columns: TableColumnsType<LoginHost> = [
    {
      title: t('loginHostsPage.displayName'),
      key: 'name',
      width: '23%',
      render: (_, host) => hostName(host)
    },
    {
      title: t('loginHostsPage.hostname'),
      key: 'hostname',
      width: '28%',
      render: (_, host) => domain(host)
    },
    { title: methodTitle, key: 'methods', width: '28%', render: (_, host) => methods(host) },
    { title: interfaceCopy('操作'), key: 'actions', render: (_, host) => actions(host) }
  ];

  const loaded = Boolean(query.data);
  return (
    <ProPageContainer surface="admin" className="login-hosts-page">
      <div className="login-hosts-section">
        <LoginHostsHeader
          actions={
            <Button
              aria-label="刷新域名列表"
              title={interfaceCopy('刷新')}
              icon={<RefreshCw size={16} aria-hidden />}
              loading={query.isFetching && !query.isLoading}
              onClick={() => void query.refetch()}
            />
          }
          primaryAction={
            sortedHosts.length > 0 && (
              <Button type="primary" icon={<Plus size={16} aria-hidden />} onClick={openCreate}>
                {t('loginHostsPage.create')}
              </Button>
            )
          }
        />
        <PagePanel
          flush
          title={t('loginHostsPage.listTitle')}
          description="用户访问的域名决定可用的登录方式；当前版本支持密码和飞书登录。"
          className="login-hosts-panel"
        >
          {query.isError && loaded && (
            <StatusNotice as="div" tone="error" className="login-hosts-panel-notice" role="alert">
              {t('loginHostsPage.loadError')}，当前显示上次结果。
              <Button type="link" size="small" onClick={() => void query.refetch()}>
                {interfaceCopy('重试')}
              </Button>
            </StatusNotice>
          )}
          {query.isError && !loaded ? (
            <ContentState
              tone="error"
              title={t('loginHostsPage.loadError')}
              description={t('loginHostsPage.loadErrorDescription')}
              actions={
                <Button onClick={() => void query.refetch()}>{interfaceCopy('重试')}</Button>
              }
            />
          ) : !query.isLoading && sortedHosts.length === 0 ? (
            emptyState
          ) : (
            <>
              {screens.md ? (
                <Table<LoginHost>
                  rowKey="id"
                  columns={columns}
                  dataSource={visibleHosts}
                  rowClassName="login-hosts-row"
                  loading={query.isLoading}
                  pagination={false}
                  tableLayout="fixed"
                  locale={{ emptyText: ' ' }}
                  onRow={(host) => ({
                    onClick: (event) => {
                      if ((event.target as HTMLElement).closest('a,button')) return;
                      setBasicHost(host);
                    }
                  })}
                />
              ) : (
                <Spin spinning={query.isLoading}>
                  {visibleHosts.map((host) => (
                    <article key={host.id} className="login-hosts-mobile-row">
                      {hostName(host)}
                      {domain(host)}
                      <div>{methods(host)}</div>
                      {actions(host)}
                    </article>
                  ))}
                </Spin>
              )}
              <footer className="login-hosts-pagination">
                <span>{t('loginHostsPage.hostCount', { count: sortedHosts.length })}</span>
                {sortedHosts.length > pageSize || pageSize !== 10 ? (
                  <Pagination
                    current={page}
                    pageSize={pageSize}
                    total={sortedHosts.length}
                    showSizeChanger={tableShowSizeChanger(Boolean(screens.md))}
                    simple={screens.md ? false : { readOnly: true }}
                    onChange={(next, size) => {
                      setCurrent(size === pageSize ? next : 1);
                      setPageSize(size);
                    }}
                  />
                ) : null}
              </footer>
            </>
          )}
        </PagePanel>
      </div>
      <Modal
        title={t('loginHostsPage.create')}
        open={createOpen}
        overlaySize="compact"
        destroyOnHidden
        okText={t('loginHostsPage.createContinue')}
        cancelText={t('loginHostDetailPage.cancel')}
        confirmLoading={create.isPending}
        okButtonProps={{ form: createFormId, htmlType: 'submit' }}
        onCancel={() => {
          if (!creating.current) setCreateOpen(false);
        }}
      >
        <Form<CreateHostForm>
          onValuesChange={pageDraft.changed}
          id={createFormId}
          form={createForm}
          layout="vertical"
          clearOnDestroy
          disabled={create.isPending}
          onFinish={createHost}
        >
          <Form.Item
            name="hostname"
            label={t('loginHostsPage.hostname')}
            extra={hostHint}
            rules={[
              { required: true, whitespace: true, message: t('loginHostsPage.hostnameRequired') },
              {
                validator: async (_, value: string | undefined) => {
                  if (!value?.trim()) return;
                  const hostname = canonicalHostname(value);
                  if (!hostname) throw new Error(t('loginHostsPage.invalidHost'));
                  if (sortedHosts.some((item) => item.hostname.toLowerCase() === hostname))
                    throw new Error(duplicateMessage);
                }
              }
            ]}
          >
            <Input
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={t('loginHostsPage.hostnamePlaceholder')}
            />
          </Form.Item>
          <Form.Item
            name="displayName"
            label={t('loginHostsPage.displayName')}
            rules={[
              { required: true, whitespace: true, message: t('loginHostsPage.displayNameRequired') }
            ]}
          >
            <Input placeholder={t('loginHostsPage.displayNamePlaceholder')} />
          </Form.Item>
          <p className="login-hosts-hint">{t('loginHostsPage.createDefault')}</p>
          {createError && <Alert type="error" showIcon title={createError} />}
        </Form>
      </Modal>
      <LoginHostBasicDrawer
        host={basicHost}
        currentDefaultHostname={sortedHosts.find((item) => item.isDefault)?.hostname}
        onOpenOAuth={setOAuthHost}
        onClose={() => setBasicHost(null)}
      />
      <LoginHostOAuthDrawer host={oauthHost} onClose={() => setOAuthHost(null)} />
    </ProPageContainer>
  );
}
