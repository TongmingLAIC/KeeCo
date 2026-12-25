import { useOfficePptToolbarPreference } from './officePptToolbarPreference';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  Select as AntSelect,
  Button as TextButton,
  Checkbox,
  Popover,
  Tooltip
} from '@keeco/components/basic';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { MultilineInput, TextInput } from '@keeco/components/basic/TextFields';
import {
  Plus,
  Grid2X2,
  ChevronDown,
  PaintRoller,
  Eraser,
  LayoutTemplate,
  List,
  FilePlus,
  Printer,
  WandSparkles,
  Music,
  Video
} from 'lucide-react';
import {
  OfficePptToolbarModeMenu,
  OfficePptToolbarRestore,
  OfficePptCompactTools
} from './OfficePptToolbarMode';
import {
  OfficePptToolbarFrame,
  OfficePptStandaloneInsert,
  OfficePptStartToolbar
} from './OfficePptToolbarLayout';
import { OfficeToolbarTabs, OfficePendingCommand } from './OfficeToolbarChrome';
import type { PptAlignKind } from './OfficePptAlign';
import { OfficePptRibbonPanels } from './OfficePptRibbonPanels';
import { OfficePptFindReplace } from './OfficePptFindReplace';
import { OfficePptLinkMenu } from './OfficePptLinkMenu';
import { OfficePptFooterMenu } from './OfficePptFooterMenu';
import { OfficePptSlideNumberMenu } from './OfficePptSlideNumberMenu';
import {
  OfficePptTableMenu,
  OfficePptChartMenu,
  OfficePptTemplateMenu
} from './OfficePptInsertMenus';
import { OfficeShapeGallery } from './OfficeShapeGallery';
import { OfficeColorPicker } from './OfficeStylePickers';
import { OfficePptFontTools } from './OfficePptFontTools';
import {
  OfficePptParagraphTools,
  OfficePptDrawingTools,
  OfficePptPageSettings
} from './OfficePptStartMenus';
import { useState, type ReactNode } from 'react';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import type {
  OfficeElement,
  OfficeSlide,
  OfficeSlideTransition
} from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';

/** The two table styles the package can render: the built-in "Medium Style 2 -
 *  Accent 1" GUID the engine writes by default and the deck's own ThemeTable
 *  style. PowerPoint/WPS resolve both natively. */
const PPT_TABLE_STYLES: ReadonlyArray<{ styleId: string; name: string; accent: string }> = [
  {
    styleId: '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}',
    name: '中等样式 2 - 强调 1',
    accent: '#4472C4' // token-exempt: swatch previews a native table-style accent, a document-model value independent of the app theme
  },
  {
    styleId: '{A7C3E1B2-4D55-4F10-9B6E-0C8F2A91D4E7}',
    name: '主题表格样式',
    accent: '#B4C6E7' // token-exempt: swatch previews a native table-style accent, a document-model value independent of the app theme
  }
];

/** Boolean a:tblPr flags exposed as checkboxes below the gallery. */
const PPT_TABLE_STYLE_OPTIONS: ReadonlyArray<
  ['firstRow' | 'lastRow' | 'firstColumn' | 'lastColumn' | 'bandRow' | 'bandColumn', string]
> = [
  ['firstRow', '标题行'],
  ['bandRow', '镶边行'],
  ['firstColumn', '第一列'],
  ['lastColumn', '最后一列'],
  ['bandColumn', '镶边列']
];

export function insertSlideLayoutIds(packageLayouts: readonly string[] | undefined): string[] {
  const names = (packageLayouts ?? []).filter((name) => name !== '');
  if (!names.includes('cover')) return Object.keys(officeSlideLayoutLabels);
  return names;
}

