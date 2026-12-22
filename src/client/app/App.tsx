import { useTodoNotificationNavigation } from '@keeco/plugins/todos/client/useTodoNotificationNavigation';
import { useFeishuTodoSync } from '@keeco/plugins/feishu/client';
import { readDesktopConnectionLink } from '@keeco/contracts';
import { useAuth } from '@keeco/shared/auth';
import {
  readStoredCustomThemeColor,
  customThemePreferenceChanged,
  readStoredThemePackageId,
  themePackagePreferenceChanged,
  writeStoredThemePackageId,
  writeCustomThemeColor
} from '@keeco/shared/theme';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { LoadFailureScope } from '@keeco/components/basic/LoadFailure';
import { enUS, zhCN } from '@keeco/components/basic/locales';
import { ProConfigProvider } from '@keeco/components/advanced/ProConfigProvider';
import { AuthChallengeProvider } from '@keeco/components/advanced/auth/AuthChallenge';
import { languageOptions, type LanguageCode } from '@keeco/shared/domain/i18n';
import {
  applyThemeToDocument,
  applyTypographyToDocument,
  coerceThemePackageId,
  createTypographyCssVars,
  defaultAppearanceFontId,
  defaultAppearanceFontSizeLevel,
  isThemeMode,
  normalizeAppearanceFontId,
  normalizeAppearanceFontSizeLevel,
  resolveAppearanceFontSizePx,
  resolveAppearanceFontStack,
  resolveThemeMode,
  themeClass,
  tooltipThemeComponents,
  type AppearanceFontId,
  type AppearanceFontSizeLevel,
  type ThemeCssVars,
  type ThemeMode,
  type ThemeSelectionId
} from '@keeco/shared/theme';
import { useBranding } from '@keeco/shared/branding';
import {
  App as AntApp,
  ComponentsProvider as ConfigProvider,
  Empty,
  theme as antdTheme
} from '@keeco/components/basic';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { RouteRecoveryOutlet } from '@keeco/components/basic/RouteErrorBoundary';
import { readHostBridge } from '../shared/host/hostBridge';
import { MobileDraftEntryContext, useMobileDraftEntry } from './useMobileDraftEntry';
import { HomeSelectionContext, SelectionPublisherContext, useHomeSelection } from './homeSelection';
import { useLocalResourceSync } from './desktop/useLocalResourceSync';
import { useMobileForm } from '../shared/hooks/useMobileForm';
import { useMobileViewport } from '../shared/hooks/useMobileViewport';
import ModelSetupGuide from './onboarding/ModelSetupGuide';
import { NativeBrowserPool } from './session/NativeBrowserPool';
import SessionCommandCatalog from './session/SessionCommandCatalog';
import { StartupScreen, useStartupNavigation } from './StartupScreen';
import { createAppChromeStyle, resolveAppThemePalette } from './siteConfig';
import { AppSitePreferencesContext } from './sitePreferences';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { RouteReturnProvider } from '@keeco/shared/hooks/useRouteReturn';
import { isMarketPath } from '@keeco/shared/menu/marketRoutes';
import { isSettingsManagedPath } from './settings/settingsNavigation';

const THEME_STORAGE_KEY = 'tlaic.app.themeMode';
const FONT_ID_STORAGE_KEY = 'tlaic.app.fontId';
const FONT_SIZE_STORAGE_KEY = 'tlaic.app.fontSize';
const ConnectionConfirmation = lazy(() =>
  import('@keeco/plugins/connections/client/ConnectionConfirmation').then((module) => ({
    default: module.ConnectionConfirmation
  }))
);
const antdLocaleMap = {
  'zh-CN': zhCN,
  'en-US': enUS
} satisfies Record<LanguageCode, typeof zhCN>;

function readStoredThemeMode(): ThemeMode {
  if (typeof window === 'undefined') return 'system';
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeMode(value) ? value : 'system';
  } catch {
    return 'system';
  }
}

function readStoredFontId(): AppearanceFontId {
  if (typeof window === 'undefined') return defaultAppearanceFontId;
  try {
    return (
      normalizeAppearanceFontId(window.localStorage.getItem(FONT_ID_STORAGE_KEY)) ??
      defaultAppearanceFontId
    );
  } catch {
    return defaultAppearanceFontId;
  }
}

function readStoredFontSize(): AppearanceFontSizeLevel {
  if (typeof window === 'undefined') return defaultAppearanceFontSizeLevel;
  try {
    return (
      normalizeAppearanceFontSizeLevel(window.localStorage.getItem(FONT_SIZE_STORAGE_KEY)) ??
      defaultAppearanceFontSizeLevel
    );
  } catch {
    return defaultAppearanceFontSizeLevel;
  }
}

function readSystemPrefersDark() {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );
}

