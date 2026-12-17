import { describe, expect, it } from 'vitest';
import {
  adminThemePackages,
  defaultThemePackageId,
  defaultThemePalette,
  coerceThemePackageId,
  getThemeHalf,
  listThemePackagesForMode,
  themePackagePalette,
  customThemePalette,
  platformBrandAccent,
  createThemeCssVars,
  createThemePackageCssVars,
  getCustomThemeHalf,
  normalizeCustomThemeColor,
  themePackageIds,
  type ThemeSemanticRole
} from './theme';

const semanticRoles: ThemeSemanticRole[] = [
  'primary',
  'info',
  'success',
  'warning',
  'error',
  'model',
  'runtime'
];

describe('admin theme packages', () => {
  it('keeps the console accent for factory profiles and respects a saved site color', () => {
    const defaults = { profileKey: 'platform-default', revision: 1, themeColor: '#3264D6' };
    const initial = { ...defaults, themeColor: '#7C3AED' };
    expect(platformBrandAccent(defaults, defaults)).toBeUndefined();
    expect(platformBrandAccent(initial, defaults)).toBeUndefined();
    expect(platformBrandAccent({ ...initial, revision: 2 }, defaults)).toBe(initial.themeColor);
    expect(platformBrandAccent({ ...initial, themeColor: '#123456' }, defaults)).toBe('#123456');
  });

  it('defaults to the black theme with readable solid controls in both modes', () => {
    expect(defaultThemePackageId).toBe('black');
    expect(defaultThemePalette.primary).toBe('#171717');
    for (const mode of ['light', 'dark'] as const) {
      expect(coerceThemePackageId(null, mode)).toBe('black');
      const vars = createThemePackageCssVars(defaultThemePackageId, mode);
      expect(vars['--keeco-color-primary']).toBe(mode === 'light' ? '#171717' : '#ededed');
      expect(
        contrastRatio(vars['--keeco-color-primary'], vars['--keeco-color-on-primary'])
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(['light', 'dark'] as const)('offers seven separate hues in %s mode', (mode) => {
    const colors = ['red', 'sunshine', 'yellow', 'forest', 'cyan', 'default', 'purple'];
    const choices = listThemePackagesForMode(mode);
    expect(choices.slice(0, 8)).toEqual(['black', ...colors]);
    expect(new Set(colors.map((id) => getThemeHalf(id, mode).semanticBases.primary)).size).toBe(7);
  });

  it.each(['light', 'dark'] as const)(
    'maps monochrome accents to readable tags in %s mode',
    (mode) => {
      const vars = createThemePackageCssVars('black', mode);
      const tagColor = vars['--keeco-color-tag'];
      expect(new Set(hexRgb(tagColor)).size).toBeGreaterThan(1);
      expect(contrastRatio(tagColor, vars['--keeco-color-on-tag'])).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(
          resolveColorMix(vars['--keeco-color-tag-on-soft']),
          resolveColorMix(vars['--keeco-color-tag-soft'])
        )
      ).toBeGreaterThanOrEqual(4.5);
      expect(createThemeCssVars(customThemePalette('#777', mode), mode)['--keeco-color-tag']).toBe(
        tagColor
      );
      const colored = createThemePackageCssVars('purple', mode);
      expect(colored['--keeco-color-tag']).toBe(colored['--keeco-color-primary']);
    }
  );

  it('resolves swatches, palettes and CSS to the same accent, including unavailable modes', () => {
    for (const id of themePackageIds) {
      for (const mode of ['light', 'dark'] as const) {
        const accent = getThemeHalf(id, mode).semanticBases.primary;
        expect(themePackagePalette(id, mode).primary).toBe(accent);
        expect(createThemePackageCssVars(id, mode)['--keeco-color-primary']).toBe(accent);
        expect(createThemePackageCssVars(id, mode)['--admin-color-primary']).toBe(accent);
      }
    }
  });

  it('uses a saved website theme color for the legacy blue package', () => {
    const saved = createThemePackageCssVars('default', 'light', '#aa3311');
    const unchanged = createThemePackageCssVars('default', 'light', '#3264D6');

    expect(saved['--keeco-color-primary']).toBe('#aa3311');
    expect(saved['--keeco-color-info']).toBe('#aa3311');
    expect(unchanged['--keeco-color-primary']).toBe('#3264d6');
  });

  it('keeps the legacy blue accent and its foreground readable in both modes', () => {
    for (const mode of ['light', 'dark'] as const) {
      const vars = createThemePackageCssVars('default', mode);
      const accent = vars['--keeco-color-primary'];
      expect(new Set(hexRgb(accent)).size).toBeGreaterThan(1);
      expect(contrastRatio(accent, vars['--keeco-color-on-primary'])).toBeGreaterThanOrEqual(4.5);
      expect(vars['--keeco-color-model']).toBe(accent);
      expect(vars['--keeco-color-runtime']).toBe(accent);
      expect(new Set(hexRgb(vars['--keeco-color-bg-container'])).size).toBe(1);
    }
  });

  it('keeps dark semantic text readable on its soft surface', () => {
    for (const packageId of themePackageIds) {
      const vars = createThemePackageCssVars(packageId, 'dark');

      for (const role of semanticRoles) {
        const foreground = resolveColorMix(vars[`--keeco-color-${role}-on-soft`]);
        const background = resolveColorMix(vars[`--keeco-color-${role}-soft`]);

        expect(
          contrastRatio(foreground, background),
          `${packageId}.${role} should meet WCAG AA contrast`
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('mirrors on-soft semantic colors for legacy admin consumers', () => {
    for (const packageId of themePackageIds) {
      const vars = createThemePackageCssVars(packageId, 'dark');

      for (const role of semanticRoles) {
        expect(vars[`--admin-color-${role}-on-soft`]).toBe(vars[`--keeco-color-${role}-on-soft`]);
      }
    }
  });

  it('keeps every package definition structurally complete', () => {
    for (const packageId of themePackageIds) {
      expect(adminThemePackages[packageId].id).toBe(packageId);
      expect(adminThemePackages[packageId].light.semanticBases).toBeTruthy();
      expect(adminThemePackages[packageId].dark.semanticBases).toBeTruthy();
    }
  });
});

describe('lifecycle state palette', () => {
  const states = ['running', 'idle', 'absent', 'degraded'] as const;

  it('exposes the four state tokens in both modes', () => {
    for (const mode of ['light', 'dark'] as const) {
      const vars = createThemeCssVars(defaultThemePackageId, mode);
      for (const state of states) {
        for (const slot of ['', '-soft', '-border', '-on']) {
          // -border may be an rgba() alpha result; soft/on are color-mix derivations.
          expect((vars as Record<string, string>)[`--keeco-state-${state}${slot}`]).toMatch(
            /^(#|rgba?\(|color-mix\()/
          );
        }
      }
      expect(vars['--keeco-state-running']).toBe(vars['--keeco-color-success']);
      expect(vars['--keeco-state-degraded']).toBe(vars['--keeco-color-warning']);
    }
  });

  it('keeps state badge text readable on its soft background in both modes', () => {
    for (const mode of ['light', 'dark'] as const) {
      const vars = createThemeCssVars(defaultThemePackageId, mode);
      for (const state of states) {
        const foreground = resolveColorMix(vars[`--keeco-state-${state}-on`]);
        const background = resolveColorMix(vars[`--keeco-state-${state}-soft`]);
        expect(
          contrastRatio(foreground, background),
          `${mode}.${state} should meet WCAG AA contrast`
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe('custom theme color', () => {
  it('normalizes supported hex colors and safely falls back for invalid values', () => {
    expect(normalizeCustomThemeColor('#ABC')).toBe('#aabbcc');
    expect(normalizeCustomThemeColor('#12A4ef')).toBe('#12a4ef');
    expect(normalizeCustomThemeColor('12a4ef')).toBe('#3264d6');
  });

  it('changes only theme-owned semantic accents', () => {
    const palette = customThemePalette('#123456', 'dark');
    const half = getCustomThemeHalf('#123456', 'dark');

    expect(palette.primary).toBe('#123456');
    expect(palette.info).toBe('#123456');
    expect(palette.success).toBe('#34d399');
    expect(palette.warning).toBe('#fbbf24');
    expect(palette.error).toBe('#ff4d4f');
    expect(half.semanticBases.model).toBe('#123456');
    expect(half.semanticBases.runtime).toBe('#123456');
  });
});

function resolveColorMix(value: string): string {
  const match = value.match(/^color-mix\(in srgb, (#[0-9a-f]{6}) (\d+)%, (#[0-9a-f]{6})\)$/i);
  if (!match) return value;

  const [, first, percentage, second] = match;
  return mixHex(first, second, Number(percentage) / 100);
}

function mixHex(first: string, second: string, firstWeight: number): string {
  const firstRgb = hexRgb(first);
  const secondRgb = hexRgb(second);
  return `#${firstRgb
    .map((channel, index) =>
      Math.round(channel * firstWeight + secondRgb[index] * (1 - firstWeight))
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`;
}

function contrastRatio(first: string, second: string): number {
  const firstLuminance = relativeLuminance(first);
  const secondLuminance = relativeLuminance(second);
  const light = Math.max(firstLuminance, secondLuminance);
  const dark = Math.min(firstLuminance, secondLuminance);
  return (light + 0.05) / (dark + 0.05);
}

function relativeLuminance(color: string): number {
  const [red, green, blue] = hexRgb(color).map((channel) => {
    const normalized = channel / 255;
    return normalized <= 0.04045 ? normalized / 12.92 : Math.pow((normalized + 0.055) / 1.055, 2.4);
  });
  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}

function hexRgb(color: string): [number, number, number] {
  const normalized = color.replace('#', '');
  return [0, 2, 4].map((index) => Number.parseInt(normalized.slice(index, index + 2), 16)) as [
    number,
    number,
    number
  ];
}
