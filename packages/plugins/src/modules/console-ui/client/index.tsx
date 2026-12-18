import {
  readStoredCustomThemeColor,
  customThemePreferenceChanged,
  readStoredThemePackageId,
  themePackagePreferenceChanged,
  writeStoredThemePackageId
} from '@keeco/shared/theme';
import { enUS, zhCN } from '@keeco/components/basic/locales';
import {
  App as AntApp,
  ComponentsProvider as ConfigProvider,
  Empty,
  theme as antdTheme
} from '@keeco/components/basic';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Outlet, useLocation } from 'react-router-dom';
import { languageOptions, type LanguageCode } from '@keeco/shared/domain/i18n';
import {
  applyThemeToDocument,
  applyTypographyToDocument,
  coerceThemePackageId,
  createThemePackageCssVars,
  createThemeCssVars,
  customThemePalette,
  getCustomThemeHalf,
  createTypographyCssVars,
  defaultAppearanceFontId,
  defaultAppearanceFontSizeLevel,
  defaultThemePackageId,
  enterpriseConsoleTheme,
  getThemeHalf,
  isThemeMode,
  normalizeAppearanceFontId,
  normalizeAppearanceFontSizeLevel,
  resolveAppearanceFontSizePx,
  resolveThemeMode,
  themeClass,
  tooltipThemeComponents,
  resolveBrandAccent,
  platformBrandAccent,
  themePackagePalette,
  type AppearanceFontId,
  type AppearanceFontSizeLevel,
  type ThemeMode,
  type ThemeSelectionId
} from '@keeco/shared/theme';
import { BrandLoading } from '@keeco/components/basic';
import { defaultBrandingProfile, useBranding } from '@keeco/shared/branding';
import { canonicalAdminPathname } from '@keeco/shared/menu/consoleRoutes';
import { AdminSitePreferencesContext } from './sitePreferences';

// Appearance is owned by the user-home settings surface. Every console reads
// the same persisted keys and no longer maintains console-specific choices.
const THEME_STORAGE_KEY = 'tlaic.app.themeMode';
const FONT_ID_STORAGE_KEY = 'tlaic.app.fontId';
const FONT_SIZE_STORAGE_KEY = 'tlaic.app.fontSize';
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

/**
 * Admin 应用根。仅负责：
 *   - AntD ConfigProvider（主题、token）
 *   - 全局主题模式、主题包与自定义颜色偏好
 *   - 全局字体与字号偏好
 *   - Suspense fallback
 *   - 渲染当前路由的 Outlet
 */
