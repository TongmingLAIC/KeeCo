import type { CSSProperties } from 'react';
import { createThemeCssVars, type ThemePalette, type ResolvedThemeMode } from '@keeco/shared/theme';

export type ComponentThemeStyle = CSSProperties & Record<`--${string}`, string>;

/** Legacy app names are aliases of the same semantic tokens used by management and portals. */
export function createComponentThemeStyle(
  palette: ThemePalette,
  mode: ResolvedThemeMode
): ComponentThemeStyle {
  const shared = createThemeCssVars(palette, mode);
  const aliases = {
    'app-bg': 'bg-container',
    'app-surface': 'bg-container',
    'app-surface-soft': 'bg-fill',
    'app-surface-alt': 'bg-fill',
    'app-border': 'border',
    'app-border-soft': 'split',
    'app-heading': 'text-heading',
    'app-text': 'text-body',
    'app-muted': 'text-secondary',
    'app-subtle': 'text-tertiary',
    'app-primary': 'primary',
    'app-on-primary': 'on-primary',
    'app-text-secondary': 'text-secondary',
    'app-text-tertiary': 'text-tertiary',
    'app-text-muted': 'text-secondary',
    'app-surface-muted': 'bg-fill',
    'app-canvas': 'bg-fill',
    'app-line': 'border',
    'app-primary-hover': 'primary-hover',
    'app-primary-soft': 'primary-soft',
    'app-success': 'success',
    'app-warning': 'warning',
    'app-error': 'error',
    'app-danger': 'danger',
    'app-ai': 'model',
    'app-runtime': 'runtime',
    'aurora-panel': 'bg-container',
    'aurora-border': 'border',
    'aurora-muted': 'text-secondary',
    'aurora-heading': 'text-heading',
    'aurora-soft': 'bg-fill',
    'aurora-accent': 'info',
    'aurora-accent-strong': 'primary',
    'aurora-accent-mint': 'runtime',
    'aurora-accent-soft': 'primary-soft'
  } as const;
  const chrome: ComponentThemeStyle = { ...shared };
  for (const [alias, role] of Object.entries(aliases))
    chrome[`--${alias}`] = shared[`--keeco-color-${role}`];
  chrome['--app-card-shadow'] = shared['--keeco-shadow-card'];
  chrome['--app-float-shadow'] = shared['--keeco-shadow-popup'];
  return chrome;
}
