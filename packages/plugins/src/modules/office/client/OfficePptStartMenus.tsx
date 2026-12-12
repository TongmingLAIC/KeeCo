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
  ArrowDown,
  ArrowDownAZ,
  ArrowDownToLine,
  ArrowUp,
  ArrowRightToLine,
  ArrowUpToLine,
  Blend,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Crop,
  Frame,
  Group,
  IndentDecrease,
  IndentIncrease,
  Layers,
  LayoutTemplate,
  List,
  ListOrdered,
  ListStart,
  Minus,
  PaintBucket,
  Palette,
  PenTool,
  RectangleHorizontal,
  RotateCw,
  Scaling,
  Shapes,
  Square,
  Ungroup,
  SunMedium,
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

/** Outline dash picker for a selected shape. Each preset writes a:prstDash via
 *  setElementStyle; the active value shows a check. */
export function OfficePptLineDashMenu({
  value,
  disabled = false,
  onChange
}: {
  value?: string;
  disabled?: boolean;
  onChange: (dash: string) => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const options = [
    ['solid', '实线'],
    ['dash', '虚线'],
    ['dot', '点线'],
    ['sysDash', '短划线'],
    ['sysDot', '短点线'],
    ['lgDash', '长虚线'],
    ['lgDashDot', '长划线点'],
    ['sysDashDot', '划线点']
  ] as const;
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
          aria-label={interfaceCopy('线型选项')}
        >
          {options.map(([dash, label]) => (
            <Button
              key={dash}
              type="text"
              disabled={disabled}
              aria-pressed={(value ?? 'solid') === dash}
              aria-label={interfaceCopy(label)}
              onClick={() => {
                onChange(dash);
                setOpen(false);
              }}
            >
              <span>{interfaceCopy(label)}</span>
              {(value ?? 'solid') === dash ? <Check size={14} aria-hidden /> : null}
            </Button>
          ))}
        </div>
      }
    >
      <Button
        type="text"
        disabled={disabled}
        aria-label={interfaceCopy('线型')}
        aria-expanded={open}
        onMouseDown={(event) => event.preventDefault()}
      >
        <Minus size={14} aria-hidden />
        <span>{interfaceCopy('线型')}</span>
        <ChevronDown size={10} aria-hidden />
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
  columnsAction,
  directionAction,
  inline = false
}: {
  paragraphActions?: ReactNode;
  alignmentActions?: ReactNode;
  lineSpacingAction?: ReactNode;
  /** Vertical text anchor (top/center/bottom); absent keeps the placeholder. */
  verticalAlignAction?: ReactNode;
  /** Text column layout control; absent keeps 分栏 as a roadmap item. */
  columnsAction?: ReactNode;
  /** Text direction control; absent keeps 文字方向 as a roadmap item. */
  directionAction?: ReactNode;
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
        {columnsAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('分栏')}
            icon={Columns2}
            compact
            reason={interfaceCopy('请先选中可编辑文字对象')}
          />
        )}
        {directionAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('文字方向')}
            icon={ArrowDownAZ}
            compact
            reason={interfaceCopy('请先选中可编辑文字对象')}
          />
        )}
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
  fillTransparencyAction,
  onOrder,
  orderDisabled = false,
  layersAction,
  outlineAction,
  effectAction,
  dashAction,
  softEdgeAction,
  lineArrowAction,
  glowAction,
  rotateAction,
  lineTransparencyAction,
  textInsetAction,
  cropAction,
  pictureAdjustAction,
  shapePresetAction,
  onAlign,
  alignDisabled = false,
  alignCount = 0,
  onGroup,
  onUngroup,
  inline = false
}: {
  /** Group two or more selected objects; absent keeps 组合 as a roadmap item. */
  onGroup?: () => void;
  /** Dissolve the selected group; absent keeps 取消组合 as a roadmap item. */
  onUngroup?: () => void;
  fillAction?: ReactNode;
  /** Solid fill transparency picker; absent keeps 填充透明度 as a roadmap item. */
  fillTransparencyAction?: ReactNode;
  /** Restack the selected object; absent keeps the arrangement entries as a
   * capability roadmap. */
  onOrder?: (order: 'forward' | 'backward' | 'front' | 'back') => void;
  orderDisabled?: boolean;
  /** The 全部图层 selection pane; absent keeps the entry as a roadmap placeholder. */
  layersAction?: ReactNode;
  /** Shape outline colour/width control; absent keeps 边框设置 as a roadmap item. */
  outlineAction?: ReactNode;
  /** Shape shadow effect control; absent keeps 效果 as a roadmap placeholder. */
  effectAction?: ReactNode;
  /** Shape outline dash control; absent keeps 线型 as a roadmap item. */
  dashAction?: ReactNode;
  /** Soft-edge blur control; absent keeps 柔化边缘 as a roadmap item. */
  softEdgeAction?: ReactNode;
  /** Outline start/end arrowhead toggles; absent keeps 箭头 as a roadmap item. */
  lineArrowAction?: ReactNode;
  /** Shape glow toggle; absent keeps 发光效果 as a roadmap item. */
  glowAction?: ReactNode;
  /** Rotation / mirror control; absent keeps 旋转 as a roadmap item. */
  rotateAction?: ReactNode;
  /** Outline transparency picker; absent keeps 线条透明度 as a roadmap item. */
  lineTransparencyAction?: ReactNode;
  /** Text-body inner margins control; absent keeps 文本边距 as a roadmap item. */
  textInsetAction?: ReactNode;
  /** Picture crop control; absent keeps 裁剪 as a roadmap item. */
  cropAction?: ReactNode;
  /** Picture brightness/contrast control; absent keeps 图片校正 as a roadmap item. */
  pictureAdjustAction?: ReactNode;
  /** Shape geometry preset picker; absent keeps 更改形状 as a roadmap item. */
  shapePresetAction?: ReactNode;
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
        {inline ? (
          onGroup ? (
            <Button type="text" aria-label={interfaceCopy('组合')} onClick={onGroup}>
              <Group size={15} aria-hidden />
              <span>{interfaceCopy('组合')}</span>
            </Button>
          ) : (
            <OfficePendingCommand label={interfaceCopy('组合')} icon={Group} />
          )
        ) : null}
        {inline && onUngroup ? (
          <Button type="text" aria-label={interfaceCopy('取消组合')} onClick={onUngroup}>
            <Ungroup size={15} aria-hidden />
            <span>{interfaceCopy('取消组合')}</span>
          </Button>
        ) : null}
        {effectAction ?? <OfficePendingCommand label={interfaceCopy('效果')} icon={WandSparkles} />}
        {glowAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('发光效果')}
            icon={WandSparkles}
            reason={interfaceCopy('请先选中可编辑形状')}
          />
        )}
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
        {fillTransparencyAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('填充透明度')}
            icon={Blend}
            reason={interfaceCopy('请先选中可编辑形状')}
          />
        )}
        {!inline ? (
          onGroup ? (
            <Button type="text" aria-label={interfaceCopy('组合')} onClick={onGroup}>
              <Group size={15} aria-hidden />
              <span>{interfaceCopy('组合')}</span>
            </Button>
          ) : (
            <OfficePendingCommand label={interfaceCopy('组合')} icon={Group} />
          )
        ) : null}
        {!inline && onUngroup ? (
          <Button type="text" aria-label={interfaceCopy('取消组合')} onClick={onUngroup}>
            <Ungroup size={15} aria-hidden />
            <span>{interfaceCopy('取消组合')}</span>
          </Button>
        ) : null}
        {outlineAction ?? <OfficePendingCommand label={interfaceCopy('边框设置')} icon={Square} />}
        {dashAction ?? <OfficePendingCommand label={interfaceCopy('线型')} icon={Minus} />}
        {lineTransparencyAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('线条透明度')}
            icon={Minus}
            reason={interfaceCopy('请先选中可编辑形状')}
          />
        )}
        {lineArrowAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('箭头')}
            icon={ArrowRightToLine}
            reason={interfaceCopy('请先选中可编辑形状')}
          />
        )}
        {rotateAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('旋转')}
            icon={RotateCw}
            reason={interfaceCopy('请先选中可编辑形状')}
          />
        )}
        {textInsetAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('文本边距')}
            icon={Frame}
            reason={interfaceCopy('请先选中可编辑形状')}
          />
        )}
        {cropAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('裁剪')}
            icon={Crop}
            reason={interfaceCopy('请先选中图片')}
          />
        )}
        {pictureAdjustAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('图片校正')}
            icon={SunMedium}
            reason={interfaceCopy('请先选中图片')}
          />
        )}
        {shapePresetAction ?? (
          <OfficePendingCommand
            label={interfaceCopy('更改形状')}
            icon={Shapes}
            reason={interfaceCopy('请先选中可编辑形状')}
          />
        )}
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

