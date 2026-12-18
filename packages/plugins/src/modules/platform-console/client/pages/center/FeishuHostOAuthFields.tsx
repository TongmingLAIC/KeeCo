import { Button, Form, Input, Switch, Tag, type FormInstance } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { HostOAuthSettings } from '@keeco/shared/api';
import { getFeishuSetupReadiness, type HostOAuthFormValues } from './hostOAuthForm';
import { isHostOAuthCallbackUrl } from './hostOAuth';
import { UNSUPPORTED_REASON } from './loginHostForm';

export function FeishuHostOAuthFields({
  form,
  hostname,
  onlyLoginMethod,
  settings
}: {
  form: FormInstance<HostOAuthFormValues>;
  hostname: string;
  onlyLoginMethod?: boolean;
  settings: HostOAuthSettings;
}) {
  const { t } = useTranslation();
  const enabled = Form.useWatch('enabled', form) ?? false;
  const clientId = Form.useWatch('clientId', form) ?? '';
  const clientSecret = Form.useWatch('clientSecret', form);
  const redirectUri = Form.useWatch('redirectUri', form) ?? '';
  const readiness = getFeishuSetupReadiness(
    { enabled, clientId, clientSecret, redirectUri },
    settings,
    hostname
  );
  const developerBaseUrl = clientId.trim()
    ? `https://open.feishu.cn/app/${encodeURIComponent(clientId.trim())}`
    : '';
  return (
    <div className="feishu-setup-flow">
      <Form.Item
        name="clientId"
        label={t('feishuOAuthPage.clientId')}
        required={enabled}
        rules={[
          ({ getFieldValue }) => ({
            validator: async (_, value) => {
              if (getFieldValue('enabled') && !String(value ?? '').trim()) {
                throw new Error(t('feishuOAuthPage.clientIdRequired'));
              }
            }
          })
        ]}
      >
        <Input autoComplete="off" placeholder={t('feishuOAuthPage.clientIdPlaceholder')} />
      </Form.Item>
      <Form.Item
        name="clientSecret"
        label={t('feishuOAuthPage.clientSecret')}
        required={enabled && !settings.hasClientSecret}
        rules={[
          ({ getFieldValue }) => ({
            validator: async (_, value) => {
              if (
                getFieldValue('enabled') &&
                !settings.hasClientSecret &&
                !String(value ?? '').trim()
              ) {
                throw new Error(t('feishuOAuthPage.clientSecretRequired'));
              }
            }
          })
        ]}
      >
        <Input.Password
          autoComplete="new-password"
          placeholder={
            settings.hasClientSecret
              ? t('feishuOAuthPage.keepSecretPlaceholder')
              : t('feishuOAuthPage.secretPlaceholder')
          }
        />
      </Form.Item>
      <Form.Item label={t('loginHostDetailPage.feishuLoginTitle')}>
        <div className="feishu-setup-switch">
          <Form.Item
            name="enabled"
            valuePropName="checked"
            noStyle
            rules={
              onlyLoginMethod
                ? [
                    {
                      type: 'enum',
                      enum: [true],
                      message: interfaceCopy('请先启用密码登录，再关闭飞书登录。')
                    }
                  ]
                : []
            }
          >
            <Switch aria-label={t('loginHostDetailPage.oauthEnable')} />
          </Form.Item>
          {enabled ? interfaceCopy('开启') : interfaceCopy('关闭')}
          {enabled && readiness.loginReady && (
            <Tag color="success" variant="filled">
              {t('loginHostDetailPage.feishuStepReady')}
            </Tag>
          )}
        </div>
      </Form.Item>
      {enabled ? (
        <div className="feishu-setup-field">
          <Form.Item
            name="redirectUri"
            label={t('feishuOAuthPage.redirectUri')}
            required
            rules={[
              {
                required: true,
                whitespace: true,
                message: t('feishuOAuthPage.redirectUriRequired')
              },
              {
                validator: async (_, value) => {
                  if (!String(value ?? '').trim()) return;
                  if (!isHostOAuthCallbackUrl('feishu', String(value), hostname)) {
                    throw new Error(
                      t('loginHostDetailPage.oauthCallbackInvalid', {
                        provider: 'feishu',
                        hostname
                      })
                    );
                  }
                }
              }
            ]}
          >
            <Input placeholder={`https://${hostname}/auth/callback/feishu`} />
          </Form.Item>
          <Button
            type="link"
            icon={<ExternalLink size={15} aria-hidden />}
            disabled={!developerBaseUrl}
            href={developerBaseUrl ? `${developerBaseUrl}/safe` : undefined}
            target="_blank"
            rel="noreferrer"
          >
            {t('loginHostDetailPage.openFeishuRedirectSettings')}
          </Button>
        </div>
      ) : (
        <p className="feishu-setup-muted">飞书登录已关闭，登录页不会显示飞书登录入口。</p>
      )}
      <dl className="platform-fields">
        <div>
          <dt>{interfaceCopy('消息接入')}</dt>
          <dd>
            {settings.messagingEnabled ? interfaceCopy('开启（未生效）') : interfaceCopy('关闭')}{' '}
            <Tag variant="filled">{UNSUPPORTED_REASON}</Tag>
          </dd>
        </div>
        <div>
          <dt>{interfaceCopy('验证令牌')}</dt>
          <dd>
            {settings.hasEventVerificationToken
              ? interfaceCopy('已保存（未使用）')
              : interfaceCopy('未设置')}
          </dd>
        </div>
        <div>
          <dt>{interfaceCopy('加密密钥')}</dt>
          <dd>
            {settings.hasEventEncryptKey
              ? interfaceCopy('已保存（未使用）')
              : interfaceCopy('未设置')}
          </dd>
        </div>
      </dl>
      <StatusNotice tone="info">
        {settings.hasClientSecret
          ? interfaceCopy('更新应用密钥时才需要填写新值，已保存的密钥不会显示。')
          : t('feishuOAuthPage.secretMissing')}
        {enabled && interfaceCopy('请同时在域名基本信息中开启飞书登录。')}
      </StatusNotice>
    </div>
  );
}