function useSystemPrefersDark() {
  const [systemPrefersDark, setSystemPrefersDark] = useState(() => readSystemPrefersDark());

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = (event: MediaQueryListEvent) => setSystemPrefersDark(event.matches);

    setSystemPrefersDark(mediaQuery.matches);
    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, []);

  return systemPrefersDark;
}

/** App 应用根：ConfigProvider + Suspense + Outlet。 */
export default function AppRoot() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { selection, publish } = useHomeSelection();
  useLocalResourceSync(isLocalOwner(user) ? user.ownerId : undefined);
  const [desktopConnectionOrigin, setDesktopConnectionOrigin] = useState<string>();
  useStartupNavigation(useLocation().key, !!desktopConnectionOrigin);
  useTodoNotificationNavigation();
  useFeishuTodoSync();
  const draftEntry = useMobileDraftEntry(isLocalOwner(user) ? user : undefined);
  useEffect(
    () =>
      readHostBridge()?.onNavigate?.((path) => {
        const origin = readDesktopConnectionLink(path);
        if (origin) setDesktopConnectionOrigin((current) => current ?? origin);
        else if (path.startsWith('/') && !path.startsWith('//')) void navigate(path);
      }),
    [navigate]
  );
  useMobileViewport(useMobileForm());
  const { i18n } = useTranslation();
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => readStoredThemeMode());
  const [themePackageId, setThemePackageId] = useState<ThemeSelectionId>(() =>
    readStoredThemePackageId()
  );
  const [customThemeColor, setCustomThemeColor] = useState(() => readStoredCustomThemeColor());
  const [fontId, setFontId] = useState<AppearanceFontId>(() => readStoredFontId());
  const [fontSize, setFontSize] = useState<AppearanceFontSizeLevel>(() => readStoredFontSize());
  const systemPrefersDark = useSystemPrefersDark();
  const resolvedThemeMode = resolveThemeMode(themeMode, systemPrefersDark);
  const { profile: branding } = useBranding();
  const themePalette = useMemo(
    () =>
      resolveAppThemePalette(
        themePackageId,
        customThemeColor,
        resolvedThemeMode,
        branding.themeColor
      ),
    [branding.themeColor, customThemeColor, resolvedThemeMode, themePackageId]
  );
  const currentLanguage = languageOptions.some((option) => option.value === i18n.language)
    ? (i18n.language as LanguageCode)
    : 'zh-CN';

  useEffect(() => {
    const reloadPreference = (event: StorageEvent) => {
      const changed = (key: string) => event.key === null || event.key === key;
      if (changed(THEME_STORAGE_KEY)) setThemeMode(readStoredThemeMode());
      if (themePackagePreferenceChanged(event)) setThemePackageId(readStoredThemePackageId());
      if (customThemePreferenceChanged(event)) setCustomThemeColor(readStoredCustomThemeColor());
      if (changed(FONT_ID_STORAGE_KEY)) setFontId(readStoredFontId());
      if (changed(FONT_SIZE_STORAGE_KEY)) setFontSize(readStoredFontSize());
    };
    window.addEventListener('storage', reloadPreference);
    return () => window.removeEventListener('storage', reloadPreference);
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, themeMode);
    } catch {
      // Storage can be unavailable in private browsing; the live preference still applies.
    }
    void readHostBridge()
      ?.setStartupDark?.(themeMode === 'dark')
      .catch(() => {});
  }, [themeMode]);

  useEffect(() => {
    writeStoredThemePackageId(themePackageId);
  }, [themePackageId]);

  useEffect(() => {
    try {
      window.localStorage.setItem(FONT_ID_STORAGE_KEY, fontId);
    } catch {
      // Storage can be unavailable in private browsing; the live preference still applies.
    }
  }, [fontId]);

  useEffect(() => {
    try {
      window.localStorage.setItem(FONT_SIZE_STORAGE_KEY, String(fontSize));
    } catch {
      // Storage can be unavailable in private browsing; the live preference still applies.
    }
  }, [fontSize]);

  useEffect(() => {
    if (themePackageId === 'custom') return;
    const next = coerceThemePackageId(themePackageId, resolvedThemeMode);
    if (next !== themePackageId) setThemePackageId(next);
  }, [resolvedThemeMode, themePackageId]);

  useEffect(() => {
    document.documentElement.lang = currentLanguage;
  }, [currentLanguage]);

  const algorithms = useMemo(() => {
    return [resolvedThemeMode === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm];
  }, [resolvedThemeMode]);

  const themeCssVars = useMemo(
    () => createAppChromeStyle(themePalette, resolvedThemeMode),
    [resolvedThemeMode, themePalette]
  );
  useEffect(() => applyTypographyToDocument(fontId, fontSize), [fontId, fontSize]);

  const rootStyle = useMemo(
    () => ({ ...themeCssVars, ...createTypographyCssVars(fontId, fontSize) }),
    [themeCssVars, fontId, fontSize]
  );

  useEffect(() => {
    return applyThemeToDocument(themeCssVars as ThemeCssVars, resolvedThemeMode);
  }, [resolvedThemeMode, themeCssVars]);
  const shellClassName = `self-theme ${themeClass(resolvedThemeMode)}`;
  const isDarkTheme = resolvedThemeMode === 'dark';

  return (
    <ConfigProvider
      empty={{ image: Empty.PRESENTED_IMAGE_SIMPLE }}
      locale={antdLocaleMap[currentLanguage]}
      theme={{
        algorithm: algorithms,
        components: { ...(tooltipThemeComponents(resolvedThemeMode) ?? {}) },
        token: {
          colorPrimary: themePalette.primary,
          colorPrimaryHover: themeCssVars['--keeco-color-primary-hover'],
          colorPrimaryBg: themeCssVars['--keeco-color-primary-soft'],
          colorPrimaryBgHover: themeCssVars['--keeco-color-primary-soft'],
          colorPrimaryActive: themeCssVars['--keeco-color-primary-active'],
          colorPrimaryBorder: themeCssVars['--keeco-color-primary-border'],
          colorFillTertiary: themeCssVars['--keeco-color-bg-fill'],
          colorInfo: themePalette.info,
          colorSuccess: themePalette.success,
          colorWarning: themePalette.warning,
          colorError: themePalette.error,
          colorLink: themePalette.info,
          colorBgLayout: themeCssVars['--app-bg'],
          colorBgContainer: themeCssVars['--keeco-color-bg-container'],
          colorBgElevated: themeCssVars['--keeco-color-bg-elevated'],
          colorTextBase: themeCssVars['--keeco-color-text-body'],
          colorText: themeCssVars['--keeco-color-text-body'],
          colorTextHeading: themeCssVars['--keeco-color-text-heading'],
          colorTextSecondary: themeCssVars['--keeco-color-text-secondary'],
          colorTextDescription: themeCssVars['--keeco-color-text-secondary'],
          colorTextTertiary: themeCssVars['--keeco-color-text-tertiary'],
          colorTextQuaternary: themeCssVars['--keeco-color-text-tertiary'],
          colorBorder: themeCssVars['--keeco-color-border'],
          colorSplit: themeCssVars['--keeco-color-split'],
          fontFamily: resolveAppearanceFontStack(fontId),
          fontSize: resolveAppearanceFontSizePx(fontSize)
        }
      }}
    >
      <ProConfigProvider dark={isDarkTheme}>
        <AntApp>
          <AppSitePreferencesContext.Provider
            value={{
              themeMode,
              resolvedThemeMode,
              themePackageId,
              customThemeColor,
              fontId,
              fontSize,
              setThemeMode,
              setThemePackageId,
              setCustomThemeColor: (color) => {
                setCustomThemeColor(color);
                return writeCustomThemeColor(color);
              },
              setFontId,
              setFontSize
            }}
          >
            <div className={`app-root ${shellClassName}`} style={rootStyle}>
              <AuthChallengeProvider appearance={resolvedThemeMode}>
                <LoadFailureScope placement="overlay">
                  <Suspense fallback={null}>
                    <SelectionPublisherContext value={publish}>
                      <SlotOutlet name="application.runtime" owner={{ scopeKey: 'application' }} />
                    </SelectionPublisherContext>
                  </Suspense>
                </LoadFailureScope>
                <Suspense fallback={<StartupScreen />}>
                  <SessionCommandCatalog>
                    <RouteReturnProvider
                      scope={JSON.stringify([authSubjectId(user), user?.tenantId, user?.id])}
                      track={({ pathname }) =>
                        pathname === '/projects' ||
                        isSettingsManagedPath(pathname) ||
                        isMarketPath(pathname) ||
                        pathname === '/authorizations'
                      }
                    >
                      <HomeSelectionContext value={selection}>
                        <MobileDraftEntryContext value={draftEntry}>
                          <RouteRecoveryOutlet />
                        </MobileDraftEntryContext>
                      </HomeSelectionContext>
                    </RouteReturnProvider>
                  </SessionCommandCatalog>
                </Suspense>
                <NativeBrowserPool />
                <Suspense fallback={null}>
                  <ModelSetupGuide />
                  {desktopConnectionOrigin && isLocalOwner(user) && (
                    <ConnectionConfirmation
                      open
                      confirmService
                      connection={{ kind: 'service', origin: desktopConnectionOrigin }}
                      onClose={() => setDesktopConnectionOrigin(undefined)}
                    />
                  )}
                </Suspense>
              </AuthChallengeProvider>
            </div>
          </AppSitePreferencesContext.Provider>
        </AntApp>
      </ProConfigProvider>
    </ConfigProvider>
  );
}
