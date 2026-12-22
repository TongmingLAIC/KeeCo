import { App } from '@keeco/components/basic/index';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  clearSessionHint,
  onAuthChallenge,
  type AuthChallengeReason
} from '@keeco/shared/api/session';
import type { ResolvedThemeMode } from '@keeco/shared/theme';
import { LOGIN_INTENT_QUERY } from '@keeco/shared/auth/loginFlow';
import { LoginDialog } from '@keeco/components/advanced/auth/LoginDialog';
import { useAuth } from '@keeco/shared/auth/useCurrentUser';
import { AuthChallengeContext } from '@keeco/shared/auth/authChallengeContext';

export function AuthChallengeProvider({
  appearance = 'dark',
  children
}: {
  appearance?: ResolvedThemeMode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { modal } = App.useApp();
  const { user, status } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [loginOpen, setLoginOpen] = useState(false);
  const expiryPrompt = useRef<ReturnType<typeof modal.warning> | null>(null);
  const loginOpenRef = useRef(false);

  const closeLogin = useCallback(() => {
    loginOpenRef.current = false;
    setLoginOpen(false);
  }, []);

  const openLogin = useCallback(() => {
    loginOpenRef.current = true;
    setLoginOpen(true);
  }, []);

  const requestLogin = useCallback(
    (reason: AuthChallengeReason | 'manual' = 'manual') => {
      if (loginOpenRef.current || expiryPrompt.current) return;

      if (reason === 'expired') {
        clearSessionHint();
        const resume = () => {
          if (expiryPrompt.current !== prompt) return;
          expiryPrompt.current = null;
          openLogin();
        };
        const prompt = modal.warning({
          title: t('auth.sessionExpired'),
          content: t('auth.sessionExpiredDescription'),
          okText: t('auth.sessionExpiredOk'),
          okButtonProps: { variant: 'solid' },
          centered: true,
          onOk: resume,
          afterClose: resume
        });
        expiryPrompt.current = prompt;
        return;
      }

      openLogin();
    },
    [modal, openLogin, t]
  );

  useEffect(() => onAuthChallenge((reason) => requestLogin(reason)), [requestLogin]);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get(LOGIN_INTENT_QUERY) !== '1' || status === 'loading') return;
    if (status === 'unauthenticated') requestLogin('manual');
    params.delete(LOGIN_INTENT_QUERY);
    const nextSearch = params.toString();
    navigate(
      {
        pathname: location.pathname,
        search: nextSearch ? `?${nextSearch}` : '',
        hash: location.hash
      },
      { replace: true, state: location.state }
    );
  }, [location, navigate, requestLogin, status]);

  useEffect(() => {
    if (status !== 'authenticated' || !user) return;
    const prompt = expiryPrompt.current;
    expiryPrompt.current = null;
    prompt?.destroy();
    closeLogin();
  }, [closeLogin, status, user]);

  const value = useMemo(
    () => ({ loginOpen, requestLogin, closeLogin }),
    [closeLogin, loginOpen, requestLogin]
  );

  return (
    <AuthChallengeContext.Provider value={value}>
      {children}
      <LoginDialog appearance={appearance} open={loginOpen} onClose={closeLogin} />
    </AuthChallengeContext.Provider>
  );
}
export type { AuthChallengeValue } from '@keeco/shared/auth/authChallengeContext';