export default function AdminApp() {
  const { i18n } = useTranslation();
  const { profile: branding } = useBranding();
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => readStoredThemeMode());
  const [themePackageId, setThemePackageId] = useState<ThemeSelectionId>(() =>
    readStoredThemePackageId()
  );
  const [customThemeColor, setCustomThemeColor] = useState(readStoredCustomThemeColor);
  const [fontId, setFontId] = useState<AppearanceFontId>(() => readStoredFontId());
  const [fontSize, setFontSize] = useState<AppearanceFontSizeLevel>(() => readStoredFontSize());
  const systemPrefersDark = useSystemPrefersDark();
  const resolvedThemeMode = resolveThemeMode(themeMode, systemPrefersDark);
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

  const [reducedMotion] = useState(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
  const algorithms = useMemo(() => {
    return [resolvedThemeMode === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm];
  }, [resolvedThemeMode]);

  const path = canonicalAdminPathname(useLocation().pathname);
  const tenantConsole = /^\/tenant(?:\/|$)/.test(path);
  const management = /^\/(?:tenant|center)(?:\/|$)/.test(path);
  const platformAccent = /^\/center(?:\/|$)/.test(path)
    ? platformBrandAccent(branding, defaultBrandingProfile)
    : undefined;
  const consoleTheme = useMemo(
    () =>
      management && themePackageId === defaultThemePackageId
        ? enterpriseConsoleTheme(resolvedThemeMode, platformAccent)
        : undefined,
    [management, resolvedThemeMode, themePackageId, platformAccent]
  );
  const themeCssVars = useMemo(
    () =>
      consoleTheme?.cssVars ??
      (themePackageId === 'custom'
        ? createThemeCssVars(
            customThemePalette(customThemeColor, resolvedThemeMode),
            resolvedThemeMode
          )
        : createThemePackageCssVars(
            themePackageId,
            resolvedThemeMode,
            themePackageId === 'default' ? branding.themeColor : undefined
          )),
    [consoleTheme, branding.themeColor, resolvedThemeMode, themePackageId, customThemeColor]
  );

  const typographyCssVars = useMemo(
    () => ({
      ...createTypographyCssVars(fontId, fontSize),
      '--keeco-font-family': '"KeeCo Noto Sans SC", sans-serif'
    }),
    [fontId, fontSize]
  );

  useEffect(() => applyTypographyToDocument(fontId, fontSize), [fontId, fontSize]);

  const rootStyle = useMemo(
    () => ({ ...themeCssVars, ...typographyCssVars }),
    [themeCssVars, typographyCssVars]
  );

  useEffect(
    () => applyThemeToDocument(themeCssVars, resolvedThemeMode),
    [resolvedThemeMode, themeCssVars]
  );

  const themeHalf =
    themePackageId === 'custom'
      ? getCustomThemeHalf(customThemeColor, resolvedThemeMode)
      : getThemeHalf(themePackageId, resolvedThemeMode);
  const themePalette = useMemo(() => {
    if (consoleTheme) return consoleTheme.palette;
    const palette =
      themePackageId === 'custom'
        ? customThemePalette(customThemeColor, resolvedThemeMode)
        : themePackagePalette(themePackageId, resolvedThemeMode);
    if (themePackageId !== 'default') return palette;
    const primary = resolveBrandAccent(branding.themeColor, palette.primary);
    return primary === palette.primary ? palette : { ...palette, primary, info: primary };
  }, [consoleTheme, branding.themeColor, customThemeColor, resolvedThemeMode, themePackageId]);
  const adminTokens = consoleTheme?.surfaces ?? themeHalf.surfaces;
  const fontFamily = '"KeeCo Noto Sans SC", sans-serif';
  const fontSizePx = resolveAppearanceFontSizePx(fontSize);

  return (
    <ConfigProvider
      density="management"
      modal={
        management
          ? {
              classNames: ({ props }) => ({
                wrapper: props.open ? 'enterprise-modal-open' : '',
                container: 'enterprise-modal-panel',
                header: 'enterprise-modal-heading',
                title: 'enterprise-modal-title',
                close: 'enterprise-modal-close',
                body: 'enterprise-modal-body',
                footer: 'enterprise-modal-actions',
                mask: 'enterprise-backdrop'
              })
            }
          : undefined
      }
      drawer={
        management
          ? {
              classNames: {
                section: 'enterprise-drawer-panel',
                header: 'enterprise-drawer-heading',
                title: 'enterprise-drawer-title',
                close: 'enterprise-drawer-close',
                body: 'enterprise-drawer-body',
                footer: 'enterprise-drawer-actions',
                mask: 'enterprise-backdrop'
              }
            }
          : undefined
      }
      empty={{ image: Empty.PRESENTED_IMAGE_SIMPLE }}
      locale={antdLocaleMap[currentLanguage]}
      variant="outlined"
      theme={{
        algorithm: algorithms,
        components: {
          Tag: {
            colorInfo: themeCssVars['--keeco-color-progress'],
            colorInfoBg: themeCssVars['--keeco-color-progress-soft'],
            colorInfoBorder: themeCssVars['--keeco-color-progress-border'],
            colorInfoText: themeCssVars['--keeco-color-progress-on-soft']
          },
          Badge: { colorInfo: themeCssVars['--keeco-color-progress'] },
          Alert: {
            colorInfo: themeCssVars['--keeco-color-progress'],
            colorInfoBg: themeCssVars['--keeco-color-progress-soft'],
            colorInfoBorder: themeCssVars['--keeco-color-progress-border']
          },
          ...(tooltipThemeComponents(resolvedThemeMode) ?? {}),
          ...(tenantConsole && {
            Table: { headerSplitColor: 'transparent', headerBorderRadius: 0 }
          }),
          Menu: {
            itemSelectedBg: themeCssVars['--keeco-color-primary-soft'],
            itemSelectedColor: themePalette.primary,
            itemHoverBg: adminTokens.bgFill,
            itemColor: management ? adminTokens.textBody : adminTokens.textSecondary,
            itemHoverColor: adminTokens.textHeading,
            subMenuItemBg: tenantConsole ? 'transparent' : adminTokens.bgContainer,
            itemBg: adminTokens.bgContainer,
            itemBorderRadius: management ? 11 : 8,
            subMenuItemBorderRadius: management ? 11 : 8,
            itemHeight: management ? 42 : 40,
            itemMarginInline: 0,
            itemMarginBlock: management ? 5 : 2,
            iconSize: management ? 18 : 16,
            iconMarginInlineEnd: management ? 12 : 10,
            itemPaddingInline: 10,
            activeBarBorderWidth: 0
          }
        },
        token: {
          motion: !reducedMotion,
          motionDurationFast: '0.12s',
          motionDurationMid: '0.2s',
          motionDurationSlow: '0.28s',
          colorPrimary: themePalette.primary,
          colorPrimaryBg: themeCssVars['--keeco-color-primary-soft'],
          colorPrimaryBgHover: themeCssVars['--keeco-color-primary-soft'],
          colorInfo: themePalette.info,
          colorSuccess: themePalette.success,
          colorWarning: themePalette.warning,
          colorError: themePalette.error,
          colorLink: themePalette.info,
          colorBgLayout: adminTokens.bgContainer,
          colorBgContainer: adminTokens.bgContainer,
          colorBgElevated: adminTokens.bgElevated,
          colorFillTertiary: adminTokens.bgFill,
          colorTextBase: adminTokens.textHeading,
          colorTextHeading: adminTokens.textHeading,
          colorText: adminTokens.textBody,
          colorTextSecondary: adminTokens.textSecondary,
          colorTextDescription: adminTokens.textSecondary,
          colorBorder: adminTokens.border,
          colorSplit: adminTokens.split,
          fontFamily,
          fontSize: fontSizePx
        }
      }}
    >
      <AntApp>
        <AdminSitePreferencesContext.Provider
          value={{
            themeMode,
            resolvedThemeMode,
            themePackageId,
            customThemeColor,
            fontId,
            fontSize,
            setThemeMode,
            setThemePackageId,
            setFontId,
            setFontSize
          }}
        >
          <div className={`app-theme ${themeClass(resolvedThemeMode)}`} style={rootStyle}>
            <Suspense fallback={<BrandLoading />}>
              <Outlet />
            </Suspense>
          </div>
        </AdminSitePreferencesContext.Provider>
      </AntApp>
    </ConfigProvider>
  );
}
