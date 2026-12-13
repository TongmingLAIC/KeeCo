import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import {
  Alert,
  App,
  Button,
  Drawer,
  Form,
  Input,
  SaveButton,
  Switch,
  Tooltip
} from '@keeco/components/basic';
import { DetailSection, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { ApiError, type LoginHost } from '@keeco/shared/api';
import { useUpdateLoginHost } from '@keeco/shared/hooks';
import { useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buildLoginHostUpdateRequest,
  UNSUPPORTED_REASON,
  type HostFormValues
} from './loginHostForm';
import './LoginHostsPage.css';

const DEFAULT_MEANING =
  '默认标记用于标识主域名并在列表中置顶。登录时按访问域名精确匹配，未登记的域名不会套用默认域名的设置。';

type SupportedSwitch = 'isDefault' | 'passwordEnabled' | 'feishuEnabled';
type UnsupportedSwitch = 'emailOtpEnabled' | 'dingtalkEnabled' | 'wecomEnabled';

export function LoginHostBasicDrawer({
  host,
  currentDefaultHostname,
  onOpenOAuth,
  onClose
}: {
  host: LoginHost | null;
  /** Hostname of the current default, used by the default-change confirmation. */
  currentDefaultHostname?: string;
  onOpenOAuth?: (host: LoginHost) => void;
  onClose: () => void;
}) {
  return host ? (
    <HostSettings
      key={host.id}
      host={host}
      currentDefaultHostname={currentDefaultHostname}
      onOpenOAuth={onOpenOAuth}
      onClose={onClose}
    />
  ) : null;
}

function HostSettings({
  host,
  currentDefaultHostname,
  onOpenOAuth,
  onClose
}: {
  host: LoginHost;
  currentDefaultHostname?: string;
  onOpenOAuth?: (host: LoginHost) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { message, modal } = App.useApp();
  const formId = useId();
  const [form] = Form.useForm<HostFormValues>();
  const [savedHost, setSavedHost] = useState(host);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const update = useUpdateLoginHost();
  const saving = useRef(false);
  useManagementDraft(dirty, update.isPending);

  const requestClose = () => {
    if (saving.current) return;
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
      onOk: onClose
    });
  };

  const performSave = async (values: HostFormValues) => {
    if (saving.current) return;
    saving.current = true;
    setError('');
    try {
      // Unsupported methods and mail settings are not editable here; send their stored values back.
      const body = buildLoginHostUpdateRequest({
        ...hostToForm(savedHost),
        displayName: values.displayName,
        isDefault: values.isDefault,
        passwordEnabled: values.passwordEnabled,
        feishuEnabled: values.feishuEnabled
      });
      const saved = await update.mutateAsync({ hostId: host.id, body });
      setSavedHost(saved);
      form.setFieldsValue(hostToForm(saved));
      setDirty(false);
      message.success(t('loginHostsPage.saved'));
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t('loginHostDetailPage.saveError'));
    } finally {
      saving.current = false;
    }
  };

  const save = (values: HostFormValues) => {
    if (saving.current || !dirty) return;
    if (!values.passwordEnabled && !values.feishuEnabled) {
      modal.info({
        title: t('loginHostsPage.lastMethodTitle'),
        content: '当前版本可用的登录方式是密码和飞书，请至少保留其中一种。',
        okText: t('loginHostsPage.lastMethodBack')
      });
      return;
    }
    if (values.isDefault && !savedHost.isDefault) {
      modal.confirm({
        title: t('loginHostsPage.defaultChangeTitle'),
        content: (
          <div>
            <p>{t('loginHostsPage.defaultChangeCurrent', { hostname: host.hostname })}</p>
            {currentDefaultHostname &&
              currentDefaultHostname !== host.hostname &&
              t('loginHostsPage.defaultChangePrevious', { hostname: currentDefaultHostname })}
          </div>
        ),
        okText: t('loginHostsPage.defaultChangeConfirm'),
        onOk: () => performSave(values)
      });
      return;
    }
    void performSave(values);
  };

  function switchRow(name: SupportedSwitch, label: string, hint?: ReactNode) {
    const hintId = hint ? `login-host-${name}-hint` : undefined;
    return (
      <div key={name} className="login-hosts-switch-row">
        <div className="login-hosts-switch-label">
          <label htmlFor={`login-host-${name}`}>{label}</label>
          {hint && <small id={hintId}>{hint}</small>}
        </div>
        <Form.Item name={name} valuePropName="checked" noStyle>
          <Switch
            id={`login-host-${name}`}
            aria-label={label}
            aria-describedby={hintId}
            disabled={name === 'isDefault' && savedHost.isDefault}
          />
        </Form.Item>
      </div>
    );
  }

  function unsupportedRow(name: UnsupportedSwitch, label: string) {
    const stored = savedHost[name];
    return (
      <div key={name} className="login-hosts-switch-row" data-unsupported>
        <div className="login-hosts-switch-label">
          <label htmlFor={`login-host-${name}`}>{label}</label>
          <small id={`login-host-${name}-hint`}>
            {stored
              ? `${UNSUPPORTED_REASON}；已保存为开启，但登录页不会提供此方式。`
              : UNSUPPORTED_REASON}
          </small>
        </div>
        <Tooltip title={UNSUPPORTED_REASON}>
          <span>
            <Switch
              id={`login-host-${name}`}
              aria-label={label}
              aria-describedby={`login-host-${name}-hint`}
              checked={stored}
              disabled
            />
          </span>
        </Tooltip>
      </div>
    );
  }

  const mailStored = Boolean(
    savedHost.smtpHost ||
    savedHost.smtpUsername ||
    savedHost.smtpFromAddress ||
    savedHost.hasSmtpPassword
  );

  return (
    <Drawer
      open
      onClose={requestClose}
      overlaySize="standard"
      title={`${savedHost.displayName} · ${host.hostname}`}
      footer={
        <>
          {error && <Alert type="error" showIcon title={error} />}
          <div className="login-hosts-footer">
            <StatusNotice as="span" tone="info" role="status" className="login-hosts-hint">
              {dirty && t('loginHostsPage.pendingChanges')}
            </StatusNotice>
            <Button disabled={update.isPending} onClick={requestClose}>
              {t('loginHostDetailPage.cancel')}
            </Button>
            <SaveButton
              variant="solid"
              icon={null}
              loading={update.isPending}
              disabled={!dirty}
              form={formId}
              htmlType="submit"
            >
              {t('loginHostDetailPage.save')}
            </SaveButton>
          </div>
        </>
      }
    >
      <Form<HostFormValues>
        id={formId}
        form={form}
        initialValues={hostToForm(host)}
        layout="vertical"
        className="login-hosts-drawer-form"
        disabled={update.isPending}
        onValuesChange={() => setDirty(true)}
        onFinish={save}
        onFinishFailed={({ errorFields }) => {
          const field = errorFields[0]?.name[0] as keyof HostFormValues | undefined;
          if (field) form.scrollToField(field, { focus: true });
        }}
      >
        <DetailSection title={t('loginHostsPage.basicTab')}>
          <Form.Item name="hostname" label={t('loginHostsPage.hostname')}>
            <Input readOnly />
          </Form.Item>
          <Form.Item
            name="displayName"
            label={t('loginHostsPage.displayName')}
            rules={[
              {
                required: true,
                whitespace: true,
                message: t('loginHostsPage.displayNameRequired')
              }
            ]}
          >
            <Input />
          </Form.Item>
          {switchRow(
            'isDefault',
            t('loginHostsPage.setDefault'),
            savedHost.isDefault
              ? `${DEFAULT_MEANING}${t('loginHostsPage.changeDefault')}`
              : DEFAULT_MEANING
          )}
        </DetailSection>
        <DetailSection
          title={t('loginHostDetailPage.methodsTitle')}
          description="当前版本的登录页支持密码和飞书登录。"
          extra={
            onOpenOAuth && (
              <Button type="link" size="small" onClick={() => onOpenOAuth(savedHost)}>
                飞书应用配置
              </Button>
            )
          }
        >
          <div className="login-hosts-switch-list">
            {switchRow('passwordEnabled', t('loginHostsPage.methodPassword'))}
            {switchRow(
              'feishuEnabled',
              t('loginHostsPage.methodFeishu'),
              savedHost.feishuOAuthReady
                ? '飞书应用已配置。'
                : '还需在「第三方登录」中完成飞书应用配置，登录页才会显示飞书登录。'
            )}
            {unsupportedRow('emailOtpEnabled', t('loginHostsPage.methodEmailOtp'))}
            {unsupportedRow('dingtalkEnabled', t('loginHostsPage.methodDingtalk'))}
            {unsupportedRow('wecomEnabled', t('loginHostsPage.methodWecom'))}
          </div>
        </DetailSection>
        {mailStored && (
          <DetailSection
            title={t('loginHostsPage.mailTab')}
            description="邮箱验证码登录暂不支持，以下为已保存的设置，仅供查看。"
          >
            <FieldGrid
              items={[
                {
                  key: 'host',
                  label: t('loginHostDetailPage.smtpHost'),
                  value: savedHost.smtpHost
                },
                {
                  key: 'port',
                  label: t('loginHostDetailPage.smtpPort'),
                  value: String(savedHost.smtpPort)
                },
                {
                  key: 'user',
                  label: t('loginHostDetailPage.smtpUsername'),
                  value: savedHost.smtpUsername
                },
                {
                  key: 'password',
                  label: t('loginHostDetailPage.smtpPassword'),
                  value: savedHost.hasSmtpPassword ? '已保存' : '未保存'
                },
                {
                  key: 'from',
                  label: t('loginHostDetailPage.smtpFromAddress'),
                  value: savedHost.smtpFromAddress
                },
                {
                  key: 'name',
                  label: t('loginHostDetailPage.smtpFromName'),
                  value: savedHost.smtpFromName
                },
                {
                  key: 'tls',
                  label: t('loginHostDetailPage.smtpUseTls'),
                  value: savedHost.smtpUseTls ? '开启' : '关闭'
                }
              ]}
            />
          </DetailSection>
        )}
      </Form>
    </Drawer>
  );
}

function hostToForm(host: LoginHost): HostFormValues {
  return {
    hostname: host.hostname,
    displayName: host.displayName,
    isDefault: host.isDefault,
    passwordEnabled: host.passwordEnabled,
    emailOtpEnabled: host.emailOtpEnabled,
    feishuEnabled: host.feishuEnabled,
    dingtalkEnabled: host.dingtalkEnabled,
    wecomEnabled: host.wecomEnabled,
    smtpHost: host.smtpHost,
    smtpPort: host.smtpPort,
    smtpUsername: host.smtpUsername,
    smtpPassword: undefined,
    smtpFromAddress: host.smtpFromAddress,
    smtpFromName: host.smtpFromName,
    smtpUseTls: host.smtpUseTls
  };
}
