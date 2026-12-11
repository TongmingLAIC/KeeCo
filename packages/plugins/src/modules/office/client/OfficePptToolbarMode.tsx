import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState, type ReactNode } from 'react';
import { Button, Dropdown, Popover } from '@keeco/components/basic';
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDown,
  PanelTop,
  PanelsTopLeft,
  PanelTopClose,
  Menu,
  Plus,
  Printer,
  MoreHorizontal,
  PaintRoller,
  Eraser,
  Columns2,
  ArrowDownAZ,
  WandSparkles,
  ArrowRightLeft
} from 'lucide-react';
import { OfficePendingCommand } from './OfficeToolbarChrome';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';
import { OfficeShapeGallery } from './OfficeShapeGallery';
import { OfficePptFontTools } from './OfficePptFontTools';
import { OfficePptCompactParagraphTools } from './OfficePptCompactParagraphTools';
import { useOfficePptToolbarWidth } from './OfficePptToolbarLayout';
import { OfficePptDrawingTools, OfficePptPageSettings } from './OfficePptStartMenus';
import type { PptAlignKind } from './OfficePptAlign';

export type OfficePptToolbarMode = 'compact' | 'professional';

export function OfficePptToolbarModeMenu({
  mode,
  onChange,
  onHide
}: {
  mode: OfficePptToolbarMode;
  onChange: (mode: OfficePptToolbarMode) => void;
  onHide: () => void;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  return (
    <Dropdown
      trigger={['click']}
      open={open}
      onOpenChange={setOpen}
      menu={{
        selectedKeys: [mode],
        items: [
          {
            key: 'compact',
            icon: <PanelTop size={15} />,
            label: (
              <span className="office-ppt-mode-label">
                {interfaceCopy('简约工具栏')}
                {mode === 'compact' ? <Check size={14} /> : null}
              </span>
            )
          },
          {
            key: 'professional',
            icon: <PanelsTopLeft size={15} />,
            label: (
              <span className="office-ppt-mode-label">
                {interfaceCopy('专业工具栏')}
                {mode === 'professional' ? <Check size={14} /> : null}
              </span>
            )
          },
          { type: 'divider' },
          { key: 'hidden', icon: <PanelTopClose size={15} />, label: interfaceCopy('隐藏工具栏') }
        ],
        onClick: ({ key }) => {
          setOpen(false);
          if (key === 'hidden') onHide();
          else onChange(key as OfficePptToolbarMode);
        }
      }}
    >
      <Button
        type="text"
        size="small"
        aria-label={interfaceCopy('工具栏切换')}
        aria-expanded={open}
        title={interfaceCopy('工具栏切换')}
        onMouseDown={(e) => e.preventDefault()}
      >
        <ChevronDown size={14} />
      </Button>
    </Dropdown>
  );
}

export function OfficePptToolbarRestore({ onRestore }: { onRestore: () => void }) {
  useInterfaceLanguage();
  return (
    <div className="office-ppt-toolbar-restore">
      <Button
        type="text"
        size="small"
        aria-label={interfaceCopy('展开幻灯片工具栏')}
        title={interfaceCopy('展开工具栏')}
        onClick={onRestore}
      >
        <ChevronsDown size={15} />
      </Button>
    </div>
  );
}

/** Single-row mode reuses the same document-bound actions as the professional toolbar. */
export function OfficePptCompactTools({
  leadingActions,
  insertContent,
  shapeAction,
  clearFormatAction,
  formatPainterAction,
  fontTools,
  paragraphActions,
  alignmentActions,
  lineSpacingAction,
  verticalAlignAction,
  columnsAction,
  directionAction,
  fillAction,
  fillTransparencyAction,
  outlineAction,
  effectAction,
  dashAction,
  softEdgeAction,
  lineArrowAction,
  glowAction,
  rotateAction,
  lineTransparencyAction,
  textInsetAction,
  pictureAdjustAction,
  pictureTransparencyAction,
  pictureGrayscaleAction,
  backgroundAction,
  shapePresetAction,
  slideSize,
  onSlideSize,
  locked = false,
  onOrder,
  orderDisabled,
  layersAction,
  onAlign,
  alignDisabled,
  alignCount,
  onGroup,
  onUngroup,
  presentDisabled,
  onPresent,
  onPrint
}: {
  leadingActions?: ReactNode;
  insertContent: ReactNode;
  shapeAction?: ReactNode;
  clearFormatAction?: ReactNode;
  formatPainterAction?: ReactNode;
  fontTools?: ReactNode;
  paragraphActions?: ReactNode;
  alignmentActions?: ReactNode;
  lineSpacingAction?: ReactNode;
  verticalAlignAction?: ReactNode;
  columnsAction?: ReactNode;
  directionAction?: ReactNode;
  fillAction?: ReactNode;
  fillTransparencyAction?: ReactNode;
  outlineAction?: ReactNode;
  effectAction?: ReactNode;
  dashAction?: ReactNode;
  softEdgeAction?: ReactNode;
  lineArrowAction?: ReactNode;
  glowAction?: ReactNode;
  rotateAction?: ReactNode;
  lineTransparencyAction?: ReactNode;
  textInsetAction?: ReactNode;
  pictureAdjustAction?: ReactNode;
  pictureTransparencyAction?: ReactNode;
  pictureGrayscaleAction?: ReactNode;
  backgroundAction?: ReactNode;
  shapePresetAction?: ReactNode;
  slideSize?: 'standard' | 'widescreen';
  onSlideSize?: (size: 'standard' | 'widescreen') => void;
  locked?: boolean;
  onOrder?: (order: 'forward' | 'backward' | 'front' | 'back') => void;
  orderDisabled?: boolean;
  layersAction?: ReactNode;
  onAlign?: (kind: PptAlignKind) => void;
  alignDisabled?: boolean;
  alignCount?: number;
  onGroup?: () => void;
  onUngroup?: () => void;
  presentDisabled: boolean;
  onPresent?: (fromStart: boolean) => void;
  /** Opens the print preview; absent keeps 打印 as a roadmap placeholder. */
  onPrint?: () => void;
}) {
  useInterfaceLanguage();
  const [menuOpen, setMenuOpen] = useState(false);
  const showParagraphs = useOfficePptToolbarWidth() >= 1100;
  return (
    <div
      className="office-ppt-compact-toolbar"
      role="toolbar"
      aria-label={interfaceCopy('PPT 简约工具栏')}
    >
      <Popover
        trigger="click"
        destroyOnHidden
        placement="bottomLeft"
        open={menuOpen}
        onOpenChange={setMenuOpen}
        content={
          <div className="office-ppt-compact-menu">
            <Popover trigger="click" destroyOnHidden placement="rightTop" content={insertContent}>
              <Button type="text">
                {interfaceCopy('插入')}
                <ChevronRight size={12} />
              </Button>
            </Popover>
            <OfficePendingCommand label={interfaceCopy('动画')} icon={WandSparkles} />
            <Dropdown
              trigger={['click']}
              menu={{
                items: [
                  { key: 'start', label: interfaceCopy('从头演示'), disabled: presentDisabled },
                  {
                    key: 'current',
                    label: interfaceCopy('从当前页演示'),
                    disabled: presentDisabled
                  }
                ],
                onClick: ({ key }) => {
                  setMenuOpen(false);
                  onPresent?.(key === 'start');
                }
              }}
            >
              <Button type="text">
                {interfaceCopy('放映')}
                <ChevronRight size={12} />
              </Button>
            </Dropdown>
          </div>
        }
      >
        <Button type="text" aria-label={interfaceCopy('幻灯片菜单')} aria-expanded={menuOpen}>
          <Menu size={14} />
          <span>{interfaceCopy('菜单')}</span>
          <ChevronDown size={10} />
        </Button>
      </Popover>
      <div className="office-ppt-compact-history">
        {leadingActions}
        {formatPainterAction ?? (
          <OfficePendingCommand label={interfaceCopy('格式刷')} icon={PaintRoller} compact />
        )}
        {clearFormatAction ?? (
          <OfficePendingCommand label={interfaceCopy('清除格式')} icon={Eraser} compact />
        )}
      </div>
      <Popover trigger="click" destroyOnHidden placement="bottomLeft" content={insertContent}>
        <Button type="text" aria-label={interfaceCopy('幻灯片插入')}>
          <Plus size={15} />
          <span>{interfaceCopy('插入')}</span>
          <ChevronDown size={10} />
        </Button>
      </Popover>
      <span className="office-ppt-compact-shape">{shapeAction ?? <OfficeShapeGallery />}</span>
      {fontTools ?? <OfficePptFontTools />}
      {showParagraphs ? (
        <OfficePptCompactParagraphTools
          paragraphActions={paragraphActions}
          alignmentActions={alignmentActions}
          lineSpacingAction={lineSpacingAction}
          verticalAlignAction={verticalAlignAction}
        />
      ) : null}
      <OfficeToolbarPopover
        trigger={(open) => (
          <Button
            type="text"
            aria-label={interfaceCopy('更多幻灯片工具')}
            aria-expanded={open}
            title={interfaceCopy('更多')}
          >
            <MoreHorizontal size={15} />
          </Button>
        )}
      >
        {' '}
        <div
          className="office-ppt-compact-more"
          role="group"
          aria-label={interfaceCopy('更多幻灯片工具')}
        >
          {!showParagraphs ? (
            <OfficePptCompactParagraphTools
              paragraphActions={paragraphActions}
              alignmentActions={alignmentActions}
              lineSpacingAction={lineSpacingAction}
              verticalAlignAction={verticalAlignAction}
            />
          ) : null}
          {columnsAction ?? (
            <OfficePendingCommand label={interfaceCopy('分栏')} icon={Columns2} compact dropdown />
          )}
          {directionAction ?? (
            <OfficePendingCommand
              label={interfaceCopy('文字方向')}
              icon={ArrowDownAZ}
              compact
              dropdown
            />
          )}
          <OfficePptDrawingTools
            fillAction={fillAction}
            fillTransparencyAction={fillTransparencyAction}
            outlineAction={outlineAction}
            effectAction={effectAction}
            dashAction={dashAction}
            softEdgeAction={softEdgeAction}
            lineArrowAction={lineArrowAction}
            glowAction={glowAction}
            rotateAction={rotateAction}
            lineTransparencyAction={lineTransparencyAction}
            textInsetAction={textInsetAction}
            pictureAdjustAction={pictureAdjustAction}
            shapePresetAction={shapePresetAction}
            pictureTransparencyAction={pictureTransparencyAction}
            pictureGrayscaleAction={pictureGrayscaleAction}
            onOrder={onOrder}
            orderDisabled={orderDisabled}
            layersAction={layersAction}
            onAlign={onAlign}
            alignDisabled={alignDisabled}
            alignCount={alignCount}
            onGroup={onGroup}
            onUngroup={onUngroup}
            inline
          />
          <OfficePendingCommand label={interfaceCopy('切换')} icon={ArrowRightLeft} />
          <OfficePendingCommand label={interfaceCopy('动画')} icon={WandSparkles} />
          <OfficePptPageSettings
            slideSize={slideSize}
            onSlideSize={onSlideSize}
            disabled={locked}
            backgroundAction={backgroundAction}
          />
        </div>
      </OfficeToolbarPopover>
      <span className="office-ppt-compact-print">
        {onPrint ? (
          <Button
            type="text"
            size="small"
            aria-label={interfaceCopy('打印')}
            title={interfaceCopy('打印')}
            onClick={onPrint}
          >
            <Printer size={15} aria-hidden />
          </Button>
        ) : (
          <OfficePendingCommand label={interfaceCopy('打印')} icon={Printer} compact />
        )}
      </span>
    </div>
  );
}
