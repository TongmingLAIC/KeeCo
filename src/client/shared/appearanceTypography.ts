import type { CSSProperties } from 'react';
import { THEME_CHANGE_EVENT } from './themeDom';

export type AppearanceFontId = 'heiti' | 'yahei' | 'songti';
export type AppearanceFontSizeLevel = 1 | 2 | 3 | 4;
export type AppearanceDensity = 'comfortable' | 'default' | 'compact';
export type AppearanceRadius = 'small' | 'medium' | 'large';

export interface AppearanceFontPackage {
  id: AppearanceFontId;
  labelKey: string;
  stack: string;
}

export const defaultAppearanceFontId: AppearanceFontId = 'yahei';
export const defaultAppearanceFontSizeLevel: AppearanceFontSizeLevel = 2;

export const appearanceFontIds: AppearanceFontId[] = ['heiti', 'yahei', 'songti'];

export const appearanceFontPackages: Record<AppearanceFontId, AppearanceFontPackage> = {
  heiti: {
    id: 'heiti',
    labelKey: 'settings.appearance.fonts.heiti',
    stack: '"SimHei", "Heiti SC", "STHeiti", "Noto Sans SC", sans-serif'
  },
  yahei: {
    id: 'yahei',
    labelKey: 'settings.appearance.fonts.yahei',
    stack: '"Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif'
  },
  songti: {
    id: 'songti',
    labelKey: 'settings.appearance.fonts.songti',
    stack: '"SimSun", "Songti SC", "STSong", "Noto Serif SC", serif'
  }
};

export const appearanceFontSizeLevels: AppearanceFontSizeLevel[] = [1, 2, 3, 4];

const appearanceFontSizePxMap: Record<AppearanceFontSizeLevel, number> = {
  1: 12,
  2: 14,
  3: 16,
  4: 18
};

export function isAppearanceFontId(value: unknown): value is AppearanceFontId {
  return typeof value === 'string' && appearanceFontIds.includes(value as AppearanceFontId);
}

export function isAppearanceFontSizeLevel(value: unknown): value is AppearanceFontSizeLevel {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    appearanceFontSizeLevels.includes(value as AppearanceFontSizeLevel)
  );
}

export function normalizeAppearanceFontId(value: unknown): AppearanceFontId | undefined {
  return isAppearanceFontId(value) ? value : undefined;
}

export function normalizeAppearanceFontSizeLevel(
  value: unknown
): AppearanceFontSizeLevel | undefined {
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return isAppearanceFontSizeLevel(parsed) ? parsed : undefined;
  }
  return isAppearanceFontSizeLevel(value) ? value : undefined;
}

export function resolveAppearanceFontStack(fontId: AppearanceFontId = defaultAppearanceFontId) {
  return (
    appearanceFontPackages[fontId]?.stack ?? appearanceFontPackages[defaultAppearanceFontId].stack
  );
}

export function resolveAppearanceFontSizePx(
  level: AppearanceFontSizeLevel = defaultAppearanceFontSizeLevel
) {
  return appearanceFontSizePxMap[level] ?? appearanceFontSizePxMap[defaultAppearanceFontSizeLevel];
}

/** UI chrome role sizes: labels sit between caption and body, sections step
    above body, process text matches labels. Reading content keeps its own
    comfortable rhythm. */
export function createInterfaceTypeScale(body: number) {
  return {
    body,
    caption: Math.max(12, body - 2),
    label: Math.max(12, body - 1),
    section: body + 2,
    title: body + 6
  };
}

export function createTypographyCssVars(
  fontId: AppearanceFontId = defaultAppearanceFontId,
  level: AppearanceFontSizeLevel = defaultAppearanceFontSizeLevel
): CSSProperties {
  const fontSizePx = resolveAppearanceFontSizePx(level);
  const fontFamily = resolveAppearanceFontStack(fontId);
  const type = createInterfaceTypeScale(fontSizePx);
  return {
    '--keeco-font-family': fontFamily,
    '--keeco-font-size': `${fontSizePx}px`,
    '--keeco-font-size-scale': String(fontSizePx / appearanceFontSizePxMap[2]),
    '--keeco-font-content': `${fontSizePx + 1}px`,
    '--keeco-leading-content': `${fontSizePx + 12}px`,
    '--keeco-font-control': `${fontSizePx}px`,
    '--keeco-leading-control': `${fontSizePx + 6}px`,
    '--keeco-font-process': `${type.label}px`,
    '--keeco-leading-process': `${fontSizePx + 10}px`,
    '--keeco-font-caption': `${type.caption}px`,
    '--keeco-leading-caption': `${Math.max(18, fontSizePx + 4)}px`,
    '--keeco-font-label': `${type.label}px`,
    '--keeco-leading-label': `${fontSizePx + 8}px`,
    '--keeco-font-body': `${fontSizePx}px`,
    '--keeco-leading-body': `${fontSizePx + 8}px`,
    '--keeco-font-section': `${type.section}px`,
    '--keeco-leading-section': `${fontSizePx + 8}px`,
    '--keeco-font-title': `${type.title}px`,
    '--keeco-leading-title': `${fontSizePx + 14}px`,
    '--keeco-font-display': `${fontSizePx + 10}px`,
    '--keeco-leading-display': `${fontSizePx + 18}px`,
    fontFamily,
    fontSize: `${fontSizePx}px`
  } as CSSProperties;
}

/** Publish to the document so body portals and rem-based UI follow the same preference. */
export function applyTypographyToDocument(
  fontId: AppearanceFontId,
  level: AppearanceFontSizeLevel,
  targetDocument: Document = document
): () => void {
  const root = targetDocument.documentElement;
  const vars = createTypographyCssVars(fontId, level);
  const values: Record<string, string> = Object.fromEntries(
    Object.entries(vars)
      .filter(([key]) => key.startsWith('--'))
      .map(([key, value]) => [key, String(value)])
  );
  values['font-family'] = resolveAppearanceFontStack(fontId);
  values['font-size'] = `${(16 * resolveAppearanceFontSizePx(level)) / 14}px`;
  const previous = Object.entries(values).map(([key]) => [
    key,
    root.style.getPropertyValue(key),
    root.style.getPropertyPriority(key)
  ]);
  for (const [key, value] of Object.entries(values)) root.style.setProperty(key, value);
  targetDocument.defaultView?.dispatchEvent(new Event(THEME_CHANGE_EVENT));
  return () => {
    for (const [key, value, priority] of previous) {
      if (value) root.style.setProperty(key, value, priority);
      else root.style.removeProperty(key);
    }
  };
}
