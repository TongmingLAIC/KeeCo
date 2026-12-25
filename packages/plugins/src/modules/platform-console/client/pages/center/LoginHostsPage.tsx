import { useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import {
  Alert,
  App,
  Button,
  ContentState,
  copyTextToClipboard,
  IconButton,
  Form,
  Grid,
  Input,
  Modal,
  Pagination,
  Spin,
  Table,
  Tooltip,
  type TableColumnsType
} from '@keeco/components/basic';
import { ProPageContainer } from '@keeco/components/advanced';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { Copy, Earth, Plus, RefreshCw } from 'lucide-react';
import { tableShowSizeChanger } from '@keeco/components/advanced/DataTable';
import { ApiError, type LoginHost } from '@keeco/shared/api';
import { useCreateLoginHost, useLoginHosts } from '@keeco/shared/hooks';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useId, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { LoginHostPreview, type LoginMethod } from './LoginHostPreview';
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
          <PageHeader title={t('nav.center.loginHosts')} />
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

function LoginHostsDirectory({ query }: { query: ReturnType<typeof useLoginHosts> }) {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const createFormId = useId();
  const [createForm] = Form.useForm<CreateHostForm>();
  const [createOpen, setCreateOpen] = useState(false);
  const [duplicate, setDuplicate] = useState(false);
  const [createError, setCreateError] = useState('');
  const [basicHost, setBasicHost] = useState<LoginHost | null>(null);
  const [oauthHost, setOAuthHost] = useState<LoginHost | null>(null);
  const [params, setParams] = useSearchParams();
  const [method, setMethod] = useState<LoginMethod>();
  const [pageSize, setPageSize] = useState(6);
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
  const selectedIndex = Math.max(
    0,
    sortedHosts.findIndex((item) => item.id === params.get('hostId'))
  );
  const selected = sortedHosts[selectedIndex];
  const page = Math.floor(selectedIndex / pageSize) + 1;
  const selectHost = (host: LoginHost) => {
    const next = new URLSearchParams(params);
    next.set('hostId', host.id);
    setParams(next, { replace: true });
  };
  const editHost = (host: LoginHost, toggle?: LoginMethod) => {
    selectHost(host);
    setMethod(toggle);
    setBasicHost(host);
  };
  const visibleHosts = sortedHosts.slice((page - 1) * pageSize, page * pageSize);
  const duplicateMessage = t('loginHostsPage.duplicate');
  const viewExisting = async () => {
    const hostname = canonicalHostname(createForm.getFieldValue('hostname') ?? '');
    const findHost = (items: LoginHost[]) =>
      items.find((host) => host.hostname.toLowerCase() === hostname);
    const existing = findHost(sortedHosts) ?? findHost((await query.refetch()).data?.items ?? []);
    if (!existing) {
      setCreateError(t('loginHostsPage.loadError'));
      return;
    }
    pageDraft.saved(() => {
      setCreateOpen(false);
      editHost(existing);
    });
  };
  const hostHint = t('loginHostsPage.hostnameHelp');
  const openCreate = () => {
    setCreateError('');
    setDuplicate(false);
    setCreateOpen(true);
  };
  const emptyState = (
    <ContentState
      icon={<Earth size={32} aria-hidden />}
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
      pageDraft.saved(() => {
        setCreateOpen(false);
        editHost(host);
      });
      message.success(t('loginHostsPage.createSuccess'));
    } catch (reason) {
      if (reason instanceof ApiError && reason.isConflict) {
        setDuplicate(true);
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
      <Button
        type="text"
        inline
        presentation="selected-text"
        className="login-hosts-name"
        aria-pressed={selected?.id === host.id}
        onClick={() => selectHost(host)}
      >
        {host.displayName}
      </Button>
    );
  }
  function domain(host: LoginHost) {
    return (
      <div className="login-hosts-cell login-hosts-domain">
        <span>{host.hostname}</span>
        <IconButton
          presentation="control-reveal"
          size="small"
          label={interfaceCopy('复制')}
          icon={<Copy size={16} aria-hidden />}
          onClick={async () => {
            if (await copyTextToClipboard(host.hostname)) message.success(interfaceCopy('已复制'));
            else message.error(t('loginHostDetailPage.channelCallbackCopyFailed'));
          }}
        />
      </div>
    );
  }
  function methods(host: LoginHost) {
    const supported = [
      host.passwordEnabled && t('loginHostsPage.methodPassword'),
      host.feishuEnabled &&
        (host.feishuOAuthReady ? t('loginHostsPage.methodFeishu') : interfaceCopy('飞书 · 待配置'))
    ].filter(Boolean);
    const unsupported = [
      host.emailOtpEnabled && t('loginHostsPage.methodEmailOtp'),
      host.dingtalkEnabled && t('loginHostsPage.methodDingtalk'),
      host.wecomEnabled && t('loginHostsPage.methodWecom')
    ].filter(Boolean);
    return (
      <span className="login-hosts-methods">
        {supported.length ? supported.join(interfaceCopy('、')) : t('loginHostsPage.noMethods')}
        {unsupported.length > 0 && (
          <Tooltip title={UNSUPPORTED_REASON}>
            <small>
              {unsupported.join(interfaceCopy('、'))} · {interfaceCopy('暂不支持')}
            </small>
          </Tooltip>
        )}
      </span>
    );
  }
  function actions(host: LoginHost) {
    const oauthFirst = host.feishuEnabled && (!host.passwordEnabled || !host.feishuOAuthReady);
    const basic = (
      <Button
        presentation={oauthFirst ? 'control-reveal' : undefined}
        type="link"
        inline
        onClick={() => editHost(host)}
      >
        {t('loginHostsPage.basicInfoAction')}
      </Button>
    );
    const oauth = (
      <Button
        presentation={!oauthFirst ? 'control-reveal' : undefined}
        type="link"
        inline
        onClick={() => {
          selectHost(host);
          setOAuthHost(host);
        }}
      >
        {t('loginHostsPage.oauthAction')}
      </Button>
    );
    return (
      <div className="login-hosts-cell login-hosts-actions">
        {oauthFirst ? oauth : basic}
        {oauthFirst ? basic : oauth}
      </div>
    );
  }
  const methodTitle = t('loginHostDetailPage.methodsTitle');
  const columns: TableColumnsType<LoginHost> = [
    {
      title: t('loginHostsPage.displayName'),
      key: 'name',
      width: '27%',
      render: (_, host) => hostName(host)
    },
    {
      title: t('loginHostsPage.hostname'),
      key: 'hostname',
      width: '28%',
      render: (_, host) => domain(host)
    },
    { title: methodTitle, key: 'methods', width: '20%', render: (_, host) => methods(host) },
    { title: interfaceCopy('操作'), key: 'actions', render: (_, host) => actions(host) }
  ];

  const loaded = Boolean(query.data);
  return (
    <ProPageContainer surface="admin" className="login-hosts-page">
      <div className="login-hosts-section">
        <PageHeader title={t('nav.center.loginHosts')} />
        <div className={selected ? 'login-host-layout' : undefined}>
          <PagePanel
            flush
            title={t('loginHostsPage.listTitle')}
            className="login-hosts-panel"
            extra={
              <>
                <Button
                  presentation="control-reveal"
                  className="login-hosts-refresh"
                  type="text"
                  aria-label={interfaceCopy('刷新域名列表')}
                  title={interfaceCopy('刷新')}
                  icon={<RefreshCw size={16} aria-hidden />}
                  loading={query.isFetching && !query.isLoading}
                  onClick={() => void query.refetch()}
                />
                {sortedHosts.length > 0 && (
                  <>
                    <span className="login-hosts-hint">
                      {interfaceCopy('{{v0}} 项', { v0: sortedHosts.length })}
                    </span>
                    <Button type="primary" onClick={openCreate}>
                      {t('loginHostsPage.create')}
                    </Button>
                  </>
                )}
              </>
            }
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
                    rowClassName={(host) =>
                      host.id === selected?.id ? 'login-hosts-row is-selected' : 'login-hosts-row'
                    }
                    loading={query.isLoading}
                    pagination={false}
                    tableLayout="fixed"
                    locale={{ emptyText: ' ' }}
                    onRow={(host) => ({
                      onClick: (event) => {
                        if ((event.target as HTMLElement).closest('a,button')) return;
                        selectHost(host);
                      }
                    })}
                  />
                ) : (
                  <Spin spinning={query.isLoading}>
                    {visibleHosts.map((host) => (
                      <article
                        key={host.id}
                        className="login-hosts-mobile-row"
                        data-selected={host.id === selected?.id}
                      >
                        {hostName(host)}
                        {domain(host)}
                        <div>{methods(host)}</div>
                        {actions(host)}
                      </article>
                    ))}
                  </Spin>
                )}
                <footer className="platform-table-footer">
                  <span>
                    {interfaceCopy('当前显示 {{v0}} 条记录', { v0: visibleHosts.length })}
                  </span>
                  {sortedHosts.length > pageSize || pageSize !== 6 ? (
                    <Pagination
                      current={page}
                      pageSize={pageSize}
                      total={sortedHosts.length}
                      pageSizeOptions={[6, 10, 20, 50]}
                      showSizeChanger={tableShowSizeChanger(Boolean(screens.md))}
                      simple={screens.md ? false : { readOnly: true }}
                      onChange={(next, size) => {
                        const first = sortedHosts[(next - 1) * size];
                        if (first) selectHost(first);
                        setPageSize(size);
                      }}
                    />
                  ) : null}
                </footer>
              </>
            )}
          </PagePanel>
          {selected && (
            <LoginHostPreview host={selected} onToggle={(toggle) => editHost(selected, toggle)} />
          )}
        </div>
      </div>
      <Modal
        title={
          <div className="platform-detail-heading">
            <Earth size={20} aria-hidden />
            <div>
              <strong>{t('loginHostsPage.create')}</strong>
              {duplicate && (
                <small>
                  {interfaceCopy('平台管理')} · {t('nav.center.loginHosts')}
                </small>
              )}
            </div>
          </div>
        }
        open={createOpen}
        overlaySize="prompt"
        destroyOnHidden
        okText={t('loginHostsPage.createContinue')}
        cancelText={t('loginHostDetailPage.cancel')}
        cancelButtonProps={{ color: 'primary', variant: 'filled' }}
        confirmLoading={create.isPending}
        okButtonProps={{ form: createFormId, htmlType: 'submit', disabled: duplicate }}
        onCancel={() => {
          if (!creating.current) setCreateOpen(false);
        }}
      >
        <Form<CreateHostForm>
          onValuesChange={(changed) => {
            if ('hostname' in changed) setDuplicate(false);
            pageDraft.changed();
          }}
          id={createFormId}
          form={createForm}
          layout={duplicate ? 'vertical' : 'horizontal'}
          labelCol={duplicate ? undefined : { sm: 7 }}
          labelAlign="left"
          colon={false}
          requiredMark={false}
          clearOnDestroy
          disabled={create.isPending}
          onFinish={createHost}
        >
          {!duplicate && <p className="login-hosts-hint">{hostHint}</p>}
          <Form.Item
            name="hostname"
            label={t('loginHostsPage.hostname')}
            help={
              duplicate ? (
                <div className="login-hosts-conflict">
                  <span aria-live="polite">{duplicateMessage}</span>
                  <Button inline type="link" onClick={() => void viewExisting()}>
                    {interfaceCopy('查看已有配置')}
                  </Button>
                </div>
              ) : undefined
            }
            extra={duplicate && <div className="login-hosts-conflict-hint">{hostHint}</div>}
            rules={[
              { required: true, whitespace: true, message: t('loginHostsPage.hostnameRequired') },
              {
                validator: async (_, value: string | undefined) => {
                  if (!value?.trim()) return;
                  const hostname = canonicalHostname(value);
                  if (!hostname) throw new Error(t('loginHostsPage.invalidHost'));
                  if (sortedHosts.some((item) => item.hostname.toLowerCase() === hostname)) {
                    setDuplicate(true);
                    throw new Error(duplicateMessage);
                  }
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
          <StatusNotice tone="info">{t('loginHostsPage.createDefault')}</StatusNotice>
          {createError && <Alert type="error" showIcon title={createError} />}
        </Form>
      </Modal>
      <LoginHostBasicDrawer
        host={sortedHosts.find((item) => item.id === basicHost?.id) ?? basicHost}
        toggle={method}
        currentDefaultHostname={sortedHosts.find((item) => item.isDefault)?.hostname}
        onOpenOAuth={setOAuthHost}
        onClose={() => setBasicHost(null)}
      />
      <LoginHostOAuthDrawer
        host={sortedHosts.find((item) => item.id === oauthHost?.id) ?? oauthHost}
        nested={Boolean(basicHost)}
        onClose={() => setOAuthHost(null)}
      />
    </ProPageContainer>
  );
}
