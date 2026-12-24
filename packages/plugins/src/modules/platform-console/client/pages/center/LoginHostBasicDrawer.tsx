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
  Tag,
  Tooltip
} from '@keeco/components/basic';
import { DetailSection, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { ApiError, type LoginHost } from '@keeco/shared/api';
import { useUpdateLoginHost } from '@keeco/shared/hooks';
import { useId, useRef, useState } from 'react';
import { ChevronRight, Earth } from 'lucide-react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { LoginHostConfirm } from './LoginHostConfirm';
import type { LoginMethod } from './LoginHostPreview';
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
  toggle,
  currentDefaultHostname,
  onOpenOAuth,
  onClose
}: {
  host: LoginHost | null;
  currentDefaultHostname?: string;
  toggle?: LoginMethod;
  onOpenOAuth?: (host: LoginHost) => void;
  onClose: () => void;
}) {
  return host ? (
    <HostSettings
      key={host.id}
      host={host}
      currentDefaultHostname={currentDefaultHostname}
      toggle={toggle}
      onOpenOAuth={onOpenOAuth}
      onClose={onClose}
    />
  ) : null;
}

function HostSettings({
  host,
  toggle,
  currentDefaultHostname,
  onOpenOAuth,
  onClose
}: {
  host: LoginHost;
  currentDefaultHostname?: string;
  toggle?: LoginMethod;
  onOpenOAuth?: (host: LoginHost) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { message, modal } = App.useApp();
  const formId = useId();
  const [form] = Form.useForm<HostFormValues>();
  const passwordEnabled = Form.useWatch('passwordEnabled', form);
  const feishuEnabled = Form.useWatch('feishuEnabled', form);
  const [dirty, setDirty] = useState(Boolean(toggle));
  const [error, setError] = useState('');
  const [closing, setClosing] = useState(false);
  const update = useUpdateLoginHost();
  const saving = useRef(false);
  useManagementDraft(dirty, update.isPending);

  const requestClose = () => {
    if (saving.current) return;
    if (!dirty) {
      onClose();
      return;
    }
    setClosing(true);
  };

  const performSave = async (values: HostFormValues) => {
    if (saving.current) return;
    saving.current = true;
    setError('');
    try {
      // Unsupported methods and mail settings are not editable here; send their stored values back.
      const body = buildLoginHostUpdateRequest({
        ...hostToForm(host),
        displayName: values.displayName,
        isDefault: values.isDefault,
        passwordEnabled: values.passwordEnabled,
        feishuEnabled: values.feishuEnabled
      });
      await update.mutateAsync({ hostId: host.id, body });
      setDirty(false);
      message.success(t('loginHostsPage.saved'));
      onClose();
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : t('loginHostDetailPage.saveError'));
    } finally {
      saving.current = false;
    }
  };

  const save = (values: HostFormValues) => {
    if (saving.current || !dirty) return;
    if (!values.passwordEnabled && !(values.feishuEnabled && host.feishuOAuthReady)) {
      modal.info({
        title: t('loginHostsPage.lastMethodTitle'),
        content: values.feishuEnabled
          ? interfaceCopy('如需飞书登录，请先补全应用凭据和回调地址。')
          : '当前版本可用的登录方式是密码和飞书，请至少保留其中一种。',
        okText: t('loginHostsPage.lastMethodBack')
      });
      return;
    }
    if (values.isDefault && !host.isDefault) {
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

  function switchRow(name: SupportedSwitch, label: string, accessibleName = label) {
    return (
      <div>
        <dt>
          <label htmlFor={`login-host-${name}`}>{label}</label>
        </dt>
        <dd className="login-hosts-cell">
          <Form.Item name={name} valuePropName="checked" noStyle>
            <Switch id={`login-host-${name}`} aria-label={accessibleName} />
          </Form.Item>
          <Form.Item noStyle shouldUpdate>
            {() => (form.getFieldValue(name) ? interfaceCopy('开启') : interfaceCopy('关闭'))}
          </Form.Item>
        </dd>
      </div>
    );
  }

  function unsupportedRow(name: UnsupportedSwitch, label: string) {
    const stored = host[name];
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
    host.smtpHost || host.smtpUsername || host.smtpFromAddress || host.hasSmtpPassword
  );

  return (
    <Drawer
      open
      onClose={requestClose}
      rootClassName="keeco-platform-drawer"
      overlaySize="standard"
      title={
        <div className="platform-detail-heading">
          <Earth size={20} aria-hidden />
          <div>
            <strong>{interfaceCopy('域名基本信息')}</strong>
            <small>{host.displayName}</small>
          </div>
        </div>
      }
      footer={
        <>
          {error && <Alert type="error" showIcon title={error} />}
          <div className="login-hosts-footer">
            <StatusNotice as="span" tone="info" role="status" className="login-hosts-hint">
              {dirty && t('loginHostsPage.pendingChanges')}
            </StatusNotice>
            <Button
              color="primary"
              variant="filled"
              disabled={update.isPending}
              onClick={requestClose}
            >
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
        initialValues={{ ...hostToForm(host), ...(toggle && { [toggle]: !host[toggle] }) }}
        layout="vertical"
        className="login-hosts-drawer-form"
        disabled={update.isPending}
        onValuesChange={(_, values) =>
          setDirty(
            values.displayName !== host.displayName ||
              values.isDefault !== host.isDefault ||
              values.passwordEnabled !== host.passwordEnabled ||
              values.feishuEnabled !== host.feishuEnabled
          )
        }
        onFinish={save}
        onFinishFailed={({ errorFields }) => {
          const field = errorFields[0]?.name[0] as keyof HostFormValues | undefined;
          if (field) form.scrollToField(field, { focus: true });
        }}
      >
        <p className="login-hosts-hint">{host.hostname}</p>
        <dl className="platform-fields login-hosts-fields">
          <div>
            <dt>
              <label htmlFor="login-host-hostname">{t('loginHostsPage.hostname')}</label>
            </dt>
            <dd>
              <Input id="login-host-hostname" value={host.hostname} readOnly variant="borderless" />
            </dd>
          </div>
          <div>
            <dt>
              <label htmlFor="login-host-display-name">{t('loginHostsPage.displayName')}</label>
            </dt>
            <dd>
              <Form.Item
                className="login-hosts-name-field"
                name="displayName"
                rules={[
                  {
                    required: true,
                    whitespace: true,
                    message: t('loginHostsPage.displayNameRequired')
                  }
                ]}
              >
                <Input id="login-host-display-name" />
              </Form.Item>
            </dd>
          </div>
          {host.isDefault ? (
            <div>
              <dt>{t('loginHostsPage.setDefault')}</dt>
              <dd>
                <Form.Item name="isDefault" hidden valuePropName="checked">
                  <Switch disabled />
                </Form.Item>
                <Tooltip title={DEFAULT_MEANING + t('loginHostsPage.changeDefault')}>
                  <Tag color="processing" variant="filled">
                    {interfaceCopy('当前默认')}
                  </Tag>
                </Tooltip>
              </dd>
            </div>
          ) : (
            switchRow('isDefault', interfaceCopy('设为默认'), t('loginHostsPage.setDefault'))
          )}
          {switchRow(
            'passwordEnabled',
            t('loginHostDetailPage.passwordLogin'),
            t('loginHostsPage.methodPassword')
          )}
          {switchRow(
            'feishuEnabled',
            t('loginHostDetailPage.feishuLoginTitle'),
            t('loginHostsPage.methodFeishu')
          )}
          {onOpenOAuth && (
            <div>
              <dt>{interfaceCopy('应用凭据')}</dt>
              <dd>
                <Button
                  type="link"
                  block
                  onClick={() => {
                    if (!dirty) onClose();
                    onOpenOAuth(host);
                  }}
                >
                  {interfaceCopy('飞书应用配置')}
                  <ChevronRight size={16} aria-hidden />
                </Button>
              </dd>
            </div>
          )}
          <div>
            <dt>{interfaceCopy('其他方式')}</dt>
            <dd>{interfaceCopy('邮箱验证码、钉钉、企业微信暂不可用')}</dd>
          </div>
        </dl>
        <StatusNotice tone="info">
          {!host.feishuOAuthReady
            ? interfaceCopy('如需飞书登录，请先补全应用凭据和回调地址。')
            : passwordEnabled && feishuEnabled
              ? interfaceCopy('飞书应用已配置。登录页将同时提供密码与飞书两种方式。')
              : interfaceCopy('飞书应用已配置。')}
        </StatusNotice>
        {(host.emailOtpEnabled || host.dingtalkEnabled || host.wecomEnabled) && (
          <div className="login-hosts-switch-list">
            {unsupportedRow('emailOtpEnabled', t('loginHostsPage.methodEmailOtp'))}
            {unsupportedRow('dingtalkEnabled', t('loginHostsPage.methodDingtalk'))}
            {unsupportedRow('wecomEnabled', t('loginHostsPage.methodWecom'))}
          </div>
        )}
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
                  value: host.smtpHost
                },
                {
                  key: 'port',
                  label: t('loginHostDetailPage.smtpPort'),
                  value: String(host.smtpPort)
                },
                {
                  key: 'user',
                  label: t('loginHostDetailPage.smtpUsername'),
                  value: host.smtpUsername
                },
                {
                  key: 'password',
                  label: t('loginHostDetailPage.smtpPassword'),
                  value: host.hasSmtpPassword ? '已保存' : '未保存'
                },
                {
                  key: 'from',
                  label: t('loginHostDetailPage.smtpFromAddress'),
                  value: host.smtpFromAddress
                },
                {
                  key: 'name',
                  label: t('loginHostDetailPage.smtpFromName'),
                  value: host.smtpFromName
                },
                {
                  key: 'tls',
                  label: t('loginHostDetailPage.smtpUseTls'),
                  value: host.smtpUseTls ? '开启' : '关闭'
                }
              ]}
            />
          </DetailSection>
        )}
      </Form>
      <LoginHostConfirm
        open={closing}
        title={interfaceCopy('放弃域名设置更改？')}
        okText={t('loginHostDetailPage.unsavedDiscard')}
        cancelText={t('loginHostDetailPage.unsavedStay')}
        onCancel={() => setClosing(false)}
        onOk={onClose}
      >
        <p>{interfaceCopy('未保存的更改会丢失，已生效的登录方式保持不变。')}</p>
      </LoginHostConfirm>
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
