import { createContext, useContext } from 'react';
import {
  defaultAppearanceFontId,
  defaultAppearanceFontSizeLevel,
  defaultThemePackageId,
  defaultCustomThemeColor,
  type AppearanceFontId,
  type AppearanceFontSizeLevel,
  type ResolvedThemeMode,
  type ThemeMode,
  type ThemeSelectionId
} from '@keeco/shared/theme';

export interface AdminSitePreferences {
  themeMode: ThemeMode;
  resolvedThemeMode: ResolvedThemeMode;
  themePackageId: ThemeSelectionId;
  customThemeColor: string;
  fontId: AppearanceFontId;
  fontSize: AppearanceFontSizeLevel;
  setThemeMode: (themeMode: ThemeMode) => void;
  setThemePackageId: (themePackageId: ThemeSelectionId) => void;
  setFontId: (fontId: AppearanceFontId) => void;
  setFontSize: (fontSize: AppearanceFontSizeLevel) => void;
}

export const AdminSitePreferencesContext = createContext<AdminSitePreferences>({
  themeMode: 'system',
  resolvedThemeMode: 'light',
  themePackageId: defaultThemePackageId,
  customThemeColor: defaultCustomThemeColor,
  fontId: defaultAppearanceFontId,
  fontSize: defaultAppearanceFontSizeLevel,
  setThemeMode: () => undefined,
  setThemePackageId: () => undefined,
  setFontId: () => undefined,
  setFontSize: () => undefined
});

export function useAdminSitePreferences() {
  return useContext(AdminSitePreferencesContext);
}