/** The six structural Office themes. Picking one replaces the deck master,
 * layouts and theme (rearrangeTheme), not only the palette, so it is a separate
 * entry from the recolour gallery. Colors mirror the shipped theme files so the
 * swatch previews the real deck. */
export const OFFICE_STRUCTURE_THEMES = [
  { id: 'briefing', label: '商务汇报', colors: ['1C2834', '8C3A2F', 'F7F4EF'] },
  { id: 'launch', label: '科技发布', colors: ['E8EEF4', '3DDCFF', '0E141B'] },
  { id: 'defense', label: '学术答辩', colors: ['1A1A1A', '1F4E79', 'FFFFFF'] },
  { id: 'civic', label: '政务', colors: ['2B2B2B', 'C00000', 'FFF8F6'] },
  { id: 'studio', label: '创意', colors: ['241C15', 'E85D04', 'FBF7F2'] },
  { id: 'plain', label: '极简', colors: ['222222', '444444', 'FFFFFF'] }
] as const;

/** Structural theme switcher. Distinct from the palette gallery: this rewrites
 * the master and layouts, so placeholder text survives but free shapes are
 * reported as unmatched. */
export function OfficePptLayoutThemeMenu({
  onApply,
  onConvertLegacy,
  disabled = false,
  nested = false,
  icon = Palette
}: {
  onApply?: (theme: string) => void;
  /** Maps absolute Title / Body N shapes onto layout placeholders. */
  onConvertLegacy?: () => void;
  disabled?: boolean;
  nested?: boolean;
  icon?: LucideIcon;
}) {
  useInterfaceLanguage();
  return (
    <Flyout label={interfaceCopy('版式主题')} icon={icon} nested={nested}>
      <div
        className="office-ppt-settings-menu"
        role="group"
        aria-label={interfaceCopy('版式主题选项')}
      >
        {onApply
          ? OFFICE_STRUCTURE_THEMES.map((theme) => (
              <Button
                type="text"
                key={theme.id}
                disabled={disabled}
                aria-label={interfaceCopy('应用版式主题 {{v0}}', {
                  v0: interfaceCopy(theme.label)
                })}
                onClick={() => onApply(theme.id)}
              >
                <span className="office-ppt-layout-theme-swatches" aria-hidden>
                  {theme.colors.map((color) => (
                    <i key={color} style={{ background: `#${color}` }} />
                  ))}
                </span>
                <span>{interfaceCopy(theme.label)}</span>
              </Button>
            ))
          : OFFICE_STRUCTURE_THEMES.map((theme) => (
              <OfficePendingCommand
                key={theme.id}
                label={interfaceCopy(theme.label)}
                icon={Palette}
                reason={interfaceCopy('请先打开可编辑演示文稿')}
              />
            ))}
        <i className="office-toolbar-divider" aria-hidden />
        {onConvertLegacy ? (
          <Button type="text" disabled={disabled} onClick={onConvertLegacy}>
            <LayoutTemplate size={15} aria-hidden />
            <span>{interfaceCopy('转换为版式占位')}</span>
          </Button>
        ) : (
          <OfficePendingCommand
            label={interfaceCopy('转换为版式占位')}
            icon={LayoutTemplate}
            reason={interfaceCopy('请先打开可编辑演示文稿')}
          />
        )}
      </div>
    </Flyout>
  );
}

export function OfficePptPageSettings({
  slideSize,
  onSlideSize,
  disabled = false,
  backgroundAction
}: {
  slideSize?: 'standard' | 'widescreen';
  onSlideSize?: (size: 'standard' | 'widescreen') => void;
  disabled?: boolean;
  /** Slide or master background picker; absent keeps 设置背景 as a roadmap item. */
  backgroundAction?: ReactNode;
} = {}) {
  useInterfaceLanguage();
  return (
    <Flyout label={interfaceCopy('页面设置')} icon={LayoutTemplate}>
      <div
        className="office-ppt-settings-menu"
        role="group"
        aria-label={interfaceCopy('幻灯片页面设置')}
      >
        {backgroundAction ?? (
          <OfficePendingCommand label={interfaceCopy('设置背景')} icon={PaintBucket} />
        )}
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
