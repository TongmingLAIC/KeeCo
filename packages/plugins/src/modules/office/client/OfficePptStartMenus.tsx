import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState, type ReactNode } from 'react';
import { Button, Popover } from '@keeco/components/basic';
import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalSpaceAround,
  AlignLeft,
  AlignCenter,
  AlignRight,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalJustifyCenter,
  AlignVerticalSpaceAround,
  ArrowDownToLine,
  ArrowUpToLine,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Group,
  IndentDecrease,
  IndentIncrease,
  Layers,
  LayoutTemplate,
  List,
  ListOrdered,
  ListStart,
  PaintBucket,
  PenTool,
  RectangleHorizontal,
  Scaling,
  Square,
  WandSparkles,
  type LucideIcon
} from 'lucide-react';
import { useOfficePptToolbarWidth } from './OfficePptToolbarLayout';
import { OfficePendingCommand } from './OfficeToolbarChrome';
import type { PptAlignKind } from './OfficePptAlign';

function Flyout({
  label,
  icon: Icon,
  children,
  nested = false
}: {
  label: string;
  icon: LucideIcon;
  children: ReactNode;
  nested?: boolean;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  return (
    <Popover
      trigger="click"
      placement={nested ? 'rightTop' : 'bottomLeft'}
      open={open}
      onOpenChange={setOpen}
      content={children}
    >
      <Button
        type="text"
        className={nested ? 'office-ppt-submenu-trigger' : 'office-ppt-command'}
        aria-label={label}
        aria-expanded={open}
        onMouseDown={(event) => event.preventDefault()}
      >
        <Icon size={nested ? 15 : 18} aria-hidden />
        <span>{label}</span>
        {nested ? (
          <ChevronRight size={12} aria-hidden />
        ) : (
          <ChevronDown className="office-ppt-command-arrow" size={10} aria-hidden />
        )}
      </Button>
    </Popover>
  );
}

/** Soft-edge picker for a selected shape. Each preset writes a:softEdge@rad via
 *  setElementStyle; 无 removes it (radius 0). */
export function OfficePptSoftEdgeMenu({
  value,
  disabled = false,
  onChange
}: {
  value?: number;
  disabled?: boolean;
  onChange: (softEdgePt: number) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const options = [
    [0, '无'],
    [2.5, '2.5 磅'],
    [5, '5 磅'],
    [10, '10 磅'],
    [20, '20 磅']
  ] as const;
  const active = value ?? 0;
  return (
    <Popover
      trigger="click"
      placement="bottomLeft"
      open={open}
      onOpenChange={setOpen}
      content={
        <div
          className="office-ppt-settings-menu"
          role="group"
          aria-label={interfaceCopy('柔化边缘选项')}
        >
          {options.map(([radius, label]) => (
            <Button
              key={radius}
              type="text"
              disabled={disabled}
              aria-pressed={Math.abs(active - radius) < 0.01}
              aria-label={interfaceCopy(label)}
              onClick={() => {
                onChange(radius);
                setOpen(false);
              }}
            >
              <span>{interfaceCopy(label)}</span>
              {Math.abs(active - radius) < 0.01 ? <Check size={14} aria-hidden /> : null}
            </Button>
          ))}
        </div>
      }
    >
      <Button
        type="text"
        disabled={disabled}
        aria-label={interfaceCopy('柔化边缘')}
        aria-expanded={open}
        onMouseDown={(event) => event.preventDefault()}
      >
        <WandSparkles size={14} aria-hidden />
        <span>{interfaceCopy('柔化边缘')}</span>
        <ChevronDown size={10} aria-hidden />
      </Button>
    </Popover>
  );
}

export function OfficePptParagraphTools({
  paragraphActions,
  alignmentActions,
  lineSpacingAction,
  verticalAlignAction,
  inline = false
}: {
  paragraphActions?: ReactNode;
  alignmentActions?: ReactNode;
  lineSpacingAction?: ReactNode;
  /** Vertical text anchor (top/center/bottom); absent keeps the placeholder. */
  verticalAlignAction?: ReactNode;
  inline?: boolean;
}) {
  useInterfaceLanguage();
  const width = useOfficePptToolbarWidth();
  const content = (
    <div
      className="office-ppt-paragraph-menu"
      role="group"
      aria-label={interfaceCopy('幻灯片段落工具')}
    >
      <div>
        {paragraphActions ?? (
          <>
            <OfficePendingCommand
              label={interfaceCopy('项目符号')}
              icon={List}
              compact
              reason={interfaceCopy('请先选中可编辑文字对象')}
            />
            <OfficePendingCommand
              label={interfaceCopy('数字编号')}
              icon={ListOrdered}
              compact
              reason={interfaceCopy('请先选中可编辑文字对象')}
            />
            <OfficePendingCommand
              label={interfaceCopy('减少缩进')}
              icon={IndentDecrease}
              compact
              reason={interfaceCopy('请先选中可编辑文字对象')}
            />
            <OfficePendingCommand
              label={interfaceCopy('增加缩进')}
              icon={IndentIncrease}
              compact
              reason={interfaceCopy('请先选中可编辑文字对象')}
            />
          </>
        )}
        {lineSpacingAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('行间距')}
            icon={AlignVerticalSpaceAround}
            compact
            reason={interfaceCopy('请先选中可编辑文字对象')}
          />
        )}
        <OfficePendingCommand label={interfaceCopy('分栏')} icon={Columns2} compact />
      </div>
      <div>
        {alignmentActions ?? (
          <>
            <OfficePendingCommand
              label={interfaceCopy('左对齐')}
              icon={AlignLeft}
              compact
              reason={interfaceCopy('请先选中可编辑文字对象')}
            />
            <OfficePendingCommand
              label={interfaceCopy('居中对齐')}
              icon={AlignCenter}
              compact
              reason={interfaceCopy('请先选中可编辑文字对象')}
            />
            <OfficePendingCommand
              label={interfaceCopy('右对齐')}
              icon={AlignRight}
              compact
              reason={interfaceCopy('请先选中可编辑文字对象')}
            />
            <OfficePendingCommand label={interfaceCopy('分散对齐')} icon={ListStart} compact />
          </>
        )}
        {verticalAlignAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('垂直对齐')}
            icon={AlignVerticalJustifyCenter}
            compact
          />
        )}
      </div>
    </div>
  );
  if (inline) return content;
  if (width >= 1180) return <div className="office-ppt-expanded-group">{content}</div>;
  return (
    <Flyout label={interfaceCopy('段落')} icon={AlignLeft}>
      {content}
    </Flyout>
  );
}

