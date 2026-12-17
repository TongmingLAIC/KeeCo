import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PrimaryActionButton } from '@keeco/components/basic/index';
import { App, Button, Form, Input, Spin, type FormInstance } from '@keeco/components/basic/index';
import { KeyRound, Lock, LogOut, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { authApi, localizedApiErrorMessage } from '@keeco/shared/api/index';
import { resolveBrandingAsset, useBranding } from '@keeco/shared/branding';
import {
  clearLoginTransitionState,
  loginIntentPath,
  loginLandingPath,
  preferredLoginCandidate,
  readLoginTransitionState,
  setLoginTransitionState,
  syncRememberedEmail,
  type LoginTransitionState
} from '@keeco/shared/auth/loginFlow';
import { useAuth } from '@keeco/shared/auth/useCurrentUser';

interface PasswordChangeForm {
  currentPassword?: string;
  newPassword: string;
  confirmPassword: string;
}

export function LoginTransitionPage() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message, modal } = App.useApp();
  const { t } = useTranslation();
  const { profile: branding } = useBranding();
  const navigate = useNavigate();
  const { activateLogin, logout, refreshUser, status, user } = useAuth();
  const [form] = Form.useForm<PasswordChangeForm>();
  const [transition, setTransition] = useState<LoginTransitionState | null>(() =>
    readLoginTransitionState()
  );
  const [passwordSubmitting, setPasswordSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoActivating, setAutoActivating] = useState(false);

  const selectionState = transition?.mode === 'selection' ? transition : null;
  const passwordState = transition?.mode === 'password' ? transition : null;
  const needsPasswordChange = Boolean(passwordState || user?.passwordChangeRequired);
  const hasKnownCurrentPassword = Boolean(passwordState?.currentPassword);
  const isMissingPasswordSession = needsPasswordChange && status === 'unauthenticated';

  useEffect(() => {
    if (!transition && status === 'authenticated' && user && !user.passwordChangeRequired) {
      window.location.replace(loginLandingPath(user.roles));
    }
  }, [status, transition, user]);

  useEffect(() => {
    if (!selectionState || autoActivating) return;
    const candidate = preferredLoginCandidate(selectionState.candidates);
    if (!candidate) {
      window.location.replace(loginLandingPath());
      return;
    }
    setAutoActivating(true);
    void (async () => {
      try {
        const result = await activateLogin(candidate.surface, candidate.tenantId);
        syncRememberedEmail(selectionState.email, selectionState.remember);
        if (result.passwordChangeRequired) {
          const nextState = {
            mode: 'password' as const,
            tenantId: candidate.tenantId,
            email: selectionState.email,
            surface: result.activeSurface ?? candidate.surface,
            returnTo: selectionState.returnTo
          };
          setLoginTransitionState(nextState);
          setTransition(readLoginTransitionState());
          form.resetFields();
          return;
        }
        clearLoginTransitionState();
        window.location.replace(loginLandingPath([], selectionState.returnTo));
      } catch {
        window.location.replace(loginLandingPath());
      }
    })();
  }, [activateLogin, autoActivating, form, selectionState]);

  const fail = (err: unknown, fallback: string) => {
    const nextError = localizedApiErrorMessage(err, t, fallback);
    setError(nextError);
    message.error(nextError);
  };

  const handlePasswordChange = async () => {
    const values = await form.validateFields();
    const currentPassword = passwordState?.currentPassword ?? values.currentPassword ?? '';
    if (!currentPassword) {
      message.error(t('auth.currentPasswordRequired'));
      return;
    }

    setError(null);
    setPasswordSubmitting(true);
    try {
      await authApi.changePassword({
        currentPassword: currentPassword,
        newPassword: values.newPassword
      });
      const refreshedUser = await refreshUser();
      // Retain the transition while refreshing, so the authenticated-state
      // effect cannot send the user home before the original destination.
      clearLoginTransitionState();
      setTransition(null);
      message.success(t('auth.changePasswordSuccess'));
      window.location.replace(
        loginLandingPath(refreshedUser?.roles ?? [], passwordState?.returnTo)
      );
    } catch (err) {
      fail(err, t('auth.changePasswordFailed'));
    } finally {
      setPasswordSubmitting(false);
    }
  };

  const backToLogin = () => {
    modal.confirm({
      title: interfaceCopy('退出当前登录并返回？'),
      content: '返回后需要重新登录。',
      okText: interfaceCopy('退出登录'),
      cancelText: interfaceCopy('取消'),
      okButtonProps: { danger: true },
      onOk: () => {
        clearLoginTransitionState();
        logout();
        navigate(loginIntentPath(transition?.returnTo), { replace: true });
      }
    });
  };

  const renderPanel = () => {
    if ((status === 'loading' || autoActivating || selectionState) && !passwordState) {
      return <LoadingPanel t={t} />;
    }

    if (needsPasswordChange && !isMissingPasswordSession) {
      return (
        <PasswordPanel
          form={form}
          hasKnownCurrentPassword={hasKnownCurrentPassword}
          submitting={passwordSubmitting}
          onSubmit={() => void handlePasswordChange()}
          onCancel={backToLogin}
          t={t}
        />
      );
    }

    return <ExpiredPanel onBack={backToLogin} t={t} />;
  };

  return (
    <div className="tm-transition-screen">
      <header className="tm-transition-header">
        <div className="tm-transition-brand" aria-label={branding.productName}>
          <img src={resolveBrandingAsset(branding, 'logo')} alt={branding.productName} />
        </div>
      </header>

      <main className="tm-transition-stage">
        <section className="tm-transition-card" aria-live="polite">
          {error && (
            <StatusNotice as="div" tone="error" className="tm-transition-error">
              {error}
            </StatusNotice>
          )}
          {renderPanel()}
        </section>
      </main>
    </div>
  );
}

