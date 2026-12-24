import { lazy, Suspense, useState } from 'react';
import { BrandLoading } from '@keeco/components/basic/BrandLoading';
import { useQuery } from '@tanstack/react-query';
import { useLocation, useMatches, useSearchParams } from 'react-router-dom';
import { useAuth } from '@keeco/shared/auth';
import {
  checkModelReadiness,
  startupModelKey,
  dismissStartupSetup,
  startupSetupDismissed
} from './modelReadiness';
import { authSubjectId } from '@keeco/shared/auth/subject';

const PersonalWelcomeFlow = lazy(() =>
  import('./PersonalWelcomeFlow').then(({ PersonalWelcomeFlow }) => ({
    default: PersonalWelcomeFlow
  }))
);

export default function ModelSetupGuide() {
  const { user, status } = useAuth();
  const subjectKey = authSubjectId(user);
  const matches = useMatches();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const modelSettings = ['/settings/models', '/profile/model-access', '/market/models'].includes(
    location.pathname
  );
  if (
    location.pathname === '/welcome' ||
    location.pathname === '/settings' ||
    location.pathname.startsWith('/memory') ||
    location.pathname === '/profile/devices' ||
    (modelSettings && params.get('setup') !== 'model') ||
    ((location.pathname === '/' || location.pathname === '/desktop') && params.has('homeDevice')) ||
    (location.pathname.startsWith('/session/') &&
      ['device', 'pairing', 'grant'].some((key) => params.has(key))) ||
    /^\/(?:tenant|admin|enterprise|device)(?:\/|$)/.test(location.pathname)
  )
    return null;
  const explicit = modelSettings && params.get('setup') === 'model';
  // The shared composer owns first-setup prompting and recovery without replacing
  // its draft or navigation. This global entry only handles explicit setup links.
  if (!explicit) return null;
  const appSurface = matches.some(
    (match) => (match.handle as { surface?: string } | undefined)?.surface === 'app'
  );
  if (
    status !== 'authenticated' ||
    !subjectKey ||
    (!appSurface && !explicit) ||
    user?.passwordChangeRequired
  )
    return null;
  return (
    <SetupGate
      key={subjectKey}
      storageKey={subjectKey}
      explicit={explicit}
      onCloseExplicit={() => {
        const next = new URLSearchParams(params);
        next.delete('setup');
        setParams(next, { replace: true, state: location.state });
      }}
    />
  );
}

export function SetupGate({
  storageKey,
  explicit,
  onCloseExplicit
}: {
  storageKey: string;
  tenantId?: string;
  explicit: boolean;
  onCloseExplicit(): void;
}) {
  const query = useQuery({
    queryKey: startupModelKey(storageKey),
    queryFn: () => checkModelReadiness(),
    // Once per app/query-client lifetime, never on focus or route navigation.
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  });
  const [dismissed, setDismissed] = useState(false);
  const [started, setStarted] = useState(false);
  const close = () => {
    setDismissed(true);
    setStarted(false);
    // Keep a dismissal for this application lifetime only. Next launch checks again.
    dismissStartupSetup(storageKey);
    if (explicit) onCloseExplicit();
  };
  if (
    !explicit &&
    (dismissed ||
      startupSetupDismissed(storageKey) ||
      (!started && query.data?.status === 'available'))
  )
    return null;
  if (!explicit && query.isPending) return null;
  return (
    <Suspense fallback={<BrandLoading />}>
      <PersonalWelcomeFlow
        dialog
        signedIn
        storageKey={storageKey}
        checkingModels={query.isFetching}
        modelState={
          explicit && (query.isPending || query.data?.status === 'available')
            ? 'empty'
            : query.isError
              ? 'error'
              : query.isPending
                ? 'loading'
                : (query.data?.status ?? 'empty')
        }
        initialStep={explicit || query.data?.status === 'unavailable' ? 'model' : 'choice'}
        onDismiss={close}
        onStart={close}
        onInteract={() => setStarted(true)}
        onRetryModels={async () => {
          await query.refetch();
        }}
      />
    </Suspense>
  );
}