export function OfficePptDrawingTools({
  fillAction,
  onOrder,
  orderDisabled = false,
  layersAction,
  outlineAction,
  softEdgeAction,
  onAlign,
  alignDisabled = false,
  alignCount = 0,
  inline = false
}: {
  fillAction?: ReactNode;
  /** Restack the selected object; absent keeps the arrangement entries as a
   * capability roadmap. */
  onOrder?: (order: 'forward' | 'backward' | 'front' | 'back') => void;
  orderDisabled?: boolean;
  /** The 全部图层 selection pane; absent keeps the entry as a roadmap placeholder. */
  layersAction?: ReactNode;
  /** Shape outline colour/width control; absent keeps 边框设置 as a roadmap item. */
  outlineAction?: ReactNode;
  /** Soft-edge blur control; absent keeps 柔化边缘 as a roadmap item. */
  softEdgeAction?: ReactNode;
  /** Align or distribute the selected objects; absent keeps 对齐 as a roadmap
   * placeholder. Distribution needs three or more objects. */
  onAlign?: (kind: PptAlignKind) => void;
  alignDisabled?: boolean;
  /** Number of objects the current selection can align; distribution needs at
   * least three so the outermost two stay fixed. */
  alignCount?: number;
  inline?: boolean;
}) {
  useInterfaceLanguage();
  const arrange = (
    label: string,
    order: 'forward' | 'backward' | 'front' | 'back',
    Icon: LucideIcon
  ) =>
    onOrder ? (
      <Button
        type="text"
        disabled={orderDisabled}
        aria-label={interfaceCopy(label)}
        onClick={() => onOrder(order)}
      >
        <Icon size={15} aria-hidden />
        <span>{interfaceCopy(label)}</span>
      </Button>
    ) : (
      <OfficePendingCommand
        label={interfaceCopy(label)}
        icon={Icon}
        reason={interfaceCopy('请先选中可编辑形状')}
      />
    );
  const align = (label: string, kind: PptAlignKind, Icon: LucideIcon, needs = 2) => (
    <Button
      type="text"
      disabled={alignDisabled || alignCount < needs}
      aria-label={interfaceCopy(label)}
      onClick={() => onAlign?.(kind)}
    >
      <Icon size={15} aria-hidden />
      <span>{interfaceCopy(label)}</span>
    </Button>
  );
  const alignment = onAlign ? (
    <Flyout label={interfaceCopy('对齐')} icon={AlignLeft} nested>
      <div className="office-ppt-settings-menu" role="group" aria-label={interfaceCopy('对齐工具')}>
        {align('左对齐', 'left', AlignStartVertical)}
        {align('水平居中', 'center', AlignCenterHorizontal)}
        {align('右对齐', 'right', AlignEndVertical)}
        {align('顶端对齐', 'top', AlignStartHorizontal)}
        {align('垂直居中', 'middle', AlignCenterVertical)}
        {align('底端对齐', 'bottom', AlignEndHorizontal)}
        {align('横向分布', 'distribute-horizontal', AlignHorizontalSpaceAround, 3)}
        {align('纵向分布', 'distribute-vertical', AlignVerticalSpaceAround, 3)}
      </div>
    </Flyout>
  ) : (
    <OfficePendingCommand label={interfaceCopy('对齐')} icon={AlignLeft} />
  );
  const content = (
    <div
      className="office-ppt-drawing-menu"
      role="group"
      aria-label={interfaceCopy('幻灯片绘图工具')}
    >
      <Flyout label={interfaceCopy('排列')} icon={Layers}>
        <div
          className="office-ppt-settings-menu"
          role="group"
          aria-label={interfaceCopy('排列工具')}
        >
          {arrange('上移一层', 'forward', ArrowUp)}
          {arrange('置顶', 'front', ArrowUpToLine)}
          {arrange('下移一层', 'backward', ArrowDown)}
          {arrange('置底', 'back', ArrowDownToLine)}
          {layersAction ?? <OfficePendingCommand label={interfaceCopy('全部图层')} icon={Layers} />}
          {alignment}
        </div>
      </Flyout>
      <div className="office-ppt-drawing-grid">
        {inline ? <OfficePendingCommand label={interfaceCopy('组合')} icon={Group} /> : null}
        <OfficePendingCommand label={interfaceCopy('效果')} icon={WandSparkles} />
        {softEdgeAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('柔化边缘')}
            icon={WandSparkles}
            reason={interfaceCopy('请先选中可编辑形状')}
          />
        )}
        {fillAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('填充颜色')}
            icon={PaintBucket}
            reason={interfaceCopy('请先选中可编辑形状')}
          />
        )}
        {!inline ? <OfficePendingCommand label={interfaceCopy('组合')} icon={Group} /> : null}
        {outlineAction ?? <OfficePendingCommand label={interfaceCopy('边框设置')} icon={Square} />}
      </div>
    </div>
  );
  return inline ? (
    content
  ) : (
    <Flyout label={interfaceCopy('绘图')} icon={PenTool}>
      {content}
    </Flyout>
  );
}

