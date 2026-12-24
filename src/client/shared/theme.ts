export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedThemeMode = 'light' | 'dark';
export type ThemeColorRole = 'primary' | 'info' | 'success' | 'warning' | 'error';
export type ThemeSemanticRole = ThemeColorRole | 'model' | 'runtime';
export type ThemePalette = Record<ThemeColorRole, string>;
export type ThemeCssVars = Record<`--${string}`, string>;
export type ThemePackageId =
  | 'default'
  | 'deepsea'
  | 'sunshine'
  | 'forest'
  | 'dusk'
  | 'porcelain'
  | 'starry'
  | 'aurora'
  | 'amber'
  | 'cyan'
  | 'pink'
  | 'bluegray'
  | 'black'
  | 'red'
  | 'yellow'
  | 'purple';
export type ThemeSelectionId = ThemePackageId | 'custom';

export type ThemeSurfaceTokens = {
  bgLayout: string;
  bgContainer: string;
  bgElevated: string;
  bgFill: string;
  textHeading: string;
  textBody: string;
  textSecondary: string;
  textTertiary: string;
  border: string;
  split: string;
  shadowCard: string;
  shadowPopup: string;
  shadowModal: string;
};

export type ThemeSemanticBases = Record<ThemeSemanticRole, string>;

export type ThemeHalf = {
  surfaces: ThemeSurfaceTokens;
  semanticBases: ThemeSemanticBases;
};

export type ThemePackageAvailability = readonly ResolvedThemeMode[];

export type ThemePackage = {
  id: ThemePackageId;
  labelKey: string;
  /** Which resolved modes this package may be selected in. */
  availability: ThemePackageAvailability;
  light: ThemeHalf;
  dark: ThemeHalf;
};

export type ThemeSemanticScale = {
  base: string;
  hover: string;
  active: string;
  soft: string;
  border: string;
  onSoft: string;
  muted: string;
};

export const themeOptions: Array<{ labelKey: string; value: ThemeMode }> = [
  { labelKey: 'theme.system', value: 'system' },
  { labelKey: 'theme.light', value: 'light' },
  { labelKey: 'theme.dark', value: 'dark' }
];

export const themeColorRoles: Array<{ labelKey: string; role: ThemeColorRole }> = [
  { labelKey: 'theme.colors.primary', role: 'primary' },
  { labelKey: 'theme.colors.info', role: 'info' },
  { labelKey: 'theme.colors.success', role: 'success' },
  { labelKey: 'theme.colors.warning', role: 'warning' },
  { labelKey: 'theme.colors.error', role: 'error' }
];

export const themePackageIds: ThemePackageId[] = [
  'black',
  'red',
  'sunshine',
  'yellow',
  'forest',
  'cyan',
  'default',
  'purple',
  'deepsea',
  'dusk',
  'porcelain',
  'starry',
  'aurora',
  'amber',
  'pink',
  'bluegray'
];

/** Keep surfaces neutral while shared controls and resource avatars use the theme accent. */
export const productPrimaryBase: Record<ResolvedThemeMode, string> = {
  light: '#3264d6',
  dark: '#3264d6'
};
export const defaultCustomThemeColor = productPrimaryBase.light;
const monochromeTagBase: Record<ResolvedThemeMode, string> = {
  light: '#3d6193',
  dark: '#9cb9e2'
};
const grayscaleHex = /^#([0-9a-f]{2})\1\1$/i;

/** Older package ids remapped so stored preferences keep working. */
export const legacyThemePackageAliases: Record<string, ThemePackageId> = {
  ocean: 'deepsea',
  beach: 'deepsea',
  sunset: 'dusk',
  violet: 'porcelain',
  slate: 'default',
  mist: 'default',
  graphite: 'default'
};

/**
 * Theme design rules:
 * - Between packages: differentiate via primary (+ subtle layout tint / dark base hue).
 * - Within a package: keep surfaces/text/borders near-neutral and low-contrast;
 *   success/warning stay shared across packages.
 * - Platform-fixed reds (never themed by package):
 *   - error  = status / system failure (Alert, Tag, Form validate, unhealthy)
 *   - danger = destructive action (delete, revoke, logout, high-impact confirm)
 */
/** Status red — failures and abnormal states. */
export const fixedErrorBase: Record<ResolvedThemeMode, string> = {
  light: '#f5222d',
  dark: '#ff4d4f'
};

/** Action red — intentional destructive controls; slightly deeper than status. */
export const fixedDangerBase: Record<ResolvedThemeMode, string> = {
  light: '#dc2626',
  dark: '#f87171'
};

/**
 * Lifecycle state palette bases (product-wide functional colors, never
 * page-private): blue-gray for 未启动/未授权, neutral for 未安装. Running
 * reuses the shared success floor and degraded the shared warning floor, so
 * every mode derives soft/border/on values through the same AA-checked scale.
 */
export const stateIdleBase: Record<ResolvedThemeMode, string> = {
  light: '#64748b',
  dark: '#8fa3bd'
};
export const stateAbsentBase: Record<ResolvedThemeMode, string> = {
  light: '#71717a',
  dark: '#a1a1aa'
};

