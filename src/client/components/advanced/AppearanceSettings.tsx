import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ColorInput, Input, Select, Switch } from '@keeco/components/basic';
import { Check, ChevronDown, Monitor, Moon, Sun } from 'lucide-react';
import { useEffect, useState, useId, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  appearanceFontIds,
  appearanceFontSizeLevels,
  resolveAppearanceFontSizePx,
  appearanceFontPackages,
  type AppearanceDensity,
  type AppearanceFontId,
  type AppearanceFontSizeLevel,
  type AppearanceRadius
} from '../../shared/appearanceTypography';
import { languageOptions, type LanguageCode } from '../../shared/i18n';
import { markUrl } from '../../shared/productBrand';
import {
  adminThemePackages,
  defaultCustomThemeColor,
  getThemeHalf,
  listThemePackagesForMode,
  normalizeCustomThemeColor,
  themeOptions,
  type ResolvedThemeMode,
  type ThemeMode,
  type ThemeSelectionId
} from '../../shared/theme';
import { SettingsRow, SettingsSection } from './PageSkeletons';
import './AppearanceSettings.css';

const modeIcons = { system: Monitor, light: Sun, dark: Moon };

export type AppearanceSettingsSection =
  | 'language'
  | 'themeMode'
  | 'themePackage'
  | 'density'
  | 'fontFamily'
  | 'fontSize'
  | 'radiusMotion';

export interface AppearanceSettingsProps {
  currentLanguage: LanguageCode;
  onLanguageChange: (language: LanguageCode) => void;
  themeMode: ThemeMode;
  resolvedThemeMode: ResolvedThemeMode;
  themePackageId: ThemeSelectionId;
  customThemeColor?: string;
  onThemeModeChange: (mode: ThemeMode) => void;
  onThemePackageChange: (id: ThemeSelectionId) => void;
  onCustomThemeColorChange?: (color: string) => boolean | void;
  fontId: AppearanceFontId;
  onFontIdChange: (id: AppearanceFontId) => void;
  fontSize: AppearanceFontSizeLevel;
  onFontSizeChange: (level: AppearanceFontSizeLevel) => void;
  density?: AppearanceDensity;
  onDensityChange?: (value: AppearanceDensity) => void;
  radius?: AppearanceRadius;
  onRadiusChange?: (value: AppearanceRadius) => void;
  motionEnabled?: boolean;
  onMotionEnabledChange?: (value: boolean) => void;
  themeModeDisplay?: 'cards' | 'select' | 'preview';
  sections?: AppearanceSettingsSection[];
  className?: string;
  children?: ReactNode;
}

