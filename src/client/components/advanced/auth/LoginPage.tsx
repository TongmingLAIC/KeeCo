import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { changeInterfaceLanguage } from '@keeco/shared/i18n';
import { PrimaryActionButton, ProductTags } from '@keeco/components/basic/index';
import { SocialAuthButton, VerificationCodeButton } from '@keeco/components/advanced/AuthControls';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import {
  App,
  Checkbox,
  Switch,
  Dropdown,
  Form,
  FieldActions,
  Input,
  Modal,
  Typography
} from '@keeco/components/basic/index';
import { TranslationOutlined } from '@ant-design/icons';
import { ChevronDown, Lock, Mail, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  authApi,
  localizedApiErrorMessage,
  type PublicLoginConfig,
  type PublicSocialProvider
} from '@keeco/shared/api/index';
import { requestLoginCredentials } from '@keeco/shared/api/session';
import { languageOptions, type LanguageCode } from '@keeco/shared/i18n';
import { auroraTokens, defaultCustomThemeColor, type ResolvedThemeMode } from '@keeco/shared/theme';
import {
  defaultBrandingProfile,
  resolveBrandingAsset,
  useBranding,
  type BrandingProfile
} from '@keeco/shared/branding';
import { useAuth } from '@keeco/shared/auth/useCurrentUser';
import {
  loginActivationCandidates,
  readRememberedEmail,
  safeLoginReturnPath
} from '@keeco/shared/auth/loginFlow';
import {
  AUTH_PROCESSING_PATH,
  createOAuthState,
  saveOAuthAttempt
} from '@keeco/shared/auth/authProcessing';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { resolveCommunicationLogo, type BrandLogoRecord } from '@keeco/shared/brandLogos';

const { Text } = Typography;
const OTP_RESEND_COOLDOWN_SEC = 60;
const OTP_CODE_LENGTH = 6;

interface LoginForm {
  email: string;
  password: string;
  code?: string;
}

type LoginMode = 'password' | 'emailOtp';

/**
 * Motion-driven ambient scene behind the login shell: a rotating conic light
 * sweep, drifting neon veils, and a pointer-tracked spotlight. Pure CSS
 * keyframes. Skipped when the tenant supplies a brand background image, and
 * frozen under prefers-reduced-motion.
 */
function LoginAmbient({ appearance }: { appearance: ResolvedThemeMode }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return;
    }
    let frame = 0;
    const handleMove = (event: PointerEvent) => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        root.style.setProperty('--tm-ambient-px', `${(event.clientX / window.innerWidth) * 100}%`);
        root.style.setProperty('--tm-ambient-py', `${(event.clientY / window.innerHeight) * 100}%`);
      });
    };
    window.addEventListener('pointermove', handleMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <div
      ref={rootRef}
      className={`tm-login-ambient tm-login-ambient--${appearance}`}
      aria-hidden="true"
    >
      <div className="tm-ambient-sweep" />
      <div className="tm-ambient-veil tm-ambient-veil--violet" />
      <div className="tm-ambient-veil tm-ambient-veil--magenta" />
      <div className="tm-ambient-veil tm-ambient-veil--cyan" />
      <div className="tm-ambient-beam tm-ambient-beam--a" />
      <div className="tm-ambient-beam tm-ambient-beam--b" />
      <div className="tm-ambient-spotlight" />
      <div className="tm-ambient-grain" />
    </div>
  );
}

/**
 * Shared login screen for admin and employee apps.
 *
 * Both apps use this page and the unified login → tenant activation flow.
 */