export const officeSlideLayoutLabels: Record<string, string> = {
  get cover() {
    return interfaceCopy('封面');
  },
  get hero() {
    return interfaceCopy('主题陈述');
  },
  get agenda() {
    return interfaceCopy('目录');
  },
  get bullets() {
    return interfaceCopy('标题与要点');
  },
  get columns() {
    return interfaceCopy('双栏内容');
  },
  get comparison() {
    return interfaceCopy('对比');
  },
  get picture() {
    return interfaceCopy('图片');
  },
  get data() {
    return interfaceCopy('数据');
  },
  get steps() {
    return interfaceCopy('步骤');
  },
  get 'case-study'() {
    return interfaceCopy('案例对照');
  },
  get decision() {
    return interfaceCopy('决策与下一步');
  },
  get exhibit() {
    return interfaceCopy('图文证据');
  },
  get architecture() {
    return interfaceCopy('分层架构');
  },
  get pipeline() {
    return interfaceCopy('输入到交付');
  },
  get figure() {
    return interfaceCopy('单个数字');
  },
  get canvas() {
    return interfaceCopy('自由画布');
  },
  get swimlane() {
    return interfaceCopy('跨角色泳道');
  },
  get cycle() {
    return interfaceCopy('反馈循环');
  },
  get branch() {
    return interfaceCopy('条件分支');
  },
  get timeline() {
    return interfaceCopy('时间线');
  },
  get metrics() {
    return interfaceCopy('关键指标');
  },
  get matrix() {
    return interfaceCopy('矩阵');
  },
  get dashboard() {
    return interfaceCopy('数据概览');
  },
  get section() {
    return interfaceCopy('章节页');
  },
  get quote() {
    return interfaceCopy('引用');
  },
  get table() {
    return interfaceCopy('数据表');
  },
  get end() {
    return interfaceCopy('结束页');
  }
};

export function officeSlideLayoutLabel(layout: string): string {
  return officeSlideLayoutLabels[layout] ?? interfaceCopy('其他版式');
}