/** Classify a deck's stored slide size into the two presets this editor can
 * write. The check is aspect-ratio based so a 10×5.625in deck (also 16:9) and a
 * 13.333×7.5in deck both read as widescreen. */
export function officePptSlideSize(
  pageWidthEmu?: number,
  pageHeightEmu?: number
): 'standard' | 'widescreen' | undefined {
  if (!pageWidthEmu || !pageHeightEmu) return undefined;
  return pageWidthEmu / pageHeightEmu >= 1.55 ? 'widescreen' : 'standard';
}

/** Deck aspect-ratio picker. Without a committed deck the entries stay a
 * capability roadmap; once a document is open they become real deck-level
 * commands. Shared by 页面设置 and the 美化 ribbon panel. */
export function OfficePptSlideSizeMenu({
  slideSize,
  onSlideSize,
  disabled = false,
  nested = false,
  icon = Scaling
}: {
  slideSize?: 'standard' | 'widescreen';
  onSlideSize?: (size: 'standard' | 'widescreen') => void;
  disabled?: boolean;
  nested?: boolean;
  icon?: LucideIcon;
}) {
  useInterfaceLanguage();
  const sizeLocked = disabled || !onSlideSize;
  const ratio = (size: 'standard' | 'widescreen', label: string, Icon: LucideIcon) =>
    onSlideSize ? (
      <Button
        type="text"
        // The active preset is already applied; re-sending it would only churn
        // a new document version for no visual change.
        disabled={sizeLocked || slideSize === size}
        aria-pressed={slideSize === size}
        aria-label={interfaceCopy(label)}
        onClick={() => onSlideSize(size)}
      >
        <Icon size={15} aria-hidden />
        <span>{interfaceCopy(label)}</span>
        {slideSize === size ? <Check size={14} aria-hidden /> : null}
      </Button>
    ) : (
      <OfficePendingCommand
        label={interfaceCopy(label)}
        icon={Icon}
        reason={interfaceCopy('请先打开可编辑演示文稿')}
      />
    );
  return (
    <Flyout label={interfaceCopy('幻灯片比例')} icon={icon} nested={nested}>
      <div
        className="office-ppt-settings-menu"
        role="group"
        aria-label={interfaceCopy('幻灯片比例选项')}
      >
        {ratio('standard', '标准（4：3）', Square)}
        {ratio('widescreen', '宽屏（16：9）', RectangleHorizontal)}
        <OfficePendingCommand label={interfaceCopy('自定义比例')} icon={Scaling} />
      </div>
    </Flyout>
  );
}

export function OfficePptPageSettings({
  slideSize,
  onSlideSize,
  disabled = false
}: {
  slideSize?: 'standard' | 'widescreen';
  onSlideSize?: (size: 'standard' | 'widescreen') => void;
  disabled?: boolean;
} = {}) {
  useInterfaceLanguage();
  return (
    <Flyout label={interfaceCopy('页面设置')} icon={LayoutTemplate}>
      <div
        className="office-ppt-settings-menu"
        role="group"
        aria-label={interfaceCopy('幻灯片页面设置')}
      >
        <OfficePendingCommand label={interfaceCopy('设置背景')} icon={PaintBucket} />
        <OfficePptSlideSizeMenu
          slideSize={slideSize}
          onSlideSize={onSlideSize}
          disabled={disabled}
          nested
        />
        <OfficePendingCommand label={interfaceCopy('母版编辑')} icon={LayoutTemplate} />
      </div>
    </Flyout>
  );
}
