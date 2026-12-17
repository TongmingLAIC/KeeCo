import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PrimaryActionButton } from '@keeco/components/basic/index';
import { Alert, Button, Form, Input, Result } from '@keeco/components/basic/index';
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { authApi, localizedApiErrorMessage, type LoginCandidate } from '@keeco/shared/api/index';
import { requestLoginCredentials } from '@keeco/shared/api/session';
import { FeishuLoginProgress } from './FeishuLoginProgress';
import { BrandLoading } from '@keeco/components/basic/BrandLoading';
import { useAuth } from '@keeco/shared/auth/useCurrentUser';
import {
  clearOAuthCallbackQuery,
  clearOAuthAttempt,
  readOAuthAttempt,
  resolveOAuthCallbackProvider,
  type OAuthProvider
} from '@keeco/shared/auth/authProcessing';
import {
  LOGIN_CONTINUE_PATH,
  feishuTenantKeyFromLoginError,
  loginIntentPath,
  loginLandingPath,
  preferredLoginCandidate,
  setLoginTransitionState,
  storeLoginContexts,
  syncRememberedEmail
} from '@keeco/shared/auth/loginFlow';

interface PasswordProcessingState {
  kind: 'password';
  email: string;
  remember: boolean;
  candidates: LoginCandidate[];
  returnTo?: string;
}

type ProcessingState = PasswordProcessingState | null;

interface AuthProcessingStatusProps {
  error: string | null;
  processingLabel: string;
  failedTitle: string;
  backLabel: string;
  onBack: () => void;
}

export function AuthProcessingPage() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { t } = useTranslation();
  const { activateLogin, completeExternalLogin } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const params = useParams<{ provider?: string }>();
  const provider = resolveOAuthCallbackProvider(
    params.provider,
    new URLSearchParams(location.search).get('provider')
  );
  const started = useRef(false);
  const returnTo = useRef<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [flowToken, setFlowToken] = useState<string | null>(null);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    const fail = (reason: unknown, fallbackKey: string) => {
      const tenantKey = feishuTenantKeyFromLoginError(reason);
      const message = localizedApiErrorMessage(reason, t, t(fallbackKey));
      setError(`${message}${tenantKey ? `（Tenant Key: ${tenantKey}）` : ''}`);
    };

    const completePassword = async (state: PasswordProcessingState) => {
      returnTo.current = state.returnTo;
      const { candidates } = state;
      const candidate = preferredLoginCandidate(candidates);
      if (!candidate) throw new Error('login returned no activation candidate');
      storeLoginContexts(candidates);
      const result = await activateLogin(candidate.surface, candidate.tenantId);
      syncRememberedEmail(state.email, state.remember);
      if (result.passwordChangeRequired) {
        setLoginTransitionState({
          mode: 'password',
          tenantId: result.tenantId ?? candidate.tenantId,
          email: state.email,
          surface: result.activeSurface ?? candidate.surface,
          returnTo: state.returnTo
        });
        navigate(LOGIN_CONTINUE_PATH, { replace: true });
        return;
      }
      window.location.replace(loginLandingPath([], state.returnTo));
    };

    const completeOAuth = async (provider: OAuthProvider) => {
      const query = new URLSearchParams(location.search);
      const authCode = query.get('authCode') || query.get('code') || '';
      const returnedState = query.get('state') || '';
      clearOAuthCallbackQuery();
      const attempt = readOAuthAttempt(provider, returnedState);
      if (!authCode || !attempt) {
        throw new Error('oauth_state_invalid');
      }
      returnTo.current = attempt.returnTo;
      const result = await requestLoginCredentials(() =>
        provider === 'feishu'
          ? authApi.feishuCallback({
              authCode,
              state: returnedState,
              rememberMe: attempt.remember
            })
          : provider === 'wecom'
            ? authApi.wecomCallback({ authCode, rememberMe: attempt.remember })
            : authApi.dingtalkCallback({ authCode, rememberMe: attempt.remember })
      );
      clearOAuthAttempt(provider);
      if (result.bindingRequired && result.flowToken) {
        setFlowToken(result.flowToken);
        return;
      }
      await completeExternalLogin(result);
      if (result.passwordChangeRequired) {
        setLoginTransitionState({
          mode: 'password',
          tenantId: result.tenantId ?? '',
          email: '',
          surface: result.activeSurface ?? 'app',
          returnTo: attempt.returnTo
        });
        navigate(LOGIN_CONTINUE_PATH, { replace: true });
        return;
      }
      window.location.replace(loginLandingPath([], attempt.returnTo));
    };

    const state = location.state as ProcessingState;
    if (state?.kind === 'password') {
      void completePassword(state).catch((reason) => fail(reason, 'auth.passwordIncorrect'));
      return;
    }
    if (provider) {
      void completeOAuth(provider).catch((reason) => {
        if (reason instanceof Error && reason.message === 'oauth_state_invalid') {
          setError(t('auth.oauthStateInvalid'));
          return;
        }
        fail(
          reason,
          provider === 'feishu'
            ? 'auth.feishuLoginFailed'
            : provider === 'wecom'
              ? 'auth.wecomLoginFailed'
              : 'auth.dingtalkLoginFailed'
        );
      });
      return;
    }
    setError(t('auth.oauthStateInvalid'));
  }, [
    activateLogin,
    completeExternalLogin,
    location.search,
    location.state,
    navigate,
    params.provider,
    provider,
    t
  ]);

  const backToLogin = () => navigate(loginIntentPath(returnTo.current), { replace: true });

  if (flowToken)
    return (
      <FeishuAccountChoice
        flowToken={flowToken}
        onComplete={async (result) => {
          await completeExternalLogin(result);
          window.location.replace(loginLandingPath([], returnTo.current));
        }}
        onBack={backToLogin}
      />
    );

  if (provider === 'feishu' && !error) {
    return (
      <main className="tm-auth-processing-screen tm-feishu-login-page">
        <FeishuLoginProgress step="callback" />
      </main>
    );
  }

  return (
    <AuthProcessingStatus
      error={error}
      processingLabel={t('auth.processingIdentity')}
      failedTitle={t('auth.processingFailed')}
      backLabel={t('auth.backToLogin')}
      onBack={backToLogin}
    />
  );
}

