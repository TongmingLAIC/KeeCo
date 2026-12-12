import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import { SaveButton } from '@keeco/components/basic/Controls';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { App, Button, Drawer, Form, QueryState, Tag } from '@keeco/components/basic';
import { DetailSection, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { SettingsTabs } from '@keeco/components/advanced/SettingsTabs';
import {
  forwardRef,
  useEffect,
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
import { UNSUPPORTED_REASON } from './loginHostForm';
import {
  buildFeishuOAuthUpdateRequest,
  hostOAuthSettingsToForm,
  type HostOAuthFormValues
} from './hostOAuthForm';
import './FeishuOAuthPage.css';

interface FeishuSaveHandle {
  save: () => Promise<void>;
}

/**
 * Third-party login settings for one login host. Only Feishu login is wired to the
 * login flow; DingTalk and WeCom show their stored settings read-only.
 */
export function LoginHostOAuthDrawer({
  host,
  onClose
}: {
  host: LoginHost | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { message, modal } = App.useApp();
  const [provider, setProvider] = useState<HostOAuthProvider>('feishu');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const feishu = useRef<FeishuSaveHandle | null>(null);
  const open = Boolean(host);

  useEffect(() => {
    setDirty(false);
    setProvider('feishu');
  }, [host?.id]);

  useManagementDraft(open && dirty, saving);

  const save = async () => {
    if (!feishu.current) return;
    setSaving(true);
    try {
      await feishu.current.save();
      message.success(t('loginHostDetailPage.saveSuccess'));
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
    modal.confirm({
      title: t('loginHostDetailPage.unsavedTitle'),
      content: t('loginHostDetailPage.unsavedDescription'),
      okText: t('loginHostDetailPage.unsavedDiscard'),
      okButtonProps: { danger: true },
      cancelText: t('loginHostDetailPage.unsavedStay'),
      onOk: () => onClose()
    });
  };

  return (
    <Drawer
      open={open}
      onClose={requestClose}
      overlaySize="form"
      destroyOnHidden
      title={host ? `${host.displayName} · ${t('loginHostsPage.oauthTitle')}` : ''}
      footer={
        <div className="login-hosts-footer">
          <StatusNotice as="span" tone="info" role="status" className="login-hosts-hint">
            {dirty && t('loginHostsPage.pendingChanges')}
          </StatusNotice>
          <Button disabled={saving} onClick={requestClose}>
            {t('loginHostDetailPage.cancel')}
          </Button>
          <SaveButton
            variant="solid"
            icon={null}
            loading={saving}
            disabled={!dirty}
            onClick={() => void save()}
          >
            {t('loginHostDetailPage.save')}
          </SaveButton>
        </div>
      }
    >
      {host ? (
        <SettingsTabs
          activeKey={provider}
          onChange={(key) => setProvider(key as HostOAuthProvider)}
          items={(['feishu', 'dingtalk', 'wecom'] as const).map((item) => ({
            key: item,
            label: providerLabel(t, item),
            forceRender: item === 'feishu',
            children:
              item === 'feishu' ? (
                <FeishuOAuthForm
                  key={host.id}
                  hostId={host.id}
                  ref={feishu}
                  onDirtyChange={setDirty}
                />
              ) : (
                <UnsupportedProvider hostId={host.id} provider={item} />
              )
          }))}
        />
      ) : null}
    </Drawer>
  );
}

const FeishuOAuthForm = forwardRef(function FeishuOAuthForm(
  { hostId, onDirtyChange }: { hostId: string; onDirtyChange: (dirty: boolean) => void },
  ref: ForwardedRef<FeishuSaveHandle>
) {
  const { t } = useTranslation();
  const [form] = Form.useForm<HostOAuthFormValues>();
  const [dirty, setDirty] = useState(false);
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
        if (!query.data) return;
        // The callback field unmounts while login is off; merge the store so it passes through.
        const values = { ...form.getFieldsValue(true), ...(await form.validateFields()) };
        const saved = await update.mutateAsync(buildFeishuOAuthUpdateRequest(values, query.data));
        form.setFieldsValue(hostOAuthSettingsToForm(saved));
        setDirty(false);
        onDirtyChange(false);
      }
    }),
    [form, onDirtyChange, query.data, update]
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
          layout="vertical"
          initialValues={hostOAuthSettingsToForm(settings)}
          onValuesChange={() => {
            setDirty(true);
            onDirtyChange(true);
          }}
        >
          <FeishuHostOAuthFields form={form} settings={settings} />
        </Form>
      )}
    </QueryState>
  );
});

function UnsupportedProvider({
  hostId,
  provider
}: {
  hostId: string;
  provider: Exclude<HostOAuthProvider, 'feishu'>;
}) {
  const { t } = useTranslation();
  const query = useLoginHostOAuth(hostId, provider);
  const name = providerLabel(t, provider);
  return (
    <QueryState
      isLoading={query.isLoading}
      error={query.error}
      data={query.data}
      isEmpty={() => false}
      onRetry={() => void query.refetch()}
      errorMessage={t('loginHostDetailPage.oauthLoadError')}
    >
      {(settings) => {
        const stored = Boolean(settings.clientId || settings.hasClientSecret || settings.enabled);
        return (
          <div className="feishu-setup-flow">
            <DetailSection
              title={`${name}登录`}
              description={`登录页不提供${name}登录，以下设置不会生效。`}
              extra={
                <Tag variant="filled" color="default">
                  {UNSUPPORTED_REASON}
                </Tag>
              }
            >
              {stored ? (
                <FieldGrid
                  items={[
                    {
                      key: 'enabled',
                      label: '已保存的开关',
                      value: settings.enabled ? '开启（未生效）' : '关闭'
                    },
                    {
                      key: 'client',
                      label: t('feishuOAuthPage.clientId'),
                      value: settings.clientId
                    },
                    {
                      key: 'secret',
                      label: t('feishuOAuthPage.clientSecret'),
                      value: settings.hasClientSecret ? '已保存' : '未保存'
                    },
                    {
                      key: 'redirect',
                      label: t('feishuOAuthPage.redirectUri'),
                      value: settings.redirectUri,
                      wide: true
                    },
                    provider === 'wecom' && {
                      key: 'auth',
                      label: t('settings.enterprise.authUrl'),
                      value: settings.authUrl,
                      wide: true
                    },
                    provider === 'wecom' && {
                      key: 'token',
                      label: t('settings.enterprise.tokenUrl'),
                      value: settings.tokenUrl,
                      wide: true
                    },
                    provider === 'wecom' && {
                      key: 'user',
                      label: t('settings.enterprise.userInfoUrl'),
                      value: settings.userInfoUrl,
                      wide: true
                    }
                  ]}
                />
              ) : (
                <p className="feishu-setup-muted">没有已保存的{name}登录设置。</p>
              )}
            </DetailSection>
          </div>
        );
      }}
    </QueryState>
  );
}

function isFormValidationError(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && 'errorFields' in reason;
}