export function AppearanceSettings({
  currentLanguage,
  onLanguageChange,
  themeMode,
  resolvedThemeMode,
  themePackageId,
  customThemeColor = defaultCustomThemeColor,
  onThemeModeChange,
  onThemePackageChange,
  onCustomThemeColorChange,
  fontId,
  onFontIdChange,
  fontSize,
  onFontSizeChange,
  density: densityProp,
  onDensityChange,
  radius: radiusProp,
  onRadiusChange,
  motionEnabled: motionProp,
  onMotionEnabledChange,
  sections,
  themeModeDisplay = 'cards',
  className = '',
  children
}: AppearanceSettingsProps) {
  const mobileCards = themeModeDisplay === 'preview';
  function show(section: AppearanceSettingsSection) {
    return !sections || sections.includes(section);
  }
  const { t } = useTranslation();
  const modes = mobileCards
    ? [
        ...themeOptions.filter(({ value }) => value !== 'system'),
        ...themeOptions.filter(({ value }) => value === 'system')
      ]
    : themeOptions;
  const [densityLocal, setDensityLocal] = useState<AppearanceDensity>('default');
  const [radiusLocal, setRadiusLocal] = useState<AppearanceRadius>('medium');
  const [motionLocal, setMotionLocal] = useState(true);
  const [customColorDraft, setCustomColorDraft] = useState(customThemeColor);

  useEffect(() => {
    setCustomColorDraft(customThemeColor);
  }, [customThemeColor]);

  const density = densityProp ?? densityLocal;
  const radius = radiusProp ?? radiusLocal;
  const motionEnabled = motionProp ?? motionLocal;

  const setDensity = (value: AppearanceDensity) => {
    onDensityChange?.(value);
    if (densityProp === undefined) setDensityLocal(value);
  };
  const setRadius = (value: AppearanceRadius) => {
    onRadiusChange?.(value);
    if (radiusProp === undefined) setRadiusLocal(value);
  };
  const setMotionEnabled = (value: boolean) => {
    onMotionEnabledChange?.(value);
    if (motionProp === undefined) setMotionLocal(value);
  };

  const [customColorSaveFailed, setCustomColorSaveFailed] = useState(false);
  const applyCustomColor = (color: string) => {
    const normalized = normalizeCustomThemeColor(color);
    setCustomColorDraft(normalized);
    setCustomColorSaveFailed(onCustomThemeColorChange?.(normalized) === false);
    onThemePackageChange('custom');
  };

  return (
    <SettingsSection className={`keeco-appearance ${className}`.trim()}>
      {show('themeMode') ? (
        <AppearanceRow
          id="settings-appearance"
          title={t('settings.appearance.themeMode')}

          className="keeco-appearance-mode-panel"
        >
          {themeModeDisplay === 'select' ? (
            <Select
              aria-label={t('settings.appearance.themeMode')}
              value={themeMode}
              options={themeOptions.map((option) => ({
                value: option.value,
                label: t(option.labelKey)
              }))}
              onChange={onThemeModeChange}
              {...appearanceSelectProps}
            />
          ) : (
            <div
              className="keeco-appearance-choice-grid keeco-appearance-theme-choice-grid"
              style={{ '--keeco-appearance-mark': `url("${markUrl}")` } as CSSProperties}
            >
              {modes.map((option) => {
                const Icon = modeIcons[option.value];
                return (
                  <button
                    key={option.value}
                    type="button"
                    className={`keeco-appearance-theme-card is-${option.value}${
                      themeMode === option.value ? ' keeco-appearance-theme-card-selected' : ''
                    }`}
                    aria-pressed={themeMode === option.value}
                    onClick={() => onThemeModeChange(option.value)}
                  >
                    <span className="keeco-appearance-theme-tone" aria-hidden="true">
                      {mobileCards ? (
                        <span className="mobile-theme-sample" />
                      ) : (
                        <Icon size={18} strokeWidth={1.7} />
                      )}
                    </span>
                    <span>
                      <strong>{t(option.labelKey)}</strong>
                    </span>
                    {!mobileCards && themeMode === option.value ? (
                      <span className="keeco-appearance-selected-check" aria-hidden="true">
                        <Check size={16} />
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
        </AppearanceRow>
      ) : null}

      {show('language') ? (
        <AppearanceRow className="pref-language" title={t('settings.appearance.interfaceLanguage')}>
          <Select
            aria-label={t('settings.appearance.interfaceLanguage')}
            value={currentLanguage}
            options={languageOptions}
            onChange={onLanguageChange}
            {...appearanceSelectProps}
          />
        </AppearanceRow>
      ) : null}

      {show('themePackage') ? (
        <AppearanceRow className="pref-palette" title={t('settings.appearance.themePackage')}>
          <div className="keeco-appearance-color-controls">
            <Select
              aria-label={t('settings.appearance.themePackage')}
              value={themePackageId}
              onChange={onThemePackageChange}
              listHeight={306}
              menuItemSelectedIcon={<Check size={16} aria-hidden />}
              options={[
                ...listThemePackagesForMode(resolvedThemeMode).map((id) => ({
                  value: id,
                  label: (
                    <span className="keeco-appearance-color-option">
                      <span
                        aria-hidden="true"
                        style={{
                          backgroundColor: getThemeHalf(id, resolvedThemeMode).semanticBases.primary
                        }}
                      />
                      {t(adminThemePackages[id].labelKey)}
                    </span>
                  )
                })),
                ...(onCustomThemeColorChange
                  ? [{ value: 'custom' as const, label: t('settings.appearance.customTheme') }]
                  : [])
              ]}
              {...appearanceSelectProps}
            />
            {onCustomThemeColorChange && themePackageId === 'custom' ? (
              <div className="keeco-appearance-theme-package-custom-controls">
                <ColorInput
                  aria-label={t('settings.appearance.customThemePicker')}
                  value={normalizeCustomThemeColor(customThemeColor)}
                  onChange={applyCustomColor}
                />
                <Input
                  aria-label={t('settings.appearance.customThemeHex')}
                  value={customColorDraft}
                  className="keeco-appearance-hex"
                  maxLength={7}
                  spellCheck={false}
                  onChange={(event) => {
                    const value = event.target.value;
                    setCustomColorDraft(value);
                    if (/^#[0-9a-f]{6}$/i.test(value)) applyCustomColor(value);
                  }}
                  onBlur={() => setCustomColorDraft(normalizeCustomThemeColor(customThemeColor))}
                />
                {customColorSaveFailed ? (
                  <StatusNotice as="span" tone="info" role="status">
                    {t('settings.appearance.customColorSaveFailed')}
                  </StatusNotice>
                ) : null}
              </div>
            ) : null}
          </div>
        </AppearanceRow>
      ) : null}

      {show('density') ? (
        <AppearanceRow title={t('settings.appearance.densityTitle')}>
          <Select
            aria-label={t('settings.appearance.densityTitle')}
            value={density}
            onChange={setDensity}
            options={(['comfortable', 'default', 'compact'] as AppearanceDensity[]).map(
              (value) => ({ value, label: t(`settings.appearance.density.${value}`) })
            )}
            {...appearanceSelectProps}
          />
        </AppearanceRow>
      ) : null}
      {show('fontFamily') ? (
        <AppearanceRow className="pref-font" title={t('settings.appearance.fontFamily')}>
          <Select
            aria-label={t('settings.appearance.fontFamily')}
            value={fontId}
            onChange={onFontIdChange}
            options={appearanceFontIds.map((value) => ({
              value,
              label: (
                <span style={{ fontFamily: appearanceFontPackages[value].stack }}>
                  {t(appearanceFontPackages[value].labelKey)}
                </span>
              )
            }))}
            {...appearanceSelectProps}
          />
        </AppearanceRow>
      ) : null}
      {show('fontSize') ? (
        <AppearanceRow className="pref-size" title={t('settings.appearance.fontSize')}>
          <Select
            aria-label={t('settings.appearance.fontSize')}
            value={fontSize}
            onChange={onFontSizeChange}
            options={appearanceFontSizeLevels.map((value) => ({
              value,
              label: `${t(`settings.appearance.${['fontSmall', 'fontStandard', 'fontLarge', 'fontExtra'][value - 1]}`)} · ${resolveAppearanceFontSizePx(value)} px`
            }))}
            {...appearanceSelectProps}
          />
        </AppearanceRow>
      ) : null}
      {show('radiusMotion') ? (
        <>
          <AppearanceRow title={t('settings.appearance.radiusSize')}>
            <Select
              aria-label={t('settings.appearance.radiusSize')}
              value={radius}
              onChange={setRadius}
              options={(['small', 'medium', 'large'] as AppearanceRadius[]).map((value) => ({
                value,
                label: t(`settings.appearance.radius.${value}`)
              }))}
              {...appearanceSelectProps}
            />
          </AppearanceRow>
          <AppearanceRow title={t('settings.appearance.motion')}>
            <Switch
              aria-label={t('settings.appearance.motion')}
              checked={motionEnabled}
              onChange={setMotionEnabled}
            />
          </AppearanceRow>
        </>
      ) : null}
      {children}
    </SettingsSection>
  );
}

export const appearanceSelectProps = {
  virtual: false,
  variant: 'filled' as const,
  suffixIcon: <ChevronDown size={16} strokeWidth={1.6} aria-hidden />,
  className: 'keeco-appearance-select',
  getPopupContainer: () => document.body,
  styles: { popup: { root: { zIndex: 1800 } } }
};

export function AppearanceRow({
  id,
  className = '',
  title,
  description,
  children
}: {
  id?: string;
  className?: string;
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  const descriptionId = useId();
  return (
    <section
      id={id}
      className={`keeco-appearance-row-panel ${className}`.trim()}
      aria-label={title}
      aria-describedby={description ? descriptionId : undefined}
    >
      <SettingsRow
        label={title}
        description={description ? <span id={descriptionId}>{description}</span> : undefined}
      >
        {children}
      </SettingsRow>
    </section>
  );
}
