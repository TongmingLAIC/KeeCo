import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { TextInput } from '@keeco/components/basic/TextFields';
import { Button as TextButton, OutlineButton, Dropdown, Modal } from '@keeco/components/basic';
import {
  Menu,
  ChevronDown,
  ListTree,
  Replace,
  Search,
  ScanLine,
  File,
  RectangleHorizontal,
  Hash,
  ListOrdered,
  PanelTop,
  Square,
  Palette,
  SeparatorHorizontal,
  Bookmark,
  Ruler,
  Columns3,
  AlignVerticalJustifyCenter,
  Settings2,
  List,
  Minus,
  MessageSquarePlus,
  ArrowUp,
  ArrowDown,
  AlignLeft,
  Maximize,
  Globe,
  Files,
  FileText,
  ZoomIn,
  Percent,
  Play,
  Sigma
} from 'lucide-react';
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { graphemeSegments } from '@keeco/office-kernel/text';
import type { DocxBlock } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';
import { wordStructuralDraft, wordDraftText } from './officeWordEditing';
import { OfficeToolbarTabs } from './OfficeToolbarChrome';
import { OfficeViewActive } from './officeViewState';
import './OfficeWordChrome.css';
import { OfficeWordPageSettings } from './OfficeWordPageSettings';
import {
  wordInsertItems,
  wordDropdownItems,
  wordBreakItems,
  wordHeaderFooterItems,
  wordPageNumberItems,
  type WordMenuItem
} from './OfficeWordInsertMenu';

export function officeWordPages(blocks: readonly DocxBlock[]): DocxBlock[][] {
  const pages: DocxBlock[][] = [[]];
  for (const block of blocks) {
    if (block.pageBreakBefore && pages.at(-1)!.length) pages.push([]);
    pages.at(-1)!.push(block);
  }
  return pages;
}

/** For each page, whether it opens a new section (its first block's sectionIndex
 *  differs from the previous page's), so a titlePg first-page header applies. */
export function sectionFirstPages(pages: readonly DocxBlock[][]): boolean[] {
  let previous: number | undefined;
  return pages.map((page, index) => {
    const section = page[0]?.sectionIndex ?? 0;
    const first = index === 0 || section !== previous;
    previous = section;
    return first;
  });
}

function hasUnsafeWordMatch(block: DocxBlock, text: string, query: string): boolean {
  if (block.editable === false || block.truncated) return true;
  const graphemeBoundaries = new Set([text.length]);
  for (const { index } of graphemeSegments(text)) graphemeBoundaries.add(index);
  const pictureBoundaries = [];
  let offset = 0;
  for (const segment of block.textSegments?.slice(0, -1) ?? []) {
    offset += segment.length;
    pictureBoundaries.push(offset);
  }
  for (
    let start = text.indexOf(query);
    start >= 0;
    start = text.indexOf(query, start + query.length)
  ) {
    const end = start + query.length;
    if (!graphemeBoundaries.has(start) || !graphemeBoundaries.has(end)) return true;
    if (pictureBoundaries.some((boundary) => start < boundary && boundary < end)) return true;
  }
  return false;
}

