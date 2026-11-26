import { useOfficePptToolbarPreference } from './officePptToolbarPreference';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  Select as AntSelect,
  Button as TextButton,
  Popover,
  Tooltip
} from '@keeco/components/basic';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { MultilineInput, TextInput } from '@keeco/components/basic/TextFields';
import {
  Plus,
  Grid2X2,
  PanelBottom,
  ChevronDown,
  PaintRoller,
  Eraser,
  LayoutTemplate,
  FilePlus,
  Printer,
  WandSparkles,
  Link,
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
import { OfficePptRibbonPanels } from './OfficePptRibbonPanels';
import { OfficePptFindReplace } from './OfficePptFindReplace';
import { OfficePptTableMenu, OfficePptChartMenu } from './OfficePptInsertMenus';
import { OfficeShapeGallery } from './OfficeShapeGallery';
import { OfficePptFontTools } from './OfficePptFontTools';
import {
  OfficePptParagraphTools,
  OfficePptDrawingTools,
  OfficePptPageSettings
} from './OfficePptStartMenus';
import { useState, type ReactNode } from 'react';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import type { OfficeElement, OfficeSlide } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';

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
  shapeAction,
  clearFormatAction,
  formatPainterAction,
  fontTools,
  paragraphActions,
  alignmentActions,
  lineSpacingAction,
  fillAction,
  onOrder,
  orderDisabled,
  backgroundAction,
  slideSize,
  onSlideSize,
  onPresent,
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
  shapeAction?: (inline?: boolean) => ReactNode;
  clearFormatAction?: ReactNode;
  formatPainterAction?: ReactNode;
  fontTools?: ReactNode;
  paragraphActions?: ReactNode;
  alignmentActions?: ReactNode;
  lineSpacingAction?: ReactNode;
  fillAction?: ReactNode;
  onOrder?: (order: 'forward' | 'backward' | 'front' | 'back') => void;
  orderDisabled?: boolean;
  backgroundAction?: ReactNode;
  slideSize?: 'standard' | 'widescreen';
  onSlideSize?: (size: 'standard' | 'widescreen') => void;
  onPresent?: (fromStart: boolean) => void;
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
  const insertContent = (
    <div className="office-ppt-insert-menu">
      {insertBlankSlide(true)}
      {textBoxAction ?? insertActions}
      {shapeAction?.(true) ?? <OfficeShapeGallery inline />}
      {imageAction}
      <OfficePendingCommand label={interfaceCopy('音频')} icon={Music} />
      <OfficePendingCommand label={interfaceCopy('视频')} icon={Video} />
      {tableAction?.(true) ?? <OfficePptTableMenu inline />}
      <OfficePendingCommand label={interfaceCopy('链接')} icon={Link} />
      <OfficePendingCommand label={interfaceCopy('页脚')} icon={PanelBottom} />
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
            fillAction={fillAction}
            slideSize={slideSize}
            onSlideSize={onSlideSize}
            locked={locked}
            onOrder={onOrder}
            orderDisabled={orderDisabled}
            presentDisabled={locked || Boolean(session.dirty) || !onPresent}
            onPresent={onPresent}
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
                  />
                ) : null}
                {!toolbarHidden ? (
                  <OfficePptDrawingTools
                    fillAction={fillAction}
                    onOrder={onOrder}
                    orderDisabled={orderDisabled}
                  />
                ) : null}
                <OfficePendingCommand label={interfaceCopy('动画')} icon={WandSparkles} />
                {!toolbarHidden ? (
                  <OfficePptPageSettings
                    slideSize={slideSize}
                    onSlideSize={onSlideSize}
                    disabled={locked}
                  />
                ) : null}
                <OfficePendingCommand label={interfaceCopy('打印')} icon={Printer} />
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
                shapeAction={shapeAction}
                backgroundAction={backgroundAction}
                slideSize={slideSize}
                onSlideSize={onSlideSize}
                slideSizeDisabled={locked}
                insertSlideAction={insertBlankSlide()}
                presentDisabled={locked || Boolean(session.dirty) || !onPresent}
                onPresent={onPresent}
                notesOpen={notesOpen}
                onNotes={() => setNotesOpen(!notesOpen)}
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
              </label>
            ))}
          </div>
        </Disclosure>
      ) : null}
    </>
  );
}

export function OfficePptPageActions({
  session,
  slide
}: {
  session: OfficeSession;
  slide: OfficeSlide;
}) {
  useInterfaceLanguage();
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
                label: <>{officeSlideLayoutLabels[key] ?? key}</>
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
                label: <>{officeSlideLayoutLabels[key] ?? key}</>
              }))}
            />
          </span>
        </Tooltip>
      ) : null}
    </div>
  );
}
