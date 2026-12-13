import type { Plugin } from 'vite';

export const MOBILE_UI_REPLACED: readonly {
  original: string;
  replacement: string;
  reason: string;
}[];
export const MOBILE_UI_EXCLUDED_PACKAGES: readonly string[];
export function excludedMobileUiModules(moduleIds: readonly string[]): string[];
export function mobileUiReplacements(repoRoot: string): Plugin;
