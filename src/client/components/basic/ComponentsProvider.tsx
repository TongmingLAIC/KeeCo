import './PickerControls.css';
import { ContentSpinIndicator } from './ContentLoadingBoundary';
import './foundations.css';
import { ConfigProvider, type ConfigProviderProps } from 'antd';
import { themeForeground } from '@keeco/shared/theme';
import { createInterfaceTypeScale } from '@keeco/shared/appearanceTypography';

export interface ComponentsProviderProps extends ConfigProviderProps {
  density?: 'comfortable' | 'compact' | 'management';
}
/** Palette and typography come from the host; control states belong to this library. */
export function ComponentsProvider({
  theme,
  button,
  density = 'comfortable',
  ...props
}: ComponentsProviderProps) {
  const fontSize = theme?.token?.fontSize ?? 14;
  const type = createInterfaceTypeScale(fontSize);
  const titleSize = type.title;
  const sectionSize = type.body;
  const compact = density === 'compact';
  const typeGrowth = Math.max(0, (theme?.token?.fontSize ?? 14) - 14) * 2;
  const solidInk = theme?.token?.colorPrimary
    ? themeForeground(theme.token.colorPrimary)
    : undefined;
  const menuHeight = theme?.components?.Menu?.itemHeight ?? 40;
  const controls = {
    controlHeight: (density === 'management' ? 40 : compact ? 32 : 36) + typeGrowth,
    controlHeightSM: 28 + typeGrowth,
    controlHeightLG: 40 + typeGrowth,
    borderRadius: 8,
    borderRadiusSM: 6,
    borderRadiusLG: 12
  };
  const focus = 'color-mix(in srgb, var(--ant-color-primary, #3264d6) 18%, transparent)';
  const fields = {
    ...controls,
    activeShadow: `0 0 0 2px ${focus}`,
    errorActiveShadow:
      '0 0 0 2px color-mix(in srgb, var(--ant-color-error, #dc2626) 14%, transparent)',
    warningActiveShadow:
      '0 0 0 2px color-mix(in srgb, var(--ant-color-warning, #d97706) 14%, transparent)'
  };
  return (
    <ConfigProvider
      {...props}
      spin={{ ...props.spin, indicator: <ContentSpinIndicator /> }}
      button={{ ...button, color: 'default', variant: 'text' }}
      input={{
        ...props.input,
        className: ['keeco-input', props.input?.className].filter(Boolean).join(' ')
      }}
      inputNumber={{
        ...props.inputNumber,
        className: ['keeco-input-number', props.inputNumber?.className].filter(Boolean).join(' ')
      }}
      select={{
        ...props.select,
        className: ['keeco-select', props.select?.className].filter(Boolean).join(' ')
      }}
      tabs={{
        ...props.tabs,
        className: ['keeco-tabs', props.tabs?.className].filter(Boolean).join(' ')
      }}
      checkbox={{
        ...props.checkbox,
        className: ['keeco-checkbox', props.checkbox?.className].filter(Boolean).join(' ')
      }}
      app={{
        ...props.app,
        className: ['keeco-app', props.app?.className].filter(Boolean).join(' ')
      }}
      theme={{
        ...theme,
        token: {
          ...theme?.token,
          ...(solidInk ? { colorTextLightSolid: solidInk } : {}),
          ...controls,
          fontWeightStrong: 500,
          fontSizeSM: type.caption,
          fontSizeLG: type.body,
          fontSizeHeading1: titleSize,
          fontSizeHeading2: sectionSize,
          fontSizeHeading3: sectionSize,
          fontSizeHeading4: sectionSize,
          fontSizeHeading5: sectionSize
        },
        components: {
          ...theme?.components,
          Card: {
            headerBg: theme?.token?.colorBgContainer,
            headerFontSize: sectionSize,
            headerFontSizeSM: sectionSize
          },
          Table: {
            borderColor: theme?.token?.colorSplit,
            headerBg: theme?.token?.colorFillTertiary ?? theme?.token?.colorBgLayout,
            headerColor: theme?.token?.colorText,
            rowSelectedBg: theme?.token?.colorPrimaryBg
          },
          Menu: {
            ...theme?.components?.Menu,
            itemHeight: typeof menuHeight === 'number' ? menuHeight + typeGrowth : menuHeight
          },
          Tabs: {
            ...theme?.components?.Tabs,
            titleFontSize: type.body,
            titleFontSizeSM: type.body,
            titleFontSizeLG: type.body
          },
          Modal: { ...theme?.components?.Modal, titleFontSize: sectionSize },
          Radio: { ...theme?.components?.Radio, ...(solidInk ? { colorWhite: solidInk } : {}) },
          Checkbox: {
            ...theme?.components?.Checkbox,
            ...(solidInk ? { colorWhite: solidInk } : {})
          },
          Switch: { ...theme?.components?.Switch, ...(solidInk ? { handleBg: solidInk } : {}) },
          Input: fields,
          InputNumber: fields,
          Select: { ...controls, activeOutlineColor: focus },
          TreeSelect: { ...controls, controlOutline: focus },
          Cascader: controls,
          DatePicker: fields,
          Mentions: fields,
          Button: {
            ...controls,
            fontWeight: 400,
            defaultBg: 'transparent',
            primaryShadow: 'none',
            defaultShadow: 'none',
            dangerShadow: 'none'
          }
        }
      }}
    />
  );
}
