import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useReducer,
  useState,
  type ReactNode
} from 'react';
import { createPortal } from 'react-dom';
import { readNativeBridgeCarrier } from '@keeco/contracts/mobile-native-bridge';
import { StartupPoster } from '@keeco/components/basic/StartupPoster';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { performMobileDeviceAction } from '@keeco/shared/api/mobileDevice';
import { useNativeBackIntentController } from '@keeco/shared/hooks/useNativeBackIntent';
import { isStartupEntry, startupPromotion } from './startupPromotion';

const DismissStartup = createContext<(() => void) | undefined>(undefined);
const PosterShown = createContext(false);

export function useStartupNavigation(key: string, interrupted: boolean) {
  const dismiss = useContext(DismissStartup);
  const [initialKey] = useState(key);
  useLayoutEffect(() => {
    if (interrupted || initialKey !== key || !isStartupEntry()) dismiss?.();
  }, [dismiss, interrupted, initialKey, key]);
}

export function StartupScreen() {
  useInterfaceLanguage();
  const covered = useContext(DismissStartup);
  const shown = useContext(PosterShown);
  if (covered) return null;
  if (shown)
    return (
      <div className="keeco-workspace-pending" role="status" aria-label={interfaceCopy('加载中')}>
        <div className="keeco-pending-navigation" aria-hidden="true" />
        <div className="keeco-pending-composer" aria-hidden="true" />
      </div>
    );
  return (
    <div
      className="keeco-workspace-pending"
      role="status"
      aria-label={interfaceCopy('正在打开工作区')}
    >
      <div className="keeco-pending-navigation" aria-hidden="true" />
      <div className="keeco-pending-content" aria-hidden="true">
        <span className="keeco-pending-mark" />
        <span className="keeco-pending-status">{interfaceCopy('正在打开工作区')}</span>
      </div>
      <div className="keeco-pending-composer" aria-hidden="true" />
    </div>
  );
}

// The poster gate keeps the full-screen brand splash so the native poster
// replaces the same visual instead of appearing over a half-drawn workspace.
function StartupLogoScreen() {
  useInterfaceLanguage();
  return (
    <div className="keeco-startup" role="status" aria-label={interfaceCopy('正在打开工作区')}>
      <span className="keeco-startup-mark" aria-hidden="true" />
    </div>
  );
}

export function StartupFailure() {
  useInterfaceLanguage();
  const dismiss = useContext(DismissStartup);
  useLayoutEffect(() => dismiss?.(), [dismiss]);
  return (
    <main className="keeco-startup-failure">
      <span>{interfaceCopy('页面加载失败')}</span>
      <a href={location.href}>{interfaceCopy('重新加载')}</a>
    </main>
  );
}

type Poster = NonNullable<Awaited<ReturnType<typeof startupPromotion>>>;

export function prepareStartup(language: string) {
  if (language !== 'zh-CN' || !isStartupEntry()) return;
  const native = readNativeBridgeCarrier() !== null;
  return startupPromotion(native)
    ?.then(async (candidate) => {
      if (!candidate) return;
      const image = new Image();
      image.fetchPriority = 'high';
      image.src = candidate.image;
      await image.decode();
      return { ...candidate, native };
    })
    .catch(() => undefined);
}

export function ColdStartupScreen({
  children,
  banner
}: {
  children: ReactNode;
  banner: ReturnType<typeof prepareStartup>;
}) {
  const language = useInterfaceLanguage();
  const [poster, setPoster] = useState<Poster & { native: boolean }>();
  const [dismissed, dismiss] = useReducer(() => true, false);
  const active = !!banner && !dismissed && language === 'zh-CN';
  useNativeBackIntentController();

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(dismiss, 1500);
    void banner.then((candidate) => {
      if (signal.aborted) return;
      window.clearTimeout(timer);
      if (!candidate || !isStartupEntry() || !navigator.onLine || !candidate.claim())
        return dismiss();
      setPoster(candidate);
    });
    window.addEventListener('offline', dismiss, { signal });
    window.addEventListener('pagehide', dismiss, { signal });
    window.addEventListener('popstate', dismiss, { signal });
    document.addEventListener('visibilitychange', dismiss, { signal });
    window.matchMedia('(orientation: portrait)').addEventListener('change', dismiss, { signal });
    window
      .matchMedia('(prefers-color-scheme: dark)')
      .addEventListener('change', dismiss, { signal });
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, banner]);

  function openMobile(url: string) {
    void performMobileDeviceAction('browser.open', { url }).catch(dismiss);
  }

  return (
    <>
      <DismissStartup.Provider value={active ? dismiss : undefined}>
        <PosterShown.Provider value={!!poster}>
          <div style={{ display: 'contents' }} inert={active} aria-hidden={active || undefined}>
            {children}
          </div>
        </PosterShown.Provider>
      </DismissStartup.Provider>
      {active &&
        createPortal(
          <div className="keeco-startup-layer">
            {poster ? (
              <StartupPoster
                poster={poster}
                onOpen={poster.native ? openMobile : undefined}
                onDismiss={dismiss}
              />
            ) : (
              <StartupLogoScreen />
            )}
          </div>,
          document.body
        )}
    </>
  );
}