/** @deprecated Use fixedErrorBase / fixedDangerBase; kept for older imports. */
export const fixedDangerRed = fixedDangerBase;

const sharedStatusLight: Pick<ThemeSemanticBases, 'success' | 'warning' | 'error'> = {
  success: '#22c55e',
  warning: '#fa8c16',
  error: fixedErrorBase.light
};

const sharedStatusDark: Pick<ThemeSemanticBases, 'success' | 'warning' | 'error'> = {
  success: '#34d399',
  warning: '#fbbf24',
  error: fixedErrorBase.dark
};

/** Neutral text + soft edges shared by all light packages (within-theme cohesion). */
const lightNeutralChrome = {
  bgContainer: '#ffffff',
  bgElevated: '#ffffff',
  textHeading: '#171717',
  textBody: '#171717',
  textSecondary: '#5c5c5c',
  textTertiary: '#707070',
  border: '#d4d4d4',
  split: '#e5e5e5',
  shadowCard: '0 1px 2px rgba(0, 0, 0, 0.04)',
  shadowPopup: '0 4px 12px rgba(0, 0, 0, 0.06)',
  shadowModal: '0 8px 24px rgba(0, 0, 0, 0.08)'
} as const;

/** Neutral text + soft edges shared by all dark packages. */
const darkNeutralChrome = {
  textHeading: '#f5f5f5',
  textBody: '#ededed',
  textSecondary: '#b3b3b3',
  textTertiary: '#a3a3a3',
  border: '#444444',
  split: '#333333',
  shadowCard: '0 1px 2px rgba(0, 0, 0, 0.28)',
  shadowPopup: '0 4px 12px rgba(0, 0, 0, 0.34)',
  shadowModal: '0 8px 24px rgba(0, 0, 0, 0.42)'
} as const;

function makeLightSurfaces(bgLayout: string, bgFill: string): ThemeSurfaceTokens {
  return { ...lightNeutralChrome, bgLayout, bgFill };
}

function makeDarkSurfaces(
  bgLayout: string,
  bgContainer: string,
  bgElevated: string,
  bgFill: string
): ThemeSurfaceTokens {
  return { ...darkNeutralChrome, bgLayout, bgContainer, bgElevated, bgFill };
}

const defaultLightSurfaces = makeLightSurfaces('#ffffff', '#f7f7f7');
const defaultDarkSurfaces = makeDarkSurfaces('#171717', '#1c1c1c', '#242424', '#262626');

const defaultSemanticBases: ThemeSemanticBases = {
  primary: productPrimaryBase.light,
  info: productPrimaryBase.light,
  ...sharedStatusLight,
  model: productPrimaryBase.light,
  runtime: productPrimaryBase.light
};

function half(surfaces: ThemeSurfaceTokens, semanticBases: ThemeSemanticBases): ThemeHalf {
  return { surfaces, semanticBases };
}

function packageOf(
  id: ThemePackageId,
  lightSurfaces: ThemeSurfaceTokens,
  darkSurfaces: ThemeSurfaceTokens,
  lightBases: ThemeSemanticBases,
  darkBases: ThemeSemanticBases = lightBases,
  availability: ThemePackageAvailability = ['light', 'dark']
): ThemePackage {
  return {
    id,
    labelKey: `theme.packages.${id}.name`,
    availability,
    light: half(lightSurfaces, lightBases),
    dark: half(darkSurfaces, darkBases)
  };
}

/** Additional accents share neutral surfaces and keep status colors independent. */
function accentPackage(id: ThemePackageId, light: string, dark: string): ThemePackage {
  return packageOf(
    id,
    defaultLightSurfaces,
    defaultDarkSurfaces,
    { ...sharedStatusLight, primary: light, info: light, model: light, runtime: light },
    { ...sharedStatusDark, primary: dark, info: dark, model: dark, runtime: dark }
  );
}

