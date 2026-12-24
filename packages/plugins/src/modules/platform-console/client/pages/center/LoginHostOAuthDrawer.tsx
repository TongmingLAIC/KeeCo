import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import { SaveButton } from '@keeco/components/basic/Controls';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { App, Button, Drawer, Form, QueryState, Tag } from '@keeco/components/basic';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import { ChevronRight } from 'lucide-react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type ForwardedRef
} from 'react';
import { useTranslation } from 'react-i18next';
import type { HostOAuthProvider, LoginHost } from '@keeco/shared/api';
import { ApiError } from '@keeco/shared/api';
import { useLoginHostOAuth, useUpdateLoginHostOAuth } from '@keeco/shared/hooks';
import { providerLabel } from './hostOAuth';
import { FeishuHostOAuthFields } from './FeishuHostOAuthFields';
import { LoginHostConfirm } from './LoginHostConfirm';
import { UNSUPPORTED_REASON } from './loginHostForm';
import './LoginHostsPage.css';
import {
  buildFeishuOAuthUpdateRequest,
  hostOAuthSettingsToForm,
  type HostOAuthFormValues
} from './hostOAuthForm';
import './FeishuOAuthPage.css';

interface FeishuSaveHandle {
  save: () => Promise<boolean>;
}

export function LoginHostOAuthDrawer({
  host,
  nested,
  onClose
}: {
  host: LoginHost | null;
  nested?: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const [provider, setProvider] = useState<HostOAuthProvider>('feishu');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [closing, setClosing] = useState(false);
  const feishu = useRef<FeishuSaveHandle | null>(null);
  const open = Boolean(host);
  const tabId = useId();

  useEffect(() => {
    setDirty(false);
    setClosing(false);
    setProvider('feishu');
  }, [host?.id]);

  useManagementDraft(open && dirty, saving);

  const save = async () => {
    if (!feishu.current) return;
    setSaving(true);
    try {
      if (!(await feishu.current.save())) return;
      message.success(t('loginHostDetailPage.saveSuccess'));
      onClose();
    } catch (reason) {
      if (isFormValidationError(reason)) {
        setProvider('feishu');
        return;
      }
      message.error(
        reason instanceof ApiError ? reason.message : t('loginHostDetailPage.saveError')
      );
    } finally {
      setSaving(false);
    }
  };

  const requestClose = () => {
    if (saving) return;
    if (!dirty) {
      onClose();
      return;
    }
    setClosing(true);
  };

  return (
    <Drawer
      open={open}
      onClose={requestClose}
      overlaySize="standard"
      rootClassName="keeco-platform-drawer"
      destroyOnHidden
      title={
        host && (
          <div className="platform-detail-heading">
            <BrandLogoAvatar logo={resolveCommunicationLogo(provider)} size={32} />
            <div>
              <strong>
                {provider === 'feishu'
                  ? t('loginHostsPage.oauthAction')
                  : interfaceCopy('{{v0}}登录', { v0: providerLabel(t, provider) })}
              </strong>
              <small>
                {host.displayName} · {host.hostname}
              </small>
            </div>
            {provider !== 'feishu' && (
              <Tag variant="filled" color="processing">
                {UNSUPPORTED_REASON}
              </Tag>
            )}
          </div>
        )
      }
      footer={
        <div className="login-hosts-footer">
          <StatusNotice as="span" tone="info" role="status" className="login-hosts-hint">
            {dirty && t('loginHostsPage.pendingChanges')}
          </StatusNotice>
          <Button color="primary" variant="filled" disabled={saving} onClick={requestClose}>
            {provider === 'feishu' ? t('loginHostDetailPage.cancel') : interfaceCopy('关闭')}
          </Button>
          {provider === 'feishu' ? (
            <SaveButton
              variant="solid"
              icon={null}
              loading={saving}
              disabled={!dirty}
              onClick={() => void save()}
            >
              {t('loginHostDetailPage.save')}
            </SaveButton>
          ) : (
            <Button
              type="primary"
              disabled={saving}
              onClick={nested ? () => setProvider('feishu') : requestClose}
            >
              {nested ? interfaceCopy('返回飞书配置') : interfaceCopy('返回域名列表')}
            </Button>
          )}
        </div>
      }
    >
      <LoginHostConfirm
        open={closing}
        title={interfaceCopy('放弃域名设置更改？')}
        okText={t('loginHostDetailPage.unsavedDiscard')}
        okButtonProps={{ danger: true }}
        cancelText={t('loginHostDetailPage.unsavedStay')}
        onCancel={() => setClosing(false)}
        onOk={onClose}
      >
        <p>{interfaceCopy('未保存的更改会丢失，已生效的登录方式保持不变。')}</p>
      </LoginHostConfirm>
      {host ? (
        <>
          <p className="feishu-setup-muted">
            {provider === 'feishu'
              ? t('loginHostDetailPage.feishuRedirectExactMatch')
              : interfaceCopy('登录页不提供{{v0}}登录，以下设置不会生效。', {
                  v0: providerLabel(t, provider)
                })}
          </p>
          <div className="login-oauth-tabs keeco-toolbar-options">
            <ViewTabs<HostOAuthProvider>
              id={tabId}
              panelId={tabId}
              appearance="pills"
              label={t('loginHostsPage.oauthAction')}
              value={provider}
              onChange={setProvider}
              items={(['feishu', 'dingtalk', 'wecom'] as const).map((item) => ({
                key: item,
                label: (
                  <span className="login-host-method">
                    <BrandLogoAvatar logo={resolveCommunicationLogo(item)} size={16} />
                    {providerLabel(t, item)}
                  </span>
                )
              }))}
            />
          </div>
          <div role="tabpanel" id={tabId} aria-labelledby={`${tabId}-${provider}-tab`}>
            <div hidden={provider !== 'feishu'}>
              <FeishuOAuthForm key={host.id} host={host} ref={feishu} onDirtyChange={setDirty} />
            </div>
            {provider !== 'feishu' && (
              <UnsupportedProvider
                hostId={host.id}
                provider={provider}
                onFeishu={() => setProvider('feishu')}
              />
            )}
          </div>
        </>
      ) : null}
    </Drawer>
  );
}

const FeishuOAuthForm = forwardRef(function FeishuOAuthForm(
  { host, onDirtyChange }: { host: LoginHost; onDirtyChange: (dirty: boolean) => void },
  ref: ForwardedRef<FeishuSaveHandle>
) {
  const { t } = useTranslation();
  const [form] = Form.useForm<HostOAuthFormValues>();
  const [dirty, setDirty] = useState(false);
  const hostId = host.id;
  const query = useLoginHostOAuth(hostId, 'feishu');
  const update = useUpdateLoginHostOAuth(hostId, 'feishu');

  useEffect(() => {
    if (!query.data || dirty) return;
    form.setFieldsValue(hostOAuthSettingsToForm(query.data));
  }, [dirty, form, query.data]);

  useImperativeHandle(
    ref,
    () => ({
      save: async () => {
        if (!query.data || query.error) return false;
        // The callback field unmounts while login is off; merge the store so it passes through.
        const values = { ...form.getFieldsValue(true), ...(await form.validateFields()) };
        const saved = await update.mutateAsync(buildFeishuOAuthUpdateRequest(values, query.data));
        form.setFieldsValue(hostOAuthSettingsToForm(saved));
        setDirty(false);
        onDirtyChange(false);
        return true;
      }
    }),
    [form, onDirtyChange, query.data, query.error, update]
  );

  return (
    <QueryState
      isLoading={query.isLoading}
      error={query.error}
      data={query.data}
      isEmpty={() => false}
      onRetry={() => void query.refetch()}
      errorMessage={t('loginHostDetailPage.oauthLoadError')}
    >
      {(settings) => (
        <Form<HostOAuthFormValues>
          form={form}
          disabled={update.isPending}
          labelCol={{ sm: 8 }}
          labelAlign="left"
          colon={false}
          requiredMark={false}
          layout="horizontal"
          initialValues={hostOAuthSettingsToForm(settings)}
          onValuesChange={() => {
            setDirty(true);
            onDirtyChange(true);
          }}
        >
          <FeishuHostOAuthFields
            form={form}
            hostname={host.hostname}
            settings={settings}
            onlyLoginMethod={host.feishuEnabled && !host.passwordEnabled && settings.enabled}
          />
        </Form>
      )}
    </QueryState>
  );
});

function UnsupportedProvider({
  hostId,
  provider,
  onFeishu
}: {
  hostId: string;
  onFeishu: () => void;
  provider: Exclude<HostOAuthProvider, 'feishu'>;
}) {
  const { t } = useTranslation();
  const query = useLoginHostOAuth(hostId, provider);
  const missing = interfaceCopy('未设置');
  return (
    <QueryState
      isLoading={query.isLoading}
      error={query.error}
      data={query.data}
      isEmpty={() => false}
      onRetry={() => void query.refetch()}
      errorMessage={t('loginHostDetailPage.oauthLoadError')}
    >
      {(settings) => (
        <dl className="platform-fields login-hosts-fields">
          <div>
            <dt>{interfaceCopy('已保存的开关')}</dt>
            <dd>{settings.enabled ? interfaceCopy('开启（未生效）') : interfaceCopy('关闭')}</dd>
          </div>
          <div>
            <dt>{t('feishuOAuthPage.clientId')}</dt>
            <dd>{settings.clientId || missing}</dd>
          </div>
          <div>
            <dt>{t('feishuOAuthPage.clientSecret')}</dt>
            <dd>{settings.hasClientSecret ? interfaceCopy('已保存') : missing}</dd>
          </div>
          <div>
            <dt>{t('feishuOAuthPage.redirectUri')}</dt>
            <dd>{settings.redirectUri || missing}</dd>
          </div>
          {provider === 'wecom' &&
            (['authUrl', 'tokenUrl', 'userInfoUrl'] as const).map(
              (field) =>
                settings[field] && (
                  <div key={field}>
                    <dt>{t(`settings.enterprise.${field}`)}</dt>
                    <dd>{settings[field]}</dd>
                  </div>
                )
            )}
          <div>
            <dt>{interfaceCopy('可用登录方式')}</dt>
            <dd>
              <Button presentation="inline-link" type="link" block onClick={onFeishu}>
                {providerLabel(t, 'feishu')}
                <ChevronRight size={16} aria-hidden />
              </Button>
            </dd>
          </div>
        </dl>
      )}
    </QueryState>
  );
}

function isFormValidationError(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && 'errorFields' in reason;
}