export function OfficeWordTools({
  session,
  onFocusBlock,
  activeBlock,
  toolbar,
  toolbarMore,
  expandedToolbar,
  expanded = false,
  hidden = false,
  expandedPanelId,
  pictureTool,
  shapeTool,
  textBoxTool,
  tableTool,
  toolbarToggle,
  linkTools,
  symbolTool,
  bookmarkTool,
  commentTool,
  pageBreakTool,
  columnBreakTool,
  sectionBreakTool,
  breakUnavailableReason,
  dividerTool,
  tocTool,
  updateTocTool,
  hasTableOfContents = false,
  tocSettingsTool,
  onInsertCaption,
  captionUnavailable,
  onInsertDivider,
  dividerUnavailable,
  pageNumberTool,
  pageNumberHeaderTool,
  pageNumberCurrentTool,
  headerTool,
  footerTool,
  zoom,
  onZoom,
  fitWidth,
  onFitWidth,
  fullscreen,
  onToggleFullscreen,
  onPresent,
  presentDisabled,
  viewLayout,
  onViewLayout,
  comments,
  onToggleComments,
  ruler,
  onToggleRuler,
  onInsertFootnote,
  onInsertEndnote,
  onNavigateNote,
  noteNavigation,
  stylePane,
  toolbarNotice,
  statusActionsContainer,
  children
}: {
  session: OfficeSession;
  onFocusBlock: (id: string) => void;
  activeBlock?: string;
  toolbar?: ReactNode;
  toolbarMore?: ReactNode;
  expandedToolbar?: ReactNode;
  expanded?: boolean;
  hidden?: boolean;
  expandedPanelId?: string;
  pictureTool?: ReactNode;
  shapeTool?: ReactNode;
  textBoxTool?: ReactNode;
  tableTool?: ReactNode;
  toolbarToggle?: ReactNode;
  linkTools?: ReactNode;
  symbolTool?: ReactNode;
  bookmarkTool?: ReactNode;
  commentTool?: ReactNode;
  pageBreakTool?: ReactNode;
  columnBreakTool?: ReactNode;
  sectionBreakTool?: Partial<Record<'nextPage' | 'continuous' | 'evenPage' | 'oddPage', ReactNode>>;
  /** Why the caret cannot host a break; shown on the disabled 分页符/分栏符/分节符 entries. */
  breakUnavailableReason?: string;
  dividerTool?: ReactNode;
  tocTool?: ReactNode;
  updateTocTool?: ReactNode;
  hasTableOfContents?: boolean;
  /** Opens the directory-level settings; present only when a TOC exists. */
  tocSettingsTool?: ReactNode;
  /** Opens the caption dialog for the active paragraph; omitted to stay disabled. */
  onInsertCaption?: () => void;
  /** True when no editable body paragraph is available to anchor a caption. */
  captionUnavailable?: boolean;
  /** Inserts a horizontal divider after the active paragraph; omitted to stay disabled. */
  onInsertDivider?: () => void;
  /** True when no editable body paragraph is available to anchor a divider. */
  dividerUnavailable?: boolean;
  pageNumberTool?: ReactNode;
  pageNumberHeaderTool?: ReactNode;
  pageNumberCurrentTool?: ReactNode;
  headerTool?: ReactNode;
  footerTool?: ReactNode;
  /** Document zoom in percent and its setter; omitted when no zoom control is bound. */
  zoom?: number;
  onZoom?: (zoom: number) => void;
  fitWidth?: boolean;
  onFitWidth?: () => void;
  /** True while the document canvas owns the browser fullscreen element. */
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  /** Enters the full-screen read-only slideshow over the document pages. */
  onPresent?: () => void;
  /** True while the document is unsaved or locked, so presenting would show stale pages. */
  presentDisabled?: boolean;
  /** Reading layout of the page canvas; the saved document is unaffected. */
  viewLayout?: 'pages' | 'continuous' | 'web';
  onViewLayout?: (layout: 'pages' | 'continuous' | 'web') => void;
  /** Whether saved comment marks are painted on the page; toggling is view-only. */
  comments?: boolean;
  onToggleComments?: () => void;
  /** Whether the horizontal page ruler is shown; toggling is view-only. */
  ruler?: boolean;
  onToggleRuler?: () => void;
  /** Opens the footnote/endnote text prompt; omitted disables those entries. */
  onInsertFootnote?: () => void;
  onInsertEndnote?: () => void;
  /** Jumps between note references; omitted disables the navigation entries. */
  onNavigateNote?: (kind: 'footnote' | 'endnote', direction: 'previous' | 'next' | 'first') => void;
  /** True when the document has no note reference of that kind to jump to. */
  noteNavigation?: { footnote: boolean; endnote: boolean };
  /** Style pane listing every declared paragraph style; picking one applies it. */
  stylePane?: {
    open: boolean;
    styles: { id: string; label: string }[];
    onPick: (id: string) => void;
  };
  toolbarNotice?: ReactNode;
  statusActionsContainer?: HTMLElement | null;
  children?: ReactNode;
}) {
  useInterfaceLanguage();
  const active = useContext(OfficeViewActive);
  const [ribbonTab, setRibbonTab] = useState('开始');
  const [menuOpen, setMenuOpen] = useState(false);
  const [pageSettingsOpen, setPageSettingsOpen] = useState(false);
  const [wordCountOpen, setWordCountOpen] = useState(false);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const pageSettingsTrigger = useRef<HTMLButtonElement>(null);
  useEffect(
    () => setPageSettingsOpen(false),
    [active, expanded, hidden, session.document?.documentId]
  );
  useEffect(() => setMenuOpen(false), [active, expanded, hidden, session.document?.documentId]);
  useEffect(() => {
    setRibbonTab('开始');
  }, [expanded, session.document?.documentId]);
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [panel, setPanel] = useState<'find' | 'outline' | 'bookmarks' | undefined>();
  const [notice, setNotice] = useState('');
  const inspect = session.document?.result?.inspect;
  const blocks = wordStructuralDraft(inspect?.blocks ?? [], session.staged).blocks;
  const layout = inspect?.pageLayout;
  const locked = Boolean(
    session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  const textOf = (block: DocxBlock) => wordDraftText(block, session.values);
  // Every bookmark the engine reports, paired with the paragraph that holds it
  // so the panel can jump to the anchor.
  const bookmarks = blocks.flatMap((block) =>
    (block.bookmarks ?? []).map((bookmark) => ({ block, bookmark }))
  );
  const matches = query
    ? blocks.filter((block) => block.text !== undefined && textOf(block).includes(query))
    : [];
  const matchCount = matches.reduce((total, block) => {
    const text = textOf(block);
    return total + (text.length - text.split(query).join('').length) / query.length;
  }, 0);
  const unsafeMatch = matches.some((block) => hasUnsafeWordMatch(block, textOf(block), query));
  const replaceAll = async () => {
    const document = session.document;
    if (!document || !query || !matchCount || locked) return;
    if (session.dirty) {
      setNotice(interfaceCopy('请先保存当前段落草稿，再执行整篇替换。'));
      return;
    }
    if (unsafeMatch) {
      setNotice(interfaceCopy('命中包含不可安全替换或未完整读取的段落，请缩小范围。'));
      return;
    }
    setNotice(interfaceCopy('正在核对命中并保存…'));
    const saved = await session.run('transact', {
      baseVersion: document.version,
      baseDigest: document.digest,
      commands: [{ type: 'replaceAllText', find: query, replacement, expectedMatches: matchCount }]
    });
    setNotice(
      saved
        ? interfaceCopy('已保存替换 {{v0}} 处', { v0: matchCount })
        : interfaceCopy('替换未保存，请核对文档状态后重试。')
    );
  };
  const tocItem: WordMenuItem = {
    key: 'toc',
    label: tocTool ?? interfaceCopy('目录'),
    icon: List,
    disabled: !tocTool
  };
  const updateTocItem: WordMenuItem = {
    key: 'update-toc',
    label: updateTocTool ?? interfaceCopy('更新目录'),
    icon: ListTree,
    disabled: !updateTocTool
  };
  const captionTool = onInsertCaption ? (
    <TextButton
      type="text"
      disabled={captionUnavailable === true}
      onClick={() => onInsertCaption()}
    >
      {interfaceCopy('题注')}
    </TextButton>
  ) : undefined;
  const wordMenu: { items: WordMenuItem[]; onClick: (event: { key: string }) => void } = {
    items: [
      {
        key: 'insert',
        label: interfaceCopy('插入'),
        children: wordInsertItems({
          pictureTool,
          shapeTool,
          textBoxTool,
          tableTool,
          linkTool: linkTools,
          symbolTool,
          bookmarkTool,
          commentTool,
          pageBreakTool,
          columnBreakTool,
          sectionBreakTool,
          breakUnavailableReason,
          dividerTool,
          tocTool,
          captionTool,
          pageNumberTool,
          pageNumberHeaderTool,
          pageNumberCurrentTool,
          headerTool,
          footerTool,
          onInsertFootnote: onInsertFootnote ? () => onInsertFootnote() : undefined,
          onInsertEndnote: onInsertEndnote ? () => onInsertEndnote() : undefined,
          onLocateNote:
            onNavigateNote && (noteNavigation?.footnote || noteNavigation?.endnote)
              ? () => onNavigateNote(noteNavigation.footnote ? 'footnote' : 'endnote', 'first')
              : undefined
        })
      },
      {
        key: 'page',
        label: interfaceCopy('页面'),
        children: [
          {
            key: 'margin',
            label: interfaceCopy('页边距'),
            icon: ScanLine,
            disabled: locked,
            ...(locked ? { disabledReason: interfaceCopy('文档正在保存或不可编辑') } : {}),
            children: [
              { key: 'margin:72', label: interfaceCopy('常规 · 上下 2.54 / 左右 3.18 cm') },
              { key: 'margin:36', label: interfaceCopy('窄 · 1.27 cm') },
              { key: 'margin:108', label: interfaceCopy('宽 · 3.81 cm') }
            ]
          },
          {
            key: 'gutter',
            label: interfaceCopy('装订线'),
            icon: Bookmark,
            disabled: locked,
            children: [
              { key: 'gutter:0', label: (layout?.gutterPt ? '' : '✓ ') + interfaceCopy('无') },
              ...[36, 72, 108].map((value) => ({
                key: 'gutter:' + value,
                label:
                  (layout?.gutterPt === value ? '✓ ' : '') +
                  interfaceCopy('{{v0}} 磅', { v0: value })
              }))
            ]
          },
          {
            key: 'size',
            label: interfaceCopy('页面大小'),
            icon: File,
            disabled: locked,
            ...(locked ? { disabledReason: interfaceCopy('文档正在保存或不可编辑') } : {}),
            children: ['A4', 'Letter'].map((value) => ({
              key: 'size:' + value,
              label: (layout?.pageSize === value ? '✓ ' : '') + value
            }))
          },
          {
            key: 'orientation',
            label: interfaceCopy('页面方向'),
            icon: RectangleHorizontal,
            disabled: locked,
            ...(locked ? { disabledReason: interfaceCopy('文档正在保存或不可编辑') } : {}),
            children: [
              { key: 'orientation:portrait', label: interfaceCopy('纵向') },
              { key: 'orientation:landscape', label: interfaceCopy('横向') }
            ]
          },
          {
            key: 'background',
            label: interfaceCopy('页面颜色'),
            icon: Palette,
            disabled: locked,
            children: [
              {
                key: 'background:none',
                label: (inspect?.documentBackground ? '' : '✓ ') + interfaceCopy('无颜色')
              },
              ...[
                ['FDF6E3', '米色'],
                ['FFF2CC', '浅黄'],
                ['E2EFDA', '浅绿'],
                ['DDEBF7', '浅蓝'],
                ['FCE4EC', '浅粉']
              ].map(([hex, label]) => ({
                key: 'background:' + hex,
                label:
                  (inspect?.documentBackground === '#' + hex ? '✓ ' : '') + interfaceCopy(label!)
              }))
            ]
          },
          {
            key: 'page-number',
            label: interfaceCopy('页码'),
            icon: Hash,
            groupStart: true,
            children: wordPageNumberItems({
              current: pageNumberCurrentTool,
              header: pageNumberHeaderTool,
              footer: pageNumberTool
            })
          },
          {
            key: 'page-number-format',
            label: interfaceCopy('页码格式'),
            icon: ListOrdered,
            disabled: locked,
            children: (
              [
                ['decimal', '1, 2, 3'],
                ['upperRoman', 'I, II, III'],
                ['lowerRoman', 'i, ii, iii'],
                ['upperLetter', 'A, B, C'],
                ['lowerLetter', 'a, b, c']
              ] as const
            ).map(([value, label]) => ({
              key: 'page-number-format:' + value,
              label: (layout?.pageNumberFormat === value ? '✓ ' : '') + interfaceCopy(label)
            }))
          },
          {
            key: 'header-footer',
            label: interfaceCopy('页眉页脚'),
            icon: PanelTop,
            children: wordHeaderFooterItems({ header: headerTool, footer: footerTool })
          },
          {
            key: 'breaks',
            label: interfaceCopy('分隔符'),
            icon: SeparatorHorizontal,
            children: wordBreakItems({
              pageBreakTool,
              columnBreakTool,
              sectionBreakTool,
              breakUnavailableReason
            })
          },
          {
            key: 'outline',
            label: (panel === 'outline' ? '✓ ' : '') + interfaceCopy('大纲'),
            icon: ListTree,
            groupStart: true
          },
          {
            key: 'bookmark',
            label: bookmarkTool ?? interfaceCopy('书签'),
            icon: Bookmark,
            disabled: !bookmarkTool
          },
          {
            key: 'ruler',
            label: (ruler ? '✓ ' : '') + interfaceCopy('标尺'),
            icon: Ruler,
            disabled: !onToggleRuler
          },
          {
            key: 'columns',
            label: interfaceCopy('分栏'),
            icon: Columns3,
            disabled: locked,
            ...(locked ? { disabledReason: interfaceCopy('文档正在保存或不可编辑') } : {}),
            groupStart: true,
            children: [1, 2, 3, 4].map((value) => ({
              key: 'columns:' + value,
              label:
                (layout?.columns === value ? '✓ ' : '') +
                (value === 1
                  ? interfaceCopy('一栏（不分栏）')
                  : interfaceCopy('{{v0}} 栏', { v0: value }))
            }))
          },
          {
            key: 'mirror-margins',
            label: (layout?.mirrorMargins ? '✓ ' : '') + interfaceCopy('镜像页边距'),
            disabled: locked
          },
          {
            key: 'different-first-page',
            label: (layout?.differentFirstPage ? '✓ ' : '') + interfaceCopy('首页不同'),
            icon: PanelTop,
            disabled: locked,
            groupStart: true
          },
          {
            key: 'line-grid',
            label: interfaceCopy('行网格'),
            icon: List,
            disabled: locked,
            children: [
              {
                key: 'line-grid:0',
                label: (layout?.lineGridPt === undefined ? '✓ ' : '') + interfaceCopy('无网格')
              },
              ...[18, 24, 28.35].map((value) => ({
                key: 'line-grid:' + value,
                label:
                  (layout?.lineGridPt === value ? '✓ ' : '') +
                  interfaceCopy('{{v0}} 磅', { v0: value })
              }))
            ]
          },
          {
            key: 'header-footer-distance',
            label: interfaceCopy('距边界'),
            icon: PanelTop,
            disabled: locked,
            children: [
              {
                key: 'header-footer-distance:header:36',
                label:
                  (layout?.headerDistancePt === 36 ? '✓ ' : '') + interfaceCopy('页眉距边界 36 磅')
              },
              {
                key: 'header-footer-distance:footer:36',
                label:
                  (layout?.footerDistancePt === 36 ? '✓ ' : '') + interfaceCopy('页脚距边界 36 磅')
              }
            ]
          },
          {
            key: 'column-space',
            label: interfaceCopy('栏间距'),
            icon: Columns3,
            disabled: locked,
            children: [18, 36, 72].map((value) => ({
              key: 'column-space:' + value,
              label:
                (layout?.columnSpacePt === value ? '✓ ' : '') +
                interfaceCopy('{{v0}} 磅', { v0: value })
            }))
          },
          {
            key: 'line-numbers',
            label: (layout?.lineNumbers ? '✓ ' : '') + interfaceCopy('行号'),
            icon: ListOrdered,
            disabled: locked,
            children: [
              {
                key: 'line-numbers:off',
                label: (layout?.lineNumbers ? '' : '✓ ') + interfaceCopy('无行号')
              },
              {
                key: 'line-numbers:newPage',
                label:
                  (layout?.lineNumbers && layout.lineNumberRestart === 'newPage' ? '✓ ' : '') +
                  interfaceCopy('每页重新编号')
              },
              {
                key: 'line-numbers:continuous',
                label:
                  (layout?.lineNumbers && layout.lineNumberRestart === 'continuous' ? '✓ ' : '') +
                  interfaceCopy('连续编号')
              }
            ]
          },
          {
            key: 'page-border',
            label: interfaceCopy('页面边框'),
            icon: Square,
            disabled: locked,
            children: [
              {
                key: 'page-border:none',
                label: (layout?.pageBorder ? '' : '✓ ') + interfaceCopy('无边框')
              },
              {
                key: 'page-border:box',
                label: (layout?.pageBorder === 'box' ? '✓ ' : '') + interfaceCopy('方框')
              }
            ]
          },
          {
            key: 'vertical-align',
            label: interfaceCopy('垂直对齐'),
            icon: AlignVerticalJustifyCenter,
            disabled: locked,
            children: (
              [
                ['top', '顶端对齐'],
                ['center', '居中对齐'],
                ['both', '两端对齐'],
                ['bottom', '底端对齐']
              ] as const
            ).map(([value, label]) => ({
              key: 'vertical-align:' + value,
              label:
                ((layout?.pageVerticalAlign ?? 'top') === value ? '✓ ' : '') + interfaceCopy(label)
            }))
          },
          {
            key: 'page-settings',
            label: interfaceCopy('页面设置'),
            icon: Settings2,
            groupStart: true
          }
        ]
      },
      {
        key: 'reference',
        label: interfaceCopy('引用'),
        children: [
          tocItem,
          updateTocItem,
          {
            key: 'toc-settings',
            label: tocSettingsTool ?? interfaceCopy('设置目录'),
            icon: Settings2,
            disabled: !tocSettingsTool
          },
          {
            key: 'footnote',
            label: interfaceCopy('插入脚注'),
            icon: FileText,
            disabled: !onInsertFootnote,
            groupStart: true
          },
          {
            key: 'previous-footnote',
            label: interfaceCopy('上一条脚注'),
            icon: ArrowUp,
            disabled: !onNavigateNote || !noteNavigation?.footnote
          },
          {
            key: 'next-footnote',
            label: interfaceCopy('下一条脚注'),
            icon: ArrowDown,
            disabled: !onNavigateNote || !noteNavigation?.footnote
          },
          {
            key: 'endnote',
            label: interfaceCopy('插入尾注'),
            icon: FileText,
            disabled: !onInsertEndnote,
            groupStart: true
          },
          {
            key: 'previous-endnote',
            label: interfaceCopy('上一条尾注'),
            icon: ArrowUp,
            disabled: !onNavigateNote || !noteNavigation?.endnote
          },
          {
            key: 'next-endnote',
            label: interfaceCopy('下一条尾注'),
            icon: ArrowDown,
            disabled: !onNavigateNote || !noteNavigation?.endnote
          },
          {
            key: 'split-line',
            label: interfaceCopy('分隔线'),
            icon: Minus,
            disabled: !onInsertDivider || dividerUnavailable === true,
            groupStart: true
          },
          {
            key: 'caption',
            label: interfaceCopy('题注'),
            icon: AlignLeft,
            disabled: !onInsertCaption || captionUnavailable === true
          }
        ]
      },
      {
        key: 'view',
        label: interfaceCopy('视图'),
        children: [
          {
            key: 'fullscreen',
            label: fullscreen ? interfaceCopy('退出全屏') : interfaceCopy('全屏模式'),
            icon: Maximize,
            disabled: !onToggleFullscreen
          },
          {
            key: 'layout:web',
            label: (viewLayout === 'web' ? '✓ ' : '') + interfaceCopy('Web版式'),
            icon: Globe,
            disabled: !onViewLayout
          },
          {
            key: 'layout:continuous',
            label: (viewLayout === 'continuous' ? '✓ ' : '') + interfaceCopy('连页视图'),
            icon: Files,
            disabled: !onViewLayout
          },
          {
            key: 'layout:pages',
            label: (viewLayout === 'pages' ? '✓ ' : '') + interfaceCopy('分页视图'),
            icon: File,
            disabled: !onViewLayout
          },
          {
            key: 'outline',
            label: expanded
              ? interfaceCopy('大纲')
              : panel === 'outline'
                ? interfaceCopy('隐藏大纲')
                : interfaceCopy('显示大纲'),
            icon: ListTree
          },
          {
            key: 'scale',
            label: interfaceCopy('显示比例'),
            icon: ZoomIn,
            disabled: !onZoom,
            groupStart: true,
            children: [
              ...(onFitWidth
                ? [
                    {
                      key: 'scale:fit',
                      label: (fitWidth ? '✓ ' : '') + interfaceCopy('适应宽度')
                    }
                  ]
                : []),
              // Mirror the status-bar zoom select so both controls offer the same steps.
              ...[60, 75, 90, 100, 110, 125, 150].map((value) => ({
                key: `scale:${value}`,
                label: (!fitWidth && zoom === value ? '✓ ' : '') + `${value}%`
              }))
            ]
          },
          { key: 'scale-100', label: interfaceCopy('显示100%'), icon: Percent, disabled: !onZoom },
          {
            key: 'word-count',
            label: interfaceCopy('字数统计'),
            icon: Sigma,
            groupStart: true
          },
          {
            key: 'presentation',
            label: interfaceCopy('开始演示'),
            icon: Play,
            disabled: !onPresent || presentDisabled === true,
            groupStart: true
          }
        ]
      }
    ],
    onClick: ({ key: rawKey }: { key: string }) => {
      const key = rawKey.split('/').at(-1)!;
      if (key === 'page-settings') {
        setPageSettingsOpen(true);
        return;
      }
      if (key === 'outline') setPanel(panel === 'outline' ? undefined : 'outline');
      if (key.startsWith('layout:')) {
        onViewLayout?.(key.slice('layout:'.length) as 'pages' | 'continuous' | 'web');
        return;
      }
      if (key === 'fullscreen') {
        onToggleFullscreen?.();
        return;
      }
      // The slideshow is a read-only view, so it opens while the document is locked.
      if (key === 'presentation') {
        onPresent?.();
        return;
      }
      if (key === 'find') setPanel(panel === 'find' ? undefined : 'find');
      if (key === 'bookmarks') setPanel(panel === 'bookmarks' ? undefined : 'bookmarks');
      // The ruler is a view aid, so the toggle works while the document is locked.
      if (key === 'ruler') {
        onToggleRuler?.();
        return;
      }
      // Comment marks are a view layer, so the toggle works while locked.
      if (key === 'comments') {
        onToggleComments?.();
        return;
      }
      // Zoom is a view action, so it stays available while the document is locked.
      if (key === 'scale-100') {
        onZoom?.(100);
        return;
      }
      // Word count only reads the live draft, so it works while the document is locked.
      if (key === 'word-count') {
        setWordCountOpen(true);
        return;
      }
      if (key.startsWith('scale:')) {
        const value = key.slice('scale:'.length);
        if (value === 'fit') onFitWidth?.();
        else if (Number.isFinite(Number(value))) onZoom?.(Number(value));
        return;
      }
      if (key === 'caption') {
        onInsertCaption?.();
        return;
      }
      // Note navigation is view-only, so it works while the document is locked.
      if (key === 'previous-footnote' || key === 'next-footnote') {
        onNavigateNote?.('footnote', key === 'previous-footnote' ? 'previous' : 'next');
        return;
      }
      if (key === 'previous-endnote' || key === 'next-endnote') {
        onNavigateNote?.('endnote', key === 'previous-endnote' ? 'previous' : 'next');
        return;
      }
      if (key === 'locate-note') {
        onNavigateNote?.(noteNavigation?.footnote ? 'footnote' : 'endnote', 'first');
        return;
      }
      if (locked) return;
      // Inserting a note or divider writes the document, so both run after the lock gate.
      if (key === 'split-line') {
        onInsertDivider?.();
        return;
      }
      if (key === 'footnote') {
        onInsertFootnote?.();
        return;
      }
      if (key === 'endnote') {
        onInsertEndnote?.();
        return;
      }
      if (key === 'mirror-margins') {
        void session.run('transact', {
          commands: [
            { type: 'setPageLayout', pageLayout: { mirrorMargins: !layout?.mirrorMargins } }
          ]
        });
        return;
      }
      if (key === 'different-first-page') {
        void session.run('transact', {
          commands: [
            {
              type: 'setPageLayout',
              pageLayout: { differentFirstPage: !layout?.differentFirstPage }
            }
          ]
        });
        return;
      }
      const [kind, value, amount] = key.split(':');
      if (kind === 'background') {
        void session.run('transact', {
          commands: [
            {
              type: 'setDocumentBackground',
              color: value === 'none' ? 'none' : `#${value}`
            }
          ]
        });
        return;
      }
      const pageLayout =
        kind === 'columns'
          ? { columns: Number(value) }
          : kind === 'line-grid'
            ? { lineGridPt: Number(value) }
            : kind === 'header-footer-distance'
              ? value === 'header'
                ? { headerDistancePt: Number(amount) }
                : { footerDistancePt: Number(amount) }
              : kind === 'column-space'
                ? { columnSpacePt: Number(value) }
                : kind === 'gutter'
                  ? { gutterPt: Number(value) }
                  : kind === 'page-number-format'
                    ? { pageNumberFormat: value }
                    : kind === 'line-numbers'
                      ? value === 'off'
                        ? { lineNumbers: false }
                        : {
                            lineNumbers: true,
                            lineNumberRestart: value as 'newPage' | 'continuous'
                          }
                      : kind === 'page-border'
                        ? { pageBorder: value as 'box' | 'none' }
                        : kind === 'vertical-align'
                          ? { pageVerticalAlign: value as 'top' | 'center' | 'both' | 'bottom' }
                          : kind === 'size'
                            ? { pageSize: value }
                            : kind === 'orientation'
                              ? { orientation: value }
                              : kind === 'margin'
                                ? {
                                    marginTopPt: Number(value),
                                    marginBottomPt: Number(value),
                                    marginLeftPt: value === '72' ? 90 : Number(value),
                                    marginRightPt: value === '72' ? 90 : Number(value)
                                  }
                                : undefined;
      if (pageLayout)
        void session.run('transact', {
          commands: [{ type: 'setPageLayout', pageLayout }]
        });
    }
  };
  // Compact menus follow the reference; professional page controls retain existing actions.
  const compactMenuItems: WordMenuItem[] = [
    wordMenu.items[0]!,
    {
      key: 'page',
      label: interfaceCopy('页面'),
      children: [
        {
          key: 'outline',
          label: panel === 'outline' ? interfaceCopy('隐藏大纲') : interfaceCopy('显示大纲'),
          icon: ListTree
        },
        {
          key: 'ruler',
          label: (ruler ? '✓ ' : '') + interfaceCopy('显示标尺'),
          icon: Ruler,
          disabled: !onToggleRuler
        },
        {
          key: 'comments',
          label: (onToggleComments && comments !== false ? '✓ ' : '') + interfaceCopy('显示批注'),
          icon: MessageSquarePlus,
          disabled: !onToggleComments
        },
        {
          key: 'fullscreen',
          label: fullscreen ? interfaceCopy('退出全屏') : interfaceCopy('全屏模式'),
          icon: Maximize,
          disabled: !onToggleFullscreen
        },
        {
          key: 'bookmarks',
          label: interfaceCopy('查看全部书签'),
          icon: Bookmark,
          disabled: !bookmarks.length
        },
        {
          key: 'page-settings',
          label: interfaceCopy('页面设置'),
          icon: Settings2,
          groupStart: true
        },
        {
          key: 'background',
          label: interfaceCopy('页面颜色'),
          icon: Palette,
          disabled: locked,
          children: [
            {
              key: 'background:none',
              label: (inspect?.documentBackground ? '' : '✓ ') + interfaceCopy('无颜色')
            },
            ...[
              ['FDF6E3', '米色'],
              ['FFF2CC', '浅黄'],
              ['E2EFDA', '浅绿'],
              ['DDEBF7', '浅蓝'],
              ['FCE4EC', '浅粉']
            ].map(([hex, label]) => ({
              key: 'background:' + hex,
              label: (inspect?.documentBackground === '#' + hex ? '✓ ' : '') + interfaceCopy(label!)
            }))
          ]
        },
        {
          key: 'columns',
          label: interfaceCopy('分栏'),
          icon: Columns3,
          disabled: locked,
          ...(locked ? { disabledReason: interfaceCopy('文档正在保存或不可编辑') } : {}),
          children: [1, 2, 3, 4].map((value) => ({
            key: 'columns:' + value,
            label:
              (layout?.columns === value ? '✓ ' : '') +
              (value === 1
                ? interfaceCopy('一栏（不分栏）')
                : interfaceCopy('{{v0}} 栏', { v0: value }))
          }))
        },
        {
          key: 'mirror-margins',
          label: (layout?.mirrorMargins ? '✓ ' : '') + interfaceCopy('镜像页边距'),
          disabled: locked
        },
        {
          key: 'different-first-page',
          label: (layout?.differentFirstPage ? '✓ ' : '') + interfaceCopy('首页不同'),
          icon: PanelTop,
          disabled: locked
        },
        {
          key: 'line-grid',
          label: interfaceCopy('行网格'),
          icon: List,
          disabled: locked,
          children: [
            {
              key: 'line-grid:0',
              label: (layout?.lineGridPt === undefined ? '✓ ' : '') + interfaceCopy('无网格')
            },
            ...[18, 24, 28.35].map((value) => ({
              key: 'line-grid:' + value,
              label:
                (layout?.lineGridPt === value ? '✓ ' : '') +
                interfaceCopy('{{v0}} 磅', { v0: value })
            }))
          ]
        },
        {
          key: 'column-space',
          label: interfaceCopy('栏间距'),
          icon: Columns3,
          disabled: locked,
          children: [18, 36, 72].map((value) => ({
            key: 'column-space:' + value,
            label:
              (layout?.columnSpacePt === value ? '✓ ' : '') +
              interfaceCopy('{{v0}} 磅', { v0: value })
          }))
        },
        {
          key: 'gutter',
          label: interfaceCopy('装订线'),
          icon: Bookmark,
          disabled: locked,
          children: [
            { key: 'gutter:0', label: (layout?.gutterPt ? '' : '✓ ') + interfaceCopy('无') },
            ...[36, 72, 108].map((value) => ({
              key: 'gutter:' + value,
              label:
                (layout?.gutterPt === value ? '✓ ' : '') + interfaceCopy('{{v0}} 磅', { v0: value })
            }))
          ]
        },
        {
          key: 'line-numbers',
          label: (layout?.lineNumbers ? '✓ ' : '') + interfaceCopy('行号'),
          icon: ListOrdered,
          disabled: locked,
          children: [
            {
              key: 'line-numbers:off',
              label: (layout?.lineNumbers ? '' : '✓ ') + interfaceCopy('无行号')
            },
            {
              key: 'line-numbers:newPage',
              label:
                (layout?.lineNumbers && layout.lineNumberRestart === 'newPage' ? '✓ ' : '') +
                interfaceCopy('每页重新编号')
            },
            {
              key: 'line-numbers:continuous',
              label:
                (layout?.lineNumbers && layout.lineNumberRestart === 'continuous' ? '✓ ' : '') +
                interfaceCopy('连续编号')
            }
          ]
        },
        {
          key: 'page-border',
          label: interfaceCopy('页面边框'),
          icon: Square,
          disabled: locked,
          children: [
            {
              key: 'page-border:none',
              label: (layout?.pageBorder ? '' : '✓ ') + interfaceCopy('无边框')
            },
            {
              key: 'page-border:box',
              label: (layout?.pageBorder === 'box' ? '✓ ' : '') + interfaceCopy('方框')
            }
          ]
        },
        {
          key: 'vertical-align',
          label: interfaceCopy('垂直对齐'),
          icon: AlignVerticalJustifyCenter,
          disabled: locked,
          children: (
            [
              ['top', '顶端对齐'],
              ['center', '居中对齐'],
              ['both', '两端对齐'],
              ['bottom', '底端对齐']
            ] as const
          ).map(([value, label]) => ({
            key: 'vertical-align:' + value,
            label:
              ((layout?.pageVerticalAlign ?? 'top') === value ? '✓ ' : '') + interfaceCopy(label)
          }))
        },
        {
          key: 'page-number',
          label: interfaceCopy('页码'),
          icon: Hash,
          children: wordPageNumberItems({
            current: pageNumberCurrentTool,
            header: pageNumberHeaderTool,
            footer: pageNumberTool
          })
        },
        {
          key: 'page-number-format',
          label: interfaceCopy('页码格式'),
          icon: ListOrdered,
          disabled: locked,
          children: (
            [
              ['decimal', '1, 2, 3'],
              ['upperRoman', 'I, II, III'],
              ['lowerRoman', 'i, ii, iii'],
              ['upperLetter', 'A, B, C'],
              ['lowerLetter', 'a, b, c']
            ] as const
          ).map(([value, label]) => ({
            key: 'page-number-format:' + value,
            label: (layout?.pageNumberFormat === value ? '✓ ' : '') + interfaceCopy(label)
          }))
        },
        {
          key: 'header-footer',
          label: interfaceCopy('页眉页脚'),
          icon: PanelTop,
          children: wordHeaderFooterItems({ header: headerTool, footer: footerTool })
        },
        {
          key: 'header-footer-distance',
          label: interfaceCopy('距边界'),
          icon: PanelTop,
          disabled: locked,
          children: [
            {
              key: 'header-footer-distance:header:36',
              label:
                (layout?.headerDistancePt === 36 ? '✓ ' : '') + interfaceCopy('页眉距边界 36 磅')
            },
            {
              key: 'header-footer-distance:footer:36',
              label:
                (layout?.footerDistancePt === 36 ? '✓ ' : '') + interfaceCopy('页脚距边界 36 磅')
            }
          ]
        }
      ]
    },
    {
      key: 'reference',
      label: interfaceCopy('引用'),
      children: [
        hasTableOfContents ? updateTocItem : tocItem,
        {
          key: 'footnote',
          label: interfaceCopy('插入脚注'),
          icon: FileText,
          disabled: !onInsertFootnote
        },
        {
          key: 'endnote',
          label: interfaceCopy('插入尾注'),
          icon: FileText,
          disabled: !onInsertEndnote
        },
        {
          key: 'caption',
          label: interfaceCopy('题注'),
          icon: AlignLeft,
          disabled: !onInsertCaption || captionUnavailable === true
        },
        {
          key: 'locate-note',
          label: interfaceCopy('定位到脚注尾注'),
          disabled: !onNavigateNote || !(noteNavigation?.footnote || noteNavigation?.endnote),
          groupStart: true
        }
      ]
    },
    {
      ...wordMenu.items[3]!,
      children: wordMenu.items[3]!.children!.filter((item) => item.key !== 'outline')
    }
  ];
  const quickActions = (
    <>
      <TextButton
        type="text"
        size="small"
        aria-label={interfaceCopy('查找替换')}
        title={interfaceCopy('查找和替换')}
        icon={<Search size={14} />}
        aria-pressed={panel === 'find'}
        onClick={() => setPanel(panel === 'find' ? undefined : 'find')}
      />
      {toolbarToggle}
    </>
  );
  const ribbonItems =
    wordMenu.items.find((item) => item.label === interfaceCopy(ribbonTab))?.children ?? [];
  return (
    <>
      {statusActionsContainer
        ? createPortal(
            <TextButton
              type="text"
              aria-label={interfaceCopy('大纲')}
              aria-pressed={panel === 'outline'}
              onClick={() => setPanel(panel === 'outline' ? undefined : 'outline')}
            >
              <ListTree size={14} />
              {interfaceCopy('大纲')}
            </TextButton>,
            statusActionsContainer
          )
        : null}
      {active ? (
        <section className="office-word-chrome" aria-label={interfaceCopy('Word 工具栏')}>
          {hidden ? (
            <div className="office-word-hidden-toolbar" aria-label={interfaceCopy('已隐藏工具栏')}>
              {toolbarToggle}
            </div>
          ) : expanded ? (
            <div className="office-word-full-toolbar" id={expandedPanelId}>
              <OfficeToolbarTabs
                label={interfaceCopy('Word 完整工具栏')}
                tabs={['开始', '插入', '页面', '引用', '视图']}
                active={ribbonTab}
                onChange={setRibbonTab}
              >
                {ribbonTab === '开始' ? (
                  <>
                    <div
                      className="office-edit-toolbar office-word-navigation office-context-actions office-hover-actions"
                      role="toolbar"
                      aria-label={interfaceCopy('开始编辑工具')}
                    >
                      {toolbar}
                    </div>
                    {expandedToolbar}
                  </>
                ) : (
                  <div
                    className="office-word-ribbon-commands"
                    role="toolbar"
                    aria-label={interfaceCopy('{{v0}}工具', { v0: interfaceCopy(ribbonTab) })}
                  >
                    {ribbonItems.map((item) => (
                      <div
                        className={`office-word-ribbon-command${item.icon ? ' has-icon' : ''}${item.groupStart ? ' starts-group' : ''}`}
                        key={item.key}
                      >
                        {item.children ? (
                          <Dropdown
                            trigger={['click']}
                            menu={{
                              items: wordDropdownItems(item.children),
                              onClick: wordMenu.onClick
                            }}
                          >
                            <TextButton
                              type="text"
                              disabled={item.disabled}
                              onMouseDown={(event) => event.preventDefault()}
                            >
                              {item.icon ? <item.icon size={21} aria-hidden /> : null}
                              <span>{item.label}</span>
                              <ChevronDown className="office-ribbon-dropdown-arrow" size={12} />
                            </TextButton>
                          </Dropdown>
                        ) : typeof item.label === 'string' ? (
                          <TextButton
                            type="text"
                            ref={item.key === 'page-settings' ? pageSettingsTrigger : undefined}
                            aria-haspopup={item.key === 'page-settings' ? 'dialog' : undefined}
                            disabled={item.disabled}
                            title={item.disabled ? interfaceCopy('此功能暂未接入') : item.label}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => wordMenu.onClick({ key: item.key })}
                          >
                            {item.icon ? <item.icon size={21} aria-hidden /> : null}
                            <span>{item.label}</span>
                          </TextButton>
                        ) : (
                          item.label
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </OfficeToolbarTabs>
              <div className="office-word-ribbon-quick-actions">{quickActions}</div>
            </div>
          ) : (
            <div
              className="office-edit-toolbar office-word-navigation office-context-actions office-hover-actions"
              aria-label={interfaceCopy('文档导航与页面布局')}
              role="toolbar"
            >
              <Dropdown
                trigger={['click']}
                destroyOnHidden
                open={menuOpen}
                onOpenChange={(open, info) => {
                  if (info.source === 'trigger') setMenuOpen(open);
                }}
                menu={{
                  items: wordDropdownItems(compactMenuItems),
                  onClick: (event) => {
                    wordMenu.onClick(event);
                    // Keep the nested table form / file input mounted while it is in use.
                    if (!['table', 'picture'].includes(event.key.split('/').at(-1)!))
                      setMenuOpen(false);
                  }
                }}
              >
                <TextButton
                  type="text"
                  size="small"
                  ref={menuTrigger}
                  aria-label={interfaceCopy('菜单')}
                  aria-expanded={menuOpen}
                  title={interfaceCopy('菜单')}
                  className="office-toolbar-menu-trigger"
                  onMouseDown={(event) => event.preventDefault()}
                >
                  <Menu size={14} />
                  <span className="office-toolbar-command-label">{interfaceCopy('菜单')}</span>
                  <ChevronDown size={12} />
                </TextButton>
              </Dropdown>
              <div className="office-word-scroll-tools">{toolbar}</div>
              <div className="office-word-compact-quick-actions">
                {toolbarMore}
                {quickActions}
              </div>
            </div>
          )}
        </section>
      ) : null}
      {pageSettingsOpen && active ? (
        <OfficeWordPageSettings
          layout={layout}
          session={session}
          onClose={() => {
            setPageSettingsOpen(false);
            requestAnimationFrame(() =>
              (pageSettingsTrigger.current ?? menuTrigger.current)?.focus()
            );
          }}
        />
      ) : null}
      {wordCountOpen && active ? (
        <WordCountDialog
          blocks={blocks}
          textOf={textOf}
          onClose={() => {
            setWordCountOpen(false);
            requestAnimationFrame(() => menuTrigger.current?.focus());
          }}
        />
      ) : null}
      {toolbarNotice}
      <div className="office-word-workspace">
        {stylePane?.open ? (
          <nav
            className="office-word-outline office-word-style-pane"
            aria-label={interfaceCopy('样式窗格')}
          >
            <strong>{interfaceCopy('样式')}</strong>
            {stylePane.styles.map((style) => (
              <OutlineButton
                autoInsertSpace={false}
                htmlType="button"
                key={style.id}
                aria-pressed={
                  blocks.find((block) => block.blockId === activeBlock)?.style === style.id
                }
                title={interfaceCopy('应用 {{v0}} 样式', { v0: style.label })}
                onClick={() => stylePane.onPick(style.id)}
                type="text"
              >
                {style.label}
              </OutlineButton>
            ))}
          </nav>
        ) : null}
        {panel === 'outline' ? (
          <nav className="office-word-outline" aria-label={interfaceCopy('文档大纲')}>
            <strong>{interfaceCopy('目录')}</strong>
            {!blocks.some((block) =>
              block.outlineLevel !== undefined
                ? block.outlineLevel < 9
                : /^(Title|Heading[1-6])$/i.test(block.style ?? '')
            ) ? (
              <StatusNotice as="p" tone="neutral">
                {interfaceCopy('暂无目录。将段落设为标题样式后，会在这里显示。')}
              </StatusNotice>
            ) : null}
            {blocks
              .filter((block) =>
                block.outlineLevel !== undefined
                  ? block.outlineLevel < 9
                  : /^(Title|Heading[1-6])$/i.test(block.style ?? '')
              )
              .map((block) => (
                <OutlineButton
                  autoInsertSpace={false}
                  htmlType="button"
                  key={block.blockId}
                  aria-current={activeBlock === block.blockId ? 'location' : undefined}
                  depth={
                    block.outlineLevel ??
                    Math.max(0, Number(block.style?.match(/Heading([1-6])/i)?.[1] ?? 1) - 1)
                  }
                  onClick={() => onFocusBlock(block.blockId)}
                  type="text"
                >
                  {textOf(block) || interfaceCopy('空标题')}
                </OutlineButton>
              ))}
          </nav>
        ) : null}
        {panel === 'bookmarks' ? (
          <nav className="office-word-outline" aria-label={interfaceCopy('文档书签')}>
            <strong>{interfaceCopy('书签')}</strong>
            {bookmarks.map(({ block, bookmark }) => (
              <OutlineButton
                autoInsertSpace={false}
                htmlType="button"
                key={`${block.blockId}:${bookmark.name}`}
                aria-current={activeBlock === block.blockId ? 'location' : undefined}
                onClick={() => onFocusBlock(block.blockId)}
                title={interfaceCopy('跳转到 {{v0}}', { v0: bookmark.name })}
                type="text"
              >
                {bookmark.name}
              </OutlineButton>
            ))}
          </nav>
        ) : null}
        {panel === 'find' ? (
          <div
            className="office-word-find"
            role="search"
            aria-label={interfaceCopy('查找替换文档文字')}
          >
            <TextInput
              aria-label={interfaceCopy('查找内容')}
              placeholder={interfaceCopy('查找文档文字')}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setNotice('');
              }}
            />
            <TextInput
              aria-label={interfaceCopy('替换内容')}
              placeholder={interfaceCopy('替换为')}
              value={replacement}
              onChange={(event) => setReplacement(event.target.value)}
            />
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              disabled={!matches.length}
              onClick={() => onFocusBlock(matches[0]!.blockId)}
              type="text"
            >
              {interfaceCopy('定位结果 · ')}
              {matches.length}
            </TextButton>
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              disabled={
                locked || session.dirty || !matchCount || unsafeMatch || [...query].length > 256
              }
              onClick={() => void replaceAll()}
              type="text"
            >
              <Replace size={14} />
              {interfaceCopy('全部替换 · ')}
              {matchCount}
            </TextButton>
            {session.dirty ? (
              <StatusNotice as="span" tone="info" role="status">
                {interfaceCopy('请先保存当前段落草稿')}
              </StatusNotice>
            ) : null}
            {unsafeMatch ? (
              <StatusNotice as="span" tone="info" role="status">
                {interfaceCopy('包含不可安全替换或未完整读取的段落')}
              </StatusNotice>
            ) : null}
            {notice ? (
              <StatusNotice as="span" tone="info" role="status">
                {notice}
              </StatusNotice>
            ) : null}
            {matches.map((block) => (
              <TextButton
                autoInsertSpace={false}
                key={block.blockId}
                htmlType="button"
                className="office-word-search-result"
                onClick={() => onFocusBlock(block.blockId)}
                type="text"
              >
                {textOf(block).slice(
                  Math.max(0, textOf(block).indexOf(query) - 16),
                  textOf(block).indexOf(query) + query.length + 60
                )}
              </TextButton>
            ))}
          </div>
        ) : null}
        {children}
      </div>
    </>
  );
}

/** A read-only word count over the live draft: characters, non-space
 *  characters, paragraphs and tables, mirroring Word's 字数统计 dialog. */
function WordCountDialog({
  blocks,
  textOf,
  onClose
}: {
  blocks: DocxBlock[];
  textOf: (block: DocxBlock) => string;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  let characters = 0;
  let charactersNoSpaces = 0;
  let paragraphs = 0;
  let tables = 0;
  for (const block of blocks) {
    if (block.type === 'table') {
      tables += 1;
      continue;
    }
    if (block.type !== 'paragraph' && block.type !== 'cell') continue;
    paragraphs += 1;
    const text = textOf(block);
    characters += text.length;
    charactersNoSpaces += text.replace(/\s/g, '').length;
  }
  const rows: [string, number][] = [
    ['字数', characters],
    ['字符数（不计空格）', charactersNoSpaces],
    ['段落数', paragraphs],
    ['表格数', tables]
  ];
  return (
    <Modal
      title={interfaceCopy('字数统计')}
      open
      centered
      overlaySize="compact"
      onCancel={onClose}
      destroyOnHidden
      footer={
        <TextButton type="primary" onClick={onClose}>
          {interfaceCopy('关闭')}
        </TextButton>
      }
    >
      <dl className="office-word-word-count" aria-label={interfaceCopy('字数统计')}>
        {rows.map(([label, value]) => (
          <div key={label} className="office-word-word-count-row">
            <dt>{interfaceCopy(label)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </Modal>
  );
}