export const adminThemePackages: Record<ThemePackageId, ThemePackage> = {
  black: accentPackage('black', '#171717', '#ededed'),
  red: accentPackage('red', '#a6362b', '#fca499'),
  yellow: accentPackage('yellow', '#805e00', '#f2d671'),
  purple: accentPackage('purple', '#6d28b6', '#c6a0ff'),
  amber: accentPackage('amber', '#b45309', '#fbbf24'),
  cyan: accentPackage('cyan', '#0e7490', '#22d3ee'),
  pink: accentPackage('pink', '#be185d', '#f472b6'),
  bluegray: accentPackage('bluegray', '#475569', '#94a3b8'),
  // KeeCo default — neutral surfaces and a single accent.
  default: packageOf('default', defaultLightSurfaces, defaultDarkSurfaces, defaultSemanticBases, {
    primary: productPrimaryBase.dark,
    info: productPrimaryBase.dark,
    ...sharedStatusDark,
    model: productPrimaryBase.dark,
    runtime: productPrimaryBase.dark
  }),
  // 深海 — deep cyan-blue, cooler than default.
  deepsea: packageOf(
    'deepsea',
    makeLightSurfaces('#e6f4fb', '#eef8fc'),
    makeDarkSurfaces('#041520', '#0a2233', '#123246', '#071a28'),
    {
      primary: '#0369a1',
      info: '#0284c7',
      ...sharedStatusLight,
      model: '#4f46e5',
      runtime: '#0891b2'
    },
    {
      primary: '#38bdf8',
      info: '#7dd3fc',
      ...sharedStatusDark,
      model: '#818cf8',
      runtime: '#22d3ee'
    }
  ),
  // 酷日暖阳 — warm amber sun.
  sunshine: packageOf(
    'sunshine',
    makeLightSurfaces('#fff6e8', '#fffaf0'),
    makeDarkSurfaces('#1c1206', '#2a1a0a', '#3d2710', '#201408'),
    {
      primary: '#ea580c',
      info: '#f59e0b',
      ...sharedStatusLight,
      model: '#c2410c',
      runtime: '#0d9488'
    },
    {
      primary: '#fb923c',
      info: '#fbbf24',
      ...sharedStatusDark,
      model: '#fdba74',
      runtime: '#2dd4bf'
    }
  ),
  // 森林 — true forest green (not teal).
  forest: packageOf(
    'forest',
    makeLightSurfaces('#e8f5ec', '#f0f9f3'),
    makeDarkSurfaces('#06140b', '#0e2214', '#163320', '#0a1a10'),
    {
      primary: '#15803d',
      info: '#16a34a',
      ...sharedStatusLight,
      model: '#166534',
      runtime: '#0f766e'
    },
    {
      primary: '#4ade80',
      info: '#86efac',
      ...sharedStatusDark,
      model: '#86efac',
      runtime: '#2dd4bf'
    }
  ),
  // 落日霞光 — coral sunset rose-orange.
  dusk: packageOf(
    'dusk',
    makeLightSurfaces('#fff1ec', '#fff7f4'),
    makeDarkSurfaces('#1a0c0e', '#2a1216', '#3d1c22', '#1e0e12'),
    {
      primary: '#e11d48',
      info: '#f43f5e',
      ...sharedStatusLight,
      model: '#be123c',
      runtime: '#0d9488'
    },
    {
      primary: '#fb7185',
      info: '#fda4af',
      ...sharedStatusDark,
      model: '#f9a8d4',
      runtime: '#2dd4bf'
    }
  ),
  // 青花瓷 — cobalt blue on porcelain white (not celadon teal).
  porcelain: packageOf(
    'porcelain',
    makeLightSurfaces('#f4f7fc', '#f8fafd'),
    makeDarkSurfaces('#0a1020', '#121a30', '#1c2744', '#0e1526'),
    {
      primary: '#1d4ed8',
      info: '#2563eb',
      ...sharedStatusLight,
      model: '#3730a3',
      runtime: '#0e7490'
    },
    {
      primary: '#60a5fa',
      info: '#93c5fd',
      ...sharedStatusDark,
      model: '#a5b4fc',
      runtime: '#22d3ee'
    }
  ),
  // 深邃星空 — deep indigo night, dark only.
  starry: packageOf(
    'starry',
    makeLightSurfaces('#eef0fb', '#f4f5fc'),
    makeDarkSurfaces('#030712', '#0a0f24', '#141b3a', '#060a18'),
    {
      primary: '#4338ca',
      info: '#4f46e5',
      ...sharedStatusLight,
      model: '#7c3aed',
      runtime: '#06b6d4'
    },
    {
      primary: '#818cf8',
      info: '#a5b4fc',
      ...sharedStatusDark,
      model: '#c4b5fd',
      runtime: '#22d3ee'
    },
    ['dark']
  ),
  // 北境流光 — aurora teal/violet, dark only.
  aurora: packageOf(
    'aurora',
    makeLightSurfaces('#eef9f6', '#f4fcfa'),
    makeDarkSurfaces('#031412', '#08201c', '#0f322c', '#051816'),
    {
      primary: '#0f766e',
      info: '#14b8a6',
      ...sharedStatusLight,
      model: '#7c3aed',
      runtime: '#06b6d4'
    },
    {
      primary: '#2dd4bf',
      info: '#5eead4',
      ...sharedStatusDark,
      model: '#a78bfa',
      runtime: '#67e8f9'
    },
    ['dark']
  )
};

export const defaultThemePackageId: ThemePackageId = 'black';

export const defaultThemePalette: ThemePalette = themePackagePalette(defaultThemePackageId);

/** @deprecated Prefer theme package surfaces; kept for Ant Design / legacy callers. */
export const adminThemeTokens: Record<ResolvedThemeMode, ThemeSurfaceTokens> = {
  light: defaultLightSurfaces,
  dark: defaultDarkSurfaces
};

const defaultPrimaryScale = deriveSemanticScale(
  defaultThemePalette.primary,
  'light',
  defaultLightSurfaces
);

export const adminSemanticColors = {
  primaryHover: defaultPrimaryScale.hover,
  primaryMuted: defaultPrimaryScale.muted,
  primaryBorder: defaultPrimaryScale.border,
  primarySoft: defaultPrimaryScale.soft,
  model: defaultThemePalette.primary,
  runtime: defaultThemePalette.primary
};