export function OfficePptAdvancedTools({
  session,
  slide,
  element,
  leadingActions,
  insertActions,
  imageAction,
  textBoxAction,
  tableAction,
  chartAction,
  themeAction,
  rearrangeThemeAction,
  brandMarkAction,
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
  cropAction,
  pictureAdjustAction,
  shapePresetAction,
  pictureTransparencyAction,
  pictureGrayscaleAction,
  onOrder,
  orderDisabled,
  layersAction,
  onAlign,
  alignDisabled,
  alignCount,
  onGroup,
  onUngroup,
  backgroundAction,
  slideSize,
  onSlideSize,
  onPresent,
  onPrint,
  zoom,
  onZoom,
  snap,
  onToggleSnap,
  ruler,
  onToggleRuler,
  guides,
  onToggleGuides,
  grid,
  onToggleGrid,
  toolbarContainer
}: {
  session: OfficeSession;
  slide: OfficeSlide;
  element?: OfficeElement;
  pageWidth: number;
  pageHeight: number;
  leadingActions?: ReactNode;
  insertActions?: ReactNode;
  imageAction?: ReactNode;
  textBoxAction?: ReactNode;
  tableAction?: (inline?: boolean) => ReactNode;
  chartAction?: (inline?: boolean) => ReactNode;
  themeAction?: ReactNode;
  /** The 更换主题 command: swaps master, layouts and theme (rearrangeTheme). */
  rearrangeThemeAction?: ReactNode;
  brandMarkAction?: ReactNode;
  shapeAction?: (inline?: boolean) => ReactNode;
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
  cropAction?: ReactNode;
  pictureAdjustAction?: ReactNode;
  shapePresetAction?: ReactNode;
  /** Picture transparency picker; absent keeps 图片透明度 as a roadmap item. */
  pictureTransparencyAction?: ReactNode;
  /** Picture grayscale toggle; absent keeps 图片灰度 as a roadmap item. */
  pictureGrayscaleAction?: ReactNode;
  onOrder?: (order: 'forward' | 'backward' | 'front' | 'back') => void;
  orderDisabled?: boolean;
  layersAction?: ReactNode;
  onAlign?: (kind: PptAlignKind) => void;
  alignDisabled?: boolean;
  alignCount?: number;
  /** Group the multi-selection; absent keeps 组合 as a roadmap item. */
  onGroup?: () => void;
  /** Dissolve the selected group; absent keeps 取消组合 as a roadmap item. */
  onUngroup?: () => void;
  backgroundAction?: ReactNode;
  slideSize?: 'standard' | 'widescreen';
  onSlideSize?: (size: 'standard' | 'widescreen') => void;
  onPresent?: (fromStart: boolean) => void;
  /** Open the print preview; absent keeps 打印 as a roadmap placeholder. */
  onPrint?: () => void;
  /** Deck zoom in percent shared with the status bar; undefined disables the control. */
  zoom?: number;
  onZoom?: (zoom: number) => void;
  /** Whether drags snap to the slide centre lines; a drawing aid only. */
  snap?: boolean;
  onToggleSnap?: () => void;
  /** Whether the slide ruler is shown; toggling is view-only. */
  ruler?: boolean;
  onToggleRuler?: () => void;
  /** Whether centre guides overlay the slide; toggling is view-only. */
  guides?: boolean;
  onToggleGuides?: () => void;
  /** Whether the drawing grid overlays the slide; toggling is view-only. */
  grid?: boolean;
  onToggleGrid?: () => void;
  toolbarContainer?: HTMLElement | null;
}) {
  useInterfaceLanguage();
  const [activeTab, setActiveTab] = useState('开始');
  const [notesOpen, setNotesOpen] = useState(false);
  const { toolbarHidden, setToolbarHidden, toolbarMode, setToolbarMode } =
    useOfficePptToolbarPreference();
  const locked = Boolean(
    session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  const key = `notes:${slide.slideId}`;
  // Row operations need every cell unmerged: a merged cell (editable:false) makes
  // the kernel refuse insert/delete, so disable the controls instead of failing.
  const tableRows =
    element?.kind === 'table' && element.cells?.length
      ? [...new Set(element.cells.map((cell) => cell.row))].sort((left, right) => left - right)
      : [];
  const rowEditable = Boolean(element?.cells?.every((cell) => cell.editable));
  const tableColumns =
    element?.kind === 'table' && element.cells?.length
      ? [...new Set(element.cells.map((cell) => cell.column))].sort((left, right) => left - right)
      : [];
  const insertBlankSlide = (inline = false) => (
    <TextButton
      type="text"
      className={inline ? 'office-ppt-insert-inline' : undefined}
      disabled={locked}
      aria-label={interfaceCopy('插入空白页面')}
      title={interfaceCopy('在当前幻灯片后插入空白页')}
      onClick={() =>
        session.apply(`slide:${createClientCorrelationToken()}`, [
          {
            type: 'insertSlide',
            afterSlideId: slide.slideId,
            clientRef: createClientCorrelationToken(),
            title: ''
          }
        ])
      }
    >
      <FilePlus size={inline ? 15 : 18} aria-hidden />
      <span>{interfaceCopy('空白页面')}</span>
    </TextButton>
  );
  // Reuse the deck's real layout placeholders instead of synthesizing a blank
  // page: insertSlide with a layout builds the titled/body slide from that
  // layout's geometry, matching the page-actions layout select.
  const templateSlideAction = (
    <OfficePptTemplateMenu
      disabled={locked}
      items={insertSlideLayoutIds(session.document?.result?.inspect?.layouts).map((key) => ({
        id: key,
        label: officeSlideLayoutLabel(key)
      }))}
      onInsert={(layout) =>
        session.apply(`slide:${createClientCorrelationToken()}`, [
          {
            type: 'insertSlide',
            afterSlideId: slide.slideId,
            clientRef: createClientCorrelationToken(),
            title: officeSlideLayoutLabels[layout] ?? interfaceCopy('新幻灯片'),
            layout,
            bullets: []
          }
        ])
      }
    />
  );
  const transition = slide.transition?.effect ?? 'none';
  const applyTransition = (effect: OfficeSlideTransition, durationMs?: number) =>
    session.apply(`transition:${slide.slideId}:${effect}:${durationMs ?? ''}`, [
      {
        type: 'setSlideTransition',
        slideId: slide.slideId,
        effect,
        ...(durationMs !== undefined ? { durationMs } : {})
      }
    ]);
  const applyTransitionAll = (effect: OfficeSlideTransition, durationMs?: number) => {
    const slides = session.document?.result?.inspect?.slides ?? [];
    session.apply(`transition:all:${effect}:${durationMs ?? ''}`, [
      ...slides.map((item) => ({
        type: 'setSlideTransition' as const,
        slideId: item.slideId,
        effect,
        ...(durationMs !== undefined ? { durationMs } : {})
      }))
    ]);
  };
  const insertContent = (
    <div className="office-ppt-insert-menu">
      {insertBlankSlide(true)}
      {textBoxAction ?? insertActions}
      {shapeAction?.(true) ?? <OfficeShapeGallery inline />}
      {imageAction}
      <OfficePendingCommand label={interfaceCopy('音频')} icon={Music} />
      <OfficePendingCommand label={interfaceCopy('视频')} icon={Video} />
      {tableAction?.(true) ?? <OfficePptTableMenu inline />}
      <OfficePptLinkMenu session={session} element={element} locked={locked} inline />
      <OfficePptFooterMenu session={session} slide={slide} locked={locked} inline />
      <OfficePptSlideNumberMenu session={session} slide={slide} locked={locked} inline />
      {chartAction?.(true) ?? <OfficePptChartMenu inline />}
    </div>
  );
  return (
    <>
      <OfficePptToolbarFrame
        hidden={toolbarHidden}
        compact={toolbarMode === 'compact'}
        container={toolbarContainer}
      >
        {toolbarHidden ? (
          <OfficePptToolbarRestore onRestore={() => setToolbarHidden(false)} />
        ) : toolbarMode === 'compact' ? (
          <OfficePptCompactTools
            leadingActions={leadingActions}
            insertContent={insertContent}
            shapeAction={shapeAction?.()}
            clearFormatAction={clearFormatAction}
            formatPainterAction={formatPainterAction}
            fontTools={fontTools}
            paragraphActions={paragraphActions}
            alignmentActions={alignmentActions}
            lineSpacingAction={lineSpacingAction}
            verticalAlignAction={verticalAlignAction}
            columnsAction={columnsAction}
            directionAction={directionAction}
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
            pictureTransparencyAction={pictureTransparencyAction}
            pictureGrayscaleAction={pictureGrayscaleAction}
            backgroundAction={backgroundAction}
            shapePresetAction={shapePresetAction}
            slideSize={slideSize}
            onSlideSize={onSlideSize}
            locked={locked}
            onOrder={onOrder}
            orderDisabled={orderDisabled}
            layersAction={layersAction}
            onAlign={onAlign}
            alignDisabled={alignDisabled}
            alignCount={alignCount}
            onGroup={onGroup}
            onUngroup={onUngroup}
            presentDisabled={locked || Boolean(session.dirty) || !onPresent}
            onPresent={onPresent}
            onPrint={onPrint}
          />
        ) : (
          <OfficeToolbarTabs
            tabs={['开始', '插入', '美化', '切换', '动画', '放映', '视图']}
            active={activeTab}
            onChange={setActiveTab}
            label={interfaceCopy('PPT 工具栏')}
          >
            {activeTab === '开始' && !toolbarHidden ? (
              <OfficePptStartToolbar>
                <div className="office-ppt-history-tools">
                  {leadingActions}
                  {formatPainterAction ?? (
                    <OfficePendingCommand
                      label={interfaceCopy('格式刷')}
                      icon={PaintRoller}
                      compact
                    />
                  )}
                  {clearFormatAction ?? (
                    <OfficePendingCommand label={interfaceCopy('清除格式')} icon={Eraser} compact />
                  )}
                </div>
                <Popover trigger="click" placement="bottomLeft" content={insertContent}>
                  <TextButton
                    type="text"
                    className="office-ppt-command"
                    aria-label={interfaceCopy('幻灯片插入')}
                  >
                    <Plus size={18} />
                    <span>{interfaceCopy('插入')}</span>
                    <ChevronDown className="office-ppt-command-arrow" size={10} />
                  </TextButton>
                </Popover>
                <OfficePptStandaloneInsert>
                  {textBoxAction}
                  {shapeAction?.() ?? <OfficeShapeGallery />}
                </OfficePptStandaloneInsert>
                {!toolbarHidden ? (fontTools ?? <OfficePptFontTools />) : null}
                {!toolbarHidden ? (
                  <OfficePptParagraphTools
                    paragraphActions={paragraphActions}
                    alignmentActions={alignmentActions}
                    lineSpacingAction={lineSpacingAction}
                    verticalAlignAction={verticalAlignAction}
                    columnsAction={columnsAction}
                    directionAction={directionAction}
                  />
                ) : null}
                {!toolbarHidden ? (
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
                    cropAction={cropAction}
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
                  />
                ) : null}
                <OfficePendingCommand label={interfaceCopy('动画')} icon={WandSparkles} />
                {!toolbarHidden ? (
                  <OfficePptPageSettings
                    slideSize={slideSize}
                    onSlideSize={onSlideSize}
                    disabled={locked}
                    backgroundAction={backgroundAction}
                  />
                ) : null}
                {onPrint ? (
                  <TextButton type="text" aria-label={interfaceCopy('打印')} onClick={onPrint}>
                    <Printer size={15} aria-hidden />
                    <span>{interfaceCopy('打印')}</span>
                  </TextButton>
                ) : (
                  <OfficePendingCommand label={interfaceCopy('打印')} icon={Printer} />
                )}
              </OfficePptStartToolbar>
            ) : null}
            {activeTab !== '开始' && !toolbarHidden ? (
              <OfficePptRibbonPanels
                active={activeTab}
                textBoxAction={textBoxAction}
                imageAction={imageAction}
                tableAction={tableAction}
                chartAction={chartAction}
                themeAction={themeAction}
                rearrangeThemeAction={rearrangeThemeAction}
                brandMarkAction={brandMarkAction}
                shapeAction={shapeAction}
                backgroundAction={backgroundAction}
                linkAction={
                  <OfficePptLinkMenu session={session} element={element} locked={locked} />
                }
                footerAction={
                  <OfficePptFooterMenu session={session} slide={slide} locked={locked} />
                }
                slideNumberAction={
                  <OfficePptSlideNumberMenu session={session} slide={slide} locked={locked} />
                }
                slideSize={slideSize}
                onSlideSize={onSlideSize}
                slideSizeDisabled={locked}
                insertSlideAction={insertBlankSlide()}
                templateSlideAction={templateSlideAction}
                presentDisabled={locked || Boolean(session.dirty) || !onPresent}
                onPresent={onPresent}
                notesOpen={notesOpen}
                onNotes={() => setNotesOpen(!notesOpen)}
                zoom={zoom}
                onZoom={onZoom}
                snap={snap}
                onToggleSnap={onToggleSnap}
                ruler={ruler}
                onToggleRuler={onToggleRuler}
                guides={guides}
                onToggleGuides={onToggleGuides}
                grid={grid}
                onToggleGrid={onToggleGrid}
                transition={transition}
                transitionDurationMs={slide.transition?.durationMs}
                onTransition={applyTransition}
                onTransitionAll={applyTransitionAll}
              />
            ) : null}
          </OfficeToolbarTabs>
        )}
        {!toolbarHidden ? (
          <div className="office-ppt-toolbar-quick">
            <OfficePptFindReplace session={session} slide={slide} />
            <OfficePptToolbarModeMenu
              mode={toolbarMode}
              onChange={setToolbarMode}
              onHide={() => setToolbarHidden(true)}
            />
          </div>
        ) : null}
      </OfficePptToolbarFrame>
      {session.layoutNotice ? (
        <StatusNotice as="p" tone="info" role="status">
          {session.layoutNotice}
        </StatusNotice>
      ) : null}
      {notesOpen ? (
        <label className="office-speaker-notes">
          <span>{interfaceCopy('本页演讲者备注')}</span>
          <MultilineInput
            aria-label={interfaceCopy('编辑演讲者备注')}
            disabled={locked}
            rows={3}
            value={session.values[key] ?? slide.notes ?? ''}
            onChange={(event) =>
              session.stage(
                key,
                [{ type: 'setNotes', slideId: slide.slideId, text: event.target.value }],
                event.target.value
              )
            }
          />
        </label>
      ) : null}
      {element?.kind === 'table' && element.cells?.length ? (
        <Disclosure className="office-ppt-table-edit">
          <Disclosure.Summary>
            <Grid2X2 size={14} />
            {interfaceCopy('编辑表格内容')}
          </Disclosure.Summary>
          <div
            className="office-ppt-table-styles"
            role="group"
            aria-label={interfaceCopy('表格样式')}
          >
            <span className="office-ppt-table-styles-label">{interfaceCopy('表格样式')}</span>
            <div className="office-ppt-table-style-grid">
              {PPT_TABLE_STYLES.map((style) => {
                const active = element.tableStyle?.styleId === style.styleId;
                return (
                  <TextButton
                    key={style.styleId}
                    htmlType="button"
                    size="small"
                    color={active ? 'primary' : 'default'}
                    variant={active ? 'filled' : 'text'}
                    aria-label={interfaceCopy(style.name)}
                    aria-pressed={active}
                    disabled={locked}
                    onClick={() =>
                      session.apply(`table-style:${element.elementId}:${style.styleId}`, [
                        {
                          type: 'setTableStyle',
                          elementId: element.elementId,
                          styleId: style.styleId
                        }
                      ])
                    }
                  >
                    <span
                      className="office-ppt-table-style-swatch-bar"
                      style={{ background: style.accent }}
                      aria-hidden
                    />
                    {interfaceCopy(style.name)}
                  </TextButton>
                );
              })}
            </div>
            <div className="office-ppt-table-style-options">
              {PPT_TABLE_STYLE_OPTIONS.map(([field, label]) => (
                <Checkbox
                  key={field}
                  checked={element.tableStyle?.[field] ?? false}
                  disabled={locked}
                  aria-label={interfaceCopy(label)}
                  onChange={(event) =>
                    session.apply(`table-style:${element.elementId}:${field}`, [
                      {
                        type: 'setTableStyle',
                        elementId: element.elementId,
                        [field]: event.target.checked
                      }
                    ])
                  }
                >
                  {interfaceCopy(label)}
                </Checkbox>
              ))}
            </div>
          </div>
          {element.tableGeometry?.columnWidths.length ? (
            <div
              className="office-ppt-table-columns"
              role="group"
              aria-label={interfaceCopy('表格列宽')}
            >
              {element.tableGeometry.columnWidths.map((width, column) => {
                // EMU → cm (1 cm = 360000 EMU), one decimal.
                const cm = Math.round((width / 360000) * 10) / 10;
                return (
                  <label key={`column:${column}`}>
                    <span>
                      {column + 1} {interfaceCopy(' 列宽（厘米）')}
                    </span>
                    <TextInput
                      type="number"
                      step={0.1}
                      aria-label={interfaceCopy('演示表格第 {{v0}} 列宽度（厘米）', {
                        v0: column + 1
                      })}
                      disabled={locked || width <= 0}
                      defaultValue={String(cm)}
                      onBlur={(event) => {
                        const value = Number(event.target.value);
                        if (!Number.isFinite(value) || value <= 0) return;
                        const widthEmu = Math.round(value * 360000);
                        if (widthEmu === width) return;
                        session.apply(`table-column:${element.elementId}:${column}`, [
                          {
                            type: 'setTableColumnWidth',
                            elementId: element.elementId,
                            column,
                            widthEmu
                          }
                        ]);
                      }}
                    />
                  </label>
                );
              })}
            </div>
          ) : null}
          {element.tableGeometry?.rowHeights.length ? (
            <div
              className="office-ppt-table-rows"
              role="group"
              aria-label={interfaceCopy('表格行高')}
            >
              {element.tableGeometry.rowHeights.map((height, row) => {
                // EMU → cm (1 cm = 360000 EMU), one decimal.
                const cm = Math.round((height / 360000) * 10) / 10;
                return (
                  <label key={`row:${row}`}>
                    <span>
                      {row + 1} {interfaceCopy(' 行高（厘米）')}
                    </span>
                    <TextInput
                      type="number"
                      step={0.1}
                      aria-label={interfaceCopy('演示表格第 {{v0}} 行高度（厘米）', {
                        v0: row + 1
                      })}
                      disabled={locked || height <= 0}
                      defaultValue={String(cm)}
                      onBlur={(event) => {
                        const value = Number(event.target.value);
                        if (!Number.isFinite(value) || value <= 0) return;
                        const heightEmu = Math.round(value * 360000);
                        if (heightEmu === height) return;
                        session.apply(`table-row:${element.elementId}:${row}`, [
                          {
                            type: 'setTableRowHeight',
                            elementId: element.elementId,
                            row,
                            heightEmu
                          }
                        ]);
                      }}
                    />
                  </label>
                );
              })}
            </div>
          ) : null}
          <div>
            {element.cells.map((cell) => (
              <label key={`${cell.row}:${cell.column}`}>
                <span>
                  {cell.row + 1} {interfaceCopy(' 行 ')}
                  {cell.column + 1} {interfaceCopy(' 列')}
                </span>
                <TextInput
                  aria-label={interfaceCopy('演示表格 {{v0}} 行 {{v1}} 列', {
                    v0: cell.row + 1,
                    v1: cell.column + 1
                  })}
                  disabled={locked || !cell.editable}
                  defaultValue={cell.text}
                  onBlur={(event) => {
                    if (event.target.value !== cell.text)
                      session.apply(`table-cell:${element.elementId}:${cell.row}:${cell.column}`, [
                        {
                          type: 'setTableCell',
                          elementId: element.elementId,
                          row: cell.row,
                          column: cell.column,
                          text: event.target.value
                        }
                      ]);
                  }}
                />
                <OfficeColorPicker
                  label={interfaceCopy('单元格填充 {{v0}} 行 {{v1}} 列', {
                    v0: cell.row + 1,
                    v1: cell.column + 1
                  })}
                  value={cell.fillColor}
                  disabled={locked || !cell.editable}
                  allowTransparent
                  transparentLabel={interfaceCopy('无填充')}
                  closeOnPick
                  onChange={(color) =>
                    session.apply(
                      `table-cell-fill:${element.elementId}:${cell.row}:${cell.column}`,
                      [
                        {
                          type: 'setTableCellFill',
                          elementId: element.elementId,
                          row: cell.row,
                          column: cell.column,
                          fillColor: color ?? 'none'
                        }
                      ]
                    )
                  }
                >
                  <TextButton
                    type="text"
                    size="small"
                    aria-label={interfaceCopy('单元格填充 {{v0}} 行 {{v1}} 列', {
                      v0: cell.row + 1,
                      v1: cell.column + 1
                    })}
                    disabled={locked || !cell.editable}
                  >
                    <span className="office-color-dot" aria-hidden>
                      <span
                        className="office-color-dot-fill"
                        style={{
                          background:
                            cell.fillColor ??
                            'linear-gradient(45deg, #d9dde3 25%, transparent 25%, transparent 75%, #d9dde3 75%)'
                        }}
                      />
                    </span>
                  </TextButton>
                </OfficeColorPicker>
                <AntSelect
                  size="small"
                  aria-label={interfaceCopy('演示表格 {{v0}} 行 {{v1}} 列垂直对齐', {
                    v0: cell.row + 1,
                    v1: cell.column + 1
                  })}
                  disabled={locked || !cell.editable}
                  value={cell.anchor ?? 'top'}
                  onChange={(anchor: 'top' | 'center' | 'bottom') => {
                    if (anchor === (cell.anchor ?? 'top')) return;
                    session.apply(
                      `table-cell-anchor:${element.elementId}:${cell.row}:${cell.column}`,
                      [
                        {
                          type: 'setTableCellAnchor',
                          elementId: element.elementId,
                          row: cell.row,
                          column: cell.column,
                          anchor
                        }
                      ]
                    );
                  }}
                  options={[
                    { value: 'top', label: <>{interfaceCopy('顶端对齐')}</> },
                    { value: 'center', label: <>{interfaceCopy('垂直居中')}</> },
                    { value: 'bottom', label: <>{interfaceCopy('底端对齐')}</> }
                  ]}
                />
              </label>
            ))}
          </div>
          <div
            className="office-ppt-table-rows"
            role="group"
            aria-label={interfaceCopy('表格行操作')}
          >
            {tableRows.map((row) => (
              <span key={row} className="office-ppt-table-row">
                <span className="office-ppt-table-row-label">
                  {interfaceCopy('第 {{v0}} 行', { v0: row + 1 })}
                </span>
                <TextButton
                  type="text"
                  size="small"
                  aria-label={interfaceCopy('在第 {{v0}} 行后插入行', { v0: row + 1 })}
                  disabled={locked || !rowEditable}
                  onClick={() =>
                    session.apply(`table-row:${element.elementId}:insert:${row}`, [
                      { type: 'insertTableRow', elementId: element.elementId, row, sourceRow: row }
                    ])
                  }
                >
                  {interfaceCopy('插入行')}
                </TextButton>
                <TextButton
                  type="text"
                  size="small"
                  aria-label={interfaceCopy('删除第 {{v0}} 行', { v0: row + 1 })}
                  disabled={locked || !rowEditable || tableRows.length <= 1}
                  onClick={() =>
                    session.apply(`table-row:${element.elementId}:delete:${row}`, [
                      { type: 'deleteTableRow', elementId: element.elementId, row }
                    ])
                  }
                >
                  {interfaceCopy('删除行')}
                </TextButton>
              </span>
            ))}
          </div>
          <div
            className="office-ppt-table-rows"
            role="group"
            aria-label={interfaceCopy('表格列操作')}
          >
            {tableColumns.map((column) => (
              <span key={column} className="office-ppt-table-row">
                <span className="office-ppt-table-row-label">
                  {interfaceCopy('第 {{v0}} 列', { v0: column + 1 })}
                </span>
                <TextButton
                  type="text"
                  size="small"
                  aria-label={interfaceCopy('在第 {{v0}} 列后插入列', { v0: column + 1 })}
                  disabled={locked || !rowEditable}
                  onClick={() =>
                    session.apply(`table-column:${element.elementId}:insert:${column}`, [
                      {
                        type: 'insertTableColumn',
                        elementId: element.elementId,
                        column,
                        sourceColumn: column
                      }
                    ])
                  }
                >
                  {interfaceCopy('插入列')}
                </TextButton>
                <TextButton
                  type="text"
                  size="small"
                  aria-label={interfaceCopy('删除第 {{v0}} 列', { v0: column + 1 })}
                  disabled={locked || !rowEditable || tableColumns.length <= 1}
                  onClick={() =>
                    session.apply(`table-column:${element.elementId}:delete:${column}`, [
                      { type: 'deleteTableColumn', elementId: element.elementId, column }
                    ])
                  }
                >
                  {interfaceCopy('删除列')}
                </TextButton>
              </span>
            ))}
          </div>
        </Disclosure>
      ) : null}
    </>
  );
}

export function OfficePptPageActions({
  session,
  slide,
  slides = [],
  onSelectSlide
}: {
  session: OfficeSession;
  slide: OfficeSlide;
  slides?: OfficeSlide[];
  onSelectSlide?: (index: number) => void;
}) {
  useInterfaceLanguage();
  const [outlineOpen, setOutlineOpen] = useState(false);
  const locked = Boolean(
    session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  return (
    <div className="office-ppt-page-actions">
      <Tooltip
        title={interfaceCopy('选择版式，在当前幻灯片后新建一页')}
        trigger={['hover', 'focus']}
      >
        <span className="office-ribbon-group">
          <FilePlus size={14} aria-hidden />
          <AntSelect
            aria-label={interfaceCopy('新建幻灯片版式')}
            size="small"
            variant="borderless"
            disabled={locked}
            value=""
            onChange={(selectedValue) =>
              session.apply(`slide:${createClientCorrelationToken()}`, [
                {
                  type: 'insertSlide',
                  afterSlideId: slide.slideId,
                  clientRef: createClientCorrelationToken(),
                  title: interfaceCopy('新幻灯片'),
                  theme: 'business',
                  layout: selectedValue,
                  bullets: []
                }
              ])
            }
            options={[
              { value: '', label: <>{interfaceCopy('新建幻灯片')}</> },
              ...insertSlideLayoutIds(session.document?.result?.inspect?.layouts).map((key) => ({
                value: key,
                label: <>{officeSlideLayoutLabel(key)}</>
              }))
            ]}
          />
        </span>
      </Tooltip>
      {(session.document?.result?.inspect?.layouts ?? []).includes('cover') ? (
        <Tooltip title={interfaceCopy('切换当前幻灯片的版式')} trigger={['hover', 'focus']}>
          <span className="office-ribbon-group">
            <LayoutTemplate size={14} aria-hidden />
            <AntSelect
              aria-label={interfaceCopy('本页版式')}
              size="small"
              variant="borderless"
              disabled={locked}
              value={
                (session.document?.result?.inspect?.layouts ?? []).includes(slide.layout ?? '')
                  ? slide.layout
                  : undefined
              }
              placeholder={interfaceCopy('本页版式')}
              onChange={(selectedValue: string) => {
                if (!selectedValue || selectedValue === slide.layout) return;
                session.apply(`layout:${createClientCorrelationToken()}`, [
                  { type: 'setSlideLayout', slideId: slide.slideId, layout: selectedValue }
                ]);
              }}
              options={(session.document?.result?.inspect?.layouts ?? []).map((key) => ({
                value: key,
                label: <>{officeSlideLayoutLabel(key)}</>
              }))}
            />
          </span>
        </Tooltip>
      ) : null}
      <Popover
        trigger="click"
        placement="topLeft"
        open={outlineOpen}
        onOpenChange={setOutlineOpen}
        title={interfaceCopy('大纲')}
        content={
          <nav aria-label={interfaceCopy('幻灯片大纲')} className="office-slide-outline-popover">
            <ol>
              {slides.map((item, index) => {
                const title = item.elements.find((element) => element.text)?.text;
                return (
                  <li key={item.slideId}>
                    <TextButton
                      type="text"
                      aria-current={item.slideId === slide.slideId ? 'page' : undefined}
                      onClick={() => {
                        onSelectSlide?.(index);
                        setOutlineOpen(false);
                      }}
                    >
                      <span className="office-slide-outline-copy">
                        <strong>
                          {index + 1}. {title || interfaceCopy('幻灯片')}
                        </strong>
                        <small>
                          {item.elements
                            .filter((element) => element.text && element.text !== title)
                            .map((element) => element.text)
                            .join(' · ')}
                        </small>
                      </span>
                    </TextButton>
                  </li>
                );
              })}
            </ol>
          </nav>
        }
      >
        <TextButton type="text" aria-expanded={outlineOpen}>
          <List size={14} aria-hidden />
          {interfaceCopy('大纲')}
        </TextButton>
      </Popover>
    </div>
  );
}