function PasswordPanel({
  form,
  hasKnownCurrentPassword,
  submitting,
  onSubmit,
  onCancel,
  t
}: {
  form: FormInstance<PasswordChangeForm>;
  hasKnownCurrentPassword: boolean;
  submitting: boolean;
  onSubmit: () => void;
  onCancel: () => void;
  t: (key: string) => string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div className="tm-transition-panel">
      <div className="tm-transition-panel-title">
        <KeyRound size={24} />
        <div>
          <h1>{t('auth.changePasswordTitle')}</h1>
          <em>{t('auth.changePasswordDescription')}</em>
        </div>
      </div>

      <Form<PasswordChangeForm>
        form={form}
        layout="vertical"
        requiredMark={false}
        className="tm-transition-password-form"
        onFinish={onSubmit}
      >
        {!hasKnownCurrentPassword && (
          <Form.Item
            label={t('auth.currentPassword')}
            name="currentPassword"
            rules={[{ required: true, message: t('auth.currentPasswordRequired') }]}
          >
            <Input.Password prefix={<Lock size={17} />} autoComplete="current-password" />
          </Form.Item>
        )}
        <Form.Item
          label={t('auth.newPassword')}
          name="newPassword"
          extra={t('auth.newPasswordMin')}
          rules={[
            { required: true, message: t('auth.newPasswordRequired') },
            { min: 8, message: t('auth.newPasswordMin') }
          ]}
        >
          <Input.Password prefix={<KeyRound size={17} />} autoComplete="new-password" />
        </Form.Item>
        <Form.Item
          label={t('auth.confirmPassword')}
          name="confirmPassword"
          dependencies={['newPassword']}
          rules={[
            { required: true, message: t('auth.confirmPasswordRequired') },
            ({ getFieldValue }) => ({
              validator(_, value) {
                if (!value || getFieldValue('newPassword') === value) {
                  return Promise.resolve();
                }
                return Promise.reject(new Error(t('auth.confirmPasswordMismatch')));
              }
            })
          ]}
        >
          <Input.Password prefix={<ShieldCheck size={17} />} autoComplete="new-password" />
        </Form.Item>

        <div className="tm-transition-actions">
          <Button icon={<LogOut size={16} />} onClick={onCancel}>
            {t('auth.changePasswordCancel')}
          </Button>
          <Button type="primary" htmlType="submit" loading={submitting}>
            {t('auth.changePasswordOk')}
          </Button>
        </div>
      </Form>
    </div>
  );
}

function ExpiredPanel({ onBack, t }: { onBack: () => void; t: (key: string) => string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div className="tm-transition-panel">
      <div className="tm-transition-panel-title">
        <Lock size={24} />
        <div>
          <h1>{t('auth.transitionExpiredTitle')}</h1>
          <em>{t('auth.transitionExpiredDescription')}</em>
        </div>
      </div>
      <PrimaryActionButton block onClick={onBack}>
        {t('auth.transitionBackToLogin')}
      </PrimaryActionButton>
    </div>
  );
}

function LoadingPanel({ t }: { t: (key: string) => string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div className="tm-transition-panel tm-transition-loading">
      <Spin />
      <span>{t('auth.signingIn')}</span>
    </div>
  );
}