export const auroraTokens = {
  primary: defaultThemePalette.primary,
  info: defaultThemePalette.info,
  blue: defaultThemePalette.info,
  indigo: defaultThemePalette.primary,
  purple: defaultThemePalette.primary,
  violet: defaultThemePalette.primary,
  success: defaultThemePalette.success,
  warning: defaultThemePalette.warning,
  error: defaultThemePalette.error
};

export function isThemeMode(value: string | null | undefined): value is ThemeMode {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function normalizeThemePackageId(value: string | null | undefined): ThemePackageId | null {
  if (!value) return null;
  if (themePackageIds.includes(value as ThemePackageId)) return value as ThemePackageId;
  return legacyThemePackageAliases[value] ?? null;
}

export function isThemePackageId(value: string | null | undefined): value is ThemePackageId {
  return normalizeThemePackageId(value) !== null;
}

export function normalizeThemeSelectionId(
  value: string | null | undefined
): ThemeSelectionId | null {
  return value === 'custom' ? 'custom' : normalizeThemePackageId(value);
}

export function normalizeCustomThemeColor(
  value: unknown,
  fallback = defaultCustomThemeColor
): string {
  if (typeof value !== 'string' || !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) {
    return fallback;
  }

  const normalized = value.toLowerCase();
  if (normalized.length === 7) return normalized;
  return `#${normalized
    .slice(1)
    .split('')
    .map((digit) => `${digit}${digit}`)
    .join('')}`;
}

export function isThemePackageAvailable(
  packageId: ThemePackageId | string | null | undefined,
  resolvedMode: ResolvedThemeMode
): boolean {
  const id = normalizeThemePackageId(packageId == null ? null : String(packageId));
  if (!id) return false;
  return adminThemePackages[id].availability.includes(resolvedMode);
}

export function listThemePackagesForMode(resolvedMode: ResolvedThemeMode): ThemePackageId[] {
  return themePackageIds.filter((id) => adminThemePackages[id].availability.includes(resolvedMode));
}

/** If the selected package cannot run in the current mode, fall back to default. */
export function coerceThemePackageId(
  packageId: ThemePackageId | string | null | undefined,
  resolvedMode: ResolvedThemeMode
): ThemePackageId {
  const id = normalizeThemePackageId(packageId == null ? null : String(packageId));
  if (id && isThemePackageAvailable(id, resolvedMode)) return id;
  return defaultThemePackageId;
}

export function resolveThemeMode(mode: ThemeMode, systemPrefersDark: boolean): ResolvedThemeMode {
  return mode === 'system' ? (systemPrefersDark ? 'dark' : 'light') : mode;
}

export function themeClass(mode: ThemeMode | ResolvedThemeMode): string {
  return mode === 'dark' ? 'theme-dark' : 'theme-light';
}

export function resolveThemePackage(packageId: string | null | undefined): ThemePackage {
  const id = normalizeThemePackageId(packageId) ?? defaultThemePackageId;
  return adminThemePackages[id];
}

export function getThemeHalf(
  packageId: ThemePackageId | string | null | undefined,
  resolvedMode: ResolvedThemeMode
): ThemeHalf {
  const id = coerceThemePackageId(packageId, resolvedMode);
  const themePackage = adminThemePackages[id];
  const mode = themePackage.availability.includes(resolvedMode)
    ? resolvedMode
    : themePackage.availability[0];
  const half = themePackage[mode];
  return {
    surfaces: half.surfaces,
    semanticBases: {
      ...half.semanticBases,
      error: fixedErrorBase[resolvedMode]
    }
  };
}

export function themePackagePalette(
  packageId: ThemePackageId | string | null | undefined,
  resolvedMode: ResolvedThemeMode = 'light'
): ThemePalette {
  const bases = getThemeHalf(packageId, resolvedMode).semanticBases;
  return {
    primary: bases.primary,
    info: bases.info,
    success: bases.success,
    warning: bases.warning,
    error: fixedErrorBase[resolvedMode]
  };
}

/**
 * antd 暗色算法的悬浮提示（Tooltip）背景默认 #424242，在深色主题包的页面上
 * （bgLayout 可低至 #041520）对比不足、显得发闷；字色 colorTextLightSolid 又被
 * 通用配置按主题色明暗换成近黑（themeForeground），灰底黑字更加沉闷。暗色下
 * 背景提亮一档、文字用暗色系正文色，两种壳共用。
 */
export function tooltipThemeComponents(
  resolvedMode: ResolvedThemeMode
): { Tooltip: { colorBgSpotlight: string; colorTextLightSolid: string } } | undefined {
  return resolvedMode === 'dark'
    ? {
        Tooltip: {
          colorBgSpotlight: '#525252',
          colorTextLightSolid: darkNeutralChrome.textBody
        }
      }
    : undefined;
}

export function customThemePalette(
  primaryColor: string,
  resolvedMode: ResolvedThemeMode = 'light'
): ThemePalette {
  const primary = normalizeCustomThemeColor(primaryColor);
  const status = resolvedMode === 'dark' ? sharedStatusDark : sharedStatusLight;
  return {
    primary,
    info: primary,
    success: status.success,
    warning: status.warning,
    error: fixedErrorBase[resolvedMode]
  };
}

export function getCustomThemeHalf(
  primaryColor: string,
  resolvedMode: ResolvedThemeMode
): ThemeHalf {
  const primary = normalizeCustomThemeColor(primaryColor);
  const surfaces = resolvedMode === 'dark' ? defaultDarkSurfaces : defaultLightSurfaces;
  const status = resolvedMode === 'dark' ? sharedStatusDark : sharedStatusLight;
  return half(surfaces, {
    primary,
    info: primary,
    ...status,
    model: primary,
    runtime: primary
  });
}

export function normalizeThemePalette(value: unknown): ThemePalette {
  const source = parseThemePalette(value);

  return themeColorRoles.reduce<ThemePalette>(
    (palette, { role }) => ({
      ...palette,
      [role]:
        role === 'error'
          ? fixedErrorBase.light
          : normalizeHexColor(source?.[role], defaultThemePalette[role])
    }),
    { ...defaultThemePalette, error: fixedErrorBase.light }
  );
}

export function deriveSemanticScale(
  base: string,
  resolvedMode: ResolvedThemeMode,
  surface: ThemeSurfaceTokens
): ThemeSemanticScale {
  if (grayscaleHex.test(base)) {
    return resolvedMode === 'dark'
      ? {
          base,
          hover: '#ffffff',
          active: '#d4d4d4',
          soft: '#333333',
          border: '#525252',
          onSoft: '#ededed',
          muted: '#b3b3b3'
        }
      : {
          base,
          hover: '#333333',
          active: '#000000',
          soft: '#ebebeb',
          border: '#d4d4d4',
          onSoft: '#171717',
          muted: '#5c5c5c'
        };
  }
  const softAlpha = resolvedMode === 'dark' ? 0.18 : 0.1;
  const borderAlpha = resolvedMode === 'dark' ? 0.32 : 0.22;
  const hover =
    resolvedMode === 'dark'
      ? `color-mix(in srgb, ${base} 72%, ${surface.textHeading})`
      : `color-mix(in srgb, ${base} 82%, #000000)`;
  const active =
    resolvedMode === 'dark'
      ? `color-mix(in srgb, ${base} 58%, ${surface.textHeading})`
      : `color-mix(in srgb, ${base} 70%, #000000)`;
  const soft = `color-mix(in srgb, ${base} ${Math.round(softAlpha * 100)}%, ${surface.bgContainer})`;
  const border = hexToRgba(base, borderAlpha);
  const onSoft =
    resolvedMode === 'dark'
      ? `color-mix(in srgb, ${base} 60%, ${surface.textHeading})`
      : `color-mix(in srgb, ${base} 88%, #000000)`;
  const muted =
    resolvedMode === 'dark'
      ? `color-mix(in srgb, ${base} 55%, ${surface.textSecondary})`
      : `color-mix(in srgb, ${base} 62%, ${surface.textSecondary})`;

  return {
    base,
    hover,
    active,
    soft,
    border,
    onSoft,
    muted
  };
}

/**
 * Preferred admin entry: built-in theme package + resolved mode.
 * Legacy employee entry still accepts a ThemePalette and uses default surfaces.
 */
export function createThemeCssVars(
  packageOrPalette: ThemePackageId | ThemePalette | string,
  resolvedMode: ResolvedThemeMode
) {
  if (typeof packageOrPalette === 'string') {
    return createThemePackageCssVars(packageOrPalette, resolvedMode);
  }

  return createThemePaletteCssVars(packageOrPalette, resolvedMode);
}

/** Saved site theme color. An unchanged or invalid value keeps the package accent. */
export function resolveBrandAccent(brandColor: string | undefined, current: string): string {
  const color = brandColor?.trim().toLowerCase() ?? '';
  if (!/^#[0-9a-f]{6}$/.test(color) || color === current.toLowerCase()) return current;
  return color;
}

export function createThemePackageCssVars(
  packageId: string | null | undefined,
  resolvedMode: ResolvedThemeMode,
  brandColor?: string
) {
  const halfTokens = getThemeHalf(packageId, resolvedMode);
  const primary = resolveBrandAccent(brandColor, halfTokens.semanticBases.primary);
  const bases =
    primary === halfTokens.semanticBases.primary
      ? halfTokens.semanticBases
      : { ...halfTokens.semanticBases, primary, info: primary };
  return buildCssVars(halfTokens.surfaces, bases, resolvedMode);
}

type BrandAccent = { profileKey: string; revision: number; themeColor: string };

export function platformBrandAccent(profile: BrandAccent, defaults: BrandAccent) {
  if (
    profile.profileKey === defaults.profileKey &&
    profile.revision === defaults.revision &&
    [defaults.themeColor.toUpperCase(), '#7C3AED'].includes(profile.themeColor?.toUpperCase())
  )
    return undefined;
  return profile.themeColor;
}

export function enterpriseConsoleTheme(mode: ResolvedThemeMode, accent?: string) {
  const { surfaces, semanticBases } = getThemeHalf(defaultThemePackageId, mode);
  const primary = resolveBrandAccent(accent, mode === 'light' ? '#1549ed' : '#8eafff');
  const palette = { ...semanticBases, primary, info: primary, model: primary, runtime: primary };
  const chrome =
    mode === 'light'
      ? {
          ...surfaces,
          bgLayout: '#f6f9fe',
          bgFill: '#f6f9fe',
          textHeading: '#07132f',
          textBody: '#253650',
          textSecondary: '#566989',
          textTertiary: '#657795',
          border: '#dfe8f6',
          split: '#edf1f8'
        }
      : surfaces;
  const cssVars = buildCssVars(chrome, palette, mode);
  if (mode === 'light') {
    cssVars['--keeco-color-success-soft'] = '#def8f0';
    cssVars['--keeco-color-success-on-soft'] = '#00836b';
  }
  if (mode === 'light' && primary === '#1549ed') {
    cssVars['--keeco-color-primary-soft'] = '#eaf1ff';
    cssVars['--keeco-color-primary-on-soft'] = primary;
    cssVars['--keeco-shadow-card'] = '0 4px 18px #0f1f4d0d';
    Object.assign(cssVars, {
      '--keeco-console-sidebar-end': '#edf3ff',
      '--keeco-console-table-heading': '#f3f7ff',
      '--keeco-console-metric-fill': 'linear-gradient(to right, #2043bb, #5089fb)',
      '--keeco-console-action-fill': 'linear-gradient(100deg, #356dff, #344fe5)',
      '--keeco-console-accent-blue': '#4a9cff',
      '--keeco-console-accent-green': '#22c7a3'
    });
  }
  return { palette, surfaces: chrome, cssVars };
}

function createThemePaletteCssVars(paletteValue: ThemePalette, resolvedMode: ResolvedThemeMode) {
  const palette = normalizeThemePalette(paletteValue);
  const surfaces = adminThemeTokens[resolvedMode];
  const bases: ThemeSemanticBases = {
    primary: palette.primary,
    info: palette.info,
    success: palette.success,
    warning: palette.warning,
    error: palette.error,
    model: palette.primary,
    runtime: palette.primary
  };
  return buildCssVars(surfaces, bases, resolvedMode);
}

function buildCssVars(
  surfaces: ThemeSurfaceTokens,
  bases: ThemeSemanticBases,
  resolvedMode: ResolvedThemeMode
) {
  // Status error + action danger are platform-fixed; theme packages cannot override them.
  const lockedBases: ThemeSemanticBases = {
    ...bases,
    error: fixedErrorBase[resolvedMode]
  };
  const roles = Object.keys(lockedBases) as ThemeSemanticRole[];
  const scales = Object.fromEntries(
    roles.map((role) => [role, deriveSemanticScale(lockedBases[role], resolvedMode, surfaces)])
  ) as Record<ThemeSemanticRole, ThemeSemanticScale>;
  const dangerScale = deriveSemanticScale(fixedDangerBase[resolvedMode], resolvedMode, surfaces);
  const idleScale = deriveSemanticScale(stateIdleBase[resolvedMode], resolvedMode, surfaces);
  const absentScale = deriveSemanticScale(stateAbsentBase[resolvedMode], resolvedMode, surfaces);
  // Light-mode scale.onSoft (an 88% base mix) misses WCAG AA on the pale soft
  // background for mid-luminance bases; state badge text uses a deeper mix.
  // Dark onSoft already passes through the shared AA-tested derivation.
  const stateOn = (scale: ThemeSemanticScale) =>
    resolvedMode === 'dark' ? scale.onSoft : `color-mix(in srgb, ${scale.base} 52%, #000000)`;
  const tagScale = grayscaleHex.test(normalizeCustomThemeColor(scales.primary.base))
    ? deriveSemanticScale(monochromeTagBase[resolvedMode], resolvedMode, surfaces)
    : scales.primary;
  // In-progress status must read as a hue even when the accent is grayscale.
  const progressScale = grayscaleHex.test(normalizeCustomThemeColor(scales.info.base))
    ? deriveSemanticScale(monochromeTagBase[resolvedMode], resolvedMode, surfaces)
    : scales.info;

  const softAlpha = resolvedMode === 'dark' ? 0.16 : 0.11;
  const accentAlpha = resolvedMode === 'dark' ? 0.2 : 0.13;

  const keeco = {
    '--keeco-color-decision': productPrimaryBase[resolvedMode],
    '--keeco-color-primary': scales.primary.base,
    '--keeco-color-on-primary': themeForeground(scales.primary.base),
    '--keeco-color-primary-hover': scales.primary.hover,
    '--keeco-color-primary-active': scales.primary.active,
    '--keeco-color-primary-soft': scales.primary.soft,
    '--keeco-color-primary-border': scales.primary.border,
    '--keeco-color-primary-on-soft': scales.primary.onSoft,
    '--keeco-color-primary-muted': scales.primary.muted,
    '--keeco-color-tag': tagScale.base,
    '--keeco-color-on-tag': themeForeground(tagScale.base),
    '--keeco-color-tag-soft': tagScale.soft,
    '--keeco-color-tag-on-soft': tagScale.onSoft,
    '--keeco-color-info': scales.info.base,
    '--keeco-color-info-hover': scales.info.hover,
    '--keeco-color-info-active': scales.info.active,
    '--keeco-color-info-soft': scales.info.soft,
    '--keeco-color-info-border': scales.info.border,
    '--keeco-color-info-on-soft': scales.info.onSoft,
    '--keeco-color-info-muted': scales.info.muted,
    '--keeco-color-progress': progressScale.base,
    '--keeco-color-progress-soft': progressScale.soft,
    '--keeco-color-progress-border': progressScale.border,
    '--keeco-color-progress-on-soft': progressScale.onSoft,
    '--keeco-color-success': scales.success.base,
    '--keeco-color-success-hover': scales.success.hover,
    '--keeco-color-success-active': scales.success.active,
    '--keeco-color-success-soft': scales.success.soft,
    '--keeco-color-success-border': scales.success.border,
    '--keeco-color-success-on-soft': scales.success.onSoft,
    '--keeco-color-success-muted': scales.success.muted,
    '--keeco-color-warning': scales.warning.base,
    '--keeco-color-warning-hover': scales.warning.hover,
    '--keeco-color-warning-active': scales.warning.active,
    '--keeco-color-warning-soft': scales.warning.soft,
    '--keeco-color-warning-border': scales.warning.border,
    '--keeco-color-warning-on-soft': scales.warning.onSoft,
    '--keeco-color-warning-muted': scales.warning.muted,
    '--keeco-color-error': scales.error.base,
    '--keeco-color-error-hover': scales.error.hover,
    '--keeco-color-error-active': scales.error.active,
    '--keeco-color-error-soft': scales.error.soft,
    '--keeco-color-error-border': scales.error.border,
    '--keeco-color-error-on-soft': scales.error.onSoft,
    '--keeco-color-error-muted': scales.error.muted,
    '--keeco-color-danger': dangerScale.base,
    '--keeco-color-danger-hover': dangerScale.hover,
    '--keeco-color-danger-active': dangerScale.active,
    '--keeco-color-danger-soft': dangerScale.soft,
    '--keeco-color-danger-border': dangerScale.border,
    '--keeco-color-danger-on-soft': dangerScale.onSoft,
    '--keeco-color-danger-muted': dangerScale.muted,
    // Lifecycle state badges: one vocabulary for every surface
    // (running=green, idle=blue-gray, absent=neutral, degraded=amber).
    '--keeco-state-running': scales.success.base,
    '--keeco-state-running-soft': scales.success.soft,
    '--keeco-state-running-border': scales.success.border,
    '--keeco-state-running-on': stateOn(scales.success),
    '--keeco-state-idle': idleScale.base,
    '--keeco-state-idle-soft': idleScale.soft,
    '--keeco-state-idle-border': idleScale.border,
    '--keeco-state-idle-on': stateOn(idleScale),
    '--keeco-state-absent': absentScale.base,
    '--keeco-state-absent-soft': absentScale.soft,
    '--keeco-state-absent-border': absentScale.border,
    '--keeco-state-absent-on': stateOn(absentScale),
    '--keeco-state-degraded': scales.warning.base,
    '--keeco-state-degraded-soft': scales.warning.soft,
    '--keeco-state-degraded-border': scales.warning.border,
    '--keeco-state-degraded-on': stateOn(scales.warning),
    '--keeco-color-model': scales.model.base,
    '--keeco-color-model-hover': scales.model.hover,
    '--keeco-color-model-active': scales.model.active,
    '--keeco-color-model-soft': scales.model.soft,
    '--keeco-color-model-border': scales.model.border,
    '--keeco-color-model-on-soft': scales.model.onSoft,
    '--keeco-color-model-muted': scales.model.muted,
    '--keeco-color-runtime': scales.runtime.base,
    '--keeco-color-runtime-hover': scales.runtime.hover,
    '--keeco-color-runtime-active': scales.runtime.active,
    '--keeco-color-runtime-soft': scales.runtime.soft,
    '--keeco-color-runtime-border': scales.runtime.border,
    '--keeco-color-runtime-on-soft': scales.runtime.onSoft,
    '--keeco-color-runtime-muted': scales.runtime.muted,
    '--keeco-color-bg-layout': surfaces.bgLayout,
    '--keeco-color-bg-container': surfaces.bgContainer,
    '--keeco-color-bg-elevated': surfaces.bgElevated,
    '--keeco-color-bg-fill': surfaces.bgFill,
    '--keeco-color-text-heading': surfaces.textHeading,
    '--keeco-color-text-body': surfaces.textBody,
    '--keeco-color-text-secondary': surfaces.textSecondary,
    '--keeco-color-text-tertiary': surfaces.textTertiary,
    '--keeco-color-border': surfaces.border,
    '--keeco-color-split': surfaces.split,
    '--keeco-shadow-card': surfaces.shadowCard,
    '--keeco-shadow-popup': surfaces.shadowPopup,
    '--keeco-shadow-modal': surfaces.shadowModal,
    '--keeco-radius-card': '8px',
    '--keeco-radius-control': '8px'
  } satisfies ThemeCssVars;

  const adminMirror = {
    '--admin-color-primary': keeco['--keeco-color-primary'],
    '--admin-color-primary-hover': keeco['--keeco-color-primary-hover'],
    '--admin-color-primary-muted': keeco['--keeco-color-primary-muted'],
    '--admin-color-primary-border': keeco['--keeco-color-primary-border'],
    '--admin-color-primary-soft': keeco['--keeco-color-primary-soft'],
    '--admin-color-primary-on-soft': keeco['--keeco-color-primary-on-soft'],
    '--admin-color-info': keeco['--keeco-color-info'],
    '--admin-color-info-on-soft': keeco['--keeco-color-info-on-soft'],
    '--admin-color-success': keeco['--keeco-color-success'],
    '--admin-color-success-on-soft': keeco['--keeco-color-success-on-soft'],
    '--admin-color-warning': keeco['--keeco-color-warning'],
    '--admin-color-warning-on-soft': keeco['--keeco-color-warning-on-soft'],
    '--admin-color-error': keeco['--keeco-color-error'],
    '--admin-color-error-on-soft': keeco['--keeco-color-error-on-soft'],
    '--admin-color-danger': keeco['--keeco-color-danger'],
    '--admin-color-danger-hover': keeco['--keeco-color-danger-hover'],
    '--admin-color-danger-on-soft': keeco['--keeco-color-danger-on-soft'],
    '--admin-color-danger-soft': keeco['--keeco-color-danger-soft'],
    '--admin-color-model': keeco['--keeco-color-model'],
    '--admin-color-model-on-soft': keeco['--keeco-color-model-on-soft'],
    '--admin-color-runtime': keeco['--keeco-color-runtime'],
    '--admin-color-runtime-on-soft': keeco['--keeco-color-runtime-on-soft'],
    '--admin-color-bg-layout': keeco['--keeco-color-bg-layout'],
    '--admin-color-bg-container': keeco['--keeco-color-bg-container'],
    '--admin-color-bg-elevated': keeco['--keeco-color-bg-elevated'],
    '--admin-color-bg-fill': keeco['--keeco-color-bg-fill'],
    '--admin-color-text-heading': keeco['--keeco-color-text-heading'],
    '--admin-color-text-body': keeco['--keeco-color-text-body'],
    '--admin-color-text-secondary': keeco['--keeco-color-text-secondary'],
    '--admin-color-text-tertiary': keeco['--keeco-color-text-tertiary'],
    '--admin-color-border': keeco['--keeco-color-border'],
    '--admin-color-split': keeco['--keeco-color-split'],
    '--admin-shadow-card': keeco['--keeco-shadow-card'],
    '--admin-shadow-popup': keeco['--keeco-shadow-popup'],
    '--admin-shadow-modal': keeco['--keeco-shadow-modal'],
    '--admin-radius-card': keeco['--keeco-radius-card'],
    '--admin-radius-control': keeco['--keeco-radius-control'],
    '--admin-color-success-soft': keeco['--keeco-color-success-soft'],
    '--admin-color-warning-soft': keeco['--keeco-color-warning-soft'],
    '--admin-color-error-soft': keeco['--keeco-color-error-soft'],
    '--admin-color-info-soft': keeco['--keeco-color-info-soft'],
    '--admin-color-model-soft': keeco['--keeco-color-model-soft'],
    '--admin-color-runtime-soft': keeco['--keeco-color-runtime-soft']
  } satisfies ThemeCssVars;

  return {
    ...keeco,
    ...adminMirror,
    '--aurora-accent-primary': scales.primary.base,
    '--aurora-accent-info': scales.info.base,
    '--aurora-status-success': scales.success.base,
    '--aurora-status-warning': scales.warning.base,
    '--aurora-status-error': scales.error.base,
    '--aurora-status-danger': dangerScale.base,
    '--aurora-accent': scales.info.base,
    '--aurora-accent-strong': scales.primary.base,
    '--aurora-accent-mint': scales.success.base,
    '--aurora-soft': hexToRgba(scales.info.base, softAlpha),
    '--aurora-accent-soft': hexToRgba(scales.primary.base, accentAlpha)
  } satisfies ThemeCssVars;
}

function parseThemePalette(value: unknown): Partial<ThemePalette> | null {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return isPlainRecord(parsed) ? (parsed as Partial<ThemePalette>) : null;
    } catch {
      return null;
    }
  }

  return isPlainRecord(value) ? (value as Partial<ThemePalette>) : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeHexColor(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)
    ? value.toLowerCase()
    : fallback;
}

function hexToRgba(hex: string, alpha: number): string {
  const normalized = normalizeHexColor(hex, defaultThemePalette.primary).slice(1);
  const digits =
    normalized.length === 3
      ? normalized
          .split('')
          .map((digit) => `${digit}${digit}`)
          .join('')
      : normalized;
  const intValue = Number.parseInt(digits, 16);
  const red = (intValue >> 16) & 255;
  const green = (intValue >> 8) & 255;
  const blue = intValue & 255;

  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

/** Choose readable ink for solid accents, including light accents in dark mode. */
export function themeForeground(background: string): string {
  const hex = normalizeCustomThemeColor(background).slice(1);
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = channel(0) * 0.2126 + channel(2) * 0.7152 + channel(4) * 0.0722;
  return luminance > 0.179 ? '#000000' : '#ffffff';
}
