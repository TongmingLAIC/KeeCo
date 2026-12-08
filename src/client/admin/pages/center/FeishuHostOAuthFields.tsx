import { Button, Form, Input, Switch, Tag, type FormInstance } from '@keeco/components/basic';
import { DetailSection, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { CheckCircle2, ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { HostOAuthSettings } from '@keeco/shared/api';
import { getFeishuSetupReadiness, type HostOAuthFormValues } from './hostOAuthForm';
import { isHostOAuthCallbackUrl } from './hostOAuth';
import { UNSUPPORTED_REASON } from './loginHostForm';

export function FeishuHostOAuthFields({
  form,
  settings
}: {
  form: FormInstance<HostOAuthFormValues>;
  settings: HostOAuthSettings;
}) {
  const { t } = useTranslation();
  const enabled = Form.useWatch('enabled', form) ?? false;
  const clientId = Form.useWatch('clientId', form) ?? '';
  const clientSecret = Form.useWatch('clientSecret', form);
  const redirectUri = Form.useWatch('redirectUri', form) ?? '';
  const readiness = getFeishuSetupReadiness(
    { enabled, clientId, clientSecret, redirectUri },
    settings
  );
  const developerBaseUrl = clientId.trim()
    ? `https://open.feishu.cn/app/${encodeURIComponent(clientId.trim())}`
    : '';
  const storedMessaging =
    settings.messagingEnabled || settings.hasEventVerificationToken || settings.hasEventEncryptKey;

  return (
    <div className="feishu-setup-flow">
      <DetailSection
        title={t('loginHostDetailPage.feishuCredentialsTitle')}
        description="飞书登录使用这一组应用凭证。"
        extra={
          readiness.credentialsReady ? (
            <Tag color="success" variant="filled" icon={<CheckCircle2 size={13} aria-hidden />}>
              {t('loginHostDetailPage.feishuStepReady')}
            </Tag>
          ) : null
        }
      >
        <div className="feishu-setup-grid">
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
            extra={
              settings.hasClientSecret
                ? t('feishuOAuthPage.secretSaved', {
                    preview: settings.clientSecretPreview || t('settings.common.configured')
                  })
                : t('feishuOAuthPage.secretMissing')
            }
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
        </div>
      </DetailSection>

      <DetailSection
        title={t('loginHostDetailPage.feishuLoginTitle')}
        description="开启后，登录页提供飞书登录；还需在「基本信息」中启用飞书登录方式。"
        extra={
          <Form.Item name="enabled" valuePropName="checked" noStyle>
            <Switch aria-label={t('loginHostDetailPage.oauthEnable')} />
          </Form.Item>
        }
      >
        {enabled ? (
          <div className="feishu-setup-field">
            <Form.Item
              name="redirectUri"
              label={t('feishuOAuthPage.redirectUri')}
              required
              extra={t('loginHostDetailPage.feishuRedirectExactMatch')}
              rules={[
                { required: true, message: t('feishuOAuthPage.redirectUriRequired') },
                {
                  validator: async (_, value) => {
                    if (!String(value ?? '').trim()) return;
                    if (!isHostOAuthCallbackUrl('feishu', String(value))) {
                      throw new Error(
                        t('loginHostDetailPage.oauthCallbackInvalid', { provider: 'feishu' })
                      );
                    }
                  }
                }
              ]}
            >
              <Input placeholder="https://your-domain/auth/callback?provider=feishu" />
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
      </DetailSection>

      <DetailSection
        title={t('loginHostDetailPage.messageChannelTitle')}
        description="在飞书中与智能体对话的消息接入尚未开放，此处设置不会生效。"
        extra={
          <Tag variant="filled" color="default">
            {UNSUPPORTED_REASON}
          </Tag>
        }
      >
        {storedMessaging ? (
          <FieldGrid
            items={[
              {
                key: 'messaging',
                label: '已保存的消息接入开关',
                value: settings.messagingEnabled ? '开启（未生效）' : '关闭'
              },
              {
                key: 'token',
                label: 'Verification Token',
                value: settings.hasEventVerificationToken ? '已保存（未使用）' : '未保存'
              },
              {
                key: 'encrypt',
                label: 'Encrypt Key',
                value: settings.hasEventEncryptKey ? '已保存（未使用）' : '未保存'
              }
            ]}
          />
        ) : (
          <p className="feishu-setup-muted">没有已保存的消息接入设置。</p>
        )}
      </DetailSection>
    </div>
  );
}
