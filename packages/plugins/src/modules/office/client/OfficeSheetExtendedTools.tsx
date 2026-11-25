import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { createElement, type ReactNode } from 'react';
import { Button, Dropdown, Tooltip } from '@keeco/components/basic';
import {
  AlignVerticalJustifyCenter,
  AlignVerticalJustifyEnd,
  ArrowDownToLine,
  ArrowUpToLine,
  ChevronDown,
  Grid2X2,
  Percent,
  Table2,
  ALargeSmall,
  type LucideIcon
} from 'lucide-react';
import type { XlsxCellFormat } from '@keeco/shared/api/types/office';
import { OfficePendingCommand } from './OfficeToolbarChrome';
import { officeSheetMenuLayout } from './officeSheetMenus';

const VERTICAL_ALIGNMENTS = [
  { key: 'top', label: '顶端对齐', icon: ArrowUpToLine },
  { key: 'center', label: '居中对齐', icon: AlignVerticalJustifyCenter },
  { key: 'bottom', label: '底端对齐', icon: ArrowDownToLine }
] as const;

/** Excel stores rotation as 0–90 for upward text, then 91–180 for downward
 *  text (angle − 90), with 255 reserved for stacked text. */
const TEXT_ROTATIONS = [
  { key: 0, label: '水平文字' },
  { key: 45, label: '向上旋转 45°' },
  { key: 90, label: '向上旋转 90°' },
  { key: 135, label: '向下旋转 45°' },
  { key: 180, label: '向下旋转 90°' },
  { key: 255, label: '竖排文字' }
] as const;

/** Compact-sheet fallback menus. They mirror the selection-bound bindings the
 * sheet editor passes in; the cell reads `vertical` (top|center|bottom) and
 * `textRotation` (degrees, 255 = stacked) from the same format payload. */
function SheetFormatOptions({
  label,
  icon: Icon,
  options,
  value,
  onChange,
  disabled
}: {
  label: string;
  icon: LucideIcon;
  options: readonly { key: string; label: string; icon?: LucideIcon }[];
  value: string;
  onChange: (key: string) => void;
  disabled: boolean;
}) {
  useInterfaceLanguage();
  return (
    <Dropdown
      trigger={['click']}
      destroyOnHidden
      menu={{
        ...officeSheetMenuLayout,
        selectable: true,
        selectedKeys: [value],
        onClick: ({ key }) => onChange(key),
        items: options.map((option) => ({
          key: option.key,
          label: interfaceCopy(option.label),
          ...(option.icon ? { icon: createElement(option.icon, { size: 14 }) } : {}),
          disabled
        }))
      }}
    >
      <Button
        type="text"
        size="small"
        aria-label={interfaceCopy(label)}
        title={interfaceCopy(label)}
      >
        <Icon size={15} aria-hidden />
        <ChevronDown size={12} aria-hidden />
      </Button>
    </Dropdown>
  );
}

/** Reference order; slots preserve the existing editor's selection-bound commands. */
export function OfficeSheetExtendedTools({
  format,
  onFormat,
  structureLocked,
  alignmentAction,
  verticalAction,
  wrapAction,
  mergeAction,
  tableStyleAction,
  numberFormatAction,
  percentAction,
  thousandsAction,
  textRotationAction,
  cellStyleAction
}: {
  /** Current cell format, used only by the fallbacks when the editor supplies
   * no bound actions. */
  format?: XlsxCellFormat;
  onFormat?: (patch: Partial<XlsxCellFormat>) => void;
  structureLocked?: boolean;
  alignmentAction?: ReactNode;
  verticalAction?: ReactNode;
  wrapAction?: ReactNode;
  mergeAction: ReactNode;
  tableStyleAction?: ReactNode;
  numberFormatAction?: ReactNode;
  percentAction?: ReactNode;
  thousandsAction?: ReactNode;
  textRotationAction?: ReactNode;
  cellStyleAction?: ReactNode;
}) {
  useInterfaceLanguage();
  return (
    <div
      className="office-sheet-extended-tools"
      role="group"
      aria-label={interfaceCopy('表格布局与数字工具')}
    >
      <div className="office-sheet-extended-group">
        {tableStyleAction ?? (
          <OfficePendingCommand label={interfaceCopy('表格样式')} icon={Table2} compact dropdown />
        )}
        {cellStyleAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('单元格样式')}
            icon={Grid2X2}
            compact
            dropdown
          />
        )}
      </div>
      <div className="office-sheet-extended-group">
        {alignmentAction}
        {verticalAction ??
          (onFormat ? (
            <SheetFormatOptions
              label="垂直对齐"
              icon={AlignVerticalJustifyEnd}
              options={VERTICAL_ALIGNMENTS}
              value={format?.vertical ?? 'bottom'}
              disabled={Boolean(structureLocked)}
              onChange={(vertical) => onFormat({ vertical })}
            />
          ) : (
            <PendingOptions
              label={interfaceCopy('垂直对齐')}
              icon={AlignVerticalJustifyEnd}
              options={[
                interfaceCopy('顶端对齐'),
                interfaceCopy('居中对齐'),
                interfaceCopy('底端对齐')
              ]}
            />
          ))}
        {textRotationAction ??
          (onFormat ? (
            <SheetFormatOptions
              label="文字方向"
              icon={ALargeSmall}
              options={TEXT_ROTATIONS.map((item) => ({ ...item, key: String(item.key) }))}
              value={String(format?.textRotation ?? 0)}
              disabled={Boolean(structureLocked)}
              onChange={(rotation) => onFormat({ textRotation: Number(rotation) })}
            />
          ) : (
            <PendingOptions
              label={interfaceCopy('文字方向')}
              icon={ALargeSmall}
              options={[
                interfaceCopy('逆时针斜排'),
                interfaceCopy('顺时针斜排'),
                interfaceCopy('竖排文字'),
                interfaceCopy('向上旋转文字'),
                interfaceCopy('向下旋转文字'),
                interfaceCopy('更多单元格对齐方式')
              ]}
            />
          ))}
        {wrapAction}
        {mergeAction}
      </div>
      <div className="office-sheet-extended-group">
        {numberFormatAction}
        {percentAction ?? (
          <OfficePendingCommand label={interfaceCopy('百分比样式')} icon={Percent} compact />
        )}
        {thousandsAction ?? (
          <Tooltip title={interfaceCopy('千位分隔样式 · 此功能暂未接入')}>
            <span
              className="office-pending-command"
              tabIndex={0}
              aria-label={interfaceCopy('千位分隔样式 · 此功能暂未接入')}
            >
              <Button type="text" size="small" disabled aria-label={interfaceCopy('千位分隔样式')}>
                <span className="office-sheet-thousands-symbol" aria-hidden>
                  0<sup>00</sup>
                </span>
              </Button>
            </span>
          </Tooltip>
        )}
      </div>
    </div>
  );
}

function PendingOptions({
  label,
  icon: Icon,
  options
}: {
  label: string;
  icon: LucideIcon;
  options: string[];
}) {
  useInterfaceLanguage();
  return (
    <Dropdown
      trigger={['click']}
      destroyOnHidden
      menu={{
        ...officeSheetMenuLayout,
        items: options.map((option) => ({
          key: option,
          label: option,
          disabled: true,
          title: interfaceCopy('{{v0}} · 此功能暂未接入', { v0: option })
        }))
      }}
    >
      <Button type="text" size="small" aria-label={label} title={label}>
        <Icon size={15} aria-hidden />
        <ChevronDown size={12} aria-hidden />
      </Button>
    </Dropdown>
  );
}