export function LoginPage({
  appearance = 'dark',
  variant = 'page',
  onCancel
}: {
  appearance?: ResolvedThemeMode;
  variant?: 'page' | 'dialog';
  onCancel?: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { t, i18n } = useTranslation();
  const { message } = App.useApp();
  const { profile: branding } = useBranding();
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const returnTo = safeLoginReturnPath(`${location.pathname}${location.search}${location.hash}`);
  const [form] = Form.useForm<LoginForm>();
  const [rememberedEmail] = useState(() => readRememberedEmail());
  const [remember, setRemember] = useState(() => Boolean(rememberedEmail));
  const [submitting, setSubmitting] = useState(false);
  const [forgotSubmitting, setForgotSubmitting] = useState(false);
  const [otpSending, setOtpSending] = useState(false);
  const [otpSent, setOtpSent] = useState(false);
  const [otpCooldown, setOtpCooldown] = useState(0);
  const [pendingProvider, setPendingProvider] = useState<PublicSocialProvider['id']>();
  const [loginConfig, setLoginConfig] = useState<PublicLoginConfig | null>(null);
  const [loginMode, setLoginMode] = useState<LoginMode>('password');
  const [error, setError] = useState<string | null>(null);
  const [localHost, setLocalHost] = useState(false);
  useEffect(() => {
    let active = true;
    void authApi
      .getAuthMode()
      .then((mode) => {
        if (active) setLocalHost(mode.mode === 'local-host' || mode.mode === 'local-default');
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (rememberedEmail) {
      form.setFieldsValue({ email: rememberedEmail });
    }
  }, [form, rememberedEmail]);

  useEffect(() => {
    if (otpCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setOtpCooldown((current) => (current <= 1 ? 0 : current - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [otpCooldown]);

  useEffect(() => {
    let mounted = true;
    authApi
      .getLoginConfig()
      .then((config) => {
        if (!mounted) return;
        setLoginConfig(config);
        if (!config.passwordEnabled && config.emailOtpEnabled) {
          setLoginMode('emailOtp');
        }
      })
      .catch(() => {
        if (!mounted) return;
        setLoginConfig(null);
      });
    return () => {
      mounted = false;
    };
  }, []);

  const fail = (err: unknown, fallback = t('auth.passwordIncorrect')) => {
    const nextError = localizedApiErrorMessage(err, t, fallback);
    setError(nextError);
  };

  const completeLogin = async (email: string, password: string) => {
    const result = await login(email, password, remember);
    const candidates = loginActivationCandidates(result);
    if (!candidates) {
      throw new Error('login returned no activation candidate');
    }
    navigate(AUTH_PROCESSING_PATH, {
      replace: true,
      state: { kind: 'password', email, remember, candidates, returnTo }
    });
  };

  const completeEmailOtpLogin = async (email: string, code: string) => {
    const result = await requestLoginCredentials(() =>
      authApi.verifyEmailOTP({ email, code, rememberMe: remember })
    );
    const candidates = loginActivationCandidates(result);
    if (!candidates) {
      throw new Error('login returned no activation candidate');
    }
    navigate(AUTH_PROCESSING_PATH, {
      replace: true,
      state: { kind: 'password', email, remember, candidates, returnTo }
    });
  };

  const handleSubmit = async (values: LoginForm) => {
    setError(null);
    setSubmitting(true);
    try {
      if (loginMode === 'emailOtp') {
        await completeEmailOtpLogin(values.email, values.code ?? '');
      } else {
        await completeLogin(values.email, values.password);
      }
    } catch (err) {
      fail(err);
    } finally {
      setSubmitting(false);
    }
  };

  const currentLanguage = languageOptions.some((option) => option.value === i18n.language)
    ? (i18n.language as LanguageCode)
    : 'zh-CN';
  const currentLanguageLabel =
    languageOptions.find((option) => option.value === currentLanguage)?.label ?? '简体中文';
  const useBrandCopy = currentLanguage === branding.defaultLocale;
  const loginCardSubtitle = useBrandCopy ? branding.loginCardSubtitle : t('auth.loginCardSubtitle');
  const passwordEnabled = loginConfig?.passwordEnabled ?? true;
  const emailOtpEnabled = loginConfig?.emailOtpEnabled ?? false;
  const socialProviders = useMemo(() => resolveSocialProviders(loginConfig), [loginConfig]);
  const showLoginModeSwitch = passwordEnabled && emailOtpEnabled;
  const showSocialLogin = socialProviders.length > 0;
  const dialog = variant === 'dialog';
  const defaultDialog =
    dialog &&
    branding.productName === defaultBrandingProfile.productName &&
    !branding.assets.logo &&
    !branding.assets.logo_dark &&
    branding.loginCardSubtitle === defaultBrandingProfile.loginCardSubtitle;
  const loginLogoUrl = resolveBrandingAsset(
    branding,
    appearance === 'light' ? 'logo' : 'logo_dark'
  );
  const loginBackgroundUrl = branding.assets.login_background
    ? resolveBrandingAsset(branding, 'login_background')
    : '';
  const loginScreenStyle = {
    ...(loginBackgroundUrl
      ? { '--tm-login-background-image': `url("${loginBackgroundUrl.replaceAll('"', '\\"')}")` }
      : {}),
    ...savedLoginThemeStyle(branding.themeColor)
  } as CSSProperties;
  const languageMenu = {
    selectedKeys: [currentLanguage],
    items: languageOptions.map((option) => ({ key: option.value, label: option.label })),
    onClick: ({ key }: { key: string }) => {
      void changeInterfaceLanguage(key as LanguageCode).catch(() =>
        setError(t('errors.language_save_failed'))
      );
    }
  };

  const handleForgotPassword = async () => {
    if (loginMode !== 'password') return;
    setError(null);
    try {
      const values = await form.validateFields(['email']);
      setForgotSubmitting(true);
      await authApi.forgotPassword({ email: values.email });
      message.success(t('auth.forgotPasswordAccepted'));
    } catch (err) {
      if (isFormValidationError(err)) {
        return;
      }
      fail(err, t('auth.forgotPasswordFailed'));
    } finally {
      setForgotSubmitting(false);
    }
  };

  const handleSendEmailOtp = async () => {
    setError(null);
    try {
      const values = await form.validateFields(['email']);
      setOtpSending(true);
      await authApi.sendEmailOTP({ email: values.email });
      setOtpSent(true);
      setOtpCooldown(OTP_RESEND_COOLDOWN_SEC);
      message.success(t('auth.emailOtpSent'));
    } catch (err) {
      if (isFormValidationError(err)) return;
      fail(err, t('auth.emailOtpSendFailed'));
    } finally {
      setOtpSending(false);
    }
  };

  const languageSwitch = (
    <Dropdown menu={languageMenu} trigger={['click']}>
      <ControlButton
        type={variant === 'dialog' ? 'text' : 'default'}
        htmlType="button"
        className="tm-login-language-button"
        aria-label={t('auth.languageSwitch')}
      >
        <TranslationOutlined />
        {currentLanguageLabel}
        <ChevronDown size={15} />
      </ControlButton>
    </Dropdown>
  );
  const providerName = pendingProvider ? t(`auth.${pendingProvider}`) : '';
  const startSocialLogin = (provider: PublicSocialProvider['id'], ready: boolean) => {
    if (!ready || typeof window === 'undefined') {
      message.warning(
        t(
          provider === 'wecom'
            ? 'auth.wecomNotConfigured'
            : provider === 'dingtalk'
              ? 'auth.dingtalkNotConfigured'
              : 'auth.feishuNotConfigured'
        )
      );
      return;
    }
    setError(null);
    const state = createOAuthState();
    saveOAuthAttempt(provider, { state, remember, returnTo });
    const url =
      provider === 'wecom'
        ? authApi.wecomAuthorizeUrl(state)
        : provider === 'dingtalk'
          ? authApi.dingtalkAuthorizeUrl(state)
          : authApi.feishuAuthorizeUrl(state);
    window.location.assign(url);
  };

  const switchLoginMode = (mode: LoginMode) => {
    setLoginMode(mode);
    setOtpSent(false);
    setError(null);
    form.setFieldsValue({ password: undefined, code: undefined });
  };

  if (localHost)
    return (
      <div
        className={`tm-local-session-recovery${variant === 'page' ? ' tm-local-session-recovery--page' : ''}`}
      >
        <section aria-label={interfaceCopy('恢复本机会话')}>
          <h1>{interfaceCopy('本机会话已结束')}</h1>
          {error && (
            <StatusNotice as="p" tone="error" role="alert">
              {error}
            </StatusNotice>
          )}
          <PrimaryActionButton
            loading={submitting}
            onClick={async () => {
              setSubmitting(true);
              setError(null);
              try {
                await authApi.localHost();
                window.location.assign('/');
              } catch (err) {
                fail(err, interfaceCopy('本机服务暂不可用，请重新打开 KeeCo 后重试。'));
                setSubmitting(false);
              }
            }}
          >
            {interfaceCopy('继续使用')}
          </PrimaryActionButton>
        </section>
      </div>
    );

  return (
    <div
      className={`tm-login-screen tm-login-screen--${appearance}${
        variant === 'dialog' ? ' tm-login-screen--dialog' : ''
      }${loginBackgroundUrl && variant === 'page' ? ' tm-login-screen--branded' : ''}`}
      lang={currentLanguage}
      style={variant === 'page' ? loginScreenStyle : undefined}
    >
      {variant === 'page' && !loginBackgroundUrl ? <LoginAmbient appearance={appearance} /> : null}
      {variant === 'page' && languageSwitch}

      <main className="tm-login-shell" aria-label={branding.productName}>
        <section className="tm-login-showcase">
          <div className="tm-login-showcase-top">
            <img src={loginLogoUrl} alt={branding.productName} />
          </div>

          <div className="tm-login-hero">
            <span className="tm-login-hero-eyebrow">
              <Sparkles size={14} />
              {t('auth.brandTagline')}
            </span>
            <h1 className="tm-login-hero-title">
              <span className="tm-login-hero-title-line">{t('auth.heroLineOne')}</span>
              <span className="tm-login-hero-title-line tm-login-hero-title-line--offset">
                {t('auth.heroLineTwoLead')}
                <em>{t('auth.heroHighlight')}</em>
              </span>
            </h1>
          </div>
        </section>

        <section className="tm-login-panel">
          <div className="tm-login-card">
            {defaultDialog ? (
              <h2 className="tm-login-dialog-title">{interfaceCopy('登录 KeeCo')}</h2>
            ) : (
              <div className="tm-login-card-brand">
                <img src={loginLogoUrl} alt={branding.productName} />
                <p>{loginCardSubtitle}</p>
              </div>
            )}

            {error && (
              <StatusNotice
                as="div"
                tone="error"
                className="tm-login-error"
                style={{ color: auroraTokens.error }}
              >
                {error}
              </StatusNotice>
            )}

            {showLoginModeSwitch ? (
              <div
                className="tm-login-mode-tabs tm-option-switch"
                role="tablist"
                aria-label={t('auth.loginModeSwitch')}
              >
                <ControlButton
                  htmlType="button"
                  role="tab"
                  aria-selected={loginMode === 'password'}
                  className={`tm-login-mode-tab${loginMode === 'password' ? ' is-active' : ''}`}
                  onClick={() => switchLoginMode('password')}
                >
                  {t('auth.passwordMode')}
                </ControlButton>
                <ControlButton
                  htmlType="button"
                  role="tab"
                  aria-selected={loginMode === 'emailOtp'}
                  className={`tm-login-mode-tab${loginMode === 'emailOtp' ? ' is-active' : ''}`}
                  onClick={() => switchLoginMode('emailOtp')}
                >
                  {t('auth.emailOtpMode')}
                  <ProductTags tags={['beta']} />
                </ControlButton>
              </div>
            ) : null}

            <Form<LoginForm>
              form={form}
              layout={dialog ? 'horizontal' : 'vertical'}
              labelAlign={dialog ? 'left' : undefined}
              colon={false}
              size="large"
              onFinish={handleSubmit}
              requiredMark={false}
              className="tm-login-form"
            >
              <Form.Item
                label={
                  loginMode === 'emailOtp' ? t('auth.enterpriseEmailLabel') : t('auth.accountLabel')
                }
                name="email"
                rules={[
                  {
                    required: true,
                    message:
                      loginMode === 'emailOtp'
                        ? t('auth.enterpriseEmailRequired')
                        : t('auth.accountRequired')
                  }
                ]}
              >
                <Input
                  prefix={dialog ? undefined : <Mail size={18} />}
                  placeholder={
                    loginMode === 'emailOtp'
                      ? t('auth.enterpriseEmailPlaceholder')
                      : t('auth.accountPlaceholder')
                  }
                  autoComplete="username"
                />
              </Form.Item>

              {passwordEnabled && loginMode === 'password' ? (
                <Form.Item
                  label={t('auth.password')}
                  name="password"
                  rules={[{ required: true, message: t('auth.passwordRequired') }]}
                >
                  <Input.Password
                    prefix={dialog ? undefined : <Lock size={18} />}
                    placeholder={t('auth.passwordPlaceholder')}
                    autoComplete="current-password"
                  />
                </Form.Item>
              ) : null}

              {emailOtpEnabled && loginMode === 'emailOtp' ? (
                <Form.Item label={t('auth.emailOtpCode')} required>
                  <FieldActions
                    field={
                      <Form.Item
                        name="code"
                        noStyle
                        rules={[
                          { required: true, message: t('auth.emailOtpCodeRequired') },
                          {
                            pattern: new RegExp(`^\\d{${OTP_CODE_LENGTH}}$`),
                            message: t('auth.emailOtpCodePlaceholder')
                          }
                        ]}
                      >
                        <Input
                          placeholder={t('auth.emailOtpCodePlaceholder')}
                          autoComplete="one-time-code"
                          inputMode="numeric"
                          maxLength={OTP_CODE_LENGTH}
                        />
                      </Form.Item>
                    }
                    actions={
                      <VerificationCodeButton
                        onClick={() => void handleSendEmailOtp()}
                        loading={otpSending}
                        disabled={submitting || otpCooldown > 0}
                      >
                        {otpSending
                          ? t('auth.emailOtpSending')
                          : otpCooldown > 0
                            ? t('auth.emailOtpResendIn', { seconds: otpCooldown })
                            : otpSent
                              ? t('auth.emailOtpResend')
                              : t('auth.emailOtpSend')}
                      </VerificationCodeButton>
                    }
                  />
                </Form.Item>
              ) : null}

              <div className="tm-login-options">
                {dialog ? (
                  <label className="tm-login-remember">
                    {t('auth.rememberMe')}
                    <Switch
                      aria-label={t('auth.rememberMe')}
                      checked={remember}
                      onChange={setRemember}
                    />
                  </label>
                ) : (
                  <Checkbox
                    checked={remember}
                    onChange={(event) => setRemember(event.target.checked)}
                  >
                    {t('auth.rememberMe')}
                  </Checkbox>
                )}
                {passwordEnabled && loginMode === 'password' ? (
                  <ControlButton
                    htmlType="button"
                    className="tm-login-link-button"
                    onClick={handleForgotPassword}
                    disabled={forgotSubmitting || submitting}
                  >
                    {forgotSubmitting
                      ? t('auth.forgotPasswordSubmitting')
                      : t('auth.forgotPassword')}
                  </ControlButton>
                ) : null}
              </div>

              {(passwordEnabled && loginMode === 'password') ||
              (emailOtpEnabled && loginMode === 'emailOtp') ? (
                <div className="tm-login-actions">
                  {dialog && onCancel && (
                    <ControlButton htmlType="button" onClick={onCancel}>
                      {interfaceCopy('取消')}
                    </ControlButton>
                  )}
                  <PrimaryActionButton
                    htmlType="submit"
                    block={!dialog}
                    size="large"
                    loading={submitting}
                  >
                    {submitting ? t('auth.signingIn') : t('auth.signIn')}
                  </PrimaryActionButton>
                </div>
              ) : null}
            </Form>

            {showSocialLogin ? (
              <>
                <div className="tm-login-social-divider">
                  <span />
                  <Text type="secondary">{t('auth.socialLoginDivider')}</Text>
                  <span />
                </div>

                <div
                  className="tm-login-social-grid"
                  style={{
                    gridTemplateColumns: `repeat(${Math.min(socialProviders.length, 3)}, minmax(0, 1fr))`
                  }}
                >
                  {socialProviders.map((provider) => (
                    <SocialLoginButton
                      key={provider.id}
                      logo={resolveCommunicationLogo(provider.id)}
                      label={t(`auth.${provider.id}`)}
                      tone={provider.id}
                      tooltip={
                        provider.ready
                          ? t(
                              provider.id === 'wecom'
                                ? 'auth.wecomLogin'
                                : provider.id === 'dingtalk'
                                  ? 'auth.dingtalkLogin'
                                  : 'auth.feishuLogin'
                            )
                          : t(
                              provider.id === 'wecom'
                                ? 'auth.wecomNotConfigured'
                                : provider.id === 'dingtalk'
                                  ? 'auth.dingtalkNotConfigured'
                                  : 'auth.feishuNotConfigured'
                            )
                      }
                      disabled={!provider.ready}
                      onClick={() => setPendingProvider(provider.id)}
                    />
                  ))}
                </div>
              </>
            ) : null}
            {variant === 'dialog' && languageSwitch}
            <LoginBrandingFooter profile={branding} />
          </div>
        </section>
      </main>
      {pendingProvider && (
        <Modal
          open
          overlaySize="compact"
          title={interfaceCopy('正在连接{{v0}}', { v0: providerName })}
          cancelText={interfaceCopy('取消')}
          okText={interfaceCopy('继续')}
          onCancel={() => setPendingProvider(undefined)}
          onOk={() => {
            setPendingProvider(undefined);
            startSocialLogin(
              pendingProvider,
              socialProviders.some((item) => item.id === pendingProvider && item.ready)
            );
          }}
        >
          <p>{interfaceCopy('请在{{v0}}完成授权，随后将返回当前工作区。', { v0: providerName })}</p>
          <dl className="tm-login-authorization">
            <div>
              <dt>{interfaceCopy('登录方式')}</dt>
              <dd>{providerName}</dd>
            </div>
            <div>
              <dt>{interfaceCopy('授权状态')}</dt>
              <dd>{interfaceCopy('等待确认')}</dd>
            </div>
          </dl>
        </Modal>
      )}
    </div>
  );
}

function savedLoginThemeStyle(themeColor: string): CSSProperties {
  const color = themeColor.trim().toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(color) || color === defaultCustomThemeColor) return {};
  return {
    '--tm-login-primary': color,
    '--tm-login-primary-hover': color,
    '--app-primary': color,
    '--app-primary-hover': color,
    '--keeco-color-primary': color
  } as CSSProperties;
}

function LoginBrandingFooter({ profile }: { profile: BrandingProfile }) {
  const { t } = useTranslation();
  const names = [profile.companyShortName.trim(), profile.companyName.trim()].filter(
    (value, index, list) => value !== '' && list.indexOf(value) === index
  );
  const links = [
    { label: t('brandingPage.supportUrl'), value: profile.supportUrl },
    { label: t('settings.about.privacy'), value: profile.privacyUrl },
    { label: t('auth.termsOfService'), value: profile.termsUrl }
  ].filter(({ value }) => /^https?:\/\//i.test(value));
  if (
    !names.length &&
    !profile.copyrightText &&
    !profile.icpNumber &&
    !profile.supportEmail &&
    !links.length
  )
    return null;
  return (
    <footer className="keeco-login-branding-footer">
      {names.map((name) => (
        <span key={name}>{name}</span>
      ))}
      {profile.copyrightText && <span>{profile.copyrightText}</span>}
      {profile.icpNumber && <span>{profile.icpNumber}</span>}
      {profile.supportEmail && (
        <a href={`mailto:${encodeURIComponent(profile.supportEmail).replace('%40', '@')}`}>
          {profile.supportEmail}
        </a>
      )}
      {links.map(({ label, value }) => (
        <a key={label} href={value} target="_blank" rel="noopener noreferrer">
          {label}
        </a>
      ))}
    </footer>
  );
}

function SocialLoginButton({
  logo,
  label,
  tone,
  tooltip,
  disabled = true,
  onClick
}: {
  logo?: BrandLogoRecord;
  label: string;
  tone: 'wecom' | 'feishu' | 'dingtalk';
  tooltip: string;
  disabled?: boolean;
  onClick?: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <span className="tm-login-social-tooltip" data-tooltip={tooltip} title={tooltip}>
      <SocialAuthButton
        htmlType="button"
        className={`tm-login-social-button tm-login-social-${tone}`}
        aria-label={`${label} - ${tooltip}`}
        disabled={disabled}
        onClick={onClick}
      >
        <BrandLogoAvatar
          logo={logo}
          label={label}
          className="tm-login-social-mark"
          imgClassName="tm-login-social-mark-img"
          fallbackClassName="tm-login-social-mark-fallback"
        />
        <span>{label}</span>
      </SocialAuthButton>
    </span>
  );
}

function resolveSocialProviders(config: PublicLoginConfig | null): PublicSocialProvider[] {
  if (!config) return [];
  if (Array.isArray(config.socialProviders) && config.socialProviders.length > 0) {
    return config.socialProviders.filter(
      (item): item is PublicSocialProvider =>
        item != null && (item.id === 'feishu' || item.id === 'dingtalk' || item.id === 'wecom')
    );
  }
  const fallback: PublicSocialProvider[] = [];
  if (config.feishuEnabled) {
    fallback.push({ id: 'feishu', ready: Boolean(config.feishuReady) });
  }
  if (config.dingtalkEnabled) {
    fallback.push({ id: 'dingtalk', ready: Boolean(config.dingtalkReady) });
  }
  if (config.wecomEnabled) {
    fallback.push({ id: 'wecom', ready: Boolean(config.wecomReady) });
  }
  return fallback;
}

function isFormValidationError(err: unknown): err is { errorFields: unknown[] } {
  return typeof err === 'object' && err !== null && 'errorFields' in err;
}
