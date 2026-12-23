/** DrawingML table style carried by the six theme files. Not an entity id. */
export const OFFICE_THEME_TABLE_STYLE = '{A7C3E1B2-4D55-4F10-9B6E-0C8F2A91D4E7}';

export const OFFICE_THEME_IDS = [
  'briefing',
  'launch',
  'defense',
  'civic',
  'studio',
  'plain'
] as const;
export type OfficeThemeId = (typeof OFFICE_THEME_IDS)[number];

export function isOfficeThemeId(value: unknown): value is OfficeThemeId {
  return typeof value === 'string' && (OFFICE_THEME_IDS as readonly string[]).includes(value);
}

export const THEME_COLOR_ROLES: Readonly<Record<string, string>> = {
  ink: 'dk1',
  paper: 'lt2',
  accent: 'accent1',
  soft: 'accent2',
  muted: 'dk2'
};

/** Built-in chart style index. Briefing stays 10; the others differ. */
const CHART_STYLE: Record<OfficeThemeId, number> = {
  briefing: 10,
  launch: 34,
  defense: 18,
  civic: 2,
  studio: 42,
  plain: 5
};

const THEME_NAME: Record<string, OfficeThemeId> = {
  商务汇报: 'briefing',
  科技发布: 'launch',
  学术答辩: 'defense',
  政务: 'civic',
  创意: 'studio',
  极简: 'plain'
};

export function officeChartStyle(themeName: string | undefined): number {
  const id = themeName ? THEME_NAME[themeName] : undefined;
  return id ? CHART_STYLE[id] : 10;
}