export function FeishuAccountChoice({
  flowToken,
  onComplete,
  onBack
}: {
  flowToken: string;
  onComplete: (result: import('@keeco/shared/api/index').LoginResponse) => Promise<void>;
  onBack: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const complete = async (credentials: { email: string; password: string }) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await requestLoginCredentials(() =>
        authApi.feishuComplete({ action: 'bind', flowToken, ...credentials })
      );
      await onComplete(result);
    } catch (reason) {
      setError(
        localizedApiErrorMessage(reason, t, '暂时无法完成账号关联，请重试或重新发起飞书登录。')
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="tm-auth-processing-screen" aria-live="polite">
      <Result
        status="info"
        title={interfaceCopy('关联你的 KeeCo 账号')}
        subTitle="飞书未返回可自动使用的邮箱，或账号关联存在冲突。请验证已有账号，或完善飞书邮箱后重新登录。"
        extra={
          <Form
            layout="vertical"
            onFinish={(values: { email: string; password: string }) => void complete(values)}
          >
            {error && <Alert type="error" message={error} />}
            <Form.Item
              name="email"
              label={interfaceCopy('已有账号邮箱')}
              rules={[{ required: true, type: 'email' }]}
            >
              <Input autoComplete="username" />
            </Form.Item>
            <Form.Item
              name="password"
              label={interfaceCopy('账号密码')}
              rules={[{ required: true }]}
            >
              <Input.Password autoComplete="current-password" />
            </Form.Item>
            <PrimaryActionButton htmlType="submit" loading={busy}>
              {interfaceCopy('验证并关联已有账号')}
            </PrimaryActionButton>
            <Button type="text" disabled={busy} onClick={onBack}>
              {interfaceCopy('返回登录')}
            </Button>
          </Form>
        }
      />
    </main>
  );
}

export function AuthProcessingStatus({
  error,
  processingLabel,
  failedTitle,
  backLabel,
  onBack
}: AuthProcessingStatusProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (!error) {
    return <BrandLoading tip={processingLabel} />;
  }

  return (
    <main className="tm-auth-processing-screen" aria-live="polite">
      <Result
        status="error"
        title={failedTitle}
        subTitle={error}
        extra={<PrimaryActionButton onClick={onBack}>{backLabel}</PrimaryActionButton>}
      />
    </main>
  );
}
