import { ContentState } from '@keeco/components/basic/ContentState';
import { Checkbox, DocumentCellInput } from '@keeco/components/basic';
import { OfficeSheetCellText } from './OfficeSheetCellText';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  OfficeWordText,
  restoreWordRange,
  wordFontFamily,
  wordParagraphLabel,
  wordSelectionStyle,
  type WordTextRange
} from './OfficeWordText';
import {
  applyWordFormatChange,
  underlineStyle,
  wordParagraphStyle,
  wordStyleChoices,
  type WordFormatChange
} from './OfficeWordStyle';
import { OfficeWordTable } from './OfficeWordTable';
import { OfficeWordPageStory } from './OfficeWordPageStory';
import { OfficeWordPresentation } from './OfficeWordPresentation';
import { OfficeWordPrintPreview } from './OfficeWordPrintPreview';
import { OfficeWordRuler } from './OfficeWordRuler';
import { OFFICE_THEME_EA_FONTS, OFFICE_THEME_LATIN_FONTS } from './OfficeStylePickers';
import {
  Select as AntSelect,
  Button as TextButton,
  Popover,
  Dropdown,
  Modal
} from '@keeco/components/basic';
import { MultilineInput, TextInput } from '@keeco/components/basic/TextFields';
import {
  Bold,
  Circle,
  Languages,
  Settings2,
  BetweenHorizontalStart,
  PaintBucket,
  ListTodo,
  IndentDecrease,
  IndentIncrease,
  AlignLeft,
  AlignCenter,
  AlignRight,
  AlignJustify,
  Pilcrow,
  Scaling,
  PanelRight,
  Printer,
  ImagePlus,
  Eraser,
  ChevronDown,
  ChevronUp,
  PanelTop,
  PaintRoller,
  FileText,
  Italic,
  List,
  ListTree,
  Bookmark,
  MessageSquarePlus,
  Link2,
  Omega,
  Plus,
  Minus,
  Hash,
  Sparkles,
  Table2,
  Grid2X2,
  Compass,
  Underline,
  WrapText,
  Minimize2,
  Lock,
  EyeOff,
  AlignVerticalJustifyEnd,
  ArrowUpToLine,
  ArrowDownToLine,
  Percent,
  ALargeSmall,
  Search,
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowLeftRight,
  Check,
  X,
  TextCursorInput,
  SeparatorHorizontal,
  Square,
  MoveVertical,
  Slash,
  Trash2,
  Rows3,
  Columns3
} from 'lucide-react';
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from 'react';
import { createPortal } from 'react-dom';
import { z } from 'zod';
import type {
  DocxBlock,
  OfficeCommand,
  OfficeSelection,
  XlsxCellFormat
} from '@keeco/shared/api/types/office';
import { OfficeAnnotationChrome, type OfficeCollaborationProps } from './OfficeAnnotationChrome';
import {
  OfficeWordSelectionActions,
  restoreWordSelection,
  readWordSelection,
  type WordSelectionPart
} from './OfficeWordSelectionActions';
import {
  sameOfficeSelections,
  officeAnnotationSelections
} from '@keeco/plugins/documents/client/api/office';
import {
  OfficeInlineProposalReview,
  type OfficeInlineProposal
} from './OfficeInlineProposalReview';
import {
  officeSheetTabs,
  sheetCellInputValue,
  sheetCellTextAlign,
  sheetColumnName,
  sheetFillPatternImage,
  sheetFormatPatch,
  sheetFindCell,
  sheetFindMatches,
  sheetFormulaTitle,
  sheetNumberFormat,
  sheetNumberFormatOptions,
  sheetReplaceValues,
  stepDecimalPlaces,
  sheetPaste,
  sheetRange,
  sheetReferenceRange,
  sheetShrinkStyle
} from './officeSheetEditing';
import { OfficeSheetTools } from './OfficeSheetTools';
import { OfficeSheetConditionalFormatDialog } from './OfficeSheetConditionalFormatDialog';
import { OfficeSheetNameManagerDialog } from './OfficeSheetNameManagerDialog';
import { OfficeSheetQuickNameDialog } from './OfficeSheetQuickNameDialog';
import { OfficeSheetFunctionDialog } from './OfficeSheetFunctionDialog';
import { OfficeSheetPrintPreview } from './OfficeSheetPrintPreview';
import { OfficeSheetDataValidationDialog } from './OfficeSheetDataValidationDialog';
import { OfficeSheetLinkDialog } from './OfficeSheetLinkDialog';
import { OfficeSheetCharts } from './OfficeSheetCharts';
import { sheetTableCellFormat } from './officeSheetTableStyle';
import { OfficeSheetFilterMenu } from './OfficeSheetFilterMenu';
import { OfficeSheetFontTools } from './OfficeSheetFontTools';
import { sheetCellPosition, sheetWindowCovers } from './officeSheetWindow';
import { OfficeColorPicker } from './OfficeStylePickers';
import { OfficeWordTools, officeWordPages, sectionFirstPages } from './OfficeWordTools';
import { OfficeWordCompactTools } from './OfficeWordCompactTools';
import { OfficeWordCompactOverflow } from './OfficeWordCompactOverflow';
import { OfficeWordInsertPanel, wordInsertItems } from './OfficeWordInsertMenu';
import { OfficeWordSettingsDialog, type WordSettingsKind } from './OfficeWordSettingsDialog';
import {
  OfficeWordListMenu,
  OfficeWordUnderlineMenu,
  type WordListFormat
} from './OfficeWordStyleMenus';
import { OfficeWordColorTool } from './OfficeWordColorTools';
import { OfficePendingCommand } from './OfficeToolbarChrome';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';
import { OfficeWordCharacterTools } from './OfficeWordCharacterTools';
import { OfficeWordLinkDialog, wordLinkSelection, type WordLinkSelection } from './OfficeWordLink';
import { OfficeWordRubyDialog, type WordRubySelection } from './OfficeWordRubyDialog';
import { OfficeWordSymbolDialog, type WordSymbolSelection } from './OfficeWordSymbol';
import { OfficeWordBookmarkDialog, type WordBookmarkSelection } from './OfficeWordBookmark';
import { OfficeWordHeaderFooterDialog } from './OfficeWordHeaderFooter';
import { OfficeWordTocSettingsDialog } from './OfficeWordTocSettingsDialog';
import { OfficeWordCaptionDialog } from './OfficeWordCaptionDialog';
import { OfficeWordTabStopsDialog } from './OfficeWordTabStopsDialog';
import { OfficeWordNoteDialog } from './OfficeWordNoteDialog';
import { OfficeWordTextBoxDialog } from './OfficeWordTextBoxDialog';
import { OfficeSuiteToolbar } from './OfficeSuiteToolbar';
import { OfficeWordImage } from './OfficeWordImage';
import { OfficeWordInsertPicture, OfficeWordPictureTools } from './OfficeWordPictureTools';
import { OfficeShapeGallery } from './OfficeShapeGallery';
import {
  wordDraftBlock,
  wordDraftText,
  wordSegmentKey,
  wordStructuralDraft
} from './officeWordEditing';
import { wordTypingChange, type WordTypingIntent } from './officeWordTyping';
import type { OfficeSession } from './useOfficeSession';
import { useOfficeSheetWindow } from './useOfficeSheetWindow';
import { useOfficeSheetClipboard } from './useOfficeSheetClipboard';
import {
  emptyOfficeScroll,
  officeScrollSchema,
  OfficeViewActive,
  OfficeViewRestoreFocus,
  useOfficeScrollRestore,
  useOfficeViewState
} from './officeViewState';

/** Excel's tab-color palette: the standard colors offered in the tab menu. */
const SHEET_TAB_COLORS = [
  { value: '#DE3C36', label: '红色' }, // token-exempt: Excel tab colors are document-model values written to sheetPr/tabColor
  { value: '#F88825', label: '橙色' }, // token-exempt: Excel tab colors are document-model values written to sheetPr/tabColor
  { value: '#F5C400', label: '黄色' }, // token-exempt: Excel tab colors are document-model values written to sheetPr/tabColor
  { value: '#319B62', label: '绿色' }, // token-exempt: Excel tab colors are document-model values written to sheetPr/tabColor
  { value: '#00A3F5', label: '蓝色' }, // token-exempt: Excel tab colors are document-model values written to sheetPr/tabColor
  { value: '#9A38D7', label: '紫色' } // token-exempt: Excel tab colors are document-model values written to sheetPr/tabColor
] as const;

const sheetViewportSchema = z.object({
  start: z
    .number()
    .int()
    .min(0)
    .max(1048550)
    .refine((value) => value % 50 === 0),
  columnStart: z
    .number()
    .int()
    .min(0)
    .max(16380)
    .refine((value) => value % 20 === 0),
  activeCell: z.string().refine((value) => Boolean(sheetCellPosition(value))),
  selectedRange: z.string().refine((value) => Boolean(sheetReferenceRange(value))),
  hasCellSelection: z.boolean(),
  scroll: officeScrollSchema
});
type SheetViewport = z.infer<typeof sheetViewportSchema>;
const emptySheetViewport: SheetViewport = {
  start: 0,
  columnStart: 0,
  activeCell: 'A1',
  selectedRange: 'A1',
  hasCellSelection: false,
  scroll: emptyOfficeScroll
};
/** Tracks the OS light/dark preference for the 'system' sheet theme. */
function usePrefersDark(): boolean {
  const [dark, setDark] = useState(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setDark(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return dark;
}

const sheetReadingSchema = z.object({
  sheetId: z.string().max(256),
  // Zoom is a per-workbook reading preference, not part of the document.
  zoom: z.number().min(25).max(400).optional(),
  // Gridlines are a reading preference; hiding them must not touch the file.
  gridlines: z.boolean().optional(),
  // Dark sheet chrome is a reading preference; explicit cell fills keep their
  // own colours, so the saved workbook is never recoloured.
  dark: z.boolean().optional(),
  // The chosen theme; 'system' follows the OS light/dark preference at runtime
  // and supersedes the legacy `dark` flag.
  themeMode: z.enum(['light', 'dark', 'system']).optional(),
  // Smart invert flips only the *rendered* cell fill and ink so a light cell
  // stays readable on dark chrome; the file keeps its own colours.
  invert: z.boolean().optional(),
  sheets: z
    .record(z.string().max(256), sheetViewportSchema)
    .refine((value) => Object.keys(value).length <= 128)
});
const emptySheetReading: z.infer<typeof sheetReadingSchema> = { sheetId: '', sheets: {} };
const wordReadingSchema = z.object({
  blockId: z.string().max(256),
  // Page layout is a reading preference; the saved file keeps its own sections.
  layout: z.enum(['pages', 'continuous', 'web']).optional(),
  // Hiding comment marks is a reading preference; the annotations stay saved.
  comments: z.boolean().optional(),
  // The ruler is a reading aid; showing it never changes the saved page setup.
  ruler: z.boolean().optional(),
  range: z
    .object({
      start: z.number().int().min(0).max(16384),
      count: z.number().int().min(0).max(16384),
      text: z.string().max(16384)
    })
    .optional(),
  scroll: officeScrollSchema
});
const wordToolbarSchema = z.object({ expanded: z.boolean(), hidden: z.boolean().optional() });
const emptyWordToolbar: z.infer<typeof wordToolbarSchema> = { expanded: false, hidden: false };

const emptyWordReading: z.infer<typeof wordReadingSchema> = {
  blockId: '',
  scroll: emptyOfficeScroll
};

type Props = {
  session: OfficeSession;
  onSelection: (target: Partial<OfficeSelection>) => void;
  inlineProposal?: OfficeInlineProposal;
} & OfficeCollaborationProps;
type WordFormat = NonNullable<DocxBlock['format']> & { style?: string };

const LINE_SPACING = [100, 115, 125, 150, 200];

function ColorTrigger({
  label,
  value,
  fallback,
  disabled,
  kind
}: {
  label: string;
  value?: string;
  fallback: string;
  disabled?: boolean;
  kind?: 'text' | 'fill';
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <TextButton
      autoInsertSpace={false}
      htmlType="button"
      aria-label={label}
      title={label}
      className={kind ? 'office-sheet-color-button' : undefined}
      disabled={disabled}
      type="text"
    >
      {kind ? (
        <span className="office-sheet-color-content">
          <span className="office-sheet-color-symbol" aria-hidden>
            {kind === 'text' ? (
              <span className="office-sheet-color-letter">A</span>
            ) : (
              <PaintBucket size={16} />
            )}
            <span
              className="office-sheet-color-underline"
              style={{ background: value || fallback }}
            />
          </span>
          <ChevronDown size={12} aria-hidden />
        </span>
      ) : (
        <span className="office-color-dot" aria-hidden>
          <span className="office-color-dot-fill" style={{ background: value || fallback }} />
        </span>
      )}
    </TextButton>
  );
}

export function OfficeTextEditor({
  session,
  onSelection,
  annotations,
  submittedAnnotationIds,
  proposalReviewScopes,
  proposalKeys = [],
  inlineProposal,
  selectionForTarget,
  onAddAnnotation,
  onUpdateAnnotation,
  onRebindAnnotation,
  onDeleteAnnotation,
  onReferenceSelection,
  onReferenceSelections,
  focusRequest,
  statusActionsContainer,
  fitWidth = false,
  zoom,
  onZoom,
  onFitWidth
}: Props & {
  fitWidth?: boolean;
  statusActionsContainer?: HTMLElement | null;
  zoom?: number;
  onZoom?: (zoom: number) => void;
  onFitWidth?: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [reading, setReading] = useOfficeViewState(
    session.document?.documentId,
    'word',
    emptyWordReading,
    wordReadingSchema
  );
  const [toolbarView, setToolbarView] = useOfficeViewState(
    session.document?.documentId,
    'word-toolbar-compact-v3',
    emptyWordToolbar,
    wordToolbarSchema
  );
  const formatPanelId = useId();
  const [formatMenuOpen, setFormatMenuOpen] = useState(false);
  // The style pane lists every declared paragraph style; picking one applies it
  // to the selection, a block's style button jumps to that block.
  const [stylePaneOpen, setStylePaneOpen] = useState(false);
  const [settingsDialog, setSettingsDialog] = useState<WordSettingsKind>();
  const [storyDialog, setStoryDialog] = useState<'header' | 'footer'>();
  const [tocSettingsOpen, setTocSettingsOpen] = useState(false);
  // Whether applying a numbered list continues the previous same-format list
  // (true) or restarts at 1 (false); mirrors the "自动编号列表" checkbox.
  const [autoNumber, setAutoNumber] = useState(true);
  const [captionDialog, setCaptionDialog] = useState<{ afterBlockId?: string }>();
  const [tabStopsOpen, setTabStopsOpen] = useState(false);
  const [textBoxDialog, setTextBoxDialog] = useState<{ afterBlockId?: string }>();
  const [rubyDialog, setRubyDialog] = useState<WordRubySelection>();
  const [noteDialog, setNoteDialog] = useState<{
    kind: 'footnote' | 'endnote';
    blockId: string;
    at?: number;
  }>();
  useEffect(() => setSettingsDialog(undefined), [session.document?.documentId]);
  useEffect(() => setStoryDialog(undefined), [session.document?.documentId]);
  useEffect(() => setCaptionDialog(undefined), [session.document?.documentId]);
  useEffect(() => setTextBoxDialog(undefined), [session.document?.documentId]);
  useEffect(() => setRubyDialog(undefined), [session.document?.documentId]);
  useEffect(() => setNoteDialog(undefined), [session.document?.documentId]);
  const [recentWordColors, setRecentWordColors] = useState<string[]>([]);
  const [recentWordShading, setRecentWordShading] = useState<string[]>([]);
  const [recentWordUnderlineColors, setRecentWordUnderlineColors] = useState<string[]>([]);
  const [recentWordParagraphShading, setRecentWordParagraphShading] = useState<string[]>([]);
  const [recentWordCellShading, setRecentWordCellShading] = useState<string[]>([]);
  useEffect(() => {
    setRecentWordColors([]);
    setRecentWordShading([]);
    setRecentWordUnderlineColors([]);
    setRecentWordParagraphShading([]);
  }, [session.document?.documentId]);
  const formatToggle = useRef<HTMLButtonElement>(null);
  const focusFormatToggle = useRef(false);
  const toolbarSelection = useRef<Range | null>(null);
  useLayoutEffect(() => {
    if (!focusFormatToggle.current) return;
    focusFormatToggle.current = false;
    formatToggle.current?.focus({ preventScroll: true });
    const range = toolbarSelection.current;
    if (range?.startContainer.isConnected && range.endContainer.isConnected) {
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    toolbarSelection.current = null;
  }, [toolbarView.expanded, toolbarView.hidden]);
  const active = useContext(OfficeViewActive);
  useEffect(() => {
    if (!active) {
      setFormatMenuOpen(false);
      setSettingsDialog(undefined);
    }
  }, [active]);
  const restoreViewFocus = useContext(OfficeViewRestoreFocus);
  const [typingIntent, setTypingIntent] = useState<WordTypingIntent>();
  const typingRef = useRef<WordTypingIntent | undefined>(undefined);
  const typingSequence = useRef(0);
  const updateTypingIntent = (intent?: WordTypingIntent) => {
    typingRef.current = intent;
    setTypingIntent(intent);
  };
  useEffect(() => {
    if (typingRef.current?.documentId !== session.document?.documentId) updateTypingIntent();
  }, [session.document?.documentId]);
  const setSelection = (selection: { blockId: string; version?: number }) =>
    setReading((current) =>
      current.blockId === selection.blockId
        ? current
        : { ...current, blockId: selection.blockId, range: undefined }
    );
  const selected = session.document?.result?.inspect?.blocks?.some(
    (block) => block.blockId === reading.blockId
  )
    ? reading.blockId
    : '';
  const wordRoot = useRef<HTMLDivElement>(null);
  const [compactFormatsInMenu, setCompactFormatsInMenu] = useState(false);
  const [wordToolbarWidth, setWordToolbarWidth] = useState(0);
  useLayoutEffect(() => {
    const element = wordRoot.current;
    if (!active || !element) return;
    const measure = () => {
      const width = element.getBoundingClientRect().width;
      if (width > 0) {
        setCompactFormatsInMenu(width < 520);
        setWordToolbarWidth(width);
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [active]);
  const inputBridge = useRef<(event: Event) => void>(() => {});
  const compositionSelection = useRef<
    | {
        parts: WordSelectionPart[];
        texts: string[];
        documentId: string;
        version: number;
        editor: HTMLElement;
        children: Node[];
      }
    | undefined
  >(undefined);
  const finishingComposition = useRef<HTMLElement | undefined>(undefined);
  const inputSequence = useRef(0);
  const pendingInputFocus = useRef<{ blockId: string; caret: number } | undefined>(undefined);
  useEffect(() => {
    const root = wordRoot.current;
    if (!root) return;
    const handle = (event: Event) => inputBridge.current(event);
    const events = ['beforeinput', 'compositionstart', 'compositionend', 'input'];
    events.forEach((type) => root.addEventListener(type, handle, true));
    return () => events.forEach((type) => root.removeEventListener(type, handle, true));
  }, []);
  const [multiSelection, setMultiSelection] = useState<
    (WordSelectionPart & { blockText: string })[]
  >([]);
  const [replacingSelection, setReplacingSelection] = useState(false);
  const replacingSelectionRef = useRef(false);
  const [selectionEditError, setSelectionEditError] = useState('');
  // A pending destructive row/column delete asks once for confirmation when the
  // target holds text; an empty target deletes immediately.
  const [pendingTableDelete, setPendingTableDelete] = useState<
    { tableId: string; kind: 'row' | 'column'; index: number; nonEmpty: number } | undefined
  >(undefined);
  const [pendingWholeTableDelete, setPendingWholeTableDelete] = useState(false);
  const pendingMergeFocus = useRef<
    | {
        documentId: string;
        version: number;
        blockId: string;
        caret: number;
        followingParagraphs: number;
        origin: Element | null;
      }
    | undefined
  >(undefined);
  const [formatPainter, setFormatPainter] = useState<{
    documentId: string;
    format: WordFormatChange;
    repeat: boolean;
  }>();
  const painterRef = useRef(formatPainter);
  painterRef.current = formatPainter;
  const painterSequence = useRef(0);
  const [linkDialog, setLinkDialog] = useState<WordLinkSelection & { documentId: string }>();
  useEffect(() => {
    if (!active || linkDialog?.documentId !== session.document?.documentId)
      setLinkDialog(undefined);
  }, [active, session.document?.documentId]);
  const [symbolDialog, setSymbolDialog] = useState<WordSymbolSelection & { documentId: string }>();
  const symbolDialogRef = useRef(symbolDialog);
  symbolDialogRef.current = symbolDialog;
  useEffect(() => {
    if (!active || symbolDialog?.documentId !== session.document?.documentId)
      setSymbolDialog(undefined);
  }, [active, session.document?.documentId]);
  const [bookmarkDialog, setBookmarkDialog] = useState<
    WordBookmarkSelection & { documentId: string }
  >();
  useEffect(() => {
    if (!active || bookmarkDialog?.documentId !== session.document?.documentId)
      setBookmarkDialog(undefined);
  }, [active, session.document?.documentId]);
  const cancelPainter = () => {
    painterRef.current = undefined;
    setFormatPainter(undefined);
  };
  useEffect(() => {
    if (!active || formatPainter?.documentId !== session.document?.documentId) cancelPainter();
  }, [active, session.document?.documentId]);
  const multiFormatSequence = useRef(0);
  const restoreMulti = useRef(false);
  useEffect(() => {
    setMultiSelection([]);
  }, [session.document?.documentId]);
  const lastWordInput = useRef<HTMLElement | undefined>(undefined);
  const wordPages = useRef<HTMLDivElement>(null);
  const commentsVisible = reading.comments !== false;
  const toggleComments = () =>
    setReading((current) => ({ ...current, comments: current.comments === false }));
  const rulerVisible = reading.ruler === true;
  const toggleRuler = () =>
    setReading((current) => ({ ...current, ruler: current.ruler !== true }));
  // Reading layout only: `pages` keeps the paginated canvas, `continuous` drops
  // the page gaps, `web` renders one wide sheet. The saved document is unchanged.
  const wordLayout = reading.layout ?? 'pages';
  // The page canvas itself goes fullscreen so the editing surface, not the whole
  // app, fills the screen. `fullscreenchange` is the authority: the user can leave
  // with Esc without touching our menu.
  const [wordFullscreen, setWordFullscreen] = useState(false);
  const [wordPresenting, setWordPresenting] = useState(false);
  const [wordPrinting, setWordPrinting] = useState(false);
  useEffect(() => {
    const sync = () => setWordFullscreen(document.fullscreenElement === wordPages.current);
    sync();
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);
  const toggleWordFullscreen = () => {
    const target = wordPages.current;
    if (!target || typeof target.requestFullscreen !== 'function') return;
    if (document.fullscreenElement === target) void document.exitFullscreen();
    else void target.requestFullscreen().catch(() => {});
  };
  const [fittedZoom, setFittedZoom] = useState(1);
  const pageWidthPt = session.document?.result?.inspect?.pageLayout?.widthPt ?? 595.3;
  useLayoutEffect(() => {
    const pages = wordPages.current;
    if (!fitWidth || !pages || !Number.isFinite(pageWidthPt) || pageWidthPt <= 0) return;
    let active = true;
    const resize = () => {
      if (!active) return;
      const style = window.getComputedStyle(pages);
      const available =
        pages.clientWidth -
        (parseFloat(style.paddingLeft) || 0) -
        (parseFloat(style.paddingRight) || 0);
      // Hidden docked sessions keep their last useful scale until shown again.
      if (available <= 0) return;
      const percent = Math.max(
        1,
        Math.min(100, Math.floor((available / ((pageWidthPt * 96) / 72)) * 100))
      );
      setFittedZoom(percent / 100);
    };
    resize();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(resize);
    observer?.observe(pages);
    window.addEventListener('resize', resize);
    return () => {
      active = false;
      observer?.disconnect();
      window.removeEventListener('resize', resize);
    };
  }, [fitWidth, pageWidthPt, session.document?.documentId]);
  const styles = session.document?.result?.inspect?.styles ?? [];
  const tableStyles = session.document?.result?.inspect?.tableStyles ?? [];
  const styleChoices = wordStyleChoices(styles);
  const structuralDraft = wordStructuralDraft(
    session.document?.result?.inspect?.blocks ?? [],
    session.staged
  );
  const blocks = structuralDraft.blocks;
  // Which pages open a section, so a titlePg first-page header/footer shows.
  const wordSectionFirst = sectionFirstPages(officeWordPages(blocks));
  // Number note references in document order per kind, and index their text so
  // the superscript marker and the page footnote list share one numbering.
  const noteIndex = (() => {
    const number: Record<string, number> = {};
    const kindCount: Record<string, number> = { footnote: 0, endnote: 0 };
    const text: Record<string, string> = {};
    // Reference-bearing block ids in document order, for previous/next jumps.
    const anchors: Record<'footnote' | 'endnote', string[]> = { footnote: [], endnote: [] };
    for (const note of session.document?.result?.inspect?.notes ?? [])
      text[`${note.kind}:${note.id}`] = note.text;
    for (const block of blocks)
      for (const run of block.runs ?? [])
        if (run.note) {
          const key = `${run.note.kind}:${run.note.id}`;
          if (!(key in number)) {
            number[key] = ++kindCount[run.note.kind]!;
            anchors[run.note.kind].push(block.blockId);
          }
        }
    return { number, text, anchors };
  })();
  const focusBlock = (id: string) => {
    const block = [
      ...(wordRoot.current?.querySelectorAll<HTMLElement>('[data-office-block]') ?? [])
    ].find((node) => node.dataset.officeBlock === id);
    block?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    block?.querySelector<HTMLElement>('[role="textbox"]')?.focus();
  };
  const navigateNote = (kind: 'footnote' | 'endnote', direction: 'previous' | 'next' | 'first') => {
    const list = noteIndex.anchors[kind];
    if (!list.length) return;
    const current = list.indexOf(selected ?? '');
    const target =
      direction === 'first'
        ? list[0]
        : direction === 'next'
          ? list[current < 0 ? 0 : Math.min(current + 1, list.length - 1)]
          : list[current < 0 ? list.length - 1 : Math.max(current - 1, 0)];
    if (target) focusBlock(target);
  };
  const selectedText = wordDraftText(
    blocks.find((block) => block.blockId === selected),
    session.values
  );
  const validTextRange =
    reading.range?.text === selectedText &&
    reading.range.start + reading.range.count <= [...selectedText].length;
  const textRange: WordTextRange =
    validTextRange && reading.range
      ? { start: reading.range.start, count: reading.range.count }
      : { start: 0, count: 0 };
  const [tableRows, setTableRows] = useState(3);
  const [imageUpload, setImageUpload] = useState(false);
  const [splittingParagraph, setSplittingParagraph] = useState(false);
  const [imageTarget, setImageTarget] = useState<{ blockId: string; imageIndex: number }>();
  const [tableColumns, setTableColumns] = useState(3);
  const pendingParagraphFocus = useRef<
    | {
        documentId: string;
        blockId: string;
        nextBlockId?: string;
        skipDivider?: boolean;
        typingChange?: WordFormatChange;
      }
    | undefined
  >(undefined);
  const locked = Boolean(
    splittingParagraph ||
    imageUpload ||
    session.busy ||
    session.conflict ||
    session.uncertain ||
    session.awaitingRefresh
  );
  // Saving the previous revision must not freeze the caret or keystrokes.
  // The session retains any text typed in flight and saves it on the next revision.
  const textLocked = Boolean(
    splittingParagraph ||
    replacingSelection ||
    imageUpload ||
    (session.busy && session.busy !== 'transact') ||
    session.conflict ||
    session.uncertain ||
    session.awaitingRefresh
  );
  const paragraphIds = blocks
    .filter((block) => block.type === 'paragraph' || block.type === 'cell')
    .map((block) => block.blockId);
  useEffect(() => {
    const pending = pendingParagraphFocus.current;
    if (pending && (!active || pending.documentId !== session.document?.documentId)) {
      pendingParagraphFocus.current = undefined;
      return;
    }
    if (!pending || locked) return;
    const position = blocks.findIndex((block) => block.blockId === pending.blockId);
    const inserted = blocks[position + (pending.skipDivider ? 2 : 1)];
    if (
      position < 0 ||
      !inserted ||
      inserted.blockId === pending.nextBlockId ||
      inserted.type !== 'paragraph'
    )
      return;
    const target = [
      ...(wordRoot.current?.querySelectorAll<HTMLElement>('[data-office-block]') ?? [])
    ].find((element) => element.dataset.officeBlock === inserted.blockId);
    const editor = target?.querySelector<HTMLElement>('[role="textbox"]');
    if (!editor) return;
    pendingParagraphFocus.current = undefined;
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(true);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    if (pending.typingChange && session.document) {
      updateTypingIntent({
        documentId: session.document.documentId,
        blockId: inserted.blockId,
        text: inserted.text ?? '',
        caret: 0,
        change: pending.typingChange
      });
      setReading((current) => ({
        ...current,
        blockId: inserted.blockId,
        range: { start: 0, count: 0, text: inserted.text ?? '' }
      }));
    }
  }, [blocks, locked, active, session.document?.documentId]);
  const wordScrollRestored = useOfficeScrollRestore(
    wordPages,
    reading.scroll,
    session.document?.documentId ?? '',
    true,
    () => {
      const block = [
        ...(wordRoot.current?.querySelectorAll<HTMLElement>('[data-office-block]') ?? [])
      ].find((node) => node.dataset.officeBlock === selected);
      const editor = [...(block?.querySelectorAll<HTMLElement>('[role="textbox"]') ?? [])].find(
        (node) => {
          const start = Number(node.dataset.officeTextStart ?? 0);
          return (
            reading.range &&
            reading.range.start >= start &&
            reading.range.start + reading.range.count <=
              start + [...(node.textContent ?? '')].length
          );
        }
      );
      if (
        restoreViewFocus &&
        editor &&
        reading.range &&
        reading.range.text === selectedText &&
        validTextRange &&
        !window.document.activeElement?.closest('[data-agent-composer]')
      ) {
        editor.focus({ preventScroll: true });
        restoreWordRange(editor, {
          ...reading.range,
          start: reading.range.start - Number(editor.dataset.officeTextStart ?? 0)
        });
      }
    }
  );
  useEffect(() => {
    const focus = focusRequest?.selection;
    if (!focus?.blockId) return;
    const block = [
      ...(wordRoot.current?.querySelectorAll<HTMLElement>('[data-office-block]') ?? [])
    ].find((node) => node.dataset.officeBlock === focus.blockId);
    block?.scrollIntoView?.({ block: 'nearest' });
    if (focusRequest?.preview) return;
    const start = focus.startCharacter;
    const end = focus.endCharacter;
    const editors = [...(block?.querySelectorAll<HTMLElement>('[role="textbox"]') ?? [])];
    const editor =
      start !== undefined && end !== undefined
        ? editors.find((node) => {
            const offset = Number(node.dataset.officeTextStart ?? 0);
            return start >= offset && end <= offset + [...(node.textContent ?? '')].length;
          })
        : editors[0];
    editor?.focus({ preventScroll: true });
    if (editor && start !== undefined && end !== undefined && end > start)
      restoreWordRange(editor, {
        start: start - Number(editor.dataset.officeTextStart ?? 0),
        count: end - start
      });
  }, [focusRequest?.id]);
  const selectedBlock = blocks.find((block) => block.blockId === selected);
  const selectedDraftBlock = selectedBlock
    ? wordDraftBlock(selectedBlock, structuralDraft.staged)
    : undefined;
  // The Word table cell that directly contains the selected paragraph, if any.
  // Its native fill and vertical anchor are read back from the owning table's
  // cells[] view, keyed by the paragraph's table/row/column.
  const selectedTable =
    selectedBlock?.type === 'cell' && selectedBlock.table
      ? blocks.find((block) => block.blockId === selectedBlock.table && block.type === 'table')
      : undefined;
  const selectedCell =
    selectedTable && selectedBlock
      ? selectedTable.cells?.find(
          (cell) =>
            cell.row === selectedBlock.row &&
            cell.column === selectedBlock.column &&
            !cell.mergedInto
        )
      : undefined;
  const selectedRowStyle = selectedTable?.rowStyles?.find((row) => row.row === selectedBlock?.row);
  const selectedCellStyle:
    | {
        background?: string;
        verticalAlign?: 'top' | 'middle' | 'bottom';
        hideMark?: boolean;
        fitText?: boolean;
        widthPt?: number;
        noWrap?: boolean;
        cellMarginPt?: number;
        textDirection?: 'lrTb' | 'tbRl' | 'btLr';
        border?: 'box';
      }
    | undefined = selectedCell ?? (selectedBlock?.type === 'cell' ? {} : undefined);
  const imageBlock = blocks.find((block) => block.blockId === imageTarget?.blockId);
  const selectedImage = imageBlock?.images?.find(
    (image) => image.imageIndex === imageTarget?.imageIndex && image.editable
  );
  const multiBlocks = multiSelection.map((part) => ({
    part,
    block: blocks.find((block) => block.blockId === part.blockId)
  }));
  const multiValid =
    multiBlocks.length > 1 &&
    multiBlocks.every(
      ({ part, block }) =>
        block &&
        wordDraftText(block, session.values) === part.blockText &&
        part.startCharacter >= 0 &&
        part.endCharacter > part.startCharacter &&
        part.endCharacter <= [...part.blockText].length
    );
  const selectedStyles = multiValid
    ? multiBlocks.map(({ part, block }) => {
        const draft = wordDraftBlock(block!, structuralDraft.staged);
        const style = wordSelectionStyle(
          draft,
          {
            start: part.startCharacter,
            count: part.endCharacter - part.startCharacter
          },
          []
        );
        return {
          ...style,
          format: {
            ...style.format,
            style: (draft.format as WordFormat)?.style || draft.style || 'Normal',
            align: draft.format?.align || 'left',
            lineSpacingPercent: draft.format?.lineSpacingPercent || 100,
            firstLineChars: draft.format?.firstLineChars || 0
          }
        };
      })
    : [];
  const selectionStyle: { format: WordFormat; mixed: Set<keyof WordFormat> } = selectedStyles[0]
    ? { format: { ...selectedStyles[0].format }, mixed: new Set(selectedStyles[0].mixed) }
    : selectedDraftBlock
      ? wordSelectionStyle(selectedDraftBlock, textRange, [])
      : { format: {}, mixed: new Set<keyof WordFormat>() };
  for (const style of selectedStyles.slice(1)) {
    for (const key of style.mixed) selectionStyle.mixed.add(key);
    for (const key of new Set([
      ...Object.keys(selectionStyle.format),
      ...Object.keys(style.format)
    ]) as Set<keyof WordFormat>) {
      const value = (format: WordFormat) =>
        key === 'underline'
          ? (underlineStyle(format.underline) ?? 'none')
          : ['bold', 'italic', 'strike'].includes(key)
            ? Boolean(format[key])
            : key === 'highlight' || key === 'shading'
              ? (format[key] ?? 'none')
              : key === 'verticalAlign'
                ? (format[key] ?? 'baseline')
                : key === 'textColor'
                  ? String(format[key] ?? '').toLowerCase()
                  : format[key];
      if (value(selectionStyle.format) !== value(style.format)) selectionStyle.mixed.add(key);
    }
  }
  for (const key of selectionStyle.mixed) delete selectionStyle.format[key];
  useLayoutEffect(() => {
    if (!restoreMulti.current && !wordRoot.current?.contains(document.activeElement)) return;
    restoreMulti.current = false;
    if (multiValid && active && wordRoot.current)
      restoreWordSelection(wordRoot.current, multiSelection);
  }, [session.staged, multiSelection, multiValid, active]);
  const currentTyping =
    typingIntent?.documentId === session.document?.documentId &&
    typingIntent?.blockId === selected &&
    typingIntent.text === selectedText &&
    !textRange.count &&
    typingIntent.caret === textRange.start
      ? typingIntent
      : undefined;
  if (currentTyping && selectedBlock)
    applyWordFormatChange(
      selectionStyle.format,
      currentTyping.change,
      selectedBlock.textBaseFormat ?? {}
    );
  const format: WordFormat = selectionStyle.format;
  // A paragraph with direct numbering is a list; its depth is the current level.
  const listLevel = format.listLevel ?? 0;
  const isList = format.numberingId !== undefined || format.listLevel !== undefined;
  const formatScope = multiValid
    ? `已选择 ${multiSelection.length} 段 · ${multiSelection.reduce((sum, part) => sum + part.endCharacter - part.startCharacter, 0)} 字`
    : textRange.count
      ? `已选择 ${textRange.count} 字`
      : '后续输入';
  const formatLocked =
    textLocked ||
    (multiSelection.length > 1
      ? !multiValid ||
        multiBlocks.some(({ block }) => block?.editable === false || block?.truncated)
      : !selectedBlock || selectedBlock.editable === false || selectedBlock.truncated);
  const copyFormat = (repeat = false) => {
    if (formatLocked || selectedImage || !active || !session.document) return;
    const source = multiValid ? multiBlocks[0]!.block : selectedBlock;
    if (!source) return;
    const start = multiValid ? multiSelection[0]!.startCharacter : textRange.start;
    const sourceFormat = wordSelectionStyle(
      wordDraftBlock(source, structuralDraft.staged),
      {
        start: textRange.count || multiValid ? start : Math.max(0, start - 1),
        count: 1
      },
      []
    ).format;
    const sourceEditor = [
      ...(wordRoot.current?.querySelectorAll<HTMLElement>('[data-office-block] [role="textbox"]') ??
        [])
    ].find((editor) => {
      const offset = Number(editor.dataset.officeTextStart ?? 0);
      return (
        editor.closest<HTMLElement>('[data-office-block]')?.dataset.officeBlock ===
          source.blockId &&
        start >= offset &&
        start <= offset + [...(editor.textContent ?? '')].length
      );
    });
    const computed = sourceEditor ? window.getComputedStyle(sourceEditor) : undefined;
    const colorChannels = computed?.color.match(/^rgba?\(\s*(\d+)[, ]+\s*(\d+)[, ]+\s*(\d+)/);
    const inheritedColor = colorChannels
      ? '#' +
        colorChannels
          .slice(1, 4)
          .map((channel) => Number(channel).toString(16).padStart(2, '0'))
          .join('')
      : undefined;
    const inheritedSize = computed ? Number.parseFloat(computed.fontSize) * 0.75 : NaN;
    const snapshot = {
      documentId: session.document.documentId,
      repeat,
      format: {
        bold: sourceFormat.bold ?? Number.parseInt(computed?.fontWeight ?? '400', 10) >= 600,
        italic: sourceFormat.italic ?? computed?.fontStyle === 'italic',
        underline:
          sourceFormat.underline ?? Boolean(computed?.textDecorationLine.includes('underline')),
        fontSizePt:
          sourceFormat.fontSizePt ||
          (Number.isFinite(inheritedSize) && inheritedSize >= 1
            ? Math.round(inheritedSize * 2) / 2
            : 10.5),
        fontLatin: sourceFormat.fontLatin || 'Calibri',
        fontEa: sourceFormat.fontEa || '宋体',
        textColor: sourceFormat.textColor || inheritedColor || '#263445'
      }
    };
    painterRef.current = snapshot;
    setFormatPainter(snapshot);
  };
  const openLink = () => {
    if (
      formatLocked ||
      selectedImage ||
      !active ||
      !selectedBlock ||
      !session.document ||
      multiSelection.length > 1
    )
      return;
    cancelPainter();
    const draft = wordDraftBlock(selectedBlock, structuralDraft.staged);
    setLinkDialog({
      ...wordLinkSelection(draft, textRange),
      documentId: session.document.documentId
    });
  };
  const symbolUnavailable =
    formatLocked ||
    locked ||
    Boolean(selectedImage) ||
    !selectedBlock ||
    selectedBlock.type !== 'paragraph' ||
    Boolean(selectedBlock.table) ||
    selectedBlock.editable === false ||
    Boolean(selectedBlock.truncated) ||
    multiSelection.length > 1;
  const openSymbol = () => {
    if (symbolUnavailable || !selectedBlock || !session.document) return;
    cancelPainter();
    const draft = wordDraftBlock(selectedBlock, structuralDraft.staged);
    setSymbolDialog({
      blockId: selectedBlock.blockId,
      start: textRange.start,
      count: textRange.count,
      paragraphText: draft.text ?? '',
      documentId: session.document.documentId
    });
  };
  const bookmarkUnavailable =
    formatLocked ||
    Boolean(selectedImage) ||
    !active ||
    !selectedBlock ||
    !session.document ||
    selectedBlock.type !== 'paragraph' ||
    Boolean(selectedBlock.table) ||
    multiSelection.length > 1;
  const openBookmark = () => {
    if (bookmarkUnavailable || !selectedBlock || !session.document) return;
    cancelPainter();
    const draft = wordDraftBlock(selectedBlock, structuralDraft.staged);
    setBookmarkDialog({
      blockId: selectedBlock.blockId,
      start: textRange.start,
      count: textRange.count,
      paragraphText: draft.text ?? '',
      documentId: session.document.documentId
    });
  };
  const [commentRequest, setCommentRequest] = useState<object>();
  // A comment anchors to selected text, so a bare caret is not a target.
  const commentUnavailable =
    formatLocked ||
    Boolean(selectedImage) ||
    !active ||
    !selectedBlock ||
    !textRange.count ||
    multiSelection.length > 1 ||
    selectedBlock.editable === false ||
    Boolean(selectedBlock.truncated);
  const insertComment = () => {
    if (commentUnavailable) return;
    cancelPainter();
    setCommentRequest({});
  };
  const splitAtSelection = (
    block: DocxBlock,
    range: WordTextRange,
    currentText: string,
    pageBreakBefore = false
  ) => {
    if (
      !active ||
      locked ||
      !session.document ||
      block.type !== 'paragraph' ||
      block.table ||
      block.editable === false ||
      block.truncated ||
      block.images?.length
    )
      return false;
    const tail = [...currentText].slice(range.start + range.count).join('');
    const stagedStyle = Object.values(structuralDraft.staged)
      .flat()
      .filter(
        (command) =>
          command.type === 'setParagraphStyle' &&
          command.blockId === block.blockId &&
          typeof command.style === 'string'
      )
      .at(-1)?.style;
    const currentStyle = typeof stagedStyle === 'string' ? stagedStyle : block.style || 'Normal';
    const nextStyle =
      !pageBreakBefore && !tail && /^(title|heading\s*[1-9])$/i.test(currentStyle)
        ? 'Normal'
        : undefined;
    const draftBlock = wordDraftBlock(block, structuralDraft.staged);
    let offset = 0;
    const insertionRun =
      draftBlock.runs?.find((run) => {
        offset += [...run.text].length;
        return offset > Math.max(0, range.start - (range.count ? 0 : 1));
      }) ?? draftBlock.runs?.at(-1);
    const intent = typingRef.current;
    pendingParagraphFocus.current = {
      documentId: session.document.documentId,
      blockId: block.blockId,
      nextBlockId: blocks[blocks.findIndex((item) => item.blockId === block.blockId) + 1]?.blockId,
      typingChange: tail
        ? undefined
        : {
            ...insertionRun?.format,
            ...(intent?.blockId === block.blockId && intent.text === currentText
              ? intent.change
              : {})
          }
    };
    cancelPainter();
    updateTypingIntent();
    setSplittingParagraph(true);
    void session
      .run('transact', {
        commands: [
          {
            type: 'splitParagraph',
            blockId: block.blockId,
            start: range.start,
            count: range.count,
            expectedText: currentText,
            ...(pageBreakBefore ? { pageBreakBefore: true } : {}),
            ...(nextStyle ? { nextStyle } : {})
          }
        ]
      })
      .then((saved) => {
        if (!saved) pendingParagraphFocus.current = undefined;
        setSplittingParagraph(false);
      });
    return true;
  };
  const pageBreakUnavailable =
    !selectedBlock ||
    formatLocked ||
    locked ||
    Boolean(selectedImage) ||
    multiSelection.length > 1 ||
    selectedBlock.type !== 'paragraph' ||
    Boolean(selectedBlock.table || selectedBlock.images?.length);
  const insertPageBreak = () => {
    if (pageBreakUnavailable || !selectedBlock) return;
    splitAtSelection(selectedBlock, textRange, selectedText, true);
  };
  // A section break ends the section after the caret's paragraph; the next
  // paragraph starts the new one. A section break is a paragraph-level property,
  // so it cannot fall mid-paragraph — unlike a page break it needs no caret
  // offset, only the paragraph's current text as a precondition.
  const sectionBreakUnavailable = pageBreakUnavailable;
  const insertSectionBreak = (breakType: 'nextPage' | 'continuous' | 'evenPage' | 'oddPage') => {
    if (sectionBreakUnavailable || !selectedBlock || !session.document) return;
    cancelPainter();
    setSplittingParagraph(true);
    void session
      .run('transact', {
        commands: [
          {
            type: 'insertSectionBreak',
            blockId: selectedBlock.blockId,
            expectedText: selectedText,
            breakType
          }
        ]
      })
      .then((saved) => {
        if (!saved) pendingParagraphFocus.current = undefined;
        setSplittingParagraph(false);
      });
  };
  // A divider is an empty paragraph with a bottom border, inserted after the
  // current paragraph so it reads as a horizontal line under that text.
  const insertDivider = () => {
    if (pageBreakUnavailable || !selectedBlock) return;
    pendingParagraphFocus.current = {
      documentId: session.document!.documentId,
      blockId: selectedBlock.blockId,
      skipDivider: true
    };
    setSplittingParagraph(true);
    void session
      .run('transact', {
        commands: [
          {
            type: 'insertParagraph',
            text: '',
            afterBlockId: selectedBlock.blockId,
            border: 'horizontal'
          }
        ]
      })
      .then((saved) => {
        if (!saved) pendingParagraphFocus.current = undefined;
        setSplittingParagraph(false);
      });
  };
  // A shape is inserted as its own object paragraph after the current one; it
  // carries no text, so the surrounding paragraphs keep their offsets.
  const insertShape = (preset: string) => {
    if (pageBreakUnavailable || !selectedBlock || !session.document) return;
    cancelPainter();
    setSplittingParagraph(true);
    void session
      .run('transact', {
        commands: [
          {
            type: 'insertShape',
            afterBlockId: selectedBlock.blockId,
            preset,
            widthPt: 144,
            heightPt: 108
          }
        ]
      })
      .then((saved) => {
        if (!saved) pendingParagraphFocus.current = undefined;
        setSplittingParagraph(false);
      });
  };
  // A column break starts the next text column; it only shows in a multi-column
  // section. The engine inserts it as its own paragraph, so text stays editable.
  const insertColumnBreak = () => {
    if (pageBreakUnavailable || !selectedBlock || !session.document) return;
    cancelPainter();
    setSplittingParagraph(true);
    void session
      .run('transact', {
        commands: [{ type: 'insertColumnBreak', afterBlockId: selectedBlock.blockId }]
      })
      .then((saved) => {
        if (!saved) pendingParagraphFocus.current = undefined;
        setSplittingParagraph(false);
      });
  };
  // A table of contents bookmarks every heading and appends one hyperlinked
  // entry per heading. It is a whole-document command, so it needs no selection;
  // it is disabled only while locked or without headings.
  // Match the engine's TOC scope: body-level, editable heading paragraphs only.
  // Table-cell headings and protected paragraphs are not TOC entries.
  const hasHeadings = blocks.some(
    (block) =>
      block.type === 'paragraph' &&
      !block.table &&
      block.editable !== false &&
      !block.truncated &&
      (block.outlineLevel !== undefined
        ? block.outlineLevel < 9
        : /^Heading[1-6]$/i.test(block.style ?? ''))
  );
  // An existing TOC is a run of paragraphs that carry a TOC<n> style (what this
  // engine now writes) or, for older revisions, at least two consecutive
  // paragraphs that are only internal hyperlinks.
  const tocEntries = blocks.filter(
    (block) =>
      block.type === 'paragraph' &&
      !block.table &&
      !/^Heading[1-6]$/i.test(block.style ?? '') &&
      Boolean(block.runs?.length) &&
      block.runs!.every((part) => part.link?.startsWith('#'))
  );
  const styledTocEntries = tocEntries.filter((block) => /^TOC[1-9]$/i.test(block.style ?? ''));
  const hasTableOfContents = (() => {
    if (styledTocEntries.length) return true;
    let run = 0;
    for (const block of blocks) {
      const entry =
        block.type === 'paragraph' &&
        !block.table &&
        block.outlineLevel === undefined &&
        !/^Heading[1-6]$/i.test(block.style ?? '') &&
        Boolean(block.runs?.length) &&
        block.runs!.every((part) => part.link?.startsWith('#'));
      run = entry ? run + 1 : 0;
      if (run >= 2) return true;
    }
    return false;
  })();
  // Deepest level currently listed, inferred from the TOC<n> styles so the
  // settings dialog opens on the existing depth.
  const currentTocLevel = styledTocEntries.reduce((deepest, block) => {
    const level = Number(/^TOC([1-9])$/i.exec(block.style ?? '')?.[1] ?? 0);
    return Math.max(deepest, level);
  }, 0);
  const updateTocUnavailable =
    formatLocked || locked || !active || !session.document || !hasTableOfContents;
  const updateToc = () => {
    if (updateTocUnavailable) return;
    cancelPainter();
    void session.run('transact', { commands: [{ type: 'updateTableOfContents' }] });
  };
  const updateTocTool = (
    <TextButton
      type="text"
      disabled={updateTocUnavailable}
      title={
        updateTocUnavailable
          ? interfaceCopy('文档中没有可更新的目录')
          : interfaceCopy('按当前标题重建目录条目，并保持目录位置')
      }
      onMouseDown={(event) => event.preventDefault()}
      onClick={updateToc}
    >
      <ListTree size={15} aria-hidden />
      {interfaceCopy('更新目录')}
    </TextButton>
  );
  // A caption lands after the current paragraph, so it needs an editable,
  // non-table body paragraph to anchor on.
  const captionUnavailable =
    formatLocked ||
    locked ||
    !active ||
    !session.document ||
    !selectedBlock ||
    selectedBlock.type !== 'paragraph' ||
    Boolean(selectedBlock.table) ||
    selectedBlock.editable === false;
  const openCaption = () => {
    if (captionUnavailable || !selectedBlock) return;
    setCaptionDialog({ afterBlockId: selectedBlock.blockId });
  };
  const openTextBox = () => {
    if (pageBreakUnavailable || !selectedBlock) return;
    setTextBoxDialog({ afterBlockId: selectedBlock.blockId });
  };
  const existingRuby =
    selectedBlock?.ruby?.find((guide) => guide.start === textRange.start) ??
    selectedBlock?.ruby?.[0];
  const rubyUnavailable =
    locked ||
    textLocked ||
    !active ||
    !session.document ||
    !selectedBlock ||
    selectedBlock.type !== 'paragraph' ||
    Boolean(selectedBlock.table) ||
    Boolean(selectedBlock.truncated) ||
    multiSelection.length > 1 ||
    (!existingRuby && (formatLocked || textRange.count === 0));
  const openRuby = () => {
    if (rubyUnavailable || !selectedBlock) return;
    setRubyDialog({
      blockId: selectedBlock.blockId,
      start: existingRuby?.start ?? textRange.start,
      count: existingRuby ? [...existingRuby.text].length : textRange.count,
      paragraphText: selectedText,
      text:
        existingRuby?.text ??
        [...selectedText].slice(textRange.start, textRange.start + textRange.count).join(''),
      existing: Boolean(existingRuby)
    });
  };
  const tocUnavailable =
    formatLocked || locked || !active || !session.document || !hasHeadings || hasTableOfContents;
  const insertToc = () => {
    if (tocUnavailable) return;
    cancelPainter();
    // Place the entries after a leading title/cover paragraph when the document
    // opens with one; otherwise insert at the very start so the TOC is not
    // wedged between the first heading and its body text.
    const first = blocks.find((block) => block.type === 'paragraph' && !block.table);
    const leadingCover =
      first && /^(title|subtitle)$/i.test(first.style ?? '') && first.editable !== false;
    setSplittingParagraph(true);
    void session
      .run('transact', {
        commands: [
          {
            type: 'insertTableOfContents',
            ...(leadingCover ? { afterBlockId: first.blockId } : { position: 'start' })
          }
        ]
      })
      .then((saved) => {
        if (!saved) pendingParagraphFocus.current = undefined;
        setSplittingParagraph(false);
      });
  };
  // A note reference lives inside one editable body paragraph. Use the caret's
  // block/offset when it points at an editable paragraph, else the first one.
  const noteUnavailable = formatLocked || locked || !active || !session.document;
  const openNote = (kind: 'footnote' | 'endnote') => {
    if (noteUnavailable) return;
    const cursorBlockId = reading.blockId;
    const cursorBlock = blocks.find(
      (block) =>
        block.blockId === cursorBlockId && block.type === 'paragraph' && block.editable !== false
    );
    const target =
      cursorBlock ??
      blocks.find(
        (block) => block.type === 'paragraph' && !block.table && block.editable !== false
      );
    if (!target) return;
    cancelPainter();
    const caret = reading.range;
    const at =
      cursorBlock && caret && caret.start === caret.start + caret.count ? caret.start : undefined;
    setNoteDialog({ kind, blockId: target.blockId, at });
  };
  const footnoteTool = (
    <TextButton
      type="text"
      disabled={noteUnavailable}
      title={interfaceCopy('在当前段落插入脚注')}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => openNote('footnote')}
    >
      <FileText size={15} aria-hidden />
      {interfaceCopy('插入脚注')}
    </TextButton>
  );
  const endnoteTool = (
    <TextButton
      type="text"
      disabled={noteUnavailable}
      title={interfaceCopy('在当前段落插入尾注')}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => openNote('endnote')}
    >
      <FileText size={15} aria-hidden />
      {interfaceCopy('插入尾注')}
    </TextButton>
  );
  const locateNoteTool =
    noteIndex.anchors.footnote.length || noteIndex.anchors.endnote.length ? (
      <TextButton
        type="text"
        title={interfaceCopy('跳到第一条脚注或尾注引用')}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() =>
          navigateNote(noteIndex.anchors.footnote.length ? 'footnote' : 'endnote', 'first')
        }
      >
        <FileText size={15} aria-hidden />
        {interfaceCopy('定位到脚注尾注')}
      </TextButton>
    ) : undefined;
  // A page number is a whole-section command, so it needs no selection; it is
  // disabled only while locked or without a document.
  const pageNumberUnavailable = formatLocked || locked || !active || !session.document;
  const pageNumberStories = session.document?.result?.inspect?.pageStories?.at(-1);
  const hasPageNumber = (target: 'header' | 'footer') =>
    pageNumberStories?.[target]?.some((paragraph) =>
      paragraph.runs.some((run) => 'field' in run)
    ) ?? false;
  const togglePageNumber = (target: 'header' | 'footer') => {
    if (pageNumberUnavailable) return;
    cancelPainter();
    setSplittingParagraph(true);
    void session
      .run('transact', {
        commands: [
          { type: hasPageNumber(target) ? 'removePageNumber' : 'insertPageNumber', target }
        ]
      })
      .then((saved) => {
        if (!saved) pendingParagraphFocus.current = undefined;
        setSplittingParagraph(false);
      });
  };
  const paintSelection = (target: EventTarget | null) => {
    const snapshot = painterRef.current;
    const root = wordRoot.current;
    if (
      !snapshot ||
      !root ||
      !active ||
      snapshot.documentId !== session.document?.documentId ||
      !(target instanceof Element) ||
      !target.closest('[data-office-block] [role="textbox"]') ||
      locked ||
      compositionSelection.current
    )
      return;
    const parts = readWordSelection(root, blocks);
    if (!parts.length) return;
    const valid = parts.every((part) => {
      const block = blocks.find((item) => item.blockId === part.blockId);
      const text = wordDraftText(block, session.values);
      return (
        block &&
        block.editable !== false &&
        !block.truncated &&
        part.endCharacter > part.startCharacter &&
        part.endCharacter <= [...text].length &&
        [...text].slice(part.startCharacter, part.endCharacter).join('') === part.text
      );
    });
    if (!valid) {
      setSelectionEditError('选区包含不可编辑或未完整读取的文字，请重新选择格式刷目标。');
      return;
    }
    updateTypingIntent();
    let painterKey: string;
    do {
      painterKey = `run:painter:${++painterSequence.current}`;
    } while (painterKey in session.staged);
    session.stage(
      painterKey,
      parts.map((part) => ({
        type: 'setRunStyle',
        blockId: part.blockId,
        start: part.startCharacter,
        count: part.endCharacter - part.startCharacter,
        ...snapshot.format
      }))
    );
    if (!snapshot.repeat) cancelPainter();
    requestAnimationFrame(() => {
      if (root.isConnected && root.contains(document.activeElement))
        restoreWordSelection(root, parts);
    });
  };
  const replaceSelectedParagraphs = (cut?: React.ClipboardEvent, replacement?: string) => {
    const parts = wordRoot.current ? readWordSelection(wordRoot.current, blocks, true) : [];
    if (parts.length < 2) return false;
    if (replacingSelectionRef.current || locked || !active) return true;
    const firstIndex = blocks.findIndex((block) => block.blockId === parts[0]!.blockId);
    const selectedBlocks = blocks.slice(firstIndex, firstIndex + parts.length);
    if (
      selectedBlocks.length !== parts.length ||
      selectedBlocks.some(
        (block, index) =>
          block.blockId !== parts[index]!.blockId ||
          block.type !== 'paragraph' ||
          block.table ||
          block.editable === false ||
          block.truncated ||
          block.hasHyperlinks ||
          block.images?.length
      )
    ) {
      setSelectionEditError('此选区包含表格、图片或不可编辑内容，请分别选择文字后操作。');
      return true;
    }
    const lines = (replacement ?? '').split('\n');
    if (replacement !== undefined && ([...replacement].length > 65536 || lines.length > 1000)) {
      setSelectionEditError('粘贴内容过长，请分段粘贴。原文已保留。');
      return true;
    }
    if (cut) {
      try {
        cut.clipboardData.setData('text/plain', parts.map((part) => part.text).join('\n'));
      } catch {
        setSelectionEditError('无法写入剪贴板，原文已保留。');
        return true;
      }
    }
    const documentId = session.document!.documentId;
    pendingMergeFocus.current = {
      documentId,
      version: session.document!.version,
      blockId: parts[0]!.blockId,
      caret:
        lines.length > 1
          ? [...lines.at(-1)!].length
          : parts[0]!.startCharacter + [...(replacement ?? '')].length,
      followingParagraphs: lines.length - 1,
      origin: document.activeElement
    };
    updateTypingIntent();
    setSelectionEditError('');
    replacingSelectionRef.current = true;
    setReplacingSelection(true);
    void session
      .run('transact', {
        commands: [
          {
            type: replacement === undefined ? 'deleteParagraphRange' : 'replaceParagraphRange',
            ...(replacement === undefined ? {} : { text: replacement }),
            ranges: parts.map((part, index) => ({
              blockId: part.blockId,
              start: part.startCharacter,
              end: part.endCharacter,
              expectedText: wordDraftText(selectedBlocks[index]!, session.values)
            }))
          }
        ]
      })
      .then((saved) => {
        if (!saved) {
          pendingMergeFocus.current = undefined;
          setSelectionEditError('未能确认文档修改结果，请处理文档提示后继续。');
        } else setMultiSelection([]);
      })
      .finally(() => {
        replacingSelectionRef.current = false;
        setReplacingSelection(false);
      });
    return true;
  };
  // deleteParagraph is the only whole-paragraph delete: the Backspace gesture
  // needs a neighbouring paragraph and merges instead, so an empty paragraph —
  // or one the writer wants gone outright — has no other route. The engine keeps
  // the last paragraph of a table cell, so that refusal surfaces as a notice.
  const deleteSelectedParagraph = async () => {
    const block = selectedBlock;
    if (
      !block ||
      !active ||
      locked ||
      block.type !== 'paragraph' ||
      block.table ||
      block.editable === false ||
      block.truncated ||
      multiSelection.length > 1
    )
      return;
    const document = session.document;
    if (!document) return;
    setSelectionEditError('');
    const saved = await session.run('transact', {
      baseVersion: document.version,
      baseDigest: document.digest,
      commands: [{ type: 'deleteParagraph', blockId: block.blockId }]
    });
    if (!saved) setSelectionEditError('未能删除段落，请核对文档状态后重试。');
  };
  const stageSelectedInput = (parts: WordSelectionPart[], text: string, expected?: string[]) => {
    if (parts.length < 2) return false;
    if (textLocked || replacingSelectionRef.current || !active) {
      setSelectionEditError('文档正在更新，请稍后输入。原选区已保留。');
      return true;
    }
    const position = blocks.findIndex((block) => block.blockId === parts[0]!.blockId);
    const selected = blocks.slice(position, position + parts.length);
    if (
      position < 0 ||
      selected.length !== parts.length ||
      selected.some(
        (block, index) =>
          block.blockId !== parts[index]!.blockId ||
          block.type !== 'paragraph' ||
          block.table ||
          block.editable === false ||
          block.truncated ||
          block.hasHyperlinks ||
          block.images?.length ||
          (expected && expected[index] !== wordDraftText(block, session.values))
      )
    ) {
      setSelectionEditError('此选区已变化或包含不可编辑内容，请重新选择文字后输入。');
      return true;
    }
    const first = parts[0]!,
      last = parts.at(-1)!;
    const merged =
      [...wordDraftText(selected[0]!, session.values)].slice(0, first.startCharacter).join('') +
      text +
      [...wordDraftText(selected.at(-1)!, session.values)].slice(last.endCharacter).join('');
    if ([...merged].length > 65536 || text.includes('\n')) {
      setSelectionEditError('输入内容过长或包含段落分隔，请使用粘贴。原文已保留。');
      return true;
    }
    pendingInputFocus.current = {
      blockId: first.blockId,
      caret: first.startCharacter + [...text].length
    };
    updateTypingIntent();
    setMultiSelection([]);
    setSelectionEditError('');
    let key: string;
    do {
      key = `word-selection-input:${++inputSequence.current}`;
    } while (key in session.staged);
    session.stage(
      key,
      [
        {
          type: 'replaceParagraphRange',
          text,
          ranges: parts.map((part, index) => ({
            blockId: part.blockId,
            start: part.startCharacter,
            end: part.endCharacter,
            expectedText: wordDraftText(selected[index]!, session.values)
          }))
        }
      ],
      { [`block:${first.blockId}`]: merged }
    );
    setReading((current) => ({
      ...current,
      blockId: first.blockId,
      range: { start: first.startCharacter + [...text].length, count: 0, text: merged }
    }));
    return true;
  };
  inputBridge.current = (event) => {
    const editor =
      event.target instanceof HTMLElement
        ? event.target.closest<HTMLElement>('[data-office-block] [role="textbox"]')
        : null;
    if (!editor) return;
    if (event.type === 'compositionstart') {
      const parts = wordRoot.current ? readWordSelection(wordRoot.current, blocks, true) : [];
      if (parts.length < 2) return;
      const part = parts.find(
        (part) =>
          part.blockId === editor.closest<HTMLElement>('[data-office-block]')?.dataset.officeBlock
      );
      if (!part) return;
      compositionSelection.current = {
        parts,
        texts: parts.map((part) =>
          wordDraftText(
            blocks.find((block) => block.blockId === part.blockId),
            session.values
          )
        ),
        documentId: session.document!.documentId,
        version: session.document!.version,
        editor,
        children: [...editor.childNodes].map((node) => node.cloneNode(true))
      };
      // The IME owns only its native host until commit. Keep the full selection
      // snapshot separately so it cannot delete adjacent editors from the DOM.
      restoreWordRange(editor, {
        start: part.startCharacter,
        count: part.endCharacter - part.startCharacter
      });
      setMultiSelection([]);
      return;
    }
    if (event.type === 'compositionend' && compositionSelection.current) {
      const snapshot = compositionSelection.current;
      compositionSelection.current = undefined;
      finishingComposition.current = editor;
      window.setTimeout(() => {
        if (finishingComposition.current === editor) finishingComposition.current = undefined;
      }, 0);
      snapshot.editor.replaceChildren(...snapshot.children);
      const text = (event as CompositionEvent).data;
      if (
        snapshot.documentId !== session.document?.documentId ||
        snapshot.version !== session.document?.version
      ) {
        setSelectionEditError(
          `输入期间文档版本发生变化，原文未替换。尚未写入：${text || '（已取消输入）'}`
        );
        return;
      }
      if (text) stageSelectedInput(snapshot.parts, text, snapshot.texts);
      else {
        setMultiSelection(
          snapshot.parts.map((part, index) => ({ ...part, blockText: snapshot.texts[index]! }))
        );
        restoreMulti.current = true;
      }
      return;
    }
    if (
      event.type === 'input' &&
      (compositionSelection.current || finishingComposition.current === editor)
    ) {
      event.stopPropagation();
      return;
    }
    if (event.type !== 'beforeinput' || compositionSelection.current) return;
    const input = event as InputEvent;
    if (finishingComposition.current === editor) {
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (
      !input.isComposing &&
      input.inputType === 'insertText' &&
      input.data &&
      event.cancelable &&
      wordRoot.current &&
      stageSelectedInput(readWordSelection(wordRoot.current, blocks, true), input.data)
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  useLayoutEffect(() => {
    const pending = pendingInputFocus.current;
    if (!pending || !active) return;
    pendingInputFocus.current = undefined;
    const editor = [
      ...(wordRoot.current?.querySelectorAll<HTMLElement>('[data-office-block] [role="textbox"]') ??
        [])
    ].find(
      (element) =>
        element.closest<HTMLElement>('[data-office-block]')?.dataset.officeBlock === pending.blockId
    );
    if (editor) {
      editor.focus({ preventScroll: true });
      restoreWordRange(editor, { start: pending.caret, count: 0 });
    }
  }, [session.staged, active]);
  useEffect(() => {
    const pending = pendingMergeFocus.current;
    if (!pending || replacingSelection) return;
    if (session.document?.documentId !== pending.documentId) {
      pendingMergeFocus.current = undefined;
      return;
    }
    if (session.document.version === pending.version) return;
    pendingMergeFocus.current = undefined;
    const position = blocks.findIndex((block) => block.blockId === pending.blockId);
    const targetBlock = blocks[position + pending.followingParagraphs];
    if (position < 0 || !targetBlock || targetBlock.type !== 'paragraph') return;
    setSelection({ blockId: targetBlock.blockId });
    if (
      !active ||
      (document.activeElement !== pending.origin && document.activeElement !== document.body)
    )
      return;
    const editor = [
      ...(wordRoot.current?.querySelectorAll<HTMLElement>('[data-office-block] [role="textbox"]') ??
        [])
    ].find(
      (element) =>
        element.closest<HTMLElement>('[data-office-block]')?.dataset.officeBlock ===
        targetBlock.blockId
    );
    if (editor) {
      editor.focus({ preventScroll: true });
      restoreWordRange(editor, { start: pending.caret, count: 0 });
    }
  }, [session.document?.version, session.document?.documentId, replacingSelection, active]);
  const stageMultiFormat = (
    type: 'setRunStyle' | 'setParagraphStyle',
    change: Record<string, unknown>
  ) => {
    if (!multiValid || formatLocked) return;
    let key: string;
    do {
      key = `${type === 'setRunStyle' ? 'run' : 'format'}:selection:${++multiFormatSequence.current}`;
    } while (key in session.staged);
    updateTypingIntent();
    restoreMulti.current = true;
    session.stage(
      key,
      multiSelection.map((part) => ({
        ...change,
        type,
        blockId: part.blockId,
        ...(type === 'setRunStyle'
          ? { start: part.startCharacter, count: part.endCharacter - part.startCharacter }
          : {})
      }))
    );
  };
  const setFormat = (change: Record<string, unknown>) => {
    if (formatLocked) return;
    if (
      Object.keys(change).every((key) =>
        [
          'bold',
          'italic',
          'underline',
          'textColor',
          'fontSizePt',
          'shading',
          'noProof',
          'rtl',
          'webHidden',
          'caps',
          'smallCaps',
          'specVanish',
          'complexScript'
        ].includes(key)
      )
    ) {
      setRun(change);
      return;
    }
    if (multiSelection.length > 1) {
      stageMultiFormat('setParagraphStyle', change);
      return;
    }
    if (!selectedBlock) return;
    session.stage(`format:${selectedBlock.blockId}:${Object.keys(change).join(',')}`, [
      {
        ...change,
        type: 'setParagraphStyle',
        blockId: selectedBlock.blockId
      }
    ]);
  };
  // Cell fill and vertical anchor target the table cell that contains the
  // selected paragraph; they ride on a dedicated command, not paragraph style.
  const setCellStyle = (change: {
    background?: string;
    verticalAlign?: 'top' | 'center' | 'bottom';
    hideMark?: boolean;
    fitText?: boolean;
    widthPt?: number;
    noWrap?: boolean;
    cellMarginPt?: number;
    textDirection?: 'lrTb' | 'tbRl' | 'btLr';
    border?: 'box' | 'none';
    horizontalAlign?: 'left' | 'center' | 'right';
  }) => {
    if (formatLocked || selectedBlock?.type !== 'cell') return;
    session.stage(`cell-style:${selectedBlock.blockId}:${Object.keys(change).join(',')}`, [
      { type: 'setTableCellStyle', blockId: selectedBlock.blockId, ...change }
    ]);
  };
  const setTableShading = (background: string) => {
    if (formatLocked || selectedBlock?.type !== 'cell') return;
    session.stage(`table-shading:${selectedBlock.blockId}`, [
      { type: 'setTableShading', blockId: selectedBlock.blockId, background }
    ]);
  };
  const setTableAutofit = (autofit: boolean) => {
    if (formatLocked || selectedBlock?.type !== 'cell') return;
    session.stage(`table-autofit:${selectedBlock.blockId}`, [
      { type: 'setTableAutofit', blockId: selectedBlock.blockId, autofit }
    ]);
  };
  const distributeColumns = () => {
    if (formatLocked || selectedBlock?.type !== 'cell') return;
    session.stage(`distribute-columns:${selectedBlock.blockId}`, [
      { type: 'distributeTableColumns', blockId: selectedBlock.blockId }
    ]);
  };
  const setTableLayout = (change: { align?: 'left' | 'center' | 'right'; indentPt?: number }) => {
    if (formatLocked || selectedBlock?.type !== 'cell') return;
    session.stage(`table-layout:${selectedBlock.blockId}:${Object.keys(change).join(',')}`, [
      { type: 'setTableLayout', blockId: selectedBlock.blockId, ...change }
    ]);
  };
  const setRowStyle = (change: {
    repeatHeader?: boolean;
    cantSplit?: boolean;
    rowHeightPt?: number;
    heightRule?: 'auto' | 'atLeast' | 'exact';
  }) => {
    if (formatLocked || selectedBlock?.type !== 'cell') return;
    session.stage(`row-style:${selectedBlock.blockId}:${Object.keys(change).join(',')}`, [
      { type: 'setTableRowStyle', blockId: selectedBlock.blockId, ...change }
    ]);
  };
  const setTableStyle = (styleId: string) => {
    if (formatLocked || selectedBlock?.type !== 'cell') return;
    session.stage(`table-style:${selectedBlock.blockId}:${styleId}`, [
      { type: 'setTableStyle', blockId: selectedBlock.blockId, styleId }
    ]);
  };
  const setTableBorders = (border: 'box' | 'outer' | 'none') => {
    if (formatLocked || selectedBlock?.type !== 'cell') return;
    session.stage(`table-borders:${selectedBlock.blockId}:${border}`, [
      { type: 'setTableBorders', blockId: selectedBlock.blockId, border }
    ]);
  };
  const setTableWidth = (change: {
    widthPt?: number;
    percent?: number;
    mode?: 'auto' | 'full';
  }) => {
    if (formatLocked || selectedBlock?.type !== 'cell') return;
    session.stage(`table-width:${selectedBlock.blockId}:${Object.keys(change).join(',')}`, [
      { type: 'setTableWidth', blockId: selectedBlock.blockId, ...change }
    ]);
  };
  // Table-level default cell margin; a 0 clears an edge, and the picker applies
  // the same inset to all four sides.
  const setTableDefaultCellMargin = (marginPt: number) => {
    if (formatLocked || selectedBlock?.type !== 'cell') return;
    session.stage(`table-cell-margin:${selectedBlock.blockId}:${marginPt}`, [
      {
        type: 'setTableDefaultCellMargin',
        blockId: selectedBlock.blockId,
        topPt: marginPt,
        leftPt: marginPt,
        bottomPt: marginPt,
        rightPt: marginPt
      }
    ]);
  };
  // Table row/column structure edits run as an immediate transaction off the
  // selected cell; they are not style drafts, so they cannot be staged.
  const runTableStructure = (
    command:
      | { type: 'insertTableRow'; atRow?: number }
      | { type: 'insertTableColumn'; atColumn?: number }
      | { type: 'deleteTableRow'; row: number }
      | { type: 'deleteTableColumn'; column: number }
  ) => {
    if (formatLocked || selectedBlock?.type !== 'cell' || !session.document) return;
    setPendingTableDelete(undefined);
    void session.run('transact', {
      commands: [{ ...command, blockId: selectedBlock.blockId }]
    });
  };
  /** First click of a destructive row/column delete: count the non-empty cells
   * that would be lost and ask once. Empty targets delete immediately. */
  const requestTableDelete = (kind: 'row' | 'column', index: number) => {
    if (formatLocked || selectedBlock?.type !== 'cell' || !selectedBlock.table) return;
    const tableId = selectedBlock.table;
    const nonEmpty = blocks.filter(
      (block) =>
        block.type === 'cell' &&
        block.table === tableId &&
        (kind === 'row' ? block.row === index : block.column === index) &&
        (session.values[`block:${block.blockId}`] ?? block.text ?? '').trim().length > 0
    ).length;
    if (!nonEmpty) {
      runTableStructure(
        kind === 'row'
          ? { type: 'deleteTableRow', row: index }
          : { type: 'deleteTableColumn', column: index }
      );
      return;
    }
    setPendingTableDelete({ tableId, kind, index, nonEmpty });
  };

  // Column width edits the grid (tblGrid), not the cell's tcW; keyed by the
  // selected cell's column so two cells in one column share the draft.
  const setColumnWidth = (widthPt: number) => {
    if (formatLocked || selectedBlock?.type !== 'cell' || selectedBlock.column === undefined)
      return;
    session.stage(`column-width:${selectedBlock.blockId}:${selectedBlock.column}`, [
      {
        type: 'setTableColumnWidth',
        blockId: selectedBlock.blockId,
        column: selectedBlock.column,
        widthPt
      }
    ]);
  };

  // Deleting a table removes every cell with its text, so it runs as a direct
  // transaction behind a one-time confirmation rather than a stageable draft.
  const deleteTable = () => {
    if (formatLocked || selectedBlock?.type !== 'cell') return;
    setPendingWholeTableDelete(false);
    void session.run('transact', {
      commands: [{ type: 'deleteTable', blockId: selectedBlock.blockId }]
    });
  };

  // Split the table before the selected row: that row and everything below it
  // move into a second table that keeps the same grid and table properties.
  // The first row has nothing above it, so it is not a valid split point.
  const splitTable = () => {
    if (formatLocked || selectedBlock?.type !== 'cell' || !selectedBlock.row) return;
    session.stage(`split-table:${selectedBlock.blockId}`, [
      { type: 'splitTable', blockId: selectedBlock.blockId }
    ]);
  };
  // Convert the whole table to plain paragraphs; the engine refuses merged cells,
  // nested tables and cells with more than one paragraph rather than drop them.
  const convertTableToText = () => {
    if (formatLocked || selectedBlock?.type !== 'cell') return;
    session.stage(`table-to-text:${selectedBlock.blockId}`, [
      { type: 'convertTableToText', blockId: selectedBlock.blockId, separator: 'tab' }
    ]);
  };
  // A list applies to whole paragraphs; stage one command per selected block.
  const setList = (format: WordListFormat | 'none') => {
    if (formatLocked) return;
    const targets =
      multiSelection.length > 1
        ? multiBlocks.map(({ block }) => block)
        : selectedBlock
          ? [selectedBlock]
          : [];
    const restart = format !== 'none' && !autoNumber;
    for (const [index, block] of targets.entries())
      if (block)
        session.stage(`list:${block.blockId}`, [
          {
            type: 'setParagraphList',
            blockId: block.blockId,
            format,
            ...(restart && index === 0 ? { restart } : {})
          }
        ]);
  };
  // Raising or lowering a list paragraph's depth re-emits its direct numbering
  // at the new level; the marker format comes from the numbering definition the
  // paragraph already points at, so the same bullet/number style carries over.
  const listFormats = new Set<string>([
    'bullet',
    'decimal',
    'decimalZero',
    'lowerLetter',
    'upperLetter',
    'lowerRoman',
    'upperRoman',
    'chineseCounting',
    'chineseCountingThousand'
  ]);
  const stepListLevel = (delta: 1 | -1) => {
    if (formatLocked) return;
    const targets =
      multiSelection.length > 1
        ? multiBlocks.map(({ block }) => block)
        : selectedBlock
          ? [selectedBlock]
          : [];
    const numbering = session.document?.result?.inspect?.numbering ?? [];
    for (const block of targets) {
      if (!block || block.editable === false || block.truncated) continue;
      const current = block.format?.listLevel ?? 0;
      const next = Math.min(8, Math.max(0, current + delta));
      if (next === current) continue;
      const definition = numbering.find((entry) => entry.numId === block.format?.numberingId);
      const level =
        definition?.levels.find((entry) => entry.level === next) ??
        definition?.levels.find((entry) => entry.level === current) ??
        definition?.levels[0];
      const format = level?.format;
      // Only step a list we can re-emit with a known marker format; an unknown
      // definition is left as it is rather than rewritten as a bullet.
      if (!format || !listFormats.has(format)) continue;
      session.stage(`list-level:${block.blockId}`, [
        {
          type: 'setParagraphList',
          blockId: block.blockId,
          format: format as WordListFormat,
          level: next
        }
      ]);
    }
  };
  // 待办事项 toggles an inline checkbox control on whole paragraphs. A new box
  // starts unchecked; toggling an existing one only flips its checked state.
  const toggleTodo = () => {
    if (formatLocked) return;
    const targets =
      multiSelection.length > 1
        ? multiBlocks.map(({ block }) => block)
        : selectedBlock
          ? [selectedBlock]
          : [];
    for (const block of targets)
      if (block && block.editable !== false && !block.truncated)
        session.stage(`todo:${block.blockId}`, [
          {
            type: 'setTodo',
            blockId: block.blockId,
            present: wordDraftBlock(block, structuralDraft.staged).checkbox === undefined,
            checked: false
          }
        ]);
  };
  const toggleTodoCheck = (block: DocxBlock) => {
    if (formatLocked || block.editable === false || block.truncated) return;
    const checkbox = wordDraftBlock(block, structuralDraft.staged).checkbox;
    if (!checkbox) return;
    session.stage(`todo:${block.blockId}`, [
      { type: 'setTodo', blockId: block.blockId, present: true, checked: !checkbox.checked }
    ]);
  };
  const setRun = (change: Record<string, unknown>, range = textRange, block = selectedBlock) => {
    if (multiSelection.length > 1) {
      stageMultiFormat('setRunStyle', change);
      return;
    }
    if (!block || textLocked || block.editable === false || block.truncated) return;
    if (!range.count && session.document) {
      const text = wordDraftText(block, session.values);
      const previous = typingRef.current;
      const sameCaret =
        previous?.documentId === session.document.documentId &&
        previous.blockId === block.blockId &&
        previous.text === text &&
        previous.caret === range.start;
      updateTypingIntent({
        documentId: session.document.documentId,
        blockId: block.blockId,
        text,
        caret: range.start,
        change: change.clearFormatting
          ? { clearFormatting: true }
          : ({ ...(sameCaret ? previous.change : {}), ...change } as WordFormatChange)
      });
      setReading((current) => ({ ...current, blockId: block.blockId, range: { ...range, text } }));
      return;
    }
    updateTypingIntent();
    const runKey = `run:${block.blockId}:${range.start}:${range.count}`;
    session.stage(`${runKey}:${Object.keys(change).join(',')}`, [
      {
        ...(range.count ? range : {}),
        ...change,
        type: 'setRunStyle',
        blockId: block.blockId
      }
    ]);
  };
  const returnToText = () => {
    if (multiValid) {
      requestAnimationFrame(() => {
        if (wordRoot.current) restoreWordSelection(wordRoot.current, multiSelection, true);
      });
      return;
    }
    const editor = lastWordInput.current;
    const range = { ...textRange };
    const origin = document.activeElement;
    requestAnimationFrame(() => {
      if (
        !editor?.isConnected ||
        !wordRoot.current?.contains(editor) ||
        editor.closest<HTMLElement>('[data-office-block]')?.dataset.officeBlock !== selected ||
        (document.activeElement !== origin && document.activeElement !== document.body)
      )
        return;
      editor.focus({ preventScroll: true });
      restoreWordRange(editor, {
        ...range,
        start: range.start - Number(editor.dataset.officeTextStart ?? 0)
      });
    });
  };
  const stageInput = (
    block: DocxBlock,
    value: string,
    caret?: WordTextRange,
    segmentIndex?: number
  ) => {
    if (textLocked || !active) return;
    const valueKey =
      segmentIndex === undefined
        ? `block:${block.blockId}`
        : wordSegmentKey(block.blockId, segmentIndex);
    const previousText = wordDraftText(block, session.values);
    const segments = block.textSegments?.map(
      (text, index) => session.values[wordSegmentKey(block.blockId, index)] ?? text
    );
    const offset =
      segmentIndex === undefined
        ? 0
        : [...(segments?.slice(0, segmentIndex).join('') ?? '')].length;
    if (segments && segmentIndex !== undefined) segments[segmentIndex] = value;
    const text = segmentIndex === undefined ? value : segments!.join('');
    const selected = caret ? { ...caret, start: offset + caret.start } : undefined;
    const textCommand: OfficeCommand =
      segmentIndex === undefined
        ? { type: 'setTextBody', blockId: block.blockId, text: value }
        : { type: 'setTextSegment', blockId: block.blockId, segmentIndex, text: value };
    const intent = typingRef.current;
    if (
      intent &&
      intent.documentId === session.document?.documentId &&
      intent.blockId === block.blockId &&
      intent.text === previousText &&
      (!selected || !selected.count)
    ) {
      const next = wordTypingChange(
        intent,
        text,
        selected,
        valueKey,
        `${session.document?.version}:${session.busy === 'transact'}`,
        Object.keys(session.staged).at(-1),
        () => {
          let key: string;
          do {
            key = `word-typing:${block.blockId}:${++typingSequence.current}`;
          } while (key in session.staged);
          return key;
        }
      );
      updateTypingIntent(next.intent);
      session.stage(next.key ?? valueKey, [textCommand, ...next.styles], { [valueKey]: value });
      setReading((current) => ({
        ...current,
        blockId: block.blockId,
        range: { start: next.intent.caret, count: 0, text }
      }));
    } else {
      if (intent) updateTypingIntent();
      const original = segmentIndex === undefined ? block.text : block.textSegments?.[segmentIndex];
      session.stage(valueKey, value === original ? [] : [textCommand], value);
    }
  };
  const navigateParagraph = (blockId: string, direction: 'previous' | 'next'): boolean => {
    const position = paragraphIds.indexOf(blockId);
    const targetId = paragraphIds[position + (direction === 'previous' ? -1 : 1)];
    if (position < 0 || !targetId) return false;
    const target = [
      ...(wordRoot.current?.querySelectorAll<HTMLElement>('[data-office-block]') ?? [])
    ].find((element) => element.dataset.officeBlock === targetId);
    const editors = target?.querySelectorAll<HTMLElement>('[role="textbox"]');
    const editor = direction === 'previous' ? editors?.[editors.length - 1] : editors?.[0];
    if (!editor || editor.getAttribute('aria-disabled') === 'true') return false;
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(direction === 'next');
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    return true;
  };
  const renderParagraph = (block: DocxBlock) => {
    const text = wordDraftText(block, session.values);
    const draftBlock = wordDraftBlock(block, structuralDraft.staged);
    const style: WordFormat = draftBlock.format ?? {};
    const noteTargets = (commentsVisible ? (annotations ?? []) : [])
      .filter((note) => note.status === 'open' && note.selection.blockId === block.blockId)
      .filter(
        (note, index, notes) =>
          !notes
            .slice(0, index)
            .some((previous) =>
              sameOfficeSelections(
                officeAnnotationSelections(previous),
                officeAnnotationSelections(note),
                true
              )
            )
      )
      .map((note) =>
        officeAnnotationSelections(note).flatMap((selection) => {
          const target = selectionForTarget?.({
            blockId: selection.blockId,
            startCharacter: selection.startCharacter,
            endCharacter: selection.endCharacter,
            label: selection.label
          });
          return target ? [target] : [];
        })
      )
      .filter((targets) => targets.length);
    return (
      <div
        key={block.blockId}
        data-office-block={block.blockId}
        data-list-label={block.list?.label}
        style={
          block.list?.level ? ({ '--list-level': block.list.level } as CSSProperties) : undefined
        }
        className={`office-word-block${selected === block.blockId ? ' is-selected' : ''}${proposalKeys.includes(`word:${block.blockId}`) ? ' has-ai-proposal' : ''}${draftBlock.checkbox?.checked ? ' is-todo-done' : ''}`}
      >
        <div className="office-word-block-tools">
          {inlineProposal && proposalKeys.includes(`word:${block.blockId}`) ? (
            <OfficeInlineProposalReview
              key={`${inlineProposal.proposalId}:${block.blockId}`}
              changeKey={`word:${block.blockId}`}
              label={interfaceCopy('此段落')}
              proposal={inlineProposal}
            />
          ) : null}
          {noteTargets.map((targets) => (
            <OfficeAnnotationChrome
              key={JSON.stringify(
                targets.map(({ blockId, startCharacter, endCharacter }) => ({
                  blockId,
                  startCharacter,
                  endCharacter
                }))
              )}
              target={targets[0]}
              targets={targets}
              active={active}
              annotations={annotations}
              submittedAnnotationIds={submittedAnnotationIds}
              proposalReviewScopes={proposalReviewScopes}
              locked={locked || session.dirty}
              blockedReason={
                session.dirty ? '请先保存文档，再保存或引用批注。草稿会保留。' : undefined
              }
              onAdd={onAddAnnotation}
              onUpdate={onUpdateAnnotation}
              onRebind={onRebindAnnotation}
              onDelete={onDeleteAnnotation}
              onReference={onReferenceSelection}
              onReferenceSelections={onReferenceSelections}
            />
          ))}
        </div>
        {draftBlock.checkbox ? (
          <Checkbox
            checked={draftBlock.checkbox.checked}
            aria-checked={draftBlock.checkbox.checked}
            aria-label={interfaceCopy('待办事项')}
            disabled={formatLocked || block.editable === false || block.truncated}
            className="office-word-todo-box"
            onChange={() => toggleTodoCheck(draftBlock)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                toggleTodoCheck(draftBlock);
              }
            }}
          />
        ) : null}
        <OfficeWordText
          block={draftBlock}
          segmentValues={block.textSegments?.map(
            (text, index) => session.values[wordSegmentKey(block.blockId, index)] ?? text
          )}
          onSegmentChange={(segmentIndex, value, caret) =>
            stageInput(block, value, caret, segmentIndex)
          }
          renderImage={(image) =>
            session.document ? (
              <OfficeWordImage
                document={session.document}
                blockId={block.blockId}
                image={image}
                selected={
                  imageTarget?.blockId === block.blockId &&
                  imageTarget.imageIndex === image.imageIndex
                }
                onSelect={
                  image.editable && block.editable !== false && !locked
                    ? () => {
                        updateTypingIntent();
                        setImageTarget({
                          blockId: block.blockId,
                          imageIndex: image.imageIndex ?? 0
                        });
                        setSelection({ blockId: block.blockId });
                        onSelection({
                          blockId: block.blockId,
                          label: interfaceCopy('{{v0}} · 图片 {{v1}}', {
                            v0: wordParagraphLabel(block.blockId, blocks),
                            v1: image.alt
                          })
                        });
                      }
                    : undefined
                }
              />
            ) : null
          }
          label={wordParagraphLabel(block.blockId, blocks)}
          onRange={(range) => {
            if (!active) return;
            setMultiSelection((current) => (current.length ? [] : current));
            const intent = typingRef.current;
            if (
              intent &&
              (intent.blockId !== block.blockId || range.count || range.start !== intent.caret)
            )
              updateTypingIntent();
            const saved = text.length <= 16384 ? { ...range, text } : undefined;
            setSymbolDialog((current) =>
              current &&
              block.type === 'paragraph' &&
              !block.table &&
              block.editable !== false &&
              !block.truncated
                ? { ...current, blockId: block.blockId, ...range, paragraphText: text }
                : current
            );
            if (
              reading.blockId === block.blockId &&
              reading.range?.start === saved?.start &&
              reading.range?.count === saved?.count &&
              reading.range?.text === saved?.text
            )
              return;
            setReading((current) => ({ ...current, blockId: block.blockId, range: saved }));
            onSelection({
              blockId: block.blockId,
              startCharacter: saved?.count ? saved.start : undefined,
              endCharacter: saved?.count ? saved.start + saved.count : undefined,
              label: `${wordParagraphLabel(block.blockId, blocks)} · ${(saved?.count ? [...text].slice(saved.start, saved.start + saved.count).join('') : text || '空段落').slice(0, 36)}`
            });
          }}
          onFormat={(field, range) => {
            const current = wordSelectionStyle(draftBlock, range, []);
            const intent = typingRef.current;
            if (
              !range.count &&
              intent?.blockId === block.blockId &&
              intent.text === text &&
              intent.caret === range.start
            )
              applyWordFormatChange(current.format, intent.change, block.textBaseFormat ?? {});
            setRun({ [field]: !current.format[field] }, range, block);
          }}
          onNavigate={(direction) => navigateParagraph(block.blockId, direction)}
          onSplit={(range, currentText) => {
            return splitAtSelection(block, range, currentText);
          }}
          className={`office-word-paragraph is-${String(style.style || block.style || 'normal')
            .toLowerCase()
            .replace(/\s/g, '')}${style.border === 'horizontal' ? ' is-divider' : ''}${
            block.columnBreak ? ' is-column-break' : ''
          }${style.contextualSpacing ? ' is-contextual-spacing' : ''}`}
          style={{
            fontSize: style.fontSizePt ? `${style.fontSizePt}pt` : undefined,
            // A stored rule colour wins; the grid keeps its own border token
            // otherwise (the shared helper's currentColor is for the paper).
            borderBottom:
              style.border === 'horizontal'
                ? `1px solid ${style.borderColor ?? 'var(--keeco-color-border)'}`
                : undefined,
            fontWeight: style.bold === undefined ? undefined : style.bold ? 700 : 400,
            fontStyle: style.italic === undefined ? undefined : style.italic ? 'italic' : 'normal',
            ...wordParagraphStyle(style),
            color: (block.textBaseFormat
              ? block.textBaseFormat.textColor
              : style.textColor === 'none'
                ? undefined
                : style.textColor) as string | undefined,
            fontFamily: wordFontFamily(style)
          }}
          disabled={textLocked || Boolean(block.truncated) || block.editable === false}
          value={text}
          onFocus={(element) => {
            lastWordInput.current = element;
            if (typingRef.current?.blockId !== block.blockId) updateTypingIntent();
            setImageTarget(undefined);
            setSelection({ version: session.document?.version, blockId: block.blockId });
            onSelection({
              blockId: block.blockId,
              label: `${wordParagraphLabel(block.blockId, blocks)} · ${(block.text || '空段落').slice(0, 36)}`
            });
          }}
          onChange={(value, caret) => stageInput(block, value, caret)}
        />
        {block.runs?.some((run) => run.note) ? (
          <span className="office-word-note-refs">
            {block.runs.map((run, runIndex) =>
              run.note ? (
                <sup
                  key={runIndex}
                  className="office-word-note-ref"
                  data-note-kind={run.note.kind}
                  data-note-id={run.note.id}
                >
                  {noteIndex.number[`${run.note.kind}:${run.note.id}`] ?? ''}
                </sup>
              ) : null
            )}
          </span>
        ) : null}
      </div>
    );
  };
  const compactFormatSelectors = (
    <div className="office-edit-toolbar-group">
      <AntSelect
        aria-label={interfaceCopy('段落样式')}
        size="small"
        variant="borderless"
        disabled={formatLocked}
        value={
          selectionStyle.mixed.has('style')
            ? ''
            : String(format.style || selectedBlock?.style || 'Normal')
        }
        onChange={(selectedValue) => setFormat({ style: selectedValue })}
        options={[
          { value: '', label: <>{interfaceCopy('混合样式')}</>, disabled: true },
          ...styleChoices.map((choice) => ({
            value: choice.id,
            label: <>{choice.label}</>
          })),
          ...[
            selectedBlock?.style &&
            !styles.some((style) => style.id === selectedBlock.style) &&
            !['Normal', 'Title', 'Heading1', 'Heading2', 'Heading3'].includes(selectedBlock.style)
              ? {
                  value: String(selectedBlock.style),
                  label: <>{selectedBlock.style}</>
                }
              : null
          ].filter((option) => option !== null)
        ]}
      />
      <AntSelect
        aria-label={interfaceCopy('中文字体')}
        size="small"
        variant="borderless"
        disabled={formatLocked}
        value={String(format.fontEa || '')}
        onChange={(selectedValue) => {
          setRun({ fontEa: selectedValue });
          returnToText();
        }}
        options={[
          {
            value: '',
            label: (
              <>
                {selectionStyle.mixed.has('fontEa')
                  ? interfaceCopy('混合字体')
                  : interfaceCopy('中文字体')}
              </>
            ),
            disabled: true
          },
          ...[
            format.fontEa && !OFFICE_THEME_EA_FONTS.includes(format.fontEa)
              ? { value: String(format.fontEa), label: <>{format.fontEa}</> }
              : null
          ].filter((option) => option !== null),
          ...OFFICE_THEME_EA_FONTS.map((font) => ({ value: String(font), label: <>{font}</> }))
        ]}
      />
      <TextInput
        type="number"
        data-control="font-size"
        aria-label={interfaceCopy('字号')}
        placeholder={selectionStyle.mixed.has('fontSizePt') ? interfaceCopy('混合') : undefined}
        size="small"
        variant="borderless"
        min={1}
        max={400}
        step={0.5}
        disabled={formatLocked}
        value={selectionStyle.mixed.has('fontSizePt') ? '' : Number(format.fontSizePt || 10.5)}
        onChange={(event) => {
          const size = Number(event.target.value);
          if (size >= 1 && size <= 400) setFormat({ fontSizePt: size });
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            returnToText();
          }
        }}
      />
    </div>
  );
  const showCompactFont = !toolbarView.expanded && wordToolbarWidth >= 1000;
  const showCompactParagraph = !toolbarView.expanded && wordToolbarWidth >= 1180;
  const compactFontSizeTools = (
    <>
      <TextButton
        type="text"
        data-control="font-size-increase"
        aria-label={interfaceCopy('增大字号')}
        title={interfaceCopy('增大字号')}
        disabled={formatLocked || Number(format.fontSizePt || 10.5) >= 400}
        onClick={() => setRun({ fontSizePt: Math.min(400, Number(format.fontSizePt || 10.5) + 1) })}
      >
        <span aria-hidden>A⁺</span>
      </TextButton>
      <TextButton
        type="text"
        data-control="font-size-decrease"
        aria-label={interfaceCopy('减小字号')}
        title={interfaceCopy('减小字号')}
        disabled={formatLocked || Number(format.fontSizePt || 10.5) <= 1}
        onClick={() => setRun({ fontSizePt: Math.max(1, Number(format.fontSizePt || 10.5) - 1) })}
      >
        <span aria-hidden>A⁻</span>
      </TextButton>
    </>
  );
  const openWordSettings = (kind: WordSettingsKind) => {
    setFormatMenuOpen(false);
    setSettingsDialog(kind);
  };
  const settingsButton = (kind: WordSettingsKind) => {
    const label = kind === 'font' ? '字体设置' : '段落设置';
    const Icon = kind === 'font' ? Settings2 : Pilcrow;
    return (
      <TextButton
        type="text"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => openWordSettings(kind)}
      >
        <Icon size={14} aria-hidden />
      </TextButton>
    );
  };
  const compactTextTools = (
    <>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        data-control="font-bold"
        aria-label={interfaceCopy('加粗')}
        title={interfaceCopy('加粗 · {{v0}} · Ctrl/⌘+B', { v0: formatScope })}
        aria-keyshortcuts="Control+B Meta+B"
        aria-pressed={selectionStyle.mixed.has('bold') ? 'mixed' : Boolean(format.bold)}
        disabled={formatLocked}
        onClick={() => setFormat({ bold: !format.bold })}
        type="text"
      >
        <Bold size={14} />
      </TextButton>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('斜体')}
        title={interfaceCopy('斜体 · {{v0}} · Ctrl/⌘+I', { v0: formatScope })}
        aria-keyshortcuts="Control+I Meta+I"
        aria-pressed={selectionStyle.mixed.has('italic') ? 'mixed' : Boolean(format.italic)}
        disabled={formatLocked}
        onClick={() => setFormat({ italic: !format.italic })}
        type="text"
      >
        <Italic size={14} />
      </TextButton>
      <TextButton
        type="text"
        aria-label={interfaceCopy('忽略拼写检查')}
        title={interfaceCopy('忽略拼写检查')}
        disabled={formatLocked}
        aria-pressed={Boolean(format.noProof)}
        onClick={() => setFormat({ noProof: !format.noProof })}
      >
        <span className="office-word-flow-glyph" aria-hidden>
          ✓
        </span>
      </TextButton>
      <TextButton
        type="text"
        aria-label={interfaceCopy('从右到左文字')}
        title={interfaceCopy('从右到左文字')}
        disabled={formatLocked}
        aria-pressed={Boolean(format.rtl)}
        onClick={() => setFormat({ rtl: !format.rtl })}
      >
        <span className="office-word-flow-glyph" aria-hidden>
          ⟲
        </span>
      </TextButton>
      <TextButton
        type="text"
        aria-label={interfaceCopy('网页版隐藏')}
        title={interfaceCopy('网页版隐藏')}
        disabled={formatLocked}
        aria-pressed={Boolean(format.webHidden)}
        onClick={() => setFormat({ webHidden: !format.webHidden })}
      >
        <span className="office-word-flow-glyph" aria-hidden>
          ㏬
        </span>
      </TextButton>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('全部大写字母')}
        title={interfaceCopy('全部大写字母 · {{v0}}', { v0: formatScope })}
        aria-pressed={selectionStyle.mixed.has('caps') ? 'mixed' : Boolean(format.caps)}
        disabled={formatLocked}
        onClick={() => setFormat({ caps: !format.caps })}
        type="text"
      >
        <span className="office-word-flow-glyph" aria-hidden>
          A
        </span>
      </TextButton>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('小型大写字母')}
        title={interfaceCopy('小型大写字母 · {{v0}}', { v0: formatScope })}
        aria-pressed={selectionStyle.mixed.has('smallCaps') ? 'mixed' : Boolean(format.smallCaps)}
        disabled={formatLocked}
        onClick={() => setFormat({ smallCaps: !format.smallCaps })}
        type="text"
      >
        <span className="office-word-flow-glyph" aria-hidden>
          a
        </span>
      </TextButton>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('大纲视图隐藏')}
        title={interfaceCopy('大纲视图隐藏 · {{v0}}', { v0: formatScope })}
        aria-pressed={selectionStyle.mixed.has('specVanish') ? 'mixed' : Boolean(format.specVanish)}
        disabled={formatLocked}
        onClick={() => setFormat({ specVanish: !format.specVanish })}
        type="text"
      >
        <span className="office-word-flow-glyph" aria-hidden>
          ⊘
        </span>
      </TextButton>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('复杂文字')}
        title={interfaceCopy('复杂文字 · {{v0}}', { v0: formatScope })}
        aria-pressed={
          selectionStyle.mixed.has('complexScript') ? 'mixed' : Boolean(format.complexScript)
        }
        disabled={formatLocked}
        onClick={() => setFormat({ complexScript: !format.complexScript })}
        type="text"
      >
        <span className="office-word-flow-glyph" aria-hidden>
          ع
        </span>
      </TextButton>
      <OfficeWordUnderlineMenu
        disabled={Boolean(formatLocked)}
        underlined={selectionStyle.mixed.has('underline') ? 'mixed' : format.underline}
        onSelect={(style) => setFormat({ underline: style })}
        action={
          <TextButton
            autoInsertSpace={false}
            htmlType="button"
            aria-label={interfaceCopy('下划线')}
            title={interfaceCopy('下划线 · {{v0}} · Ctrl/⌘+U', { v0: formatScope })}
            aria-keyshortcuts="Control+U Meta+U"
            aria-pressed={
              selectionStyle.mixed.has('underline') ? 'mixed' : Boolean(format.underline)
            }
            disabled={formatLocked}
            onClick={() => setFormat({ underline: !format.underline })}
            type="text"
          >
            <Underline size={14} />
          </TextButton>
        }
      />
      <OfficeWordColorTool
        kind="shading"
        value={format.shading}
        recent={recentWordShading}
        disabled={Boolean(formatLocked)}
        onChange={(color) => {
          if (color !== 'none')
            setRecentWordShading((previous) =>
              [
                color.toUpperCase(),
                ...previous.filter((item) => item !== color.toUpperCase())
              ].slice(0, 10)
            );
          setFormat({ shading: color });
        }}
      />
      <OfficeWordColorTool
        kind="paragraph"
        value={format.paragraphShading}
        recent={recentWordParagraphShading}
        disabled={Boolean(formatLocked)}
        onChange={(color) => {
          if (color !== 'none')
            setRecentWordParagraphShading((previous) =>
              [
                color.toUpperCase(),
                ...previous.filter((item) => item !== color.toUpperCase())
              ].slice(0, 10)
            );
          setFormat({ paragraphShading: color });
        }}
      />
      <OfficeWordColorTool
        kind="text"
        value={format.textColor}
        recent={recentWordColors}
        disabled={Boolean(formatLocked)}
        onChange={(color) => {
          // `none` restores the inherited color; it is not a recent swatch.
          if (color !== 'none')
            setRecentWordColors((previous) =>
              [
                color.toUpperCase(),
                ...previous.filter((item) => item !== color.toUpperCase())
              ].slice(0, 10)
            );
          setFormat({ textColor: color });
        }}
      />
      <OfficeWordColorTool
        kind="underline"
        value={format.underlineColor}
        recent={recentWordUnderlineColors}
        disabled={Boolean(formatLocked)}
        onChange={(color) => {
          // `none` restores the automatic colour; it is not a recent swatch.
          if (color !== 'none')
            setRecentWordUnderlineColors((previous) =>
              [
                color.toUpperCase(),
                ...previous.filter((item) => item !== color.toUpperCase())
              ].slice(0, 10)
            );
          setRun({ underlineColor: color });
        }}
      />
      {settingsButton('font')}
    </>
  );
  const compactFontMore = (
    <OfficeWordCharacterTools
      format={format}
      mixed={selectionStyle.mixed}
      disabled={Boolean(formatLocked)}
      onChange={(change) => {
        setRun(change);
        returnToText();
      }}
      beforeHighlight={
        <>
          <Dropdown
            trigger={['click']}
            destroyOnHidden
            menu={{
              selectable: true,
              selectedKeys: [String(format.charSpacingPt ?? 0)],
              items: [
                { key: '0', label: interfaceCopy('标准间距') },
                { key: '1', label: interfaceCopy('加宽 1 磅') },
                { key: '2', label: interfaceCopy('加宽 2 磅') },
                { key: '3', label: interfaceCopy('加宽 3 磅') },
                { key: '-1', label: interfaceCopy('紧缩 1 磅') },
                { key: '-2', label: interfaceCopy('紧缩 2 磅') }
              ],
              onClick: ({ key }) => {
                setRun({ charSpacingPt: Number(key) });
                returnToText();
              }
            }}
          >
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('字符间距')}
              title={interfaceCopy('字符间距')}
              disabled={Boolean(formatLocked)}
            >
              <BetweenHorizontalStart size={14} />
              <ChevronDown size={12} />
            </TextButton>
          </Dropdown>
          <Dropdown
            trigger={['click']}
            destroyOnHidden
            disabled={formatLocked}
            menu={{
              selectable: true,
              selectedKeys: [String(format.characterScale ?? 100)],
              items: [50, 66, 80, 100, 150, 200].map((percent) => ({
                key: String(percent),
                label: interfaceCopy('{{v0}}%', { v0: percent })
              })),
              onClick: ({ key }) =>
                setRun({ characterScale: Number(key) }, textRange, selectedBlock)
            }}
          >
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('字符缩放')}
              title={
                format.characterScale
                  ? interfaceCopy('字符缩放 · {{v0}}%', { v0: format.characterScale })
                  : interfaceCopy('字符缩放')
              }
              disabled={formatLocked}
            >
              <Scaling size={14} />
              <ChevronDown size={12} />
            </TextButton>
          </Dropdown>
          <Dropdown
            trigger={['click']}
            destroyOnHidden
            disabled={formatLocked}
            menu={{
              selectable: true,
              selectedKeys: [String(format.positionPt ?? 0)],
              items: [
                { key: '0', label: interfaceCopy('标准位置') },
                { key: '1', label: interfaceCopy('提升 1 磅') },
                { key: '2', label: interfaceCopy('提升 2 磅') },
                { key: '3', label: interfaceCopy('提升 3 磅') },
                { key: '-1', label: interfaceCopy('降低 1 磅') },
                { key: '-2', label: interfaceCopy('降低 2 磅') }
              ],
              onClick: ({ key }) => {
                setRun({ positionPt: Number(key) });
                returnToText();
              }
            }}
          >
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('字符位置')}
              title={
                format.positionPt
                  ? interfaceCopy('字符位置 · {{v0}} 磅', {
                      v0:
                        format.positionPt > 0
                          ? `提升 ${format.positionPt}`
                          : `降低 ${-format.positionPt}`
                    })
                  : interfaceCopy('字符位置')
              }
              disabled={Boolean(formatLocked)}
            >
              <MoveVertical size={14} />
              <ChevronDown size={12} />
            </TextButton>
          </Dropdown>
          <OfficePendingCommand label={interfaceCopy('带圈字符')} icon={Circle} compact />
          <TextButton
            type="text"
            aria-label={interfaceCopy('拼音指南')}
            title={
              rubyUnavailable
                ? interfaceCopy('请选择同一文本段内的文字')
                : interfaceCopy('拼音指南')
            }
            disabled={rubyUnavailable}
            onMouseDown={(event) => event.preventDefault()}
            onClick={openRuby}
          >
            <Languages size={14} aria-hidden />
          </TextButton>
        </>
      }
    />
  );
  const compactParagraphTools = (
    <>
      <OfficeWordListMenu
        kind="bullet"
        style={format.style ?? selectedBlock?.style}
        disabled={formatLocked || !selectedBlock}
        onToggle={(style) => setFormat({ style })}
        onList={setList}
      />
      <OfficeWordListMenu
        kind="number"
        style={format.style ?? selectedBlock?.style}
        disabled={formatLocked || !selectedBlock}
        onToggle={(style) => setFormat({ style })}
        onList={setList}
        autoNumber={autoNumber}
        onAutoNumber={setAutoNumber}
      />
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('待办事项')}
        aria-pressed={selectedDraftBlock?.checkbox !== undefined}
        title={
          selectedDraftBlock?.checkbox !== undefined
            ? interfaceCopy('待办事项 · 再次点击移除复选框')
            : interfaceCopy('待办事项 · 为段落添加复选框')
        }
        disabled={
          formatLocked ||
          !selectedBlock ||
          selectedBlock.editable === false ||
          Boolean(selectedBlock.truncated)
        }
        onMouseDown={(event) => event.preventDefault()}
        onClick={toggleTodo}
        type="text"
      >
        <ListTodo size={14} />
      </TextButton>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('减少缩进')}
        title={isList ? interfaceCopy('减少缩进 · 降低列表级别') : interfaceCopy('减少缩进')}
        disabled={formatLocked || (isList ? listLevel <= 0 : (format.leftChars ?? 0) <= 0)}
        onClick={() =>
          isList
            ? stepListLevel(-1)
            : setFormat({ leftChars: Math.max(0, (format.leftChars ?? 0) - 1) })
        }
        type="text"
      >
        <IndentDecrease size={14} />
      </TextButton>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('增加缩进')}
        title={isList ? interfaceCopy('增加缩进 · 提高列表级别') : interfaceCopy('增加缩进')}
        disabled={formatLocked || (isList ? listLevel >= 8 : (format.leftChars ?? 0) >= 20)}
        onClick={() =>
          isList
            ? stepListLevel(1)
            : setFormat({ leftChars: Math.min(20, (format.leftChars ?? 0) + 1) })
        }
        type="text"
      >
        <IndentIncrease size={14} />
      </TextButton>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('减少右缩进')}
        title={interfaceCopy('减少右缩进')}
        disabled={formatLocked || (format.rightChars ?? 0) <= 0}
        onClick={() => setFormat({ rightChars: Math.max(0, (format.rightChars ?? 0) - 1) })}
        type="text"
      >
        <IndentDecrease size={14} style={{ transform: 'scaleX(-1)' }} />
      </TextButton>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('增加右缩进')}
        title={interfaceCopy('增加右缩进')}
        disabled={formatLocked || (format.rightChars ?? 0) >= 20}
        onClick={() => setFormat({ rightChars: Math.min(20, (format.rightChars ?? 0) + 1) })}
        type="text"
      >
        <IndentIncrease size={14} style={{ transform: 'scaleX(-1)' }} />
      </TextButton>
    </>
  );
  const formatPanel = (
    <div
      className={toolbarView.expanded ? 'office-word-expanded-panel' : 'office-word-more-panel'}
      id={toolbarView.expanded ? undefined : formatPanelId}
      role={toolbarView.expanded ? 'toolbar' : undefined}
      aria-label={toolbarView.expanded ? interfaceCopy('展开的格式工具栏') : undefined}
      onMouseDown={(event) => {
        if ((event.target as HTMLElement).closest('button')) event.preventDefault();
      }}
    >
      {!toolbarView.expanded && compactFormatsInMenu ? (
        <div className="office-word-overflow-selectors">{compactFormatSelectors}</div>
      ) : null}
      <section className="office-word-format-section" aria-label={interfaceCopy('文字格式')}>
        <div className="office-format-section-heading">
          <strong>{interfaceCopy('文字格式')}</strong>
          <span>{formatScope}</span>
        </div>
        <div className="office-edit-toolbar-group office-word-text-options">
          <TextButton
            type="text"
            data-control="font-size-increase"
            aria-label={interfaceCopy('增大字号')}
            title={interfaceCopy('增大字号')}
            disabled={formatLocked || Number(format.fontSizePt || 10.5) >= 400}
            onClick={() =>
              setRun({ fontSizePt: Math.min(400, Number(format.fontSizePt || 10.5) + 1) })
            }
          >
            A⁺
          </TextButton>
          <TextButton
            type="text"
            data-control="font-size-decrease"
            aria-label={interfaceCopy('减小字号')}
            title={interfaceCopy('减小字号')}
            disabled={formatLocked || Number(format.fontSizePt || 10.5) <= 1}
            onClick={() =>
              setRun({ fontSizePt: Math.max(1, Number(format.fontSizePt || 10.5) - 1) })
            }
          >
            A⁻
          </TextButton>
          <AntSelect
            size={toolbarView.expanded ? 'small' : undefined}
            variant={toolbarView.expanded ? 'borderless' : undefined}
            aria-label={interfaceCopy('西文字体')}
            disabled={formatLocked}
            value={String(format.fontLatin || '')}
            onChange={(selectedValue) => {
              setRun({ fontLatin: selectedValue });
              returnToText();
            }}
            options={[
              {
                value: '',
                label: (
                  <>
                    {selectionStyle.mixed.has('fontLatin')
                      ? interfaceCopy('混合字体')
                      : interfaceCopy('西文字体')}
                  </>
                ),
                disabled: true
              },
              ...[
                format.fontLatin && !OFFICE_THEME_LATIN_FONTS.includes(format.fontLatin)
                  ? {
                      value: String(format.fontLatin),
                      label: <>{format.fontLatin}</>
                    }
                  : null
              ].filter((option) => option !== null),
              ...OFFICE_THEME_LATIN_FONTS.map((font) => ({
                value: String(font),
                label: <>{font}</>
              }))
            ]}
          />
          {!showCompactFont ? (
            <>
              {compactTextTools}
              {compactFontMore}
            </>
          ) : null}
        </div>
      </section>
      <section className="office-word-format-section" aria-label={interfaceCopy('段落格式')}>
        <div className="office-format-section-heading">
          <strong>{interfaceCopy('段落格式')}</strong>
          <span>
            {multiValid
              ? interfaceCopy('应用于所选 {{v0}} 段', { v0: multiSelection.length })
              : interfaceCopy('应用于所在段落')}
          </span>
        </div>
        <div className="office-edit-toolbar-group office-word-paragraph-options">
          {!showCompactParagraph ? compactParagraphTools : null}
          <AntSelect
            size={toolbarView.expanded ? 'small' : undefined}
            variant={toolbarView.expanded ? 'borderless' : undefined}
            aria-label={interfaceCopy('段落行距')}
            disabled={formatLocked}
            value={
              selectionStyle.mixed.has('lineSpacingPercent')
                ? ''
                : format.lineSpacingPt !== undefined && format.lineSpacingRule
                  ? `fixed:${format.lineSpacingPt}:${format.lineSpacingRule}`
                  : String(format.lineSpacingPercent || 100)
            }
            onChange={(selectedValue) => {
              const [kind, pt, rule] = String(selectedValue).split(':');
              if (kind === 'fixed')
                setFormat({
                  lineSpacingPt: Number(pt),
                  lineSpacingRule: rule,
                  lineSpacingPercent: undefined
                });
              else
                setFormat({ lineSpacingPercent: Number(selectedValue), lineSpacingPt: undefined });
            }}
            options={[
              { value: '', label: <>{interfaceCopy('混合行距')}</>, disabled: true },
              ...LINE_SPACING.map((value) => ({
                value: String(value),
                label: <>{value} %</>
              })),
              { value: 'fixed:12:exact', label: <>{interfaceCopy('固定值 12 磅')}</> },
              { value: 'fixed:18:exact', label: <>{interfaceCopy('固定值 18 磅')}</> },
              { value: 'fixed:24:exact', label: <>{interfaceCopy('固定值 24 磅')}</> },
              { value: 'fixed:12:atLeast', label: <>{interfaceCopy('最小值 12 磅')}</> },
              { value: 'fixed:18:atLeast', label: <>{interfaceCopy('最小值 18 磅')}</> }
            ]}
          />
          <AntSelect
            size={toolbarView.expanded ? 'small' : undefined}
            variant={toolbarView.expanded ? 'borderless' : undefined}
            aria-label={interfaceCopy('段前段后间距')}
            disabled={formatLocked}
            value={
              selectionStyle.mixed.has('spaceBeforeLines')
                ? ''
                : String(format.spaceBeforeLines || 0)
            }
            onChange={(selectedValue) => {
              const lines = Number(selectedValue);
              setFormat({ spaceBeforeLines: lines, spaceAfterLines: lines });
            }}
            options={[
              { value: '', label: <>{interfaceCopy('混合间距')}</>, disabled: true },
              { value: String(0), label: <>{interfaceCopy('无段前段后')}</> },
              { value: String(0.5), label: <>{interfaceCopy('0.5 行')}</> },
              { value: String(1), label: <>{interfaceCopy('1 行')}</> }
            ]}
          />
          <AntSelect
            size={toolbarView.expanded ? 'small' : undefined}
            variant={toolbarView.expanded ? 'borderless' : undefined}
            aria-label={interfaceCopy('首行缩进')}
            disabled={formatLocked}
            value={
              selectionStyle.mixed.has('firstLineChars') ? '' : String(format.firstLineChars || 0)
            }
            onChange={(selectedValue) => setFormat({ firstLineChars: Number(selectedValue) })}
            options={[
              { value: '', label: <>{interfaceCopy('混合缩进')}</>, disabled: true },
              { value: String(0), label: <>{interfaceCopy('无首行缩进')}</> },
              { value: String(2), label: <>{interfaceCopy('首行缩进 2 字')}</> }
            ]}
          />
          <AntSelect
            size={toolbarView.expanded ? 'small' : undefined}
            variant={toolbarView.expanded ? 'borderless' : undefined}
            aria-label={interfaceCopy('悬挂缩进')}
            disabled={formatLocked}
            value={selectionStyle.mixed.has('hangingChars') ? '' : String(format.hangingChars || 0)}
            onChange={(selectedValue) => setFormat({ hangingChars: Number(selectedValue) })}
            options={[
              { value: '', label: <>{interfaceCopy('混合悬挂')}</>, disabled: true },
              { value: String(0), label: <>{interfaceCopy('无悬挂缩进')}</> },
              { value: String(2), label: <>{interfaceCopy('悬挂缩进 2 字')}</> }
            ]}
          />
          <AntSelect
            size={toolbarView.expanded ? 'small' : undefined}
            variant={toolbarView.expanded ? 'borderless' : undefined}
            aria-label={interfaceCopy('段落对齐')}
            disabled={formatLocked}
            value={selectionStyle.mixed.has('align') ? '' : String(format.align || 'left')}
            onChange={(selectedValue) => setFormat({ align: selectedValue })}
            options={[
              { value: '', label: <>{interfaceCopy('混合对齐')}</>, disabled: true },
              { value: 'left', label: <>{interfaceCopy('左对齐')}</> },
              { value: 'center', label: <>{interfaceCopy('居中')}</> },
              { value: 'right', label: <>{interfaceCopy('右对齐')}</> },
              { value: 'justify', label: <>{interfaceCopy('两端对齐')}</> },
              { value: 'distribute', label: <>{interfaceCopy('分散对齐')}</> }
            ]}
          />
          <AntSelect
            size={toolbarView.expanded ? 'small' : undefined}
            variant={toolbarView.expanded ? 'borderless' : undefined}
            aria-label={interfaceCopy('字符垂直对齐')}
            disabled={formatLocked}
            value={
              selectionStyle.mixed.has('textAlignment')
                ? ''
                : String(format.textAlignment || 'auto')
            }
            onChange={(selectedValue) => setFormat({ textAlignment: selectedValue })}
            options={[
              { value: '', label: <>{interfaceCopy('混合')}</>, disabled: true },
              { value: 'auto', label: <>{interfaceCopy('自动')}</> },
              { value: 'top', label: <>{interfaceCopy('顶端对齐')}</> },
              { value: 'center', label: <>{interfaceCopy('居中对齐')}</> },
              { value: 'baseline', label: <>{interfaceCopy('基线对齐')}</> },
              { value: 'bottom', label: <>{interfaceCopy('底端对齐')}</> }
            ]}
          />
          <AntSelect
            size={toolbarView.expanded ? 'small' : undefined}
            variant={toolbarView.expanded ? 'borderless' : undefined}
            aria-label={interfaceCopy('大纲级别')}
            disabled={formatLocked}
            value={selectionStyle.mixed.has('outlineLevel') ? '' : String(format.outlineLevel ?? 9)}
            onChange={(selectedValue) => setFormat({ outlineLevel: Number(selectedValue) })}
            options={[
              { value: '', label: <>{interfaceCopy('混合大纲级别')}</>, disabled: true },
              { value: '9', label: <>{interfaceCopy('正文文本')}</> },
              ...Array.from({ length: 9 }, (_, index) => ({
                value: String(index),
                label: <>{interfaceCopy('{{v0}} 级', { v0: index + 1 })}</>
              }))
            ]}
          />
        </div>
        <div
          className="office-word-alignment-buttons"
          role="group"
          aria-label={interfaceCopy('段落对齐按钮')}
        >
          {(
            [
              ['left', '左对齐', AlignLeft],
              ['center', '居中对齐', AlignCenter],
              ['right', '右对齐', AlignRight],
              ['justify', '两端对齐', AlignJustify],
              ['distribute', '分散对齐', AlignJustify]
            ] as const
          ).map(([value, label, Icon]) => (
            <TextButton
              key={value}
              type="text"
              aria-label={label}
              title={label}
              disabled={formatLocked}
              aria-pressed={format.align === value}
              onClick={() => setFormat({ align: value })}
            >
              <Icon size={14} />
            </TextButton>
          ))}
          <TextButton
            type="text"
            aria-label={interfaceCopy('段落边框')}
            title={interfaceCopy('为段落添加或移除下框线（水平线）')}
            disabled={formatLocked}
            aria-pressed={format.border === 'horizontal'}
            onClick={() =>
              setFormat({ border: format.border === 'horizontal' ? 'none' : 'horizontal' })
            }
          >
            <SeparatorHorizontal size={14} />
          </TextButton>
          <TextButton
            type="text"
            aria-label={interfaceCopy('段落方框')}
            title={interfaceCopy('为段落添加或移除四周边框（方框）')}
            disabled={formatLocked}
            aria-pressed={format.border === 'box'}
            onClick={() => setFormat({ border: format.border === 'box' ? 'none' : 'box' })}
          >
            <Square size={14} />
          </TextButton>
          <OfficeWordColorTool
            kind="border"
            value={format.borderColor}
            disabled={formatLocked || !format.border}
            onChange={(color) =>
              setFormat({
                border: format.border === 'box' ? 'box' : 'horizontal',
                borderColor: color === 'none' ? undefined : color
              })
            }
          />
          <TextButton
            type="text"
            aria-label={interfaceCopy('相同样式间不增加间距')}
            title={interfaceCopy('相同样式间不增加间距')}
            disabled={formatLocked}
            aria-pressed={Boolean(format.contextualSpacing)}
            onClick={() => setFormat({ contextualSpacing: !format.contextualSpacing })}
          >
            <span className="office-word-flow-glyph" aria-hidden>
              ≡
            </span>
          </TextButton>
          <TextButton
            type="text"
            aria-label={interfaceCopy('对齐文档网格')}
            title={interfaceCopy('对齐文档网格')}
            disabled={formatLocked}
            aria-pressed={Boolean(format.snapToGrid)}
            onClick={() => setFormat({ snapToGrid: !format.snapToGrid })}
          >
            <span className="office-word-flow-glyph" aria-hidden>
              ⊞
            </span>
          </TextButton>
          {(
            [
              ['autoSpaceDE', '自动调整中文与西文的间距', 'A中'],
              ['autoSpaceDN', '自动调整中文与数字的间距', '1中'],
              ['overflowPunct', '允许标点溢出边界', '，'],
              ['wordWrap', '允许西文单词中间换行', 'Ab']
            ] as const
          ).map(([field, label, glyph]) => (
            <TextButton
              key={field}
              type="text"
              aria-label={label}
              title={label}
              disabled={formatLocked}
              aria-pressed={Boolean(format[field])}
              onClick={() => setFormat({ [field]: !format[field] })}
            >
              <span className="office-word-flow-glyph" aria-hidden>
                {glyph}
              </span>
            </TextButton>
          ))}
          <TextButton
            type="text"
            aria-label={interfaceCopy('从右到左文字方向')}
            title={interfaceCopy('从右到左文字方向')}
            disabled={formatLocked}
            aria-pressed={Boolean(format.rightToLeft)}
            onClick={() => setFormat({ rightToLeft: !format.rightToLeft })}
          >
            <span className="office-word-flow-glyph" aria-hidden>
              ↵
            </span>
          </TextButton>
          <TextButton
            type="text"
            aria-label={interfaceCopy('禁止自动断字')}
            title={interfaceCopy('禁止自动断字')}
            disabled={formatLocked}
            aria-pressed={Boolean(format.suppressAutoHyphens)}
            onClick={() => setFormat({ suppressAutoHyphens: !format.suppressAutoHyphens })}
          >
            <span className="office-word-flow-glyph" aria-hidden>
              ⁃
            </span>
          </TextButton>
          <TextButton
            type="text"
            aria-label={interfaceCopy('禁止行号')}
            title={interfaceCopy('禁止行号')}
            disabled={formatLocked}
            aria-pressed={Boolean(format.suppressLineNumbers)}
            onClick={() => setFormat({ suppressLineNumbers: !format.suppressLineNumbers })}
          >
            <span className="office-word-flow-glyph" aria-hidden>
              №
            </span>
          </TextButton>
          <TextButton
            type="text"
            aria-label={interfaceCopy('镜像缩进')}
            title={interfaceCopy('镜像缩进')}
            disabled={formatLocked}
            aria-pressed={Boolean(format.mirrorIndents)}
            onClick={() => setFormat({ mirrorIndents: !format.mirrorIndents })}
          >
            <span className="office-word-flow-glyph" aria-hidden>
              ⇋
            </span>
          </TextButton>
          <TextButton
            type="text"
            aria-label={interfaceCopy('东亚换行规则')}
            title={interfaceCopy('东亚换行规则')}
            disabled={formatLocked}
            aria-pressed={Boolean(format.kinsoku)}
            onClick={() => setFormat({ kinsoku: !format.kinsoku })}
          >
            <span className="office-word-flow-glyph" aria-hidden>
              禁
            </span>
          </TextButton>
          <TextButton
            type="text"
            aria-label={interfaceCopy('顶部标点悬挂')}
            title={interfaceCopy('顶部标点悬挂')}
            disabled={formatLocked}
            aria-pressed={Boolean(format.topLinePunct)}
            onClick={() => setFormat({ topLinePunct: !format.topLinePunct })}
          >
            <span className="office-word-flow-glyph" aria-hidden>
              ˄
            </span>
          </TextButton>
          <TextButton
            type="text"
            aria-label={interfaceCopy('自动调整右缩进')}
            title={interfaceCopy('自动调整右缩进')}
            disabled={formatLocked}
            aria-pressed={Boolean(format.adjustRightInd)}
            onClick={() => setFormat({ adjustRightInd: !format.adjustRightInd })}
          >
            <span className="office-word-flow-glyph" aria-hidden>
              ↦
            </span>
          </TextButton>
          {settingsButton('paragraph')}
        </div>
        <div
          className="office-word-alignment-buttons"
          role="group"
          aria-label={interfaceCopy('分页控制')}
        >
          {(
            [
              ['keepNext', '与下段同页', '⇲'],
              ['keepLines', '段中不分页', '▤'],
              ['widowControl', '孤行控制', '¶'],
              ['pageBreakBefore', '段前分页', '⇞']
            ] as const
          ).map(([field, label, glyph]) => (
            <TextButton
              key={field}
              type="text"
              aria-label={label}
              title={label}
              disabled={formatLocked}
              aria-pressed={Boolean(format[field])}
              onClick={() => setFormat({ [field]: !format[field] })}
            >
              <span className="office-word-flow-glyph" aria-hidden>
                {glyph}
              </span>
            </TextButton>
          ))}
        </div>
        <div
          className="office-word-alignment-buttons"
          role="group"
          aria-label={interfaceCopy('制表位')}
        >
          <TextButton
            type="text"
            aria-label={interfaceCopy('制表位')}
            title={interfaceCopy('设置段落制表位')}
            aria-pressed={Boolean(format.tabStops?.length)}
            disabled={formatLocked}
            onClick={() => setTabStopsOpen(true)}
          >
            <span className="office-word-flow-glyph" aria-hidden>
              ⇥
            </span>
          </TextButton>
          <TextButton
            type="text"
            aria-label={interfaceCopy('删除段落')}
            title={interfaceCopy('删除当前段落及其内容')}
            disabled={
              formatLocked ||
              !active ||
              multiSelection.length > 1 ||
              selectedBlock?.type !== 'paragraph' ||
              Boolean(selectedBlock?.table) ||
              selectedBlock?.editable === false ||
              Boolean(selectedBlock?.truncated)
            }
            onClick={() => void deleteSelectedParagraph()}
          >
            <Trash2 size={14} />
          </TextButton>
        </div>
      </section>
      {selectedBlock?.type === 'cell' ? (
        <section className="office-word-format-section" aria-label={interfaceCopy('单元格格式')}>
          <div className="office-format-section-heading">
            <strong>{interfaceCopy('单元格格式')}</strong>
            <span>{interfaceCopy('应用于所在单元格')}</span>
          </div>
          <div className="office-edit-toolbar-group office-word-text-options">
            <OfficeWordColorTool
              kind="shading"
              value={selectedCellStyle?.background ? `#${selectedCellStyle.background}` : undefined}
              recent={recentWordCellShading}
              disabled={formatLocked}
              onChange={(color) => {
                if (color !== 'none')
                  setRecentWordCellShading((previous) =>
                    [
                      color.toUpperCase(),
                      ...previous.filter((item) => item !== color.toUpperCase())
                    ].slice(0, 10)
                  );
                setCellStyle({ background: color });
              }}
            />
            <AntSelect
              size={toolbarView.expanded ? 'small' : undefined}
              variant={toolbarView.expanded ? 'borderless' : undefined}
              aria-label={interfaceCopy('单元格垂直对齐')}
              disabled={formatLocked}
              value={selectedCellStyle?.verticalAlign ?? 'top'}
              onChange={(selectedValue) =>
                setCellStyle({ verticalAlign: selectedValue as 'top' | 'center' | 'bottom' })
              }
              options={[
                { value: 'top', label: <>{interfaceCopy('顶端对齐')}</> },
                { value: 'center', label: <>{interfaceCopy('垂直居中')}</> },
                { value: 'bottom', label: <>{interfaceCopy('底端对齐')}</> }
              ]}
            />
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('隐藏单元格末尾标记')}
              aria-pressed={selectedCellStyle?.hideMark === true}
              title={interfaceCopy('隐藏单元格末尾标记')}
              disabled={formatLocked}
              onClick={() => setCellStyle({ hideMark: !selectedCellStyle?.hideMark })}
            >
              <Pilcrow size={14} />
            </TextButton>
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('适应文本')}
              aria-pressed={selectedCellStyle?.fitText === true}
              title={interfaceCopy('收缩单元格文本以适合列宽')}
              disabled={formatLocked}
              onClick={() => setCellStyle({ fitText: !selectedCellStyle?.fitText })}
            >
              <Minimize2 size={14} />
            </TextButton>
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              aria-label={interfaceCopy('单元格不换行')}
              title={interfaceCopy('单元格不换行 · {{v0}}', { v0: formatScope })}
              aria-pressed={Boolean(selectedCellStyle?.noWrap)}
              disabled={formatLocked}
              onClick={() => setCellStyle({ noWrap: !selectedCellStyle?.noWrap })}
              type="text"
            >
              <span className="office-word-flow-glyph" aria-hidden>
                单
              </span>
            </TextButton>
            <OfficeWordColorTool
              kind="table"
              value={selectedTable?.background ? `#${selectedTable.background}` : undefined}
              disabled={formatLocked}
              onChange={(color) => setTableShading(color)}
            />
            <TextButton
              type="text"
              aria-label={interfaceCopy('自动调整表格')}
              title={interfaceCopy('按内容自动调整列宽；再次点击固定列宽')}
              disabled={formatLocked}
              aria-pressed={Boolean(selectedTable?.autofit)}
              onClick={() => setTableAutofit(!selectedTable?.autofit)}
            >
              {interfaceCopy('自动调整')}
            </TextButton>
            {tableStyles.length ? (
              <AntSelect
                size={toolbarView.expanded ? 'small' : undefined}
                variant={toolbarView.expanded ? 'borderless' : undefined}
                aria-label={interfaceCopy('表格样式')}
                disabled={formatLocked}
                value={selectedTable?.tableStyle ?? ''}
                onChange={(selectedValue) => setTableStyle(selectedValue)}
                options={[
                  { value: '', label: <>{interfaceCopy('无表格样式')}</> },
                  ...tableStyles.map((style) => ({
                    value: style.styleId,
                    label: <>{style.note ? `${style.name} · ${style.note}` : style.name}</>
                  }))
                ]}
              />
            ) : null}
            <AntSelect
              size={toolbarView.expanded ? 'small' : undefined}
              variant={toolbarView.expanded ? 'borderless' : undefined}
              aria-label={interfaceCopy('表格边框')}
              title={interfaceCopy('为整张表格添加或移除边框')}
              disabled={formatLocked}
              value={selectedTable?.border ?? 'none'}
              onChange={(selectedValue) =>
                setTableBorders(selectedValue as 'box' | 'outer' | 'none')
              }
              options={[
                { value: 'none', label: <>{interfaceCopy('无边框')}</> },
                { value: 'outer', label: <>{interfaceCopy('外框线')}</> },
                { value: 'box', label: <>{interfaceCopy('所有框线')}</> }
              ]}
            />
            <TextButton
              type="text"
              aria-label={interfaceCopy('平均分布列宽')}
              title={interfaceCopy('把整张表格的列宽设为相等')}
              disabled={formatLocked}
              onClick={distributeColumns}
            >
              {interfaceCopy('平均分布列宽')}
            </TextButton>
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('单元格边框')}
              title={interfaceCopy('为单元格四周加边框')}
              aria-pressed={selectedCellStyle?.border === 'box'}
              disabled={formatLocked}
              onClick={() =>
                setCellStyle({ border: selectedCellStyle?.border === 'box' ? 'none' : 'box' })
              }
            >
              <Square size={14} />
            </TextButton>
            <AntSelect
              size={toolbarView.expanded ? 'small' : undefined}
              variant={toolbarView.expanded ? 'borderless' : undefined}
              aria-label={interfaceCopy('单元格边距')}
              disabled={formatLocked}
              value={String(selectedCellStyle?.cellMarginPt ?? '')}
              onChange={(selectedValue) => setCellStyle({ cellMarginPt: Number(selectedValue) })}
              options={[
                { value: '', label: <>{interfaceCopy('默认边距')}</>, disabled: true },
                { value: '0', label: <>{interfaceCopy('无内边距')}</> },
                { value: '2', label: <>{interfaceCopy('2 磅')}</> },
                { value: '5', label: <>{interfaceCopy('5 磅')}</> },
                { value: '10', label: <>{interfaceCopy('10 磅')}</> }
              ]}
            />
            <AntSelect
              size={toolbarView.expanded ? 'small' : undefined}
              variant={toolbarView.expanded ? 'borderless' : undefined}
              aria-label={interfaceCopy('单元格文字方向')}
              disabled={formatLocked}
              value={selectedCellStyle?.textDirection ?? 'lrTb'}
              onChange={(selectedValue) =>
                setCellStyle({ textDirection: selectedValue as 'lrTb' | 'tbRl' | 'btLr' })
              }
              options={[
                { value: 'lrTb', label: <>{interfaceCopy('横排')}</> },
                { value: 'tbRl', label: <>{interfaceCopy('顺时针旋转')}</> },
                { value: 'btLr', label: <>{interfaceCopy('逆时针旋转')}</> }
              ]}
            />
            <AntSelect
              size={toolbarView.expanded ? 'small' : undefined}
              variant={toolbarView.expanded ? 'borderless' : undefined}
              aria-label={interfaceCopy('表格单元格边距')}
              title={interfaceCopy('设置整张表格的默认单元格内边距')}
              disabled={formatLocked}
              value={String(selectedTable?.cellMarginsPt?.top ?? '')}
              onChange={(selectedValue) => setTableDefaultCellMargin(Number(selectedValue))}
              options={[
                { value: '', label: <>{interfaceCopy('默认边距')}</>, disabled: true },
                { value: '0', label: <>{interfaceCopy('无内边距')}</> },
                { value: '2', label: <>{interfaceCopy('2 磅')}</> },
                { value: '5', label: <>{interfaceCopy('5 磅')}</> },
                { value: '10', label: <>{interfaceCopy('10 磅')}</> }
              ]}
            />
            <AntSelect
              size={toolbarView.expanded ? 'small' : undefined}
              variant={toolbarView.expanded ? 'borderless' : undefined}
              aria-label={interfaceCopy('表格对齐')}
              disabled={formatLocked}
              value={selectedTable?.align ?? 'left'}
              onChange={(selectedValue) =>
                setTableLayout({ align: selectedValue as 'left' | 'center' | 'right' })
              }
              options={[
                { value: 'left', label: <>{interfaceCopy('左对齐')}</> },
                { value: 'center', label: <>{interfaceCopy('居中')}</> },
                { value: 'right', label: <>{interfaceCopy('右对齐')}</> }
              ]}
            />
            <AntSelect
              size={toolbarView.expanded ? 'small' : undefined}
              variant={toolbarView.expanded ? 'borderless' : undefined}
              aria-label={interfaceCopy('表格宽度')}
              title={interfaceCopy('设置整张表格的宽度')}
              disabled={formatLocked}
              value={tableWidthValue(selectedTable)}
              onChange={(selectedValue) => {
                if (selectedValue === 'auto') setTableWidth({ mode: 'auto' });
                else if (selectedValue === 'full') setTableWidth({ mode: 'full' });
                else if (selectedValue.startsWith('pct:'))
                  setTableWidth({ percent: Number(selectedValue.slice(4)) });
                else if (selectedValue.startsWith('pt:'))
                  setTableWidth({ widthPt: Number(selectedValue.slice(3)) });
              }}
              options={[
                { value: 'auto', label: <>{interfaceCopy('根据内容自动调整')}</> },
                { value: 'full', label: <>{interfaceCopy('适应窗口 · 100%')}</> },
                ...[50, 75].map((percent) => ({
                  value: `pct:${percent}`,
                  label: <>{interfaceCopy('{{v0}}% 宽度', { v0: percent })}</>
                })),
                ...[120, 240, 360].map((width) => ({
                  value: `pt:${width}`,
                  label: <>{interfaceCopy('固定 {{v0}} 磅', { v0: width })}</>
                }))
              ]}
            />
            <AntSelect
              size={toolbarView.expanded ? 'small' : undefined}
              variant={toolbarView.expanded ? 'borderless' : undefined}
              aria-label={interfaceCopy('表格缩进')}
              disabled={formatLocked}
              value={String(selectedTable?.indentPt ?? '')}
              onChange={(selectedValue) => setTableLayout({ indentPt: Number(selectedValue) })}
              options={[
                { value: '', label: <>{interfaceCopy('无缩进')}</>, disabled: true },
                { value: '0', label: <>{interfaceCopy('无缩进')}</> },
                { value: '18', label: <>{interfaceCopy('缩进 18 磅')}</> },
                { value: '36', label: <>{interfaceCopy('缩进 36 磅')}</> },
                { value: '72', label: <>{interfaceCopy('缩进 72 磅')}</> }
              ]}
            />
            <AntSelect
              size={toolbarView.expanded ? 'small' : undefined}
              variant={toolbarView.expanded ? 'borderless' : undefined}
              aria-label={interfaceCopy('单元格宽度')}
              disabled={formatLocked}
              value={
                selectedCellStyle?.widthPt === undefined
                  ? ''
                  : String(Math.round(selectedCellStyle.widthPt))
              }
              onChange={(selectedValue) =>
                setCellStyle({
                  widthPt: selectedValue === '' ? undefined : Number(selectedValue)
                })
              }
              options={[
                { value: '', label: <>{interfaceCopy('自动')}</> },
                ...[36, 72, 108, 144, 216].map((width) => ({
                  value: String(width),
                  label: <>{interfaceCopy('{{v0}} 磅', { v0: width })}</>
                }))
              ]}
            />
            <AntSelect
              size={toolbarView.expanded ? 'small' : undefined}
              variant={toolbarView.expanded ? 'borderless' : undefined}
              aria-label={interfaceCopy('列宽')}
              title={interfaceCopy('设置所在列的网格列宽')}
              disabled={formatLocked || selectedBlock?.column === undefined}
              value={String(
                Math.round(selectedTable?.gridWidthsPt?.[selectedBlock?.column ?? 0] ?? 0) || ''
              )}
              onChange={(selectedValue) => setColumnWidth(Number(selectedValue))}
              options={[48, 72, 96, 120, 168, 240].map((width) => ({
                value: String(width),
                label: <>{interfaceCopy('{{v0}} 磅', { v0: width })}</>
              }))}
            />
            <AntSelect
              size={toolbarView.expanded ? 'small' : undefined}
              variant={toolbarView.expanded ? 'borderless' : undefined}
              aria-label={interfaceCopy('单元格水平对齐')}
              disabled={formatLocked}
              value={
                ['left', 'center', 'right'].includes(String(format.align))
                  ? String(format.align)
                  : 'left'
              }
              onChange={(selectedValue) =>
                setCellStyle({ horizontalAlign: selectedValue as 'left' | 'center' | 'right' })
              }
              options={[
                { value: 'left', label: <>{interfaceCopy('左对齐')}</> },
                { value: 'center', label: <>{interfaceCopy('居中')}</> },
                { value: 'right', label: <>{interfaceCopy('右对齐')}</> }
              ]}
            />
          </div>
          <div className="office-format-section-heading">
            <strong>{interfaceCopy('行属性')}</strong>
            <span>{interfaceCopy('应用于所在行')}</span>
          </div>
          <div className="office-edit-toolbar-group office-word-text-options">
            <TextButton
              type="text"
              aria-label={interfaceCopy('重复标题行')}
              title={interfaceCopy('跨页时在每页顶部重复此行')}
              disabled={formatLocked}
              aria-pressed={Boolean(selectedRowStyle?.repeatHeader)}
              onClick={() => setRowStyle({ repeatHeader: !selectedRowStyle?.repeatHeader })}
            >
              {interfaceCopy('重复标题行')}
            </TextButton>
            <TextButton
              type="text"
              aria-label={interfaceCopy('禁止跨页断行')}
              title={interfaceCopy('保持整行在同一页，不拆分')}
              disabled={formatLocked}
              aria-pressed={Boolean(selectedRowStyle?.cantSplit)}
              onClick={() => setRowStyle({ cantSplit: !selectedRowStyle?.cantSplit })}
            >
              {interfaceCopy('禁止跨页断行')}
            </TextButton>
            <AntSelect
              size={toolbarView.expanded ? 'small' : undefined}
              variant={toolbarView.expanded ? 'borderless' : undefined}
              aria-label={interfaceCopy('行高')}
              title={interfaceCopy('设置所在行的固定行高')}
              disabled={formatLocked}
              value={selectedRowStyle?.heightPt ? String(selectedRowStyle.heightPt) : ''}
              onChange={(selectedValue) =>
                setRowStyle(
                  selectedValue
                    ? { rowHeightPt: Number(selectedValue), heightRule: 'atLeast' }
                    : { rowHeightPt: 0 }
                )
              }
              options={[
                { value: '', label: <>{interfaceCopy('自动')}</> },
                ...[18, 24, 36, 48, 72, 96].map((height) => ({
                  value: String(height),
                  label: <>{interfaceCopy('{{v0}} 磅', { v0: height })}</>
                }))
              ]}
            />
            <AntSelect
              size={toolbarView.expanded ? 'small' : undefined}
              variant={toolbarView.expanded ? 'borderless' : undefined}
              aria-label={interfaceCopy('行高规则')}
              title={interfaceCopy('固定行高时，内容超出是否压缩')}
              disabled={formatLocked || !selectedRowStyle?.heightPt}
              value={selectedRowStyle?.heightRule ?? 'atLeast'}
              onChange={(selectedValue) =>
                setRowStyle({
                  rowHeightPt: selectedRowStyle?.heightPt ?? 0,
                  heightRule: selectedValue
                })
              }
              options={[
                { value: 'atLeast', label: <>{interfaceCopy('最小值')}</> },
                { value: 'exact', label: <>{interfaceCopy('固定值')}</> }
              ]}
            />

            {pendingWholeTableDelete ? (
              <span role="status" className="office-word-table-confirm">
                {interfaceCopy('删除整张表格将丢弃全部单元格内容')}
                <TextButton
                  type="text"
                  size="small"
                  aria-label={interfaceCopy('确认删除表格')}
                  disabled={formatLocked}
                  onClick={deleteTable}
                >
                  {interfaceCopy('确认删除')}
                </TextButton>
                <TextButton
                  type="text"
                  size="small"
                  aria-label={interfaceCopy('取消删除表格')}
                  onClick={() => setPendingWholeTableDelete(false)}
                >
                  {interfaceCopy('取消')}
                </TextButton>
              </span>
            ) : (
              <TextButton
                type="text"
                aria-label={interfaceCopy('删除表格')}
                title={interfaceCopy('删除整张表格及其全部内容')}
                disabled={formatLocked}
                onClick={() => setPendingWholeTableDelete(true)}
              >
                <Trash2 size={14} aria-hidden />
                {interfaceCopy('删除表格')}
              </TextButton>
            )}

            <TextButton
              type="text"
              aria-label={interfaceCopy('拆分表格')}
              title={
                selectedBlock.row
                  ? interfaceCopy('从此行起拆分为第二个表格')
                  : interfaceCopy('第一行之上没有内容，无法从此处拆分')
              }
              disabled={formatLocked || !selectedBlock.row}
              onClick={splitTable}
            >
              {interfaceCopy('拆分表格')}
            </TextButton>
            <TextButton
              type="text"
              aria-label={interfaceCopy('表格转换成文本')}
              title={interfaceCopy('把整张表格转为以制表符分隔的段落')}
              disabled={formatLocked}
              onClick={convertTableToText}
            >
              {interfaceCopy('表格转换成文本')}
            </TextButton>
          </div>
          <div className="office-format-section-heading">
            <strong>{interfaceCopy('行和列')}</strong>
            <span>{interfaceCopy('插入或删除表格行、列')}</span>
          </div>
          <div className="office-edit-toolbar-group office-word-text-options">
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('上方插入行')}
              title={interfaceCopy('在所在行上方插入一个空行')}
              disabled={formatLocked}
              onClick={() =>
                runTableStructure({ type: 'insertTableRow', atRow: selectedBlock?.row })
              }
            >
              <Rows3 size={14} aria-hidden />
              {interfaceCopy('上方插入行')}
            </TextButton>
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('下方插入行')}
              title={interfaceCopy('在所在行下方插入一个空行')}
              disabled={formatLocked}
              onClick={() =>
                runTableStructure({
                  type: 'insertTableRow',
                  atRow: (selectedBlock?.row ?? 0) + 1
                })
              }
            >
              <Rows3 size={14} aria-hidden />
              {interfaceCopy('下方插入行')}
            </TextButton>
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('删除本行')}
              title={interfaceCopy('删除所在行')}
              disabled={formatLocked || (selectedTable?.rows ?? 0) <= 1}
              onClick={() => requestTableDelete('row', selectedBlock?.row ?? 0)}
            >
              <Trash2 size={14} aria-hidden />
              {interfaceCopy('删除本行')}
            </TextButton>
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('左侧插入列')}
              title={interfaceCopy('在所在列左侧插入一个空列')}
              disabled={formatLocked}
              onClick={() =>
                runTableStructure({ type: 'insertTableColumn', atColumn: selectedBlock?.column })
              }
            >
              <Columns3 size={14} aria-hidden />
              {interfaceCopy('左侧插入列')}
            </TextButton>
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('右侧插入列')}
              title={interfaceCopy('在所在列右侧插入一个空列')}
              disabled={formatLocked}
              onClick={() =>
                runTableStructure({
                  type: 'insertTableColumn',
                  atColumn: (selectedBlock?.column ?? 0) + 1
                })
              }
            >
              <Columns3 size={14} aria-hidden />
              {interfaceCopy('右侧插入列')}
            </TextButton>
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('删除本列')}
              title={interfaceCopy('删除所在列')}
              disabled={formatLocked || (selectedTable?.columns ?? 0) <= 1}
              onClick={() => requestTableDelete('column', selectedBlock?.column ?? 0)}
            >
              <Trash2 size={14} aria-hidden />
              {interfaceCopy('删除本列')}
            </TextButton>
          </div>
          {pendingTableDelete ? (
            <div className="office-word-table-confirm" role="status">
              <span>
                {interfaceCopy('{{v0}}将丢弃 {{v1}} 个非空单元格', {
                  v0:
                    pendingTableDelete.kind === 'row'
                      ? interfaceCopy('删除本行')
                      : interfaceCopy('删除本列'),
                  v1: String(pendingTableDelete.nonEmpty)
                })}
              </span>
              <TextButton
                type="text"
                size="small"
                aria-label={interfaceCopy('确认删除')}
                disabled={formatLocked}
                onClick={() =>
                  runTableStructure(
                    pendingTableDelete.kind === 'row'
                      ? { type: 'deleteTableRow', row: pendingTableDelete.index }
                      : { type: 'deleteTableColumn', column: pendingTableDelete.index }
                  )
                }
              >
                {interfaceCopy('确认删除')}
              </TextButton>
              <TextButton
                type="text"
                size="small"
                aria-label={interfaceCopy('取消删除')}
                onClick={() => setPendingTableDelete(undefined)}
              >
                {interfaceCopy('取消')}
              </TextButton>
            </div>
          ) : null}
        </section>
      ) : null}
      <section className="office-word-style-gallery" aria-label={interfaceCopy('样式库')}>
        <div className="office-word-style-samples">
          {/* The gallery applies the same paragraph styles as the dropdown, so a
              heading is one click away instead of three. Only styles the
              document actually declares are offered; unknown names would fail. */}
          {styleChoices.map((choice) => {
            const activeStyle =
              !selectionStyle.mixed.has('style') &&
              (format.style ?? selectedBlock?.style ?? 'Normal') === choice.id;
            return (
              <TextButton
                type="text"
                key={choice.id}
                aria-pressed={activeStyle}
                title={
                  formatLocked || !selectedBlock
                    ? interfaceCopy('{{v0}} · 请先选择段落', { v0: choice.label })
                    : interfaceCopy('{{v0}} · 应用段落样式', { v0: choice.label })
                }
                disabled={formatLocked || !selectedBlock}
                onClick={() => setFormat({ style: choice.id })}
              >
                {choice.label}
              </TextButton>
            );
          })}
        </div>
        <TextButton
          type="text"
          size="small"
          aria-label={interfaceCopy('样式窗格')}
          aria-pressed={stylePaneOpen}
          title={interfaceCopy('显示或隐藏文档中所有段落样式的列表')}
          disabled={!styleChoices.length}
          onClick={() => setStylePaneOpen((open) => !open)}
        >
          <PanelRight size={14} />
        </TextButton>
        <TextButton
          type="text"
          size="small"
          aria-label={interfaceCopy('打印')}
          title={interfaceCopy('打印预览')}
          aria-haspopup="dialog"
          onClick={() => setWordPrinting(true)}
        >
          <Printer size={14} />
        </TextButton>
      </section>
      <div className="office-word-format-footer">
        {onReferenceSelection && !multiSelection.length ? (
          <TextButton
            type="text"
            disabled={locked || !selected}
            className="office-word-ai-action"
            onClick={async () => {
              const blockId = selected;
              const selectedRange = textRange.count ? { ...textRange } : undefined;
              const expectedText = selectedText;
              const saved = await session.prepareAgentReference();
              const savedBlocks = saved?.result?.inspect?.blocks ?? [];
              const block = savedBlocks.find((item) => item.blockId === blockId);
              if (!saved || !block || (selectedRange && block.text !== expectedText)) return;
              const quotedText = selectedRange
                ? [...expectedText]
                    .slice(selectedRange.start, selectedRange.start + selectedRange.count)
                    .join('')
                : block.text;
              onReferenceSelection(
                {
                  documentId: saved.documentId,
                  version: saved.version,
                  digest: saved.digest,
                  format: 'docx',
                  name: saved.name || session.document?.name || 'Word 文档',
                  blockId,
                  ...(selectedRange
                    ? {
                        startCharacter: selectedRange.start,
                        endCharacter: selectedRange.start + selectedRange.count
                      }
                    : {}),
                  label: `${wordParagraphLabel(blockId, savedBlocks)} · ${(quotedText || '空段落').slice(0, 36)}`
                },
                []
              );
            }}
          >
            <Sparkles size={14} aria-hidden />
            {textRange.count ? interfaceCopy('引用选中文字') : interfaceCopy('交给 AI · 当前段落')}
          </TextButton>
        ) : null}

        {!toolbarView.expanded ? (
          <TextButton
            type="text"
            onClick={() => {
              focusFormatToggle.current = false;
              setFormatMenuOpen(false);
              setToolbarView({ expanded: true });
            }}
          >
            <PanelTop size={14} aria-hidden />
            {interfaceCopy('展开工具栏')}
          </TextButton>
        ) : null}
      </div>
    </div>
  );
  const pictureTool = selectedBlock ? (
    <OfficeWordInsertPicture
      session={session}
      block={selectedBlock}
      text={selectedText}
      start={textRange.start}
      disabled={locked || Boolean(selectedBlock.hasHyperlinks)}
      onBusy={setImageUpload}
    />
  ) : (
    <TextButton type="text" disabled>
      <ImagePlus size={14} />
      {interfaceCopy('图片')}
    </TextButton>
  );
  const tableTool = (
    <Popover
      trigger="click"
      placement="bottomLeft"
      content={
        <div
          className="office-word-table-popover"
          role="group"
          aria-label={interfaceCopy('插入表格设置')}
        >
          <label>
            {interfaceCopy('行')}
            <TextInput
              type="number"
              aria-label={interfaceCopy('插入表格行数')}
              min={1}
              max={20}
              value={tableRows}
              onChange={(event) => setTableRows(Number(event.target.value))}
            />
          </label>
          <label>
            {interfaceCopy('列')}
            <TextInput
              type="number"
              aria-label={interfaceCopy('插入表格列数')}
              min={1}
              max={10}
              value={tableColumns}
              onChange={(event) => setTableColumns(Number(event.target.value))}
            />
          </label>
          <TextButton
            autoInsertSpace={false}
            htmlType="button"
            disabled={
              locked ||
              session.dirty ||
              Boolean(selectedBlock && selectedBlock.type !== 'paragraph') ||
              !Number.isInteger(tableRows) ||
              tableRows < 1 ||
              tableRows > 20 ||
              !Number.isInteger(tableColumns) ||
              tableColumns < 1 ||
              tableColumns > 10
            }
            onClick={() =>
              void session.run('transact', {
                commands: [
                  {
                    type: 'insertTable',
                    rows: tableRows,
                    columns: tableColumns,
                    ...(selected ? { afterBlockId: selected } : {})
                  }
                ]
              })
            }
            type="text"
          >
            {interfaceCopy('插入表格')}
          </TextButton>
        </div>
      }
    >
      <TextButton type="text" onMouseDown={(event) => event.preventDefault()}>
        <Table2 size={14} />
        {interfaceCopy('表格')}
        <ChevronDown size={12} />
      </TextButton>
    </Popover>
  );
  const dividerTool = (
    <TextButton
      type="text"
      disabled={pageBreakUnavailable}
      title={interfaceCopy('在下方插入一条水平分隔线')}
      onMouseDown={(event) => event.preventDefault()}
      onClick={insertDivider}
    >
      <Minus size={15} aria-hidden />
      {interfaceCopy('分隔线')}
    </TextButton>
  );
  const shapeTool = (
    <OfficeShapeGallery
      inline
      disabled={pageBreakUnavailable}
      onInsert={(preset) => insertShape(preset)}
    />
  );
  const textBoxTool = (
    <TextButton
      type="text"
      disabled={pageBreakUnavailable}
      title={interfaceCopy('在当前段落后插入文本框')}
      onMouseDown={(event) => event.preventDefault()}
      onClick={openTextBox}
    >
      <TextCursorInput size={15} aria-hidden />
      {interfaceCopy('文本框')}
    </TextButton>
  );
  const tocTool = (
    <TextButton
      type="text"
      disabled={tocUnavailable}
      title={
        tocUnavailable
          ? hasTableOfContents
            ? interfaceCopy('文档已有目录，请使用「更新目录」')
            : interfaceCopy('将段落设为标题样式后即可插入目录')
          : interfaceCopy('为标题生成可点击跳转的文档目录')
      }
      onMouseDown={(event) => event.preventDefault()}
      onClick={insertToc}
    >
      <List size={15} aria-hidden />
      {interfaceCopy('文档目录')}
    </TextButton>
  );
  // Settings only make sense once a TOC exists; the dialog rebuilds it in place.
  const tocSettingsTool =
    hasTableOfContents && !formatLocked && !locked && active ? (
      <TextButton
        type="text"
        title={interfaceCopy('选择目录显示的标题层级')}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setTocSettingsOpen(true)}
      >
        <Settings2 size={15} aria-hidden />
        {interfaceCopy('设置目录')}
      </TextButton>
    ) : undefined;
  const pageNumberTool = (
    <TextButton
      type="text"
      disabled={pageNumberUnavailable}
      title={
        pageNumberUnavailable
          ? interfaceCopy('文档就绪后可插入页码')
          : hasPageNumber('footer')
            ? interfaceCopy('取消页脚自动页码')
            : interfaceCopy('在页脚居中插入自动页码')
      }
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => togglePageNumber('footer')}
    >
      <Hash size={15} aria-hidden />
      {hasPageNumber('footer') ? interfaceCopy('取消页脚') : interfaceCopy('设置页脚')}
    </TextButton>
  );
  const pageNumberHeaderTool = (
    <TextButton
      type="text"
      disabled={pageNumberUnavailable}
      title={
        pageNumberUnavailable
          ? interfaceCopy('文档就绪后可插入页码')
          : hasPageNumber('header')
            ? interfaceCopy('取消页眉自动页码')
            : interfaceCopy('在页眉居中插入自动页码')
      }
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => togglePageNumber('header')}
    >
      <Hash size={15} aria-hidden />
      {hasPageNumber('header') ? interfaceCopy('取消页眉') : interfaceCopy('设置页眉')}
    </TextButton>
  );
  // "当前位置" inserts an automatic PAGE field at the caret in the body, like
  // Word's Page Number > Current Position. It needs an editable body paragraph.
  const pageFieldUnavailable =
    pageNumberUnavailable ||
    !selectedBlock ||
    selectedBlock.type !== 'paragraph' ||
    Boolean(selectedBlock.table) ||
    selectedBlock.editable === false ||
    Boolean(selectedBlock.truncated) ||
    multiSelection.length > 1;
  const insertPageFieldAtCaret = () => {
    if (pageFieldUnavailable || !selectedBlock || !session.document) return;
    cancelPainter();
    setSplittingParagraph(true);
    const paragraphText = wordDraftText(selectedBlock, session.values);
    void session
      .run('transact', {
        commands: [
          {
            type: 'insertPageField',
            blockId: selectedBlock.blockId,
            at: textRange.start,
            expectedText: paragraphText
          }
        ]
      })
      .then((saved) => {
        if (!saved) pendingParagraphFocus.current = undefined;
        setSplittingParagraph(false);
      });
  };
  const pageNumberCurrentTool = (
    <TextButton
      type="text"
      disabled={pageFieldUnavailable}
      title={
        pageFieldUnavailable
          ? interfaceCopy('请将光标置于可编辑的正文段落')
          : interfaceCopy('在光标处插入自动页码')
      }
      onMouseDown={(event) => event.preventDefault()}
      onClick={insertPageFieldAtCaret}
    >
      <Hash size={15} aria-hidden />
      {interfaceCopy('当前位置')}
    </TextButton>
  );
  const storyTool = (target: 'header' | 'footer') => (
    <TextButton
      type="text"
      disabled={pageNumberUnavailable}
      title={
        pageNumberUnavailable
          ? interfaceCopy('文档就绪后可编辑{{v0}}', {
              v0: target === 'header' ? interfaceCopy('页眉') : interfaceCopy('页脚')
            })
          : interfaceCopy('追加一行文字到默认{{v0}}', {
              v0: target === 'header' ? interfaceCopy('页眉') : interfaceCopy('页脚')
            })
      }
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        if (!pageNumberUnavailable) setStoryDialog(target);
      }}
    >
      {target === 'header' ? interfaceCopy('插入页眉') : interfaceCopy('插入页脚')}
    </TextButton>
  );
  const headerTool = storyTool('header');
  const footerTool = storyTool('footer');
  const columnBreakTool = (
    <TextButton
      type="text"
      title={
        pageBreakUnavailable
          ? interfaceCopy('请将光标放在可编辑的正文段落中')
          : interfaceCopy('让后续文字从下一栏开始 · 需先把所在节设为多栏')
      }
      disabled={pageBreakUnavailable}
      onMouseDown={(event) => event.preventDefault()}
      onClick={insertColumnBreak}
    >
      {interfaceCopy('分栏符')}
    </TextButton>
  );
  // Every section break entry states why it cannot run, the way the page and
  // column break entries already do; the caret reason is the same one.
  const sectionBreakToolFor = (
    breakType: 'nextPage' | 'continuous' | 'evenPage' | 'oddPage',
    label: string,
    enabledTitle: string
  ) => (
    <TextButton
      type="text"
      title={
        sectionBreakUnavailable
          ? interfaceCopy('请将光标放在可编辑的正文段落中')
          : interfaceCopy(enabledTitle)
      }
      disabled={sectionBreakUnavailable}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => insertSectionBreak(breakType)}
    >
      {interfaceCopy(label)}
    </TextButton>
  );
  const sectionBreakTool: Partial<
    Record<'nextPage' | 'continuous' | 'evenPage' | 'oddPage', ReactNode>
  > = {
    nextPage: sectionBreakToolFor('nextPage', '下一页分节符', '从下一页开始新的一节'),
    continuous: sectionBreakToolFor('continuous', '连续分节符', '在同一页开启新的一节'),
    evenPage: sectionBreakToolFor('evenPage', '偶数页分节符', '从下一个偶数页开始新的一节'),
    oddPage: sectionBreakToolFor('oddPage', '奇数页分节符', '从下一个奇数页开始新的一节')
  };
  const insertTools = (
    <OfficeWordInsertPanel
      items={wordInsertItems({
        pictureTool,
        shapeTool,
        textBoxTool,
        tableTool,
        footnoteTool,
        endnoteTool,
        locateNoteTool,
        linkTool: (
          <TextButton
            type="text"
            disabled={formatLocked || Boolean(selectedImage) || multiSelection.length > 1}
            onMouseDown={(event) => event.preventDefault()}
            onClick={openLink}
          >
            <Link2 size={15} />
            {interfaceCopy('链接')}
          </TextButton>
        ),
        symbolTool: (
          <TextButton
            type="text"
            disabled={symbolUnavailable}
            onMouseDown={(event) => event.preventDefault()}
            onClick={openSymbol}
          >
            <Omega size={15} />
            {interfaceCopy('符号')}
          </TextButton>
        ),
        bookmarkTool: (
          <TextButton
            type="text"
            disabled={bookmarkUnavailable}
            onMouseDown={(event) => event.preventDefault()}
            onClick={openBookmark}
          >
            <Bookmark size={15} />
            {interfaceCopy('书签')}
          </TextButton>
        ),
        commentTool: (
          <TextButton
            type="text"
            disabled={commentUnavailable}
            onMouseDown={(event) => event.preventDefault()}
            onClick={insertComment}
          >
            <MessageSquarePlus size={15} />
            {interfaceCopy('批注')}
          </TextButton>
        ),
        pageBreakTool: (
          <TextButton
            type="text"
            disabled={pageBreakUnavailable}
            onMouseDown={(event) => event.preventDefault()}
            onClick={insertPageBreak}
          >
            {interfaceCopy('分页符')}
          </TextButton>
        ),
        columnBreakTool,
        sectionBreakTool,
        breakUnavailableReason: pageBreakUnavailable
          ? interfaceCopy('请将光标放在可编辑的正文段落中')
          : undefined,
        dividerTool,
        tocTool,
        pageNumberTool,
        pageNumberHeaderTool,
        pageNumberCurrentTool,
        headerTool,
        footerTool
      })}
    />
  );
  const renderedTables = new Set<string>();
  return (
    <div
      className={`office-word-editor office-content-surface${formatPainter ? ' is-format-painting' : ''}`}
      data-office-document-id={session.document?.documentId}
      data-office-active={active}
      ref={wordRoot}
      onBeforeInputCapture={() => {
        if (painterRef.current) cancelPainter();
      }}
      onCompositionStartCapture={() => {
        if (painterRef.current) cancelPainter();
      }}
      onMouseUp={(event) => {
        if (event.button === 0) paintSelection(event.target);
      }}
      onKeyUp={(event) => {
        if (!event.nativeEvent.isComposing && event.key === 'Shift') paintSelection(event.target);
      }}
      onPasteCapture={(event) => {
        const replacement = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
        if (replacement && replaceSelectedParagraphs(undefined, replacement)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onCutCapture={(event) => {
        if (replaceSelectedParagraphs(event)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onKeyDownCapture={(event) => {
        if (
          !event.nativeEvent.isComposing &&
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          !event.shiftKey &&
          event.key === 'Enter' &&
          (event.target as HTMLElement).closest('[data-office-block] [role="textbox"]')
        ) {
          event.preventDefault();
          event.stopPropagation();
          insertPageBreak();
          return;
        }
        if (
          !event.nativeEvent.isComposing &&
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          event.key.toLowerCase() === 'k' &&
          (event.target as HTMLElement).closest('[data-office-block] [role="textbox"]')
        ) {
          event.preventDefault();
          event.stopPropagation();
          openLink();
          return;
        }
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && painterRef.current) {
          event.preventDefault();
          event.stopPropagation();
          cancelPainter();
          return;
        }
        if (
          !event.nativeEvent.isComposing &&
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          ['z', 'y'].includes(event.key.toLowerCase()) &&
          (event.target as HTMLElement).closest('[data-office-block] [role="textbox"]')
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (active && !locked && !replacingSelectionRef.current) {
            updateTypingIntent();
            void (event.shiftKey || event.key.toLowerCase() === 'y'
              ? session.redo()
              : session.undo());
          }
          return;
        }
        if (
          !event.nativeEvent.isComposing &&
          event.key === 'Enter' &&
          !event.shiftKey &&
          (event.target as HTMLElement).closest('[data-office-block]') &&
          replaceSelectedParagraphs(undefined, '\n')
        ) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (
          !event.nativeEvent.isComposing &&
          ['Backspace', 'Delete'].includes(event.key) &&
          (event.target as HTMLElement).closest('[data-office-block]') &&
          replaceSelectedParagraphs()
        ) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (
          !multiValid ||
          !(event.metaKey || event.ctrlKey) ||
          event.altKey ||
          !['b', 'i', 'u'].includes(event.key.toLowerCase()) ||
          !(event.target as HTMLElement).closest('[data-office-block]')
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        const field = ({ b: 'bold', i: 'italic', u: 'underline' } as const)[
          event.key.toLowerCase() as 'b' | 'i' | 'u'
        ];
        setRun({ [field]: !format[field] });
      }}
    >
      {selectionEditError ? (
        <StatusNotice
          as="p"
          tone="error"
          role="status"
          className="office-annotation-feedback is-warning"
        >
          {selectionEditError}
        </StatusNotice>
      ) : null}
      <OfficeWordSelectionActions
        root={wordRoot}
        blocks={blocks}
        onTextSelection={(parts) => {
          if (parts.length) setSelectionEditError('');
          const next =
            parts.length > 1
              ? parts.map((part) => ({
                  ...part,
                  blockText: wordDraftText(
                    blocks.find((block) => block.blockId === part.blockId),
                    session.values
                  )
                }))
              : [];
          setMultiSelection((previous) =>
            JSON.stringify(previous) === JSON.stringify(next) ? previous : next
          );
          if (next.length) {
            updateTypingIntent();
            setSelection({ blockId: '' });
          }
        }}
        revision={`${session.document?.documentId}:${session.document?.version}:${session.document?.digest}`}
        locked={locked}
        dirty={session.dirty}
        commentRequest={commentRequest}
        annotations={commentsVisible ? annotations : []}
        submittedAnnotationIds={submittedAnnotationIds}
        proposalReviewScopes={proposalReviewScopes}
        selectionForTarget={selectionForTarget}
        onAddAnnotation={onAddAnnotation}
        onUpdateAnnotation={onUpdateAnnotation}
        onRebindAnnotation={onRebindAnnotation}
        onDeleteAnnotation={onDeleteAnnotation}
        onReferenceSelection={onReferenceSelection}
        onReferenceSelections={onReferenceSelections}
      />
      <OfficeWordTools
        dividerTool={dividerTool}
        tocTool={tocTool}
        updateTocTool={updateTocTool}
        hasTableOfContents={hasTableOfContents}
        tocSettingsTool={tocSettingsTool}
        onInsertCaption={openCaption}
        captionUnavailable={captionUnavailable}
        onInsertDivider={insertDivider}
        dividerUnavailable={pageBreakUnavailable}
        pageNumberTool={pageNumberTool}
        pageNumberHeaderTool={pageNumberHeaderTool}
        pageNumberCurrentTool={pageNumberCurrentTool}
        headerTool={headerTool}
        footerTool={footerTool}
        zoom={zoom}
        onZoom={onZoom}
        fitWidth={fitWidth}
        onFitWidth={onFitWidth}
        fullscreen={wordFullscreen}
        onToggleFullscreen={toggleWordFullscreen}
        onPresent={() => setWordPresenting(true)}
        presentDisabled={Boolean(session.dirty)}
        viewLayout={wordLayout}
        onViewLayout={(layout) => setReading((current) => ({ ...current, layout }))}
        comments={commentsVisible}
        onToggleComments={toggleComments}
        ruler={rulerVisible}
        onToggleRuler={toggleRuler}
        onInsertFootnote={() => openNote('footnote')}
        onInsertEndnote={() => openNote('endnote')}
        onNavigateNote={navigateNote}
        stylePane={{
          open: stylePaneOpen,
          styles: styleChoices,
          onPick: (id) => setFormat({ style: id })
        }}
        noteNavigation={{
          footnote: noteIndex.anchors.footnote.length > 0,
          endnote: noteIndex.anchors.endnote.length > 0
        }}
        pageBreakTool={
          <TextButton
            type="text"
            title={
              pageBreakUnavailable
                ? interfaceCopy('请将光标放在可编辑的正文段落中')
                : interfaceCopy('在当前位置分页 · Ctrl/⌘+Enter')
            }
            disabled={pageBreakUnavailable}
            onMouseDown={(event) => event.preventDefault()}
            onClick={insertPageBreak}
          >
            <FileText size={15} />
            {interfaceCopy('分页符')}
          </TextButton>
        }
        columnBreakTool={columnBreakTool}
        sectionBreakTool={sectionBreakTool}
        breakUnavailableReason={
          pageBreakUnavailable ? interfaceCopy('请将光标放在可编辑的正文段落中') : undefined
        }
        linkTools={
          <TextButton
            type="text"
            title={interfaceCopy('插入或编辑链接 · Ctrl/⌘+K')}
            disabled={formatLocked || Boolean(selectedImage) || multiSelection.length > 1}
            onMouseDown={(event) => event.preventDefault()}
            onClick={openLink}
          >
            <Link2 size={15} />
            {interfaceCopy('链接')}
          </TextButton>
        }
        symbolTool={
          <TextButton
            type="text"
            title={interfaceCopy('插入符号')}
            disabled={symbolUnavailable}
            onMouseDown={(event) => event.preventDefault()}
            onClick={openSymbol}
          >
            <Omega size={15} />
            {interfaceCopy('符号')}
          </TextButton>
        }
        bookmarkTool={
          <TextButton
            type="text"
            title={
              bookmarkUnavailable
                ? interfaceCopy('请将光标放在可编辑的正文段落中')
                : interfaceCopy('在光标或选区处插入书签')
            }
            disabled={bookmarkUnavailable}
            onMouseDown={(event) => event.preventDefault()}
            onClick={openBookmark}
          >
            <Bookmark size={15} />
            {interfaceCopy('书签')}
          </TextButton>
        }
        commentTool={
          <TextButton
            type="text"
            title={
              commentUnavailable
                ? interfaceCopy('请先选中可批注的正文文字')
                : interfaceCopy('为选中文字添加批注 · Ctrl+Alt+M')
            }
            disabled={commentUnavailable}
            onMouseDown={(event) => event.preventDefault()}
            onClick={insertComment}
          >
            <MessageSquarePlus size={15} />
            {interfaceCopy('批注')}
          </TextButton>
        }
        toolbarToggle={
          <Dropdown
            trigger={['click']}
            onOpenChange={(open) => {
              if (!open) return;
              const selection = window.getSelection();
              const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
              toolbarSelection.current =
                range && wordRoot.current?.contains(range.commonAncestorContainer)
                  ? range.cloneRange()
                  : null;
            }}
            popupRender={(menu) => (
              <div onMouseDown={(event) => event.preventDefault()}>{menu}</div>
            )}

            menu={{
              selectable: true,
              selectedKeys: [
                toolbarView.hidden ? 'hidden' : toolbarView.expanded ? 'professional' : 'simple'
              ],
              items: [
                { key: 'simple', label: interfaceCopy('简约工具栏') },
                { key: 'professional', label: interfaceCopy('专业工具栏') },
                { key: 'hidden', label: interfaceCopy('隐藏工具栏') }
              ],
              onClick: ({ key }) => {
                focusFormatToggle.current = true;
                setFormatMenuOpen(false);
                setToolbarView({ expanded: key === 'professional', hidden: key === 'hidden' });
              }
            }}
          >
            <TextButton
              type="text"
              size="small"
              ref={formatToggle}
              aria-label={interfaceCopy('工具栏切换')}
              title={interfaceCopy('工具栏切换')}
              aria-controls={toolbarView.expanded ? formatPanelId : undefined}
              onMouseDown={(event) => event.preventDefault()}
            >
              {toolbarView.expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </TextButton>
          </Dropdown>
        }
        toolbarNotice={
          formatPainter ? (
            <StatusNotice
              as="span"
              tone="info"
              role="status"
              className="office-format-painter-notice"
            >
              {formatPainter.repeat ? interfaceCopy('连续格式刷') : interfaceCopy('格式刷')}
              {interfaceCopy('：选择目标文字应用 · Esc 取消')}
              <TextButton
                type="text"
                size="small"
                aria-pressed={formatPainter.repeat}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const current = painterRef.current;
                  if (!current) return;
                  const next = { ...current, repeat: !current.repeat };
                  painterRef.current = next;
                  setFormatPainter(next);
                }}
              >
                {interfaceCopy('连续使用')}
              </TextButton>
              <TextButton
                type="text"
                size="small"
                onMouseDown={(event) => event.preventDefault()}
                onClick={cancelPainter}
              >
                {interfaceCopy('取消')}
              </TextButton>
            </StatusNotice>
          ) : undefined
        }
        pictureTool={pictureTool}
        shapeTool={shapeTool}
        textBoxTool={textBoxTool}
        tableTool={tableTool}
        expanded={toolbarView.expanded}
        hidden={toolbarView.hidden}
        expandedPanelId={formatPanelId}
        expandedToolbar={toolbarView.expanded && !selectedImage ? formatPanel : undefined}
        toolbarMore={
          !selectedImage ? (
            <OfficeToolbarPopover
              open={formatMenuOpen}
              onOpenChange={setFormatMenuOpen}
              trigger={(open) => (
                <TextButton
                  type="text"
                  size="small"
                  aria-label={interfaceCopy('更多段落格式')}
                  title={interfaceCopy('更多功能')}
                  aria-expanded={open}
                  aria-controls={open ? formatPanelId : undefined}
                  onMouseDown={(event) => event.preventDefault()}
                >
                  ···
                </TextButton>
              )}
            >
              <OfficeWordCompactOverflow
                id={formatPanelId}
                onParagraphSettings={() => openWordSettings('paragraph')}
                selectors={compactFormatsInMenu ? compactFormatSelectors : undefined}
                font={
                  !showCompactFont ? (
                    <>
                      {wordToolbarWidth < 700 ? compactFontSizeTools : null}
                      {compactTextTools}
                    </>
                  ) : undefined
                }
                fontMore={!showCompactFont ? compactFontMore : undefined}
                paragraph={!showCompactParagraph ? compactParagraphTools : undefined}
                format={format}
                mixed={selectionStyle.mixed}
                disabled={Boolean(formatLocked)}
                onChange={setFormat}
                onPrint={() => setWordPrinting(true)}
              />
            </OfficeToolbarPopover>
          ) : undefined
        }
        statusActionsContainer={statusActionsContainer}
        toolbar={
          <>
            {selectedImage && imageBlock ? (
              <OfficeWordPictureTools
                session={session}
                block={imageBlock}
                image={selectedImage}
                disabled={locked}
                onBusy={setImageUpload}
                onClose={() => setImageTarget(undefined)}
              />
            ) : null}
            {!selectedImage ? (
              <div
                className="office-edit-toolbar office-context-actions office-word-format-actions office-hover-actions"
                aria-label={interfaceCopy('文档编辑工具')}
                role="toolbar"
                onMouseDown={(event) => {
                  if ((event.target as HTMLElement).closest('button')) event.preventDefault();
                }}
              >
                <OfficeSuiteToolbar
                  section="history"
                  session={session}
                  zoom={100}
                  onZoom={() => {}}
                />
                <TextButton
                  type="text"
                  size="small"
                  aria-label={interfaceCopy('格式刷')}
                  aria-pressed={Boolean(formatPainter)}
                  title={
                    formatPainter
                      ? interfaceCopy('格式刷已开启 · 选择目标文字应用，Esc 取消')
                      : interfaceCopy('格式刷 · 复制起始文字格式，单击刷一次，双击连续刷')
                  }
                  disabled={!formatPainter && (formatLocked || Boolean(selectedImage))}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    if (event.detail > 1) return;
                    if (painterRef.current) cancelPainter();
                    else copyFormat();
                  }}
                  onDoubleClick={() => copyFormat(true)}
                >
                  <PaintRoller size={15} />
                </TextButton>
                <TextButton
                  type="text"
                  htmlType="button"
                  aria-label={interfaceCopy('清除格式')}
                  title={interfaceCopy('清除文字格式 · {{v0}} · 保留段落布局', { v0: formatScope })}
                  disabled={formatLocked}
                  onClick={() => setRun({ clearFormatting: true })}
                >
                  <Eraser size={15} />
                </TextButton>
                <OfficeToolbarPopover
                  placement="bottomLeft"
                  trigger={(open) => (
                    <TextButton
                      type="text"
                      size="small"
                      aria-label={interfaceCopy('插入')}
                      aria-expanded={open}
                      title={interfaceCopy('插入')}
                      className="office-toolbar-menu-trigger"
                    >
                      <Plus size={14} />
                      <span className="office-toolbar-command-label">{interfaceCopy('插入')}</span>
                      <ChevronDown size={12} />
                    </TextButton>
                  )}
                >
                  {insertTools}
                </OfficeToolbarPopover>
                {!toolbarView.expanded && compactFormatsInMenu ? null : compactFormatSelectors}
                {!toolbarView.expanded && wordToolbarWidth < 700 ? null : compactFontSizeTools}
                <OfficeWordCompactTools
                  font={showCompactFont ? compactTextTools : undefined}
                  fontMore={compactFontMore}
                  paragraph={showCompactParagraph ? compactParagraphTools : undefined}
                />
              </div>
            ) : null}
          </>
        }
        session={session}
        activeBlock={selected}
        onFocusBlock={focusBlock}
      >
        <div
          ref={wordPages}
          className={`office-word-pages is-${wordLayout}`}
          onClick={(event) => {
            // A click on an internal #bookmark link jumps to the heading that
            // carries that bookmark, then focuses it for continued editing.
            const anchor = (event.target as Element | null)?.closest<HTMLElement>(
              '[data-word-anchor]'
            );
            const target = anchor?.dataset.wordAnchor;
            if (!target?.startsWith('#')) return;
            const name = target.slice(1);
            const owner = blocks.find((block) =>
              block.bookmarks?.some((bookmark) => bookmark.name === name)
            );
            if (!owner) return;
            event.preventDefault();
            const node = [
              ...(wordRoot.current?.querySelectorAll<HTMLElement>('[data-office-block]') ?? [])
            ].find((item) => item.dataset.officeBlock === owner.blockId);
            node?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
            node?.querySelector<HTMLElement>('[role="textbox"]')?.focus();
          }}
          onScroll={(event) => {
            if (!wordScrollRestored()) return;
            const { scrollTop: top, scrollLeft: left } = event.currentTarget;
            setReading((current) =>
              current.scroll.top === top && current.scroll.left === left
                ? current
                : { ...current, scroll: { top, left } }
            );
          }}
          style={fitWidth ? ({ '--office-document-zoom': fittedZoom } as CSSProperties) : undefined}
        >
          {rulerVisible ? (
            <OfficeWordRuler
              widthPt={pageWidthPt}
              marginLeftPt={session.document?.result?.inspect?.pageLayout?.marginLeftPt ?? 90}
              marginRightPt={session.document?.result?.inspect?.pageLayout?.marginRightPt ?? 90}
            />
          ) : null}
          {officeWordPages(blocks).map((pageBlocks, pageIndex) => {
            // The binding gutter widens the inside margin; mirror margins keep
            // the inside edge on the binding side (odd pages left, even right),
            // matching the presentation paper.
            const layout = session.document?.result?.inspect?.pageLayout;
            const marginLeft = layout?.marginLeftPt ?? 90;
            const marginRight = layout?.marginRightPt ?? 90;
            const gutter = layout?.gutterPt ?? 0;
            const mirrored = Boolean(layout?.mirrorMargins) && (pageIndex + 1) % 2 === 0;
            return (
              <article
                key={pageIndex}
                className="office-word-paper"
                aria-label={interfaceCopy('文档第 {{v0}} 页', { v0: pageIndex + 1 })}
                style={{
                  // Web layout drops the fixed page box so text reflows to the sheet.
                  width: wordLayout === 'web' ? undefined : inspectWordWidth(session),
                  minHeight: wordLayout === 'web' ? 0 : `${layout?.heightPt ?? 841.9}pt`,
                  paddingTop: `${layout?.marginTopPt ?? 72}pt`,
                  paddingBottom: `${layout?.marginBottomPt ?? 72}pt`,
                  paddingLeft: `${mirrored ? marginRight : marginLeft + gutter}pt`,
                  paddingRight: `${mirrored ? marginLeft + gutter : marginRight}pt`,
                  background: session.document?.result?.inspect?.documentBackground,
                  // A page border frames every edge just inside the page edge; an
                  // inset outline keeps it out of the text margin, matching the
                  // presentation paper. Web layout drops the page box, so skip it.
                  ...(wordLayout !== 'web' &&
                  session.document?.result?.inspect?.pageLayout?.pageBorder === 'box'
                    ? { outline: '1px solid currentColor', outlineOffset: '-8px' }
                    : {})
                }}
              >
                <OfficeWordPageStory
                  kind="header"
                  label={interfaceCopy('页眉')}
                  paragraphs={
                    (wordSectionFirst[pageIndex]
                      ? session.document?.result?.inspect?.pageStories?.[
                          pageBlocks[0]?.sectionIndex ?? 0
                        ]?.firstHeader
                      : undefined) ??
                    ((pageIndex + 1) % 2 === 0
                      ? session.document?.result?.inspect?.pageStories?.[
                          pageBlocks[0]?.sectionIndex ?? 0
                        ]?.evenHeader
                      : undefined) ??
                    session.document?.result?.inspect?.pageStories?.[
                      pageBlocks[0]?.sectionIndex ?? 0
                    ]?.header
                  }
                  pageNumber={pageIndex + 1}
                  pageNumberFormat={session.document?.result?.inspect?.pageLayout?.pageNumberFormat}
                  pageNumberStart={session.document?.result?.inspect?.pageLayout?.pageNumberStart}
                  offsetPt={Math.max(
                    0,
                    (layout?.marginTopPt ?? 72) -
                      (layout?.headerDistancePt ?? layout?.marginTopPt ?? 72)
                  )}
                />
                {pageBlocks.map((block) => {
                  if (block.type === 'paragraph') return renderParagraph(block);
                  const tableId = block.type === 'table' ? block.blockId : block.table;
                  if (!tableId || renderedTables.has(tableId)) return null;
                  const table = blocks.find(
                    (item) => item.blockId === tableId && item.type === 'table'
                  );
                  if (table?.parentTable) return null;
                  renderedTables.add(tableId);
                  return (
                    <OfficeWordTable
                      key={tableId}
                      table={table ?? { blockId: tableId, type: 'table' }}
                      blocks={blocks}
                      renderParagraph={renderParagraph}
                    />
                  );
                })}
                {(() => {
                  const seen = new Set<string>();
                  const entries = pageBlocks.flatMap((block) =>
                    (block.runs ?? []).flatMap((run) => {
                      if (!run.note) return [];
                      const key = `${run.note.kind}:${run.note.id}`;
                      if (seen.has(key)) return [];
                      seen.add(key);
                      return [{ key, number: noteIndex.number[key], text: noteIndex.text[key] }];
                    })
                  );
                  if (!entries.length) return null;
                  return (
                    <ol className="office-word-footnotes" aria-label={interfaceCopy('脚注')}>
                      {entries.map((entry) => (
                        <li key={entry.key}>
                          <sup>{entry.number}</sup> {entry.text}
                        </li>
                      ))}
                    </ol>
                  );
                })()}
                <OfficeWordPageStory
                  kind="footer"
                  label={interfaceCopy('页脚')}
                  paragraphs={
                    (wordSectionFirst[pageIndex]
                      ? session.document?.result?.inspect?.pageStories?.[
                          pageBlocks[0]?.sectionIndex ?? 0
                        ]?.firstFooter
                      : undefined) ??
                    ((pageIndex + 1) % 2 === 0
                      ? session.document?.result?.inspect?.pageStories?.[
                          pageBlocks[0]?.sectionIndex ?? 0
                        ]?.evenFooter
                      : undefined) ??
                    session.document?.result?.inspect?.pageStories?.[
                      pageBlocks[0]?.sectionIndex ?? 0
                    ]?.footer
                  }
                  pageNumber={pageIndex + 1}
                  pageNumberFormat={session.document?.result?.inspect?.pageLayout?.pageNumberFormat}
                  pageNumberStart={session.document?.result?.inspect?.pageLayout?.pageNumberStart}
                  offsetPt={Math.max(
                    0,
                    (layout?.marginBottomPt ?? 72) -
                      (layout?.footerDistancePt ?? layout?.marginBottomPt ?? 72)
                  )}
                />
              </article>
            );
          })}
        </div>
      </OfficeWordTools>
      {wordPresenting && active ? (
        <OfficeWordPresentation
          blocks={blocks}
          layout={session.document?.result?.inspect?.pageLayout}
          pageStories={session.document?.result?.inspect?.pageStories}
          background={session.document?.result?.inspect?.documentBackground}
          noteNumber={noteIndex.number}
          noteText={noteIndex.text}
          renderImage={(blockId, image) =>
            session.document ? (
              <OfficeWordImage document={session.document} blockId={blockId} image={image} />
            ) : null
          }
          onClose={() => setWordPresenting(false)}
        />
      ) : null}
      {wordPrinting && active ? (
        <OfficeWordPrintPreview
          blocks={blocks}
          layout={session.document?.result?.inspect?.pageLayout}
          pageStories={session.document?.result?.inspect?.pageStories}
          background={session.document?.result?.inspect?.documentBackground}
          noteNumber={noteIndex.number}
          noteText={noteIndex.text}
          renderImage={(blockId, image) =>
            session.document ? (
              <OfficeWordImage document={session.document} blockId={blockId} image={image} />
            ) : null
          }
          onClose={() => setWordPrinting(false)}
        />
      ) : null}
      {settingsDialog && active ? (
        <OfficeWordSettingsDialog
          kind={settingsDialog}
          format={format}
          blockId={selectedBlock?.blockId}
          session={session}
          onClose={() => {
            setSettingsDialog(undefined);
            returnToText();
          }}
        />
      ) : null}
      {storyDialog && active ? (
        <OfficeWordHeaderFooterDialog
          session={session}
          target={storyDialog}
          locked={Boolean(pageNumberUnavailable)}
          onClose={() => setStoryDialog(undefined)}
        />
      ) : null}
      {tocSettingsOpen && active ? (
        <OfficeWordTocSettingsDialog
          session={session}
          currentLevel={currentTocLevel}
          disabled={formatLocked || locked}
          onClose={() => setTocSettingsOpen(false)}
        />
      ) : null}
      {captionDialog && active ? (
        <OfficeWordCaptionDialog
          session={session}
          afterBlockId={captionDialog.afterBlockId}
          locked={captionUnavailable}
          onClose={() => setCaptionDialog(undefined)}
        />
      ) : null}
      {tabStopsOpen && active && selectedBlock ? (
        <OfficeWordTabStopsDialog
          session={session}
          blockId={selectedBlock.blockId}
          current={format.tabStops ?? []}
          locked={Boolean(formatLocked)}
          onClose={() => setTabStopsOpen(false)}
        />
      ) : null}
      {textBoxDialog && active ? (
        <OfficeWordTextBoxDialog
          session={session}
          afterBlockId={textBoxDialog.afterBlockId}
          locked={Boolean(pageBreakUnavailable)}
          onClose={() => setTextBoxDialog(undefined)}
        />
      ) : null}
      {noteDialog && active ? (
        <OfficeWordNoteDialog
          session={session}
          kind={noteDialog.kind}
          blockId={noteDialog.blockId}
          at={noteDialog.at}
          locked={Boolean(formatLocked)}
          onClose={() => setNoteDialog(undefined)}
        />
      ) : null}
      {rubyDialog && active ? (
        <OfficeWordRubyDialog
          session={session}
          selection={rubyDialog}
          onClose={() => {
            setRubyDialog(undefined);
            returnToText();
          }}
        />
      ) : null}
      {linkDialog && active && linkDialog.documentId === session.document?.documentId ? (
        <OfficeWordLinkDialog
          session={session}
          selection={linkDialog}
          onClose={(range) => {
            const target = linkDialog;
            setLinkDialog(undefined);
            requestAnimationFrame(() => {
              const root = wordRoot.current;
              if (
                !root?.isConnected ||
                root.dataset.officeDocumentId !== target.documentId ||
                root.dataset.officeActive !== 'true'
              )
                return;
              const editor = [
                ...root.querySelectorAll<HTMLElement>('[data-office-block] [role="textbox"]')
              ].find(
                (node) =>
                  node.closest<HTMLElement>('[data-office-block]')?.dataset.officeBlock ===
                  target.blockId
              );
              editor?.focus();
              const restored = range ?? target;
              restoreWordSelection(root, [
                {
                  blockId: target.blockId,
                  startCharacter: restored.start,
                  endCharacter: restored.start + restored.count
                }
              ]);
            });
          }}
        />
      ) : null}
      {symbolDialog && active && symbolDialog.documentId === session.document?.documentId ? (
        <OfficeWordSymbolDialog
          session={session}
          selection={symbolDialog}
          locked={Boolean(symbolUnavailable)}
          onInsert={(target, next) => {
            // A pending insert must not overwrite a newer document selection.
            const current = symbolDialogRef.current;
            if (
              !current ||
              current.documentId !== symbolDialog.documentId ||
              current.blockId !== target.blockId ||
              current.start !== target.start ||
              current.count !== target.count ||
              current.paragraphText !== target.paragraphText
            )
              return;
            const updated = { ...current, ...next };
            setSymbolDialog(updated);
            setReading((reading) => ({
              ...reading,
              blockId: next.blockId,
              range: { start: next.start, count: 0, text: next.paragraphText }
            }));
            requestAnimationFrame(() => {
              const root = wordRoot.current;
              if (
                symbolDialogRef.current !== updated ||
                !root?.isConnected ||
                root.dataset.officeDocumentId !== updated.documentId ||
                root.dataset.officeActive !== 'true'
              )
                return;
              restoreWordSelection(root, [
                {
                  blockId: next.blockId,
                  startCharacter: next.start,
                  endCharacter: next.start
                }
              ]);
            });
          }}
          onClose={() => {
            const target = symbolDialog;
            setSymbolDialog(undefined);
            requestAnimationFrame(() => {
              const root = wordRoot.current;
              if (
                !root?.isConnected ||
                root.dataset.officeDocumentId !== target.documentId ||
                root.dataset.officeActive !== 'true'
              )
                return;
              const editor = [
                ...root.querySelectorAll<HTMLElement>('[data-office-block] [role="textbox"]')
              ].find(
                (node) =>
                  node.closest<HTMLElement>('[data-office-block]')?.dataset.officeBlock ===
                  target.blockId
              );
              editor?.focus();
              const restored = target;
              restoreWordSelection(root, [
                {
                  blockId: target.blockId,
                  startCharacter: restored.start,
                  endCharacter: restored.start + restored.count
                }
              ]);
            });
          }}
        />
      ) : null}
      {bookmarkDialog && active && bookmarkDialog.documentId === session.document?.documentId ? (
        <OfficeWordBookmarkDialog
          session={session}
          selection={bookmarkDialog}
          locked={Boolean(formatLocked)}
          onClose={(range) => {
            const target = bookmarkDialog;
            setBookmarkDialog(undefined);
            requestAnimationFrame(() => {
              const root = wordRoot.current;
              if (
                !root?.isConnected ||
                root.dataset.officeDocumentId !== target.documentId ||
                root.dataset.officeActive !== 'true'
              )
                return;
              const editor = [
                ...root.querySelectorAll<HTMLElement>('[data-office-block] [role="textbox"]')
              ].find(
                (node) =>
                  node.closest<HTMLElement>('[data-office-block]')?.dataset.officeBlock ===
                  target.blockId
              );
              editor?.focus();
              const restored = range ?? target;
              restoreWordSelection(root, [
                {
                  blockId: target.blockId,
                  startCharacter: restored.start,
                  endCharacter: restored.start + restored.count
                }
              ]);
            });
          }}
        />
      ) : null}
    </div>
  );
}

function inspectWordWidth(session: OfficeSession) {
  const layout = session.document?.result?.inspect?.pageLayout;
  return layout ? `${layout.widthPt}pt` : '595.3pt';
}

/** Map a Word table's width back onto one of the table-width presets. A width
 *  set outside the presets leaves the control blank rather than echoing a raw
 *  key the option list does not contain. */
function tableWidthValue(
  table: { widthPt?: number; widthPercent?: number; widthMode?: 'auto' | 'full' } | undefined
): string {
  if (table?.widthMode === 'auto') return 'auto';
  if (table?.widthMode === 'full' || table?.widthPercent === 100) return 'full';
  if (table?.widthPercent === 75) return 'pct:75';
  if (table?.widthPercent === 50) return 'pct:50';
  if (table?.widthPt === 120) return 'pt:120';
  if (table?.widthPt === 240) return 'pt:240';
  if (table?.widthPt === 360) return 'pt:360';
  return '';
}

/** Smart invert flips a cell's rendered ink or fill only in dark mode, and only
 * for a colour it can parse; anything else (theme names, empty) passes through. */
function invertCellColor(color: string | undefined, enabled: boolean): string | undefined {
  if (!enabled || !color) return color;
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return color;
  const hex =
    match[1]!.length === 3
      ? match[1]!
          .split('')
          .map((digit) => `${digit}${digit}`)
          .join('')
      : match[1]!;
  const int = Number.parseInt(hex, 16);
  const channels = [(int >> 16) & 255, (int >> 8) & 255, int & 255];
  const inverted = channels.map((value) => 255 - value);
  return `#${inverted.map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

/** CSS background for an Excel fill pattern: the cell's own fill shows through
 *  while a repeating gradient paints the pattern's foreground strokes. */
function cellFillPatternImage(pattern: string | undefined):
  | {
      image: string;
      size?: string;
    }
  | undefined {
  if (!pattern || pattern === 'solid') return undefined;
  // Strokes use a neutral grey so they read on any fill colour; Excel's
  // pattern foreground colour is not part of the inspected format.
  const stroke = 'rgba(0, 0, 0, 0.28)'; // token-exempt: OOXML spreadsheet cell fill-pattern ink
  switch (pattern) {
    case 'gray125':
    case 'gray0625':
    case 'lightGray':
    case 'mediumGray':
    case 'darkGray':
      return {
        image: 'radial-gradient(circle, rgba(0,0,0,0.32) 1px, transparent 1px)', // token-exempt: OOXML spreadsheet cell fill-pattern ink
        size: '4px 4px'
      };
    case 'lightUp':
    case 'darkUp':
      return { image: `repeating-linear-gradient(45deg, ${stroke} 0 1px, transparent 1px 5px)` };
    case 'lightDown':
    case 'darkDown':
      return { image: `repeating-linear-gradient(-45deg, ${stroke} 0 1px, transparent 1px 5px)` };
    case 'lightHorizontal':
    case 'darkHorizontal':
      return { image: `repeating-linear-gradient(0deg, ${stroke} 0 1px, transparent 1px 5px)` };
    case 'lightVertical':
    case 'darkVertical':
      return { image: `repeating-linear-gradient(90deg, ${stroke} 0 1px, transparent 1px 5px)` };
    default:
      return undefined;
  }
}

function columnName(column: number): string {
  let name = '';
  for (let value = column + 1; value > 0; value = Math.floor((value - 1) / 26))
    name = String.fromCharCode(65 + ((value - 1) % 26)) + name;
  return name;
}

export function OfficeSheetEditor({
  session,
  onSelection,
  annotations,
  submittedAnnotationIds,
  proposalReviewScopes,
  proposalKeys = [],
  inlineProposal,
  selectionForTarget,
  onAddAnnotation,
  onUpdateAnnotation,
  onRebindAnnotation,
  onDeleteAnnotation,
  onReferenceSelection,
  onReferenceSelections,
  focusRequest,
  statusContainers
}: Props & {
  statusContainers?: {
    formula: HTMLElement | null;
    navigation: HTMLElement | null;
    tabs: HTMLElement | null;
  };
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [reading, setReading] = useOfficeViewState(
    session.document?.documentId,
    'xlsx',
    emptySheetReading,
    sheetReadingSchema
  );
  const active = useContext(OfficeViewActive);
  const gridRoot = useRef<HTMLDivElement>(null);
  const gridScroll = useRef<HTMLDivElement>(null);
  const [editingCell, setEditingCell] = useState<{
    sheetId: string;
    cell: string;
    before: string;
  }>();
  const pendingGridFocus = useRef<string | undefined>(undefined);
  const [gridFocusRevision, setGridFocusRevision] = useState(0);
  const rangeExtent = useRef<{ sheetId: string; range: string; cell: string } | undefined>(
    undefined
  );
  const paintGesture = useRef<
    { pointerId: number; target: string; patch: XlsxCellFormat } | undefined
  >(undefined);
  const finishPaint = useRef<() => void>(() => {});
  useEffect(() => {
    const up = () => finishPaint.current();
    const cancel = () => {
      paintGesture.current = undefined;
    };
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    return () => {
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
    };
  }, []);
  const draggingCells = useRef<{ pointerId: number; anchor: string } | undefined>(undefined);

  const [addressError, setAddressError] = useState('');
  const [pendingSheetName, setPendingSheetName] = useState('');
  const [renamingSheet, setRenamingSheet] = useState<{ sheetId: string; name: string }>();
  const [renameError, setRenameError] = useState('');
  /** Format painter: a copied cell style waiting to be applied to the next selection. */
  const [sheetPainter, setSheetPainter] = useState<XlsxCellFormat>();
  const [dataValidationOpen, setDataValidationOpen] = useState(false);
  const [conditionalFormatOpen, setConditionalFormatOpen] = useState(false);
  /** The cell whose hyperlink is being edited, when the link dialog is open. */
  const [linkCell, setLinkCell] = useState<string>();
  const [nameManagerOpen, setNameManagerOpen] = useState(false);
  const [quickNameOpen, setQuickNameOpen] = useState(false);
  const [functionLibraryOpen, setFunctionLibraryOpen] = useState(false);
  const [sheetPrinting, setSheetPrinting] = useState(false);
  /** Find is a local scan of the loaded window, not a document query. */
  const [findText, setFindText] = useState('');
  const [rangeOpen, setRangeOpen] = useState(false);
  const rangeTrigger = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  const [replaceText, setReplaceText] = useState('');
  const [findOpen, setFindOpen] = useState(false);
  const [findMessage, setFindMessage] = useState('');
  const inspect = session.document?.result?.inspect;
  const xlsxCommands = session.capabilities?.formatCapabilities?.find(
    (item) => item.format === 'xlsx'
  )?.commands;
  const styleLocked = !xlsxCommands?.includes('setCellStyle');
  const cellStyles = inspect?.cellStyles ?? [];
  const definedNames = inspect?.definedNames ?? [];
  // Rename follows charts, tables, pivots and external links, so it is blocked
  // per sheet only by protection. Delete is per sheet too: the objects the
  // sheet owns, and the charts or pivot caches that name it, state their own
  // reason, while unrelated objects never lock the tab. Duplicate still needs
  // the objects' lifecycle and keeps the workbook-level lock.
  const renameLocked = !xlsxCommands?.includes('renameSheet');
  const deleteLocked = !xlsxCommands?.includes('deleteSheet');
  // Tab order is independent of the reference checks that guard rename/delete,
  // so it only needs the engine command and an unlocked document.
  const moveLocked = !xlsxCommands?.includes('moveSheet');
  const duplicateLocked = !xlsxCommands?.includes('duplicateSheet');
  const tabColorLocked = !xlsxCommands?.includes('setSheetTabColor');
  const sheets = session.document?.result?.inspect?.sheets ?? [];
  const { visible: visibleSheets, hidden: hiddenSheets } = officeSheetTabs(sheets);
  const sheet = visibleSheets.find((item) => item.sheetId === reading.sheetId) ?? visibleSheets[0];
  const clipboard = useOfficeSheetClipboard(
    session.document,
    sheet?.sheetId,
    session.values,
    active
  );
  const viewport = (sheet && reading.sheets[sheet.sheetId]) || emptySheetViewport;
  const { start, columnStart, activeCell, selectedRange, hasCellSelection } = viewport;
  const range = sheetReferenceRange(selectedRange);
  const [address, setAddress] = useState(activeCell);
  useEffect(() => setAddress(selectedRange), [selectedRange, sheet?.sheetId]);
  const setViewport = (patch: Partial<SheetViewport>) => {
    if (!sheet) return;
    setReading((current) => ({
      ...current,
      sheetId: sheet.sheetId,
      sheets: {
        ...current.sheets,
        [sheet.sheetId]: { ...(current.sheets[sheet.sheetId] || emptySheetViewport), ...patch }
      }
    }));
  };
  const setSelectedRange = (selectedRange: string) => setViewport({ selectedRange });
  // Start from the sheet's saved zoom (sheetView@zoomScale) until the user
  // changes it in this session.
  const sheetZoom = reading.zoom ?? sheet?.zoomScale ?? 100;
  const setSheetZoom = (zoom: number) => setReading((current) => ({ ...current, zoom }));
  // Start from the sheet's saved gridline visibility (sheetView@showGridLines)
  // until the user toggles them in this session; absent means they show.
  const gridlines = reading.gridlines ?? sheet?.showGridLines ?? true;
  // sheetView@showRowColHeaders=false drops the row/column headers from the grid.
  const hideHeaders = sheet?.showRowColHeaders === false;
  const toggleGridlines = () => setReading((current) => ({ ...current, gridlines: !gridlines }));
  const prefersDark = usePrefersDark();
  const themeMode = reading.themeMode ?? (reading.dark === true ? 'dark' : 'light');
  const darkSheet = themeMode === 'dark' || (themeMode === 'system' && prefersDark);
  const setThemeMode = (mode: 'light' | 'dark' | 'system') =>
    setReading((current) => ({ ...current, themeMode: mode, dark: undefined }));
  const toggleDarkSheet = () => setThemeMode(darkSheet ? 'light' : 'dark');
  const smartInvert = darkSheet && reading.invert === true;
  const toggleSmartInvert = () =>
    setReading((current) => ({ ...current, invert: current.invert !== true }));
  const setActiveSheet = (sheetId: string) => setReading((current) => ({ ...current, sheetId }));
  const publishSheetSelection = useRef(onSelection);
  publishSheetSelection.current = onSelection;
  useEffect(() => {
    if (!active || !sheet) return;
    publishSheetSelection.current({
      sheetId: sheet.sheetId,
      ...(hasCellSelection
        ? selectedRange.includes(':')
          ? { range: selectedRange }
          : { cell: activeCell }
        : {}),
      label: hasCellSelection ? `${sheet.name} · ${selectedRange}` : sheet.name
    });
  }, [active, sheet?.sheetId, activeCell, selectedRange, hasCellSelection]);
  useEffect(() => {
    const added = pendingSheetName && sheets.find((item) => item.name === pendingSheetName);
    if (!added) return;
    setActiveSheet(added.sheetId);
    setAddress('A1');
    onSelection({ sheetId: added.sheetId, cell: 'A1', label: added.name });
    setPendingSheetName('');
  }, [pendingSheetName, sheets, onSelection]);
  // A spreadsheet viewport is addressable beyond the current used range.
  // Keep navigation and rendering on the same 50×20 page boundaries; sizing
  // from rowCount/columnCount otherwise creates gaps in a newly empty sheet.
  const rows = Math.min(50, 1048576 - start);
  const columns = Math.min(20, 16384 - columnStart);
  const sheetWindow = useOfficeSheetWindow(
    session.document,
    sheet,
    start + 1,
    columnStart + 1,
    rows,
    columns
  );
  const hiddenColumns = new Set(sheetWindow.sheet?.hiddenColumns ?? sheet?.hiddenColumns ?? []);
  const hiddenRows = new Set(sheetWindow.sheet?.hiddenRows ?? sheet?.hiddenRows ?? []);
  const visibleColumns = Array.from({ length: columns }, (_, column) => column).filter(
    (column) => !hiddenColumns.has(columnName(columnStart + column))
  );
  const visibleRows = Array.from({ length: rows }, (_, index) => start + index + 1).filter(
    (row) => !hiddenRows.has(row)
  );
  // Column width and cumulative left edge, shared by the colgroup and the frozen
  // column offsets so both agree on each column's position.
  const columnWidth = (column: number) =>
    Math.max(
      40,
      (sheetWindow.sheet?.columnWidths?.[columnName(columnStart + column)] ??
        sheetWindow.sheet?.defaultColumnWidth ??
        sheet?.defaultColumnWidth ??
        8.54) *
        7 +
        5
    );
  const columnLeft = new Map<number, number>();
  let leftCursor = hideHeaders ? 0 : 44;
  for (const column of visibleColumns) {
    columnLeft.set(column, leftCursor);
    leftCursor += columnWidth(column);
  }
  // pane@xSplit freezes the first N columns; a column sticks once its 1-based
  // index is within that count.
  const frozenColumns = sheetWindow.sheet?.frozenColumns ?? sheet?.frozenColumns ?? 0;
  const frozenColumnLeft = (column: number) =>
    columnStart + column + 1 <= frozenColumns ? columnLeft.get(column) : undefined;
  const sheetScrollRestored = useOfficeScrollRestore(
    gridScroll,
    viewport.scroll,
    `${session.document?.documentId}:${sheet?.sheetId}:${start}:${columnStart}`,
    Boolean(sheetWindow.sheet)
  );
  const workbookBusy = Boolean(
    session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  const locked = Boolean(
    workbookBusy || inspect?.editable === false || sheet?.editable === false || !sheetWindow.sheet
  );
  /** Validate the pending worksheet name and submit it. One handler for the
   * 确定 button and for Enter in the field, so the keyboard path behaves exactly
   * like the click: same validation feedback, and the same refusal while the
   * document is locked. */
  const submitSheetRename = (): void => {
    if (!renamingSheet || locked) return;
    const name = renamingSheet.name.trim();
    if (name === '') {
      setRenameError(interfaceCopy('工作表名称不能为空'));
      return;
    }
    if (
      sheets.some(
        (entry) =>
          entry.sheetId !== renamingSheet.sheetId && entry.name.toLowerCase() === name.toLowerCase()
      )
    ) {
      setRenameError(interfaceCopy('工作表名称已存在'));
      return;
    }
    const { sheetId } = renamingSheet;
    if (name === sheets.find((entry) => entry.sheetId === sheetId)?.name) {
      setRenamingSheet(undefined);
      setRenameError('');
      return;
    }
    setRenamingSheet(undefined);
    setRenameError('');
    void session.run('transact', { commands: [{ type: 'renameSheet', sheetId, name }] });
  };
  const cellLocked = Boolean(
    (session.busy && session.busy !== 'transact') ||
    session.conflict ||
    session.uncertain ||
    session.awaitingRefresh ||
    inspect?.editable === false ||
    sheet?.editable === false ||
    !sheetWindow.sheet
  );
  const filterLocked = Boolean(cellLocked || !xlsxCommands?.includes('setFilterColumn'));
  const applyFilterColumn = (colId: number, values: string[]) => {
    if (filterLocked || !sheetWindow.sheet) return;
    void session.run('transact', {
      commands: [{ type: 'setFilterColumn', sheetId: sheetWindow.sheet.sheetId, colId, values }]
    });
  };
  const focusedRequest = useRef<string | undefined>(undefined);
  useEffect(() => {
    const focus = focusRequest?.selection;
    const target = sheets.find((item) => item.sheetId === focus?.sheetId);
    if (!target || !focus) return;
    const cell =
      focus.cell ??
      (focus.range ? sheetReferenceRange(focus.range)?.address.split(':')[0] : undefined);
    const position = cell ? sheetCellPosition(cell) : undefined;
    if (cell && !position) return;
    if (focusRequest?.preview && editingCell) return;
    if (!focusRequest?.preview) setEditingCell(undefined);
    rangeExtent.current = undefined;
    setReading((current) => ({
      ...current,
      sheetId: target.sheetId,
      sheets: {
        ...current.sheets,
        [target.sheetId]: {
          ...(current.sheets[target.sheetId] || emptySheetViewport),
          ...(cell && position
            ? {
                start: Math.floor((position.row - 1) / 50) * 50,
                columnStart: Math.floor((position.column - 1) / 20) * 20,
                activeCell: cell,
                selectedRange: focus.range ?? cell
              }
            : {}),
          hasCellSelection: Boolean(cell),
          scroll: { top: 0, left: 0 }
        }
      }
    }));
    if (cell) setAddress(focus.range ?? cell);
  }, [focusRequest?.id]);
  useEffect(() => {
    const requested = focusRequest?.selection;
    if (
      !active ||
      !requested ||
      focusedRequest.current === focusRequest?.id ||
      requested.sheetId !== sheet?.sheetId ||
      !sheetWindow.sheet ||
      !sheetScrollRestored()
    )
      return;
    const cell = requested.cell ?? requested.range?.split(':')[0];
    if (cell && (activeCell !== cell || selectedRange !== (requested.range ?? cell))) return;
    const target = cell
      ? [...(gridRoot.current?.querySelectorAll<HTMLElement>('[data-focus-cell]') ?? [])].find(
          (node) => node.dataset.focusCell === cell
        )
      : gridScroll.current;
    if (!target) return;
    target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    // Focus the grid cell, not its editor: focusing the input would collapse a range.
    if (!focusRequest?.preview) target.focus({ preventScroll: true });
    focusedRequest.current = focusRequest?.id;
  }, [active, focusRequest?.id, sheet?.sheetId, activeCell, selectedRange, sheetWindow.sheet]);
  useLayoutEffect(() => {
    if (!active || !pendingGridFocus.current || !sheetWindow.sheet) return;
    const cell = pendingGridFocus.current;
    const node = gridRoot.current?.querySelector<HTMLElement>(`[data-focus-cell="${cell}"]`);
    if (!node) return;
    const input =
      editingCell?.sheetId === sheet?.sheetId && editingCell.cell === cell
        ? node.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-cell]')
        : undefined;
    (input ?? node).focus({ preventScroll: true });
    node.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    if (input) input.setSelectionRange(input.value.length, input.value.length);
    pendingGridFocus.current = undefined;
  }, [
    active,
    activeCell,
    selectedRange,
    start,
    columnStart,
    sheetWindow.sheet,
    editingCell,
    gridFocusRevision
  ]);
  const hiddenColumnKey = [...hiddenColumns].join(',');
  useEffect(() => {
    if (!active || !sheet) return;
    const position = sheetCellPosition(activeCell);
    if (!position || !hiddenColumns.has(sheetColumnName(position.column))) return;
    let column = position.column;
    while (column <= 16384 && hiddenColumns.has(sheetColumnName(column))) column++;
    if (column > 16384) {
      column = position.column;
      while (column > 0 && hiddenColumns.has(sheetColumnName(column))) column--;
    }
    if (column < 1) return;
    const next = `${sheetColumnName(column)}${position.row}`;
    pendingGridFocus.current = next;
    setGridFocusRevision((value) => value + 1);
    setViewport({
      activeCell: next,
      selectedRange: next,
      columnStart: Math.floor((column - 1) / 20) * 20
    });
  }, [active, sheet?.sheetId, activeCell, hiddenColumnKey]);
  useEffect(() => {
    draggingCells.current = undefined;
    paintGesture.current = undefined;
    setSheetPainter(undefined);
    setEditingCell(undefined);
  }, [active, sheet?.sheetId]);
  const cells = useMemo(
    () => new Map((sheetWindow.sheet?.cells ?? []).map((cell) => [cell.cell, cell])),
    [sheetWindow.sheet?.cells]
  );
  const findMatches = useMemo(
    () => (findOpen && findText.trim() ? sheetFindMatches(cells, findText) : []),
    [findOpen, cells, findText]
  );
  const findCount = findMatches.length;
  const truncatedFindCount = useMemo(
    () => findMatches.filter((address) => cells.get(address)?.truncated).length,
    [findMatches, cells]
  );
  if (!sheet)
    return (
      <StatusNotice as="p" tone="neutral">
        {interfaceCopy('暂无工作表')}
      </StatusNotice>
    );
  const selectedCellCount = range
    ? (range.right - range.left + 1) * (range.bottom - range.top + 1)
    : 0;
  const referenceSelectedCells = async () => {
    if ((!onReferenceSelections && !onReferenceSelection) || locked || !range) return;
    const target = {
      sheetId: sheet.sheetId,
      ...(selectedCellCount > 1 ? { range: range.address } : { cell: range.address.split(':')[0] }),
      label: `${sheet.name} · ${range.address}`
    };
    const saved = await session.prepareAgentReference();
    if (!saved) return;
    const reference: OfficeSelection = {
      documentId: saved.documentId,
      version: saved.version,
      digest: saved.digest,
      format: 'xlsx',
      name: saved.name || session.document?.name || 'Excel 工作簿',
      ...target
    };
    if (onReferenceSelections) onReferenceSelections([reference]);
    else onReferenceSelection?.(reference, []);
  };
  const navigate = (
    row: number,
    column: number,
    cell = `${columnName(column)}${row + 1}`,
    selection = cell
  ) => {
    setEditingCell(undefined);
    pendingGridFocus.current = cell;
    setGridFocusRevision((value) => value + 1);
    rangeExtent.current = undefined;
    setViewport({
      hasCellSelection: true,
      start: row,
      columnStart: column,
      activeCell: cell,
      selectedRange: selection,
      scroll: emptyOfficeScroll
    });
    setAddress(selection);
    setAddressError('');
    onSelection({ sheetId: sheet.sheetId, label: sheet.name });
  };
  const inRange = (cell: string, area = range) => {
    const position = sheetCellPosition(cell);
    return Boolean(
      position &&
      area &&
      position.row >= area.top &&
      position.row <= area.bottom &&
      position.column >= area.left &&
      position.column <= area.right
    );
  };
  // A pivot-only sheet stays editable outside its pivot outputs; a cell inside
  // one of those output ranges is read-only (its cached value belongs to Excel
  // until a refresh).
  const pivotRanges = ((sheetWindow.sheet ?? sheet)?.pivotRanges ?? [])
    .map(sheetRange)
    .filter((area) => area !== undefined);
  const pivotCellLocked = (cell: string) =>
    pivotRanges.length > 0 && pivotRanges.some((area) => inRange(cell, area));
  const proposalRanges = proposalKeys
    .filter((key) => key.startsWith(`range:${sheet.sheetId}:`))
    .map((key) => sheetReferenceRange(key.slice(`range:${sheet.sheetId}:`.length)))
    .filter((area) => area !== undefined);
  const merged = (sheetWindow.sheet?.mergedCells ?? [])
    .map(sheetRange)
    .filter((area) => area !== undefined);
  const cellFormat = (cell: string): XlsxCellFormat => {
    const result = { ...cells.get(cell)?.format };
    for (const command of Object.values(session.staged).flat()) {
      if (command.sheetId !== sheet.sheetId) continue;
      if (command.type === 'setCellStyle' && command.cell === cell) Object.assign(result, command);
      if (command.type === 'setRangeStyle' && inRange(cell, sheetRange(String(command.range))))
        Object.assign(result, command.style);
    }
    return result;
  };
  const format = cellFormat(activeCell);
  const setFormat = (change: XlsxCellFormat) => {
    if (styleLocked || cellLocked) return;
    const property = Object.keys(change).join(',');
    if (range && (range.left !== range.right || range.top !== range.bottom)) {
      session.stage(`range-format:${sheet.sheetId}:${range.address}:${property}`, [
        {
          type: 'setRangeStyle',
          sheetId: sheet.sheetId,
          range: range.address,
          style: change
        }
      ]);
      return;
    }
    session.stage(`cell-format:${sheet.sheetId}:${activeCell}:${property}`, [
      {
        ...change,
        type: 'setCellStyle',
        sheetId: sheet.sheetId,
        cell: activeCell
      }
    ]);
  };
  const applySheetFormat = (target: string, patch: XlsxCellFormat) => {
    if (styleLocked || cellLocked || !Object.keys(patch).length) return;
    const property = Object.keys(patch).join(',');
    if (target.includes(':')) {
      session.stage(`range-format:${sheet.sheetId}:${target}:${property}`, [
        { type: 'setRangeStyle', sheetId: sheet.sheetId, range: target, style: patch }
      ]);
      return;
    }
    session.stage(`cell-format:${sheet.sheetId}:${target}:${property}`, [
      { ...patch, type: 'setCellStyle', sheetId: sheet.sheetId, cell: target }
    ]);
  };
  finishPaint.current = () => {
    const gesture = paintGesture.current;
    paintGesture.current = undefined;
    draggingCells.current = undefined;
    if (!gesture || !active) return;
    applySheetFormat(gesture.target, gesture.patch);
    setSheetPainter(undefined);
  };
  const copySheetFormat = () => {
    if (styleLocked || cellLocked) return;
    const patch = sheetFormatPatch(cellFormat(activeCell)) as XlsxCellFormat;
    setSheetPainter(Object.keys(patch).length ? patch : undefined);
  };
  const numberFormat = format.numberFormat ?? sheetNumberFormat(format.numberFormatId ?? 0);
  const valueOf = (cell: string) =>
    session.values[`cell:${sheet.sheetId}:${cell}`] ??
    (cells.get(cell)?.formula
      ? `=${cells.get(cell)!.formula}`
      : (cells.get(cell)?.value ?? cells.get(cell)?.rawValue ?? ''));
  const change = (cell: string, value: string) => {
    const original = cells.get(cell);
    const before = original?.formula
      ? `=${original.formula}`
      : (original?.value ?? original?.rawValue ?? '');
    const typed = sheetCellInputValue(value);
    const command: OfficeCommand =
      value === ''
        ? { type: 'setRangeValues', sheetId: sheet.sheetId, range: cell, values: [[null]] }
        : value.startsWith('=')
          ? { type: 'setCellFormula', sheetId: sheet.sheetId, cell, formula: value.slice(1) }
          : {
              type: 'setTableCell',
              sheetId: sheet.sheetId,
              cell,
              ...(typeof typed === 'number' ? { number: typed } : { value: typed })
            };
    session.stage(`cell:${sheet.sheetId}:${cell}`, before === value ? [] : [command], value);
  };
  const selectCell = (cell: string, extend = false, anchor = activeCell, focus = true) => {
    const merge = merged.find((area) => inRange(cell, area));
    const target = merge ? `${sheetColumnName(merge.left)}${merge.top}` : cell;
    const position = sheetCellPosition(target);
    if (!position) return;
    const selection = extend
      ? (sheetReferenceRange(`${anchor}:${target}`)?.address ?? target)
      : target;
    rangeExtent.current = { sheetId: sheet.sheetId, range: selection, cell: target };
    setEditingCell(undefined);
    if (focus) {
      pendingGridFocus.current = target;
      setGridFocusRevision((value) => value + 1);
    }
    setViewport({
      hasCellSelection: true,
      activeCell: extend ? anchor : target,
      selectedRange: selection,
      ...(position.row <= start || position.row > start + rows
        ? { start: Math.floor((position.row - 1) / 50) * 50, scroll: emptyOfficeScroll }
        : {}),
      ...(position.column <= columnStart || position.column > columnStart + columns
        ? { columnStart: Math.floor((position.column - 1) / 20) * 20, scroll: emptyOfficeScroll }
        : {})
    });
    setAddress(selection);
    setAddressError('');
  };
  /** Jump to the next loaded cell matching the query, wrapping to the top. */
  const findNextCell = () => {
    const found = sheetFindCell(cells, findText, hasCellSelection ? activeCell : undefined);
    if (!found) {
      setFindMessage(interfaceCopy('未找到匹配的单元格'));
      return;
    }
    setFindMessage('');
    selectCell(found);
  };
  /** Replace every hit in the loaded cells, then report how many changed. */
  const replaceAllCells = async () => {
    if (locked || !xlsxCommands?.includes('setRangeValues')) return;
    const replaced = sheetReplaceValues(cells, sheet.sheetId, findText, replaceText);
    if (!replaced) {
      setFindMessage(
        truncatedFindCount > 0
          ? interfaceCopy('已跳过 {{v0}} 个未完整读取的单元格，未执行替换', {
              v0: truncatedFindCount
            })
          : interfaceCopy('未找到匹配的单元格')
      );
      return;
    }
    setFindMessage('');
    const saved = await session.run('transact', { commands: replaced.commands });
    if (saved) {
      setFindMessage(
        replaced.skippedTruncated > 0
          ? interfaceCopy('已替换 {{v0}} 个单元格，已跳过 {{v1}} 个未完整读取的单元格', {
              v0: replaced.replaced,
              v1: replaced.skippedTruncated
            })
          : interfaceCopy('已替换 {{v0}} 个单元格', { v0: replaced.replaced })
      );
    }
  };
  // Follow an external cell link in a new tab. Internal `#` jumps stay in the
  // workbook and are left to the sheet the link names, which this view may not
  // show; a plain click still selects the cell.
  const openSheetHyperlink = (target: string) => {
    if (/^(?:https?:|mailto:|file:)/i.test(target))
      window.open(target, '_blank', 'noopener,noreferrer');
  };
  const beginCellEdit = (cell: string, replacement?: string) => {
    const value = cells.get(cell);
    const merge = merged.find((area) => inRange(cell, area));
    if (
      cellLocked ||
      pivotCellLocked(cell) ||
      value?.truncated ||
      (merge &&
        (merge.left <= columnStart ||
          merge.right > columnStart + columns ||
          merge.top <= start ||
          merge.bottom > start + rows))
    )
      return;
    const before = valueOf(cell);
    selectCell(cell);
    setEditingCell({ sheetId: sheet.sheetId, cell, before });
    if (replacement !== undefined) change(cell, replacement);
  };
  const clearSelectedCells = () => {
    if (cellLocked) return;
    const area = sheetRange(selectedRange);
    if (!area) {
      setAddressError('一次最多清空 5000 个单元格，请缩小选区。');
      return;
    }
    const values = Array.from({ length: area.bottom - area.top + 1 }, () =>
      Array<null>(area.right - area.left + 1).fill(null)
    );
    const drafts: Record<string, string> = {};
    values.forEach((row, r) =>
      row.forEach((_, c) => {
        drafts[`cell:${sheet.sheetId}:${sheetColumnName(area.left + c)}${area.top + r}`] = '';
      })
    );
    session.stage(
      `clear:${sheet.sheetId}:${area.address}`,
      [{ type: 'setRangeValues', sheetId: sheet.sheetId, range: area.address, values }],
      drafts
    );
    setAddressError('');
  };
  const moveCell = (key: string, shift: boolean) => {
    const extend = shift && key.startsWith('Arrow');
    const edge =
      extend &&
      rangeExtent.current?.sheetId === sheet.sheetId &&
      rangeExtent.current.range === selectedRange
        ? rangeExtent.current.cell
        : extend
          ? selectedRange.split(':').at(-1)!
          : activeCell;
    const position = sheetCellPosition(edge)!;
    const merge = merged.find((area) => inRange(edge, area));
    const rowDelta =
      key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : key === 'Enter' ? (shift ? -1 : 1) : 0;
    const columnDelta =
      key === 'ArrowRight' ? 1 : key === 'ArrowLeft' ? -1 : key === 'Tab' ? (shift ? -1 : 1) : 0;
    let row = Math.max(
      1,
      Math.min(
        1048576,
        (rowDelta && merge ? (rowDelta > 0 ? merge.bottom : merge.top) : position.row) + rowDelta
      )
    );
    let column = Math.max(
      1,
      Math.min(
        16384,
        (columnDelta && merge ? (columnDelta > 0 ? merge.right : merge.left) : position.column) +
          columnDelta
      )
    );
    const direction = columnDelta || 1;
    while (hiddenColumns.has(sheetColumnName(column)) && column >= 1 && column <= 16384)
      column += direction;
    if (column < 1 || column > 16384) return;
    while (row >= 1 && row <= 1048576 && hiddenRows.has(row)) row += rowDelta || 1;
    if (row < 1 || row > 1048576) return;
    selectCell(`${sheetColumnName(column)}${row}`, extend);
  };
  const findAction = (
    <Popover
      classNames={{ root: 'office-sheet-find-popover' }}
      trigger={['click']}
      open={findOpen}
      onOpenChange={(open) => {
        setFindOpen(open);
        if (!open) setFindMessage('');
      }}
      content={
        <form
          className="office-sheet-find"
          onSubmit={(event) => {
            event.preventDefault();
            findNextCell();
          }}
        >
          <div className="office-sheet-find-row">
            <TextInput
              autoFocus
              aria-label={interfaceCopy('查找内容')}
              placeholder={interfaceCopy('在当前工作表已加载的单元格中查找')}
              value={findText}
              onChange={(event) => {
                setFindText(event.target.value);
                setFindMessage('');
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setFindOpen(false);
              }}
            />
            <TextButton type="text" size="small" htmlType="submit" disabled={!findText.trim()}>
              {interfaceCopy('查找下一个')}
            </TextButton>
            <span role="status">
              {findText.trim() ? interfaceCopy('找到 {{v0}} 个单元格', { v0: findCount }) : null}
            </span>
          </div>
          <div className="office-sheet-find-row">
            <TextInput
              aria-label={interfaceCopy('替换为')}
              placeholder={interfaceCopy('替换为')}
              value={replaceText}
              onChange={(event) => {
                setReplaceText(event.target.value);
                setFindMessage('');
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setFindOpen(false);
              }}
            />
            <TextButton
              type="text"
              size="small"
              disabled={!findText.trim() || locked || !xlsxCommands?.includes('setRangeValues')}
              onClick={replaceAllCells}
            >
              {interfaceCopy('全部替换')}
            </TextButton>
            {findMessage ? <span role="status">{findMessage}</span> : null}
          </div>
        </form>
      }
    >
      <TextButton
        type="text"
        size="small"
        aria-label={interfaceCopy('查找和替换')}
        title={interfaceCopy('查找和替换')}
      >
        <Search size={14} />
      </TextButton>
    </Popover>
  );
  const tabsLocked = workbookBusy || inspect?.sheetStructureConstraint === 'protected_workbook';
  const visibilityLocked = tabsLocked || !xlsxCommands?.includes('setSheetVisibility');
  const sheetTabs = (
    <div
      className="office-sheet-tabs tm-option-switch"
      role="tablist"
      aria-label={interfaceCopy('工作表')}
    >
      {visibleSheets.map((item, position) => (
        <Dropdown
          key={item.sheetId}
          trigger={['contextMenu']}
          destroyOnHidden
          menu={{
            items: [
              {
                key: 'rename',
                label: interfaceCopy('重命名工作表'),
                disabled: locked || renameLocked || item.renameBlocked === true,
                title: item.renameBlocked ? item.renameReason : undefined,
                onClick: () => {
                  setRenameError('');
                  setRenamingSheet({ sheetId: item.sheetId, name: item.name });
                }
              },
              {
                key: 'move-left',
                label: interfaceCopy('左移工作表'),
                disabled: tabsLocked || moveLocked || position === 0,
                onClick: () => {
                  if (position === 0) return;
                  void session.run('transact', {
                    commands: [
                      {
                        type: 'moveSheet',
                        sheetId: item.sheetId,
                        toIndex: sheets.findIndex(
                          ({ sheetId }) => sheetId === visibleSheets[position - 1]?.sheetId
                        )
                      }
                    ]
                  });
                }
              },
              {
                key: 'move-right',
                label: interfaceCopy('右移工作表'),
                disabled: tabsLocked || moveLocked || position >= visibleSheets.length - 1,
                onClick: () => {
                  if (position >= visibleSheets.length - 1) return;
                  void session.run('transact', {
                    commands: [
                      {
                        type: 'moveSheet',
                        sheetId: item.sheetId,
                        toIndex: sheets.findIndex(
                          ({ sheetId }) => sheetId === visibleSheets[position + 1]?.sheetId
                        )
                      }
                    ]
                  });
                }
              },
              {
                key: 'duplicate',
                label: interfaceCopy('复制工作表'),
                disabled:
                  tabsLocked || duplicateLocked || inspect?.sheetStructureEditable === false,
                title:
                  inspect?.sheetStructureEditable === false
                    ? inspect?.sheetStructureReason
                    : undefined,
                onClick: () => {
                  void session.run('transact', {
                    commands: [{ type: 'duplicateSheet', sheetId: item.sheetId }]
                  });
                }
              },
              {
                key: 'hide',
                label: interfaceCopy('隐藏工作表'),
                disabled: visibilityLocked || visibleSheets.length <= 1,
                title:
                  visibleSheets.length <= 1
                    ? interfaceCopy('隐藏工作表 · 至少保留一张可见工作表')
                    : undefined,
                onClick: () => {
                  if (visibleSheets.length <= 1) return;
                  void session
                    .run('transact', {
                      commands: [
                        { type: 'setSheetVisibility', sheetId: item.sheetId, visibility: 'hidden' }
                      ]
                    })
                    .then((saved) => {
                      const next = visibleSheets.find(
                        (visible) => visible.sheetId !== item.sheetId
                      );
                      if (saved && next && sheet.sheetId === item.sheetId)
                        setReading((current) =>
                          current.sheetId && current.sheetId !== item.sheetId
                            ? current
                            : { ...current, sheetId: next.sheetId }
                        );
                    });
                }
              },
              ...(hiddenSheets.length > 0
                ? [
                    {
                      key: 'unhide',
                      label: interfaceCopy('取消隐藏工作表'),
                      disabled: visibilityLocked,
                      children: hiddenSheets.map((hidden) => ({
                        key: `unhide:${hidden.sheetId}`,
                        label: hidden.name,
                        onClick: () => {
                          void session.run('transact', {
                            commands: [
                              {
                                type: 'setSheetVisibility',
                                sheetId: hidden.sheetId,
                                visibility: 'visible'
                              }
                            ]
                          });
                        }
                      }))
                    }
                  ]
                : []),
              {
                key: 'tab-color',
                label: interfaceCopy('标签颜色'),
                disabled: tabsLocked || tabColorLocked,
                children: [
                  ...SHEET_TAB_COLORS.map((color) => ({
                    key: `tab-color:${color.value}`,
                    label: (
                      <span className="office-sheet-tab-color-option">
                        <i style={{ background: color.value }} aria-hidden />
                        {interfaceCopy(color.label)}
                        {item.tabColor === color.value ? (
                          <Check size={12} aria-hidden className="office-sheet-tab-color-check" />
                        ) : null}
                      </span>
                    ),
                    onClick: () => {
                      // Re-picking the current color would only mint an empty
                      // revision, so leave the document untouched.
                      if (item.tabColor === color.value) return;
                      void session.run('transact', {
                        commands: [
                          { type: 'setSheetTabColor', sheetId: item.sheetId, color: color.value }
                        ]
                      });
                    }
                  })),
                  {
                    key: 'tab-color:none',
                    label: (
                      <span className="office-sheet-tab-color-option">
                        {interfaceCopy('无颜色')}
                        {!item.tabColored ? (
                          <Check size={12} aria-hidden className="office-sheet-tab-color-check" />
                        ) : null}
                      </span>
                    ),
                    disabled: !item.tabColored,
                    onClick: () => {
                      if (!item.tabColored) return;
                      void session.run('transact', {
                        commands: [{ type: 'setSheetTabColor', sheetId: item.sheetId }]
                      });
                    }
                  }
                ]
              },
              {
                key: 'delete',
                label: interfaceCopy('删除工作表'),
                danger: true,
                disabled:
                  locked ||
                  deleteLocked ||
                  item.deleteBlocked === true ||
                  visibleSheets.length <= 1,
                title:
                  visibleSheets.length <= 1
                    ? interfaceCopy('删除工作表 · 至少保留一张工作表')
                    : item.deleteBlocked
                      ? item.deleteReason
                      : undefined,
                onClick: () => {
                  if (visibleSheets.length <= 1) return;
                  void session.run('transact', {
                    commands: [{ type: 'deleteSheet', sheetId: item.sheetId }]
                  });
                }
              }
            ]
          }}
        >
          <TextButton
            autoInsertSpace={false}
            htmlType="button"
            role="tab"
            aria-selected={item.sheetId === sheet.sheetId}
            onClick={() => {
              setActiveSheet(item.sheetId);
              onSelection({ sheetId: item.sheetId, label: item.name });
            }}
            type="text"
          >
            {item.name}
            {(item.tabColor || item.sheetId === sheet.sheetId) && (
              <span
                aria-hidden="true"
                className="office-sheet-tab-indicator"
                style={item.tabColor ? { backgroundColor: item.tabColor } : undefined}
              />
            )}
          </TextButton>
        </Dropdown>
      ))}
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('添加工作表')}
        title={interfaceCopy('新增空白工作表')}
        disabled={locked || session.dirty}
        onClick={() => {
          let number = sheets.length + 1;
          while (sheets.some((item) => item.name.toLowerCase() === `Sheet${number}`.toLowerCase()))
            number++;
          void session
            .run('transact', {
              commands: [{ type: 'addSheet', name: `Sheet${number}` }]
            })
            .then((saved) => {
              if (saved) setPendingSheetName(`Sheet${number}`);
            });
        }}
        type="text"
      >
        <Plus size={14} />
      </TextButton>
    </div>
  );
  return (
    <div
      className={`office-grid-editor office-content-surface${darkSheet ? ' is-dark' : ''}`}
      onKeyDownCapture={(event) => {
        if (event.key === 'Escape' && sheetPainter) {
          event.preventDefault();
          paintGesture.current = undefined;
          setSheetPainter(undefined);
        }
      }}
      ref={gridRoot}
      data-office-sheet={sheet?.sheetId}
    >
      <OfficeSheetTools
        session={session}
        sheet={sheetWindow.sheet ?? sheet}
        activeCell={activeCell}
        range={selectedRange}
        onRange={setSelectedRange}
        onFormula={(cell, formula) => change(cell, formula)}
        format={format}
        onFormat={setFormat}
        structureLocked={cellLocked || styleLocked}
        zoom={sheetZoom}
        onZoom={setSheetZoom}
        gridlines={gridlines}
        onToggleGridlines={toggleGridlines}
        dark={darkSheet}
        onToggleDark={toggleDarkSheet}
        themeMode={themeMode}
        onSetThemeMode={setThemeMode}
        invert={smartInvert}
        onToggleInvert={toggleSmartInvert}
        formatPainterAction={
          <TextButton
            type="text"
            size="small"
            aria-label={interfaceCopy('格式刷')}
            aria-pressed={Boolean(sheetPainter)}
            title={
              sheetPainter
                ? interfaceCopy('格式刷已开启 · 选择目标单元格应用，Esc 取消')
                : interfaceCopy('格式刷 · 复制当前单元格格式，再单击目标单元格应用')
            }
            disabled={cellLocked || styleLocked}
            onClick={() => (sheetPainter ? setSheetPainter(undefined) : copySheetFormat())}
          >
            <PaintRoller size={15} />
          </TextButton>
        }
        findAction={findAction}
        onPrint={() => setSheetPrinting(true)}
        onDataValidation={
          !cellLocked && xlsxCommands?.includes('setDataValidation')
            ? () => setDataValidationOpen(true)
            : undefined
        }
        onConditionalFormat={
          !cellLocked && xlsxCommands?.includes('setConditionalFormat')
            ? () => setConditionalFormatOpen(true)
            : undefined
        }
        onHyperlink={
          !cellLocked && xlsxCommands?.includes('setHyperlink')
            ? (cell) => setLinkCell(cell)
            : undefined
        }
        onNameManager={
          !cellLocked && xlsxCommands?.includes('setDefinedName')
            ? () => setNameManagerOpen(true)
            : undefined
        }
        onQuickName={
          !cellLocked && xlsxCommands?.includes('setDefinedName')
            ? () => setQuickNameOpen(true)
            : undefined
        }
        onFunctionLibrary={
          !cellLocked && xlsxCommands?.includes('setCellFormula')
            ? () => setFunctionLibraryOpen(true)
            : undefined
        }
        calcMode={inspect?.calcMode ?? 'auto'}
        onCalcMode={
          !cellLocked && xlsxCommands?.includes('setCalcMode')
            ? (mode) => void session.run('transact', { commands: [{ type: 'setCalcMode', mode }] })
            : undefined
        }
        clearFormatAction={
          <TextButton
            type="text"
            size="small"
            aria-label={interfaceCopy('清除格式')}
            title={interfaceCopy('清除单元格格式 · 保留内容')}
            disabled={cellLocked || styleLocked}
            onClick={() =>
              setFormat({
                bold: false,
                italic: false,
                underline: false,
                doubleUnderline: false,
                strike: false,
                vertAlign: 'baseline',
                wrapText: false,
                fontSizePt: 11,
                // Excel's Clear Formats drops the number format as well, so a
                // cell that was 0% or yyyy-mm-dd returns to General; the font
                // colour resets to Automatic (#000000) rather than a
                // hand-picked dark grey; and the typeface returns to the
                // workbook's base font instead of staying custom.
                textColor: '#000000', // token-exempt: Excel "Automatic" ink is a document-model value, independent of the application theme.
                fontName: '',
                fillColor: 'transparent',
                align: 'general',
                vertical: 'bottom',
                border: '',
                numberFormat: ''
              })
            }
          >
            <Eraser size={14} />
          </TextButton>
        }
        formatActions={
          <>
            <div className="office-sheet-font-actions">
              <AntSelect
                aria-label={interfaceCopy('单元格字体')}
                size="small"
                variant="borderless"
                value={String(format.fontName || '')}
                disabled={cellLocked || styleLocked}
                onChange={(selectedValue) => setFormat({ fontName: selectedValue })}
                options={[
                  { value: '', label: <>{interfaceCopy('字体')}</>, disabled: true },
                  ...[
                    format.fontName &&
                    ![...OFFICE_THEME_EA_FONTS, ...OFFICE_THEME_LATIN_FONTS].includes(
                      format.fontName
                    )
                      ? { value: String(format.fontName), label: <>{format.fontName}</> }
                      : null
                  ].filter((option) => option !== null),
                  ...[...OFFICE_THEME_EA_FONTS, ...OFFICE_THEME_LATIN_FONTS].map((font) => ({
                    value: String(font),
                    label: <>{font}</>
                  }))
                ]}
              />
              <TextInput
                type="number"
                size="small"
                variant="borderless"
                step={0.5}
                aria-label={interfaceCopy('单元格字号')}
                min={1}
                max={409}
                value={format.fontSizePt || 11}
                disabled={cellLocked || styleLocked}
                onChange={(event) => {
                  const size = Number(event.target.value);
                  if (size >= 1 && size <= 409) setFormat({ fontSizePt: size });
                }}
              />
              <OfficeSheetFontTools
                format={format}
                disabled={cellLocked || styleLocked}
                onChange={setFormat}
              />
            </div>
            <div className="office-sheet-format-strip">
              <div className="office-sheet-format-color">
                <span>{interfaceCopy('文字颜色')}</span>
                <OfficeColorPicker
                  label={interfaceCopy('单元格文字颜色')}
                  value={format.textColor || '#263445'}
                  disabled={cellLocked || styleLocked}
                  onChange={(color) => setFormat({ textColor: color || '#263445' })}
                >
                  <ColorTrigger
                    label={interfaceCopy('单元格文字颜色')}
                    kind="text"
                    value={format.textColor}
                    fallback="#263445"
                    disabled={cellLocked || styleLocked}
                  />
                </OfficeColorPicker>
              </div>
              <div className="office-sheet-format-color">
                <span>{interfaceCopy('填充颜色')}</span>
                <OfficeColorPicker
                  label={interfaceCopy('单元格填充颜色')}
                  value={format.fillColor}
                  allowTransparent
                  disabled={cellLocked || styleLocked}
                  onChange={(color) => setFormat({ fillColor: color || 'transparent' })}
                >
                  <ColorTrigger
                    label={interfaceCopy('单元格填充颜色')}
                    kind="fill"
                    value={format.fillColor}
                    fallback="#ffffff"
                    disabled={cellLocked || styleLocked}
                  />
                </OfficeColorPicker>
              </div>
              <Dropdown
                trigger={['click']}
                destroyOnHidden
                menu={{
                  selectable: true,
                  selectedKeys: [format.fillPattern ?? 'solid'],
                  items: [
                    { key: 'solid', label: interfaceCopy('纯色填充') },
                    { key: 'gray125', label: interfaceCopy('12.5% 灰') },
                    { key: 'gray0625', label: interfaceCopy('6.25% 灰') },
                    { key: 'lightGray', label: interfaceCopy('浅灰') },
                    { key: 'mediumGray', label: interfaceCopy('中灰') },
                    { key: 'darkGray', label: interfaceCopy('深灰') },
                    { key: 'lightUp', label: interfaceCopy('浅斜线上') },
                    { key: 'lightDown', label: interfaceCopy('浅斜线下') },
                    { key: 'lightHorizontal', label: interfaceCopy('浅横线') },
                    { key: 'lightVertical', label: interfaceCopy('浅竖线') },
                    { key: 'darkUp', label: interfaceCopy('深斜线上') },
                    { key: 'darkDown', label: interfaceCopy('深斜线下') },
                    { key: 'darkHorizontal', label: interfaceCopy('深横线') },
                    { key: 'darkVertical', label: interfaceCopy('深竖线') }
                  ],
                  onClick: ({ key }) => setFormat({ fillPattern: key })
                }}
              >
                <TextButton
                  type="text"
                  size="small"
                  data-control="cell-fill-pattern"
                  aria-label={interfaceCopy('单元格填充图案')}
                  title={interfaceCopy('填充图案')}
                  disabled={cellLocked || styleLocked}
                >
                  <PaintBucket size={16} />
                  <ChevronDown size={12} />
                </TextButton>
              </Dropdown>
              <Dropdown
                trigger={['click']}
                menu={{
                  selectable: true,
                  selectedKeys: [format.border || 'none'],
                  items: [
                    { key: 'none', label: interfaceCopy('无边框') },
                    { key: 'thin', label: interfaceCopy('细边框') },
                    { key: 'medium', label: interfaceCopy('中等边框') },
                    { key: 'thick', label: interfaceCopy('粗边框') },
                    { key: 'dashed', label: interfaceCopy('虚线边框') },
                    { key: 'dotted', label: interfaceCopy('点线边框') },
                    { key: 'double', label: interfaceCopy('双线边框') }
                  ],
                  onClick: ({ key }) => setFormat({ border: key === 'none' ? '' : key })
                }}
              >
                <TextButton
                  type="text"
                  size="small"
                  data-control="cell-border"
                  aria-label={interfaceCopy('单元格边框')}
                  title={interfaceCopy('边框')}
                  disabled={cellLocked || styleLocked}
                >
                  <Grid2X2 size={16} />
                  <ChevronDown size={12} />
                </TextButton>
              </Dropdown>
              <Dropdown
                trigger={['click']}
                menu={{
                  selectable: true,
                  selectedKeys: [format.diagonalBorder || 'none'],
                  items: [
                    { key: 'none', label: interfaceCopy('无对角线') },
                    { key: 'up', label: interfaceCopy('左上到右下') },
                    { key: 'down', label: interfaceCopy('右上到左下') },
                    { key: 'both', label: interfaceCopy('双向对角线') }
                  ],
                  onClick: ({ key }) =>
                    setFormat({ diagonalBorder: key as XlsxCellFormat['diagonalBorder'] })
                }}
              >
                <TextButton
                  type="text"
                  size="small"
                  data-control="cell-diagonal-border"
                  aria-label={interfaceCopy('单元格对角线')}
                  title={interfaceCopy('对角线边框')}
                  disabled={cellLocked || styleLocked}
                >
                  <Slash size={16} />
                  <ChevronDown size={12} />
                </TextButton>
              </Dropdown>
            </div>
          </>
        }
        alignmentAction={
          <Dropdown
            trigger={['click']}
            destroyOnHidden
            menu={{
              selectable: true,
              selectedKeys: [format.align || 'left'],
              items: [
                { key: 'left', label: interfaceCopy('左对齐'), icon: <AlignLeft size={14} /> },
                { key: 'center', label: interfaceCopy('居中'), icon: <AlignCenter size={14} /> },
                { key: 'right', label: interfaceCopy('右对齐'), icon: <AlignRight size={14} /> }
              ],
              onClick: ({ key }) => setFormat({ align: key })
            }}
          >
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('单元格对齐')}
              title={interfaceCopy('水平对齐')}
              disabled={cellLocked || styleLocked}
            >
              {format.align === 'center' ? (
                <AlignCenter size={14} />
              ) : format.align === 'right' ? (
                <AlignRight size={14} />
              ) : (
                <AlignLeft size={14} />
              )}
              <ChevronDown size={12} />
            </TextButton>
          </Dropdown>
        }
        verticalAction={
          <Dropdown
            trigger={['click']}
            destroyOnHidden
            menu={{
              selectable: true,
              selectedKeys: [format.vertical || 'bottom'],
              items: [
                {
                  key: 'top',
                  label: interfaceCopy('顶端对齐'),
                  icon: <ArrowUpToLine size={14} />
                },
                {
                  key: 'center',
                  label: interfaceCopy('居中对齐'),
                  icon: <AlignVerticalJustifyEnd size={14} />
                },
                {
                  key: 'bottom',
                  label: interfaceCopy('底端对齐'),
                  icon: <ArrowDownToLine size={14} />
                }
              ],
              onClick: ({ key }) => setFormat({ vertical: key })
            }}
          >
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('单元格垂直对齐')}
              title={interfaceCopy('垂直对齐')}
              disabled={cellLocked || styleLocked}
            >
              {format.vertical === 'top' ? (
                <ArrowUpToLine size={14} />
              ) : format.vertical === 'center' ? (
                <AlignVerticalJustifyEnd size={14} />
              ) : (
                <ArrowDownToLine size={14} />
              )}
              <ChevronDown size={10} />
            </TextButton>
          </Dropdown>
        }
        wrapAction={
          <>
            <TextButton
              type="text"
              aria-label={interfaceCopy('单元格自动换行')}
              title={interfaceCopy('自动换行')}
              aria-pressed={Boolean(format.wrapText)}
              disabled={cellLocked || styleLocked}
              onClick={() => setFormat({ wrapText: !format.wrapText })}
            >
              <WrapText size={14} />
            </TextButton>
            <TextButton
              type="text"
              size="small"
              aria-label={interfaceCopy('收缩以适合')}
              title={interfaceCopy('收缩文字以适合单元格宽度')}
              aria-pressed={Boolean(format.shrinkToFit)}
              disabled={cellLocked || styleLocked}
              onClick={() => setFormat({ shrinkToFit: !format.shrinkToFit })}
            >
              <Minimize2 size={14} />
            </TextButton>
          </>
        }
        lockedAction={
          <TextButton
            type="text"
            size="small"
            aria-label={interfaceCopy('锁定单元格')}
            title={
              format.locked === false
                ? interfaceCopy('单元格未锁定 · 点击锁定')
                : interfaceCopy('单元格已锁定 · 点击解除')
            }
            aria-pressed={format.locked !== false}
            disabled={cellLocked || styleLocked}
            onClick={() => setFormat({ locked: format.locked === false })}
          >
            <Lock size={14} />
          </TextButton>
        }
        formulaHiddenAction={
          <TextButton
            type="text"
            size="small"
            aria-label={interfaceCopy('隐藏公式')}
            title={interfaceCopy('保护工作表时隐藏公式')}
            aria-pressed={Boolean(format.formulaHidden)}
            disabled={cellLocked || styleLocked}
            onClick={() => setFormat({ formulaHidden: !format.formulaHidden })}
          >
            <EyeOff size={14} />
          </TextButton>
        }
        decreaseIndentAction={
          <TextButton
            type="text"
            size="small"
            aria-label={interfaceCopy('减少单元格缩进')}
            title={interfaceCopy('减少缩进')}
            disabled={cellLocked || styleLocked || (format.indent ?? 0) <= 0}
            onClick={() => setFormat({ indent: Math.max(0, (format.indent ?? 0) - 1) })}
          >
            <IndentDecrease size={14} />
          </TextButton>
        }
        increaseIndentAction={
          <TextButton
            type="text"
            size="small"
            aria-label={interfaceCopy('增加单元格缩进')}
            title={interfaceCopy('增加缩进')}
            disabled={cellLocked || styleLocked || (format.indent ?? 0) >= 250}
            onClick={() => setFormat({ indent: Math.min(250, (format.indent ?? 0) + 1) })}
          >
            <IndentIncrease size={14} />
          </TextButton>
        }
        textRotationAction={
          <>
            <Dropdown
              trigger={['click']}
              destroyOnHidden
              menu={{
                selectable: true,
                selectedKeys: [String(format.textRotation ?? 0)],
                items: [
                  { key: '0', label: interfaceCopy('水平文字') },
                  { key: '45', label: interfaceCopy('向上旋转 45°') },
                  { key: '90', label: interfaceCopy('向上旋转 90°') },
                  { key: '135', label: interfaceCopy('向下旋转 45°') },
                  { key: '180', label: interfaceCopy('向下旋转 90°') },
                  { key: '255', label: interfaceCopy('竖排文字') }
                ],
                onClick: ({ key }) => setFormat({ textRotation: Number(key) })
              }}
            >
              <TextButton
                type="text"
                size="small"
                aria-label={interfaceCopy('文字方向')}
                title={interfaceCopy('文字方向')}
                disabled={cellLocked || styleLocked}
              >
                <ALargeSmall size={14} />
                <ChevronDown size={12} />
              </TextButton>
            </Dropdown>
            <Dropdown
              trigger={['click']}
              destroyOnHidden
              menu={{
                selectable: true,
                selectedKeys: [String(format.readingOrder ?? 0)],
                items: [
                  { key: '0', label: interfaceCopy('上下文') },
                  { key: '1', label: interfaceCopy('从左到右') },
                  { key: '2', label: interfaceCopy('从右到左') }
                ],
                onClick: ({ key }) => setFormat({ readingOrder: Number(key) })
              }}
            >
              <TextButton
                type="text"
                size="small"
                aria-label={interfaceCopy('文字阅读顺序')}
                title={interfaceCopy('阅读顺序')}
                disabled={cellLocked || styleLocked}
              >
                <ArrowLeftRight size={14} />
                <ChevronDown size={12} />
              </TextButton>
            </Dropdown>
          </>
        }
        cellStyleAction={
          cellStyles.length ? (
            <Dropdown
              trigger={['click']}
              destroyOnHidden
              menu={{
                items: cellStyles.map((style) => ({
                  key: style.name,
                  label: (
                    <span title={style.note}>
                      {style.name}
                      {style.note ? ` · ${style.note}` : ''}
                    </span>
                  ),
                  onClick: () => setFormat({ styleName: style.name })
                }))
              }}
            >
              <TextButton
                type="text"
                size="small"
                aria-label={interfaceCopy('单元格样式')}
                title={interfaceCopy('单元格样式')}
                disabled={cellLocked || styleLocked}
              >
                <Grid2X2 size={14} />
                <ChevronDown size={12} />
              </TextButton>
            </Dropdown>
          ) : undefined
        }
        numberFormatAction={
          <AntSelect
            size="small"
            variant="borderless"
            aria-label={interfaceCopy('单元格数字格式')}
            value={String(numberFormat)}
            disabled={cellLocked || styleLocked}
            onChange={(selectedValue) => setFormat({ numberFormat: selectedValue })}
            options={sheetNumberFormatOptions(String(numberFormat)).map((option) => ({
              value: option.value,
              label: (
                <>{option.value === option.label ? option.label : interfaceCopy(option.label)}</>
              )
            }))}
          />
        }
        percentAction={
          <TextButton
            type="text"
            size="small"
            aria-label={interfaceCopy('百分比样式')}
            aria-pressed={numberFormat === '0%'}
            title={interfaceCopy('百分比样式')}
            disabled={cellLocked || styleLocked}
            onClick={() => setFormat({ numberFormat: numberFormat === '0%' ? '' : '0%' })}
          >
            <Percent size={14} />
          </TextButton>
        }
        thousandsAction={
          <TextButton
            type="text"
            size="small"
            aria-label={interfaceCopy('千位分隔样式')}
            aria-pressed={numberFormat === '#,##0.##'}
            title={interfaceCopy('千位分隔样式')}
            disabled={cellLocked || styleLocked}
            onClick={() =>
              setFormat({ numberFormat: numberFormat === '#,##0.##' ? '' : '#,##0.##' })
            }
          >
            <span className="office-sheet-thousands-symbol" aria-hidden>
              0<sup>00</sup>
            </span>
          </TextButton>
        }
        increaseDecimalAction={
          <TextButton
            type="text"
            size="small"
            aria-label={interfaceCopy('增加小数位数')}
            title={interfaceCopy('增加小数位数')}
            disabled={cellLocked || styleLocked}
            onClick={() => setFormat({ numberFormat: stepDecimalPlaces(String(numberFormat), 1) })}
          >
            <span className="office-sheet-thousands-symbol" aria-hidden>
              .0<sup>0</sup>
            </span>
          </TextButton>
        }
        decreaseDecimalAction={
          <TextButton
            type="text"
            size="small"
            aria-label={interfaceCopy('减少小数位数')}
            title={interfaceCopy('减少小数位数')}
            disabled={cellLocked || styleLocked}
            onClick={() => setFormat({ numberFormat: stepDecimalPlaces(String(numberFormat), -1) })}
          >
            <span className="office-sheet-thousands-symbol" aria-hidden>
              .0
            </span>
          </TextButton>
        }
      />
      {session.layoutNotice ? (
        <StatusNotice
          as="div"
          tone="info"
          className="office-grid-status office-grid-cascade-status"
          role="status"
        >
          {session.layoutNotice}
        </StatusNotice>
      ) : null}
      {clipboard.state.kind !== 'idle' ? (
        <StatusNotice
          as="div"
          tone={clipboard.state.kind === 'error' ? 'error' : 'info'}
          className="office-grid-status office-grid-copy-status"
          role={clipboard.state.kind === 'error' ? 'alert' : 'status'}
        >
          {clipboard.state.kind === 'loading' ? (
            <>
              {interfaceCopy('正在复制 ')}
              {clipboard.state.label} · {clipboard.state.progress.completed}/
              {clipboard.state.progress.total}
              <TextButton type="text" size="small" onClick={clipboard.cancel}>
                {interfaceCopy('取消复制')}
              </TextButton>
            </>
          ) : clipboard.state.kind === 'ready' ? (
            interfaceCopy('{{v0}} 已准备好，请再次按 Ctrl/⌘ C 复制。', {
              v0: clipboard.state.label
            })
          ) : clipboard.state.kind === 'copied' ? (
            interfaceCopy('已复制 {{v0}} · {{v1}} 格', {
              v0: clipboard.state.label,
              v1: clipboard.state.count
            })
          ) : (
            clipboard.state.message
          )}
        </StatusNotice>
      ) : null}
      {(() => {
        const active = sheetWindow.sheet ?? sheet;
        const readOnlyReason = active?.readOnlyReason;
        const pivots = active?.pivots ?? [];
        const pivotReadOnly = active?.pivotReadOnly === true;
        if (!readOnlyReason && !pivots.length) return null;
        return (
          <div className="office-grid-status office-grid-pivots" role="status">
            {readOnlyReason ? <p>{interfaceCopy(readOnlyReason)}</p> : null}
            {pivotReadOnly ? (
              <p>{interfaceCopy('透视表的输出区域为只读，其余单元格可正常编辑。')}</p>
            ) : null}
            {pivots.map((pivot, index) => (
              <dl key={`${pivot.name}-${index}`} aria-label={interfaceCopy('数据透视表')}>
                <dt>{interfaceCopy('数据透视表')}</dt>
                <dd>{pivot.name || interfaceCopy('未命名')}</dd>
                {pivot.ref ? (
                  <>
                    <dt>{interfaceCopy('输出区域')}</dt>
                    <dd>{pivot.ref}</dd>
                  </>
                ) : null}
                {pivot.summary?.source ? (
                  <>
                    <dt>{interfaceCopy('数据源')}</dt>
                    <dd>{pivot.summary.source}</dd>
                  </>
                ) : null}
                {pivot.summary?.rows.length ? (
                  <>
                    <dt>{interfaceCopy('行')}</dt>
                    <dd>{pivot.summary.rows.map((field) => field.name).join('、')}</dd>
                  </>
                ) : null}
                {pivot.summary?.columns.length ? (
                  <>
                    <dt>{interfaceCopy('列')}</dt>
                    <dd>{pivot.summary.columns.map((field) => field.name).join('、')}</dd>
                  </>
                ) : null}
                {pivot.summary?.values.length ? (
                  <>
                    <dt>{interfaceCopy('值')}</dt>
                    <dd>{pivot.summary.values.map((field) => field.name).join('、')}</dd>
                  </>
                ) : null}
              </dl>
            ))}
          </div>
        );
      })()}
      {addressError ? (
        <StatusNotice as="p" tone="error" className="office-grid-status" role="alert">
          {addressError}
        </StatusNotice>
      ) : null}
      {sheetWindow.loading ? (
        <ContentState
          busy
          title={interfaceCopy('正在加载此区域…')}
          className="office-grid-status"
        />
      ) : null}
      {sheetWindow.error ? (
        <StatusNotice as="div" tone="error" className="office-grid-status" role="alert">
          {sheetWindow.error}
          <TextButton
            autoInsertSpace={false}
            htmlType="button"
            onClick={sheetWindow.retry}
            type="text"
          >
            {interfaceCopy('重试加载此区域')}
          </TextButton>
        </StatusNotice>
      ) : null}
      <div
        ref={gridScroll}
        tabIndex={-1}
        className="office-grid-scroll"
        onPointerUp={() => finishPaint.current()}
        onPointerCancel={() => {
          paintGesture.current = undefined;
          draggingCells.current = undefined;
        }}
        onPointerLeave={(event) => {
          if (!event.buttons) draggingCells.current = undefined;
        }}
        onScroll={(event) => {
          if (!sheetScrollRestored()) return;
          const { scrollTop: top, scrollLeft: left } = event.currentTarget;
          if (viewport.scroll.top !== top || viewport.scroll.left !== left)
            setViewport({ scroll: { top, left } });
        }}
        onCopy={(event) => {
          if (editingCell || !hasCellSelection || !range) return;
          clipboard.copy(event, selectedRange);
        }}
        onPaste={(event) => {
          if (cellLocked || editingCell) return;
          const text = event.clipboardData.getData('text/plain');
          if (!text && !event.clipboardData.types?.includes('text/plain')) return;
          if (!text.includes('\t') && !text.includes('\n') && !text.includes('\r')) {
            event.preventDefault();
            change(activeCell, text);
            return;
          }
          event.preventDefault();
          try {
            const paste = sheetPaste(sheet.sheetId, activeCell, text);
            const singleValue = paste.values[`cell:${sheet.sheetId}:${activeCell}`];
            if (
              singleValue !== undefined &&
              paste.range === `${activeCell}:${activeCell}` &&
              Object.keys(paste.values).length === 1
            ) {
              change(activeCell, singleValue);
              setSelectedRange(activeCell);
              setAddressError('');
              return;
            }
            session.stage(`paste:${sheet.sheetId}:${paste.range}`, [paste.command], paste.values);
            setSelectedRange(paste.range);
            setAddressError('');
          } catch (error) {
            setAddressError(error instanceof Error ? error.message : '无法粘贴此区域');
          }
        }}
      >
        <div
          className="office-sheet-canvas"
          style={{
            position: 'relative',
            width: 'max-content',
            zoom: sheetZoom === 100 ? undefined : sheetZoom / 100
          }}
        >
          <table
            style={{
              width: leftCursor,
              // sheetView@rightToLeft lays the sheet out right-to-left, so
              // column A sits at the right and the header column at the edge.
              direction: sheet.rightToLeft ? 'rtl' : undefined
            }}
            className={`office-grid-table${gridlines ? '' : ' is-gridlines-hidden'}`}
            role="grid"
            aria-label={interfaceCopy('{{v0}} 工作表', { v0: sheet.name })}
            aria-multiselectable="true"
          >
            <colgroup>
              {hideHeaders ? null : <col style={{ width: 44 }} />}
              {visibleColumns.map((column) => (
                <col key={column} style={{ width: columnWidth(column) }} />
              ))}
            </colgroup>
            {hideHeaders ? null : (
              <thead>
                <tr>
                  <th />
                  <>
                    {visibleColumns.map((column) => {
                      // `columnName` is 0-based; the filter range and cell
                      // addresses are 1-based, so convert once here.
                      const oneBased = columnStart + column + 1;
                      const activeSheet = sheetWindow.sheet ?? sheet;
                      const filterBounds = activeSheet?.autoFilter
                        ? sheetRange(activeSheet.autoFilter)
                        : undefined;
                      // The value list reads only the loaded window, so offer the
                      // funnel only when the whole filter range is loaded — else a
                      // value outside the window would be missing from the list
                      // and filtering could hide rows the user never saw.
                      const filterLoaded =
                        Boolean(activeSheet && filterBounds) &&
                        sheetWindowCovers(
                          activeSheet!,
                          Boolean(inspect?.partial),
                          filterBounds!.top,
                          filterBounds!.left,
                          filterBounds!.bottom - filterBounds!.top + 1,
                          filterBounds!.right - filterBounds!.left + 1
                        );
                      const showFilter =
                        Boolean(filterBounds) &&
                        filterLoaded &&
                        oneBased >= filterBounds!.left &&
                        oneBased <= filterBounds!.right;
                      const filterCurrent = activeSheet?.filterColumns?.find(
                        (item) => item.colId === oneBased - filterBounds!.left
                      )?.values;
                      return (
                        <th
                          key={column}
                          scope="col"
                          style={
                            frozenColumnLeft(column) !== undefined
                              ? { left: frozenColumnLeft(column), zIndex: 3 }
                              : undefined
                          }
                        >
                          <span className="office-grid-column-head">
                            {columnName(columnStart + column)}
                            {showFilter && activeSheet ? (
                              <OfficeSheetFilterMenu
                                sheet={activeSheet}
                                column={oneBased}
                                current={filterCurrent}
                                disabled={filterLocked}
                                onApply={(values) =>
                                  applyFilterColumn(oneBased - filterBounds!.left, values)
                                }
                              />
                            ) : null}
                          </span>
                        </th>
                      );
                    })}
                  </>
                </tr>
              </thead>
            )}
            <tbody>
              {visibleRows.map((row) => {
                return (
                  <tr
                    key={row}
                    style={{
                      // A 0 height is sheetFormatPr@zeroHeight collapsing a
                      // default-height row, so test for presence, not truthiness.
                      height:
                        sheetWindow.sheet?.rowHeights?.[row] !== undefined
                          ? `${sheetWindow.sheet.rowHeights[row]}pt`
                          : undefined,
                      position: row <= (sheetWindow.sheet?.frozenRows ?? 0) ? 'sticky' : undefined,
                      top:
                        row <= (sheetWindow.sheet?.frozenRows ?? 0)
                          ? (hideHeaders ? 0 : 27) +
                            Array.from(
                              { length: row - 1 },
                              (_, index) =>
                                ((sheetWindow.sheet?.rowHeights?.[index + 1] ?? 16.8) * 4) / 3
                            ).reduce((sum, height) => sum + height, 0)
                          : undefined,
                      zIndex: row <= (sheetWindow.sheet?.frozenRows ?? 0) ? 2 : undefined
                    }}
                  >
                    {hideHeaders ? null : <th scope="row">{row}</th>}
                    {visibleColumns.map((column) => {
                      const cell = `${columnName(columnStart + column)}${row}`,
                        value = cells.get(cell);
                      const style = {
                        ...sheetTableCellFormat(sheetWindow.sheet?.tables ?? sheet.tables, cell),
                        ...cellFormat(cell)
                      };
                      const cellKey = `cell:${sheet.sheetId}:${cell}`;
                      const merge = merged.find((area) => inRange(cell, area));
                      const fullMerge =
                        merge &&
                        merge.left > columnStart &&
                        merge.right <= columnStart + columns &&
                        merge.top > start &&
                        merge.bottom <= start + rows;
                      const mergeColumns = fullMerge
                        ? visibleColumns.filter(
                            (c) =>
                              columnStart + c + 1 >= merge.left &&
                              columnStart + c + 1 <= merge.right
                          )
                        : [];
                      // A hidden row never renders, so a merge across it spans
                      // only the visible rows or the table misaligns.
                      const mergeRows = fullMerge
                        ? visibleRows.filter((r) => r >= merge.top && r <= merge.bottom)
                        : [];
                      // A hidden top row never renders, so the merge anchors on the
                      // first visible row instead of vanishing, matching the column
                      // anchor (mergeColumns[0]).
                      const mergeRowCount = mergeRows.length;
                      if (fullMerge && (row !== mergeRows[0] || column !== mergeColumns[0]))
                        return null;
                      const multiline = Boolean(
                        // shrinkToFit keeps the cell on one line; wrap is off.
                        !style.shrinkToFit &&
                        (style.wrapText ||
                          /[\r\n]/.test(valueOf(cell)) ||
                          (editingCell?.cell === cell && /[\r\n]/.test(editingCell.before)))
                      );
                      const rotating = Boolean(style.textRotation && editingCell?.cell !== cell);
                      const editing =
                        editingCell?.sheetId === sheet.sheetId && editingCell.cell === cell;
                      // Excel hides a numeric zero when the sheet turns zeros
                      // off; a zero-valued cell shows blank unless it is being
                      // edited, so the stored 0 is still reachable.
                      const hideZero =
                        sheet.showZeros === false &&
                        !editing &&
                        session.values[`cell:${sheet.sheetId}:${cell}`] === undefined &&
                        Boolean(value) &&
                        value?.rawValue !== undefined &&
                        value.rawValue.trim() !== '' &&
                        Number(value.rawValue) === 0;
                      const displayValue =
                        session.values[`cell:${sheet.sheetId}:${cell}`] ??
                        (value?.calculation === 'deferred'
                          ? '待重算'
                          : sheet.showFormulas && value?.formula && !editing
                            ? `=${value.formula}`
                            : hideZero
                              ? ''
                              : (value?.displayValue ?? value?.value ?? ''));
                      // A link only shows in its resting state; an open editor
                      // keeps the plain value so the URL styling never fights
                      // the caret.
                      const cellLink =
                        editingCell?.sheetId === sheet.sheetId && editingCell.cell === cell
                          ? undefined
                          : value?.hyperlink;
                      const textStyle: CSSProperties = {
                        fontWeight: style.bold ? 700 : 400,
                        fontStyle: style.italic ? 'italic' : 'normal',
                        textDecoration:
                          [
                            style.doubleUnderline
                              ? 'underline double'
                              : style.underline
                                ? 'underline'
                                : '',
                            style.strike ? 'line-through' : ''
                          ]
                            .filter(Boolean)
                            .join(' ') || undefined,
                        fontFamily: style.fontName,
                        fontSize: style.fontSizePt ? `${style.fontSizePt}pt` : undefined,
                        // shrinkToFit scales the text down and keeps it on one line.
                        ...sheetShrinkStyle(style),
                        color: invertCellColor(style.textColor, smartInvert),
                        textAlign: sheetCellTextAlign(style.align),
                        // Each alignment@indent level pads the text ~3 characters
                        // wide, matching how Excel steps the cell text in.
                        paddingInlineStart:
                          style.indent && style.indent > 0 ? `${style.indent * 3}ch` : undefined,
                        // readingOrder 2 lays the cell text out right-to-left;
                        // 1 is the explicit left-to-right default.
                        direction:
                          style.readingOrder === 2
                            ? 'rtl'
                            : style.readingOrder === 1
                              ? 'ltr'
                              : undefined,
                        verticalAlign:
                          style.vertAlign === 'superscript'
                            ? 'super'
                            : style.vertAlign === 'subscript'
                              ? 'sub'
                              : undefined
                      };
                      const fillPattern = sheetFillPatternImage(style.fillPattern);
                      return (
                        <td
                          key={cell}
                          style={{
                            // pane@xSplit freezes the leading columns; each sticks
                            // to its left edge so it stays visible while scrolling
                            // sideways. The frozen rows keep their own vertical
                            // sticky, so a frozen cell sticks on both axes.
                            ...(frozenColumnLeft(column) !== undefined
                              ? {
                                  position: 'sticky' as const,
                                  left: frozenColumnLeft(column),
                                  zIndex: 2
                                }
                              : {}),
                            backgroundColor: invertCellColor(style.fillColor, smartInvert),
                            // A diagonal cell rule draws corner-to-corner; the
                            // gradient stops sit just either side of the line
                            // so it reads as a single stroke, matching Excel.
                            // The fill pattern image layers over the rule.
                            backgroundImage:
                              [
                                style.diagonalBorder === 'up' || style.diagonalBorder === 'both'
                                  ? 'linear-gradient(to top right, transparent 49%, currentColor 49%, currentColor 51%, transparent 51%)'
                                  : '',
                                style.diagonalBorder === 'down' || style.diagonalBorder === 'both'
                                  ? 'linear-gradient(to bottom right, transparent 49%, currentColor 49%, currentColor 51%, transparent 51%)'
                                  : '',
                                fillPattern?.image ?? ''
                              ]
                                .filter(Boolean)
                                .join(', ') || undefined,
                            backgroundSize: fillPattern?.size,
                            verticalAlign:
                              style.vertical === 'center'
                                ? 'middle'
                                : style.vertical === 'top'
                                  ? 'top'
                                  : 'bottom',
                            boxShadow:
                              style.border === 'thin'
                                ? 'inset 0 0 0 1px currentColor'
                                : style.border === 'medium'
                                  ? 'inset 0 0 0 2px currentColor'
                                  : style.border === 'thick'
                                    ? 'inset 0 0 0 3px currentColor'
                                    : style.border === 'double'
                                      ? 'inset 0 0 0 1px currentColor, inset 0 0 0 3px currentColor'
                                      : undefined,
                            borderStyle:
                              style.border === 'dashed'
                                ? 'dashed'
                                : style.border === 'dotted'
                                  ? 'dotted'
                                  : undefined,
                            borderWidth:
                              style.border === 'dashed' || style.border === 'dotted'
                                ? '1px'
                                : undefined,
                            borderColor:
                              style.border === 'dashed' || style.border === 'dotted'
                                ? 'currentColor'
                                : undefined
                          }}
                          tabIndex={activeCell === cell ? 0 : -1}
                          role="gridcell"
                          aria-label={interfaceCopy('{{v0}} {{v1}} 单元格', {
                            v0: sheet.name,
                            v1: cell
                          })}
                          aria-selected={hasCellSelection && inRange(cell)}
                          data-focus-cell={cell}
                          data-editing={
                            (editingCell?.sheetId === sheet.sheetId && editingCell.cell === cell) ||
                            undefined
                          }
                          onFocus={(event) => {
                            if (event.target === event.currentTarget && !hasCellSelection)
                              setViewport({
                                hasCellSelection: true,
                                activeCell: cell,
                                selectedRange: cell
                              });
                          }}
                          onPointerDown={(event) => {
                            if (
                              (event.target as HTMLElement).closest('button') ||
                              event.button !== 0 ||
                              (editingCell?.cell === cell && editingCell.sheetId === sheet.sheetId)
                            )
                              return;
                            // Ctrl/⌘+click follows a link, matching Excel; a
                            // plain click still selects the cell.
                            if (cellLink && (event.ctrlKey || event.metaKey)) {
                              event.preventDefault();
                              openSheetHyperlink(cellLink);
                              return;
                            }
                            if (event.pointerType !== 'touch') event.preventDefault();
                            const anchor = event.shiftKey ? activeCell : cell;
                            draggingCells.current =
                              event.pointerType === 'touch'
                                ? undefined
                                : { pointerId: event.pointerId, anchor };
                            if (sheetPainter) {
                              paintGesture.current = {
                                pointerId: event.pointerId,
                                target: event.shiftKey
                                  ? (sheetReferenceRange(`${anchor}:${cell}`)?.address ?? cell)
                                  : cell,
                                patch: sheetPainter
                              };
                            }
                            selectCell(cell, event.shiftKey, anchor);
                          }}
                          onPointerEnter={(event) => {
                            const drag = draggingCells.current;
                            if (!event.buttons) {
                              draggingCells.current = undefined;
                              return;
                            }
                            if (drag && event.pointerId === drag.pointerId) {
                              selectCell(cell, true, drag.anchor, false);
                              if (paintGesture.current)
                                paintGesture.current.target =
                                  sheetReferenceRange(`${drag.anchor}:${cell}`)?.address ?? cell;
                            }
                          }}
                          onDoubleClick={(event) => {
                            if (!(event.target as HTMLElement).closest('button'))
                              beginCellEdit(cell);
                          }}
                          onKeyDown={(event) => {
                            if (
                              event.target !== event.currentTarget ||
                              event.nativeEvent.isComposing
                            )
                              return;
                            if (event.key === 'F2') {
                              event.preventDefault();
                              beginCellEdit(activeCell);
                              return;
                            }
                            if (event.altKey || event.metaKey || event.ctrlKey) return;
                            if (
                              [
                                'Enter',
                                'Tab',
                                'ArrowUp',
                                'ArrowDown',
                                'ArrowLeft',
                                'ArrowRight'
                              ].includes(event.key)
                            ) {
                              event.preventDefault();
                              moveCell(event.key, event.shiftKey);
                            } else if (event.key === 'Delete') {
                              event.preventDefault();
                              clearSelectedCells();
                            } else if (event.key === 'Backspace') {
                              event.preventDefault();
                              beginCellEdit(activeCell, '');
                            } else if (event.key.length === 1) {
                              event.preventDefault();
                              beginCellEdit(activeCell, event.key);
                            } else if (event.key === 'Escape') {
                              event.preventDefault();
                              if (sheetPainter) {
                                setSheetPainter(undefined);
                                paintGesture.current = undefined;
                              } else selectCell(activeCell);
                            }
                          }}
                          colSpan={fullMerge ? mergeColumns.length : undefined}
                          rowSpan={fullMerge ? mergeRowCount : undefined}
                          // A disabled cell input cannot show a tooltip, so the
                          // reason it is locked rides the cell itself.
                          title={value?.truncated ? interfaceCopy('内容未完整载入') : undefined}
                          data-in-range={inRange(cell) || undefined}
                          className={`${activeCell === cell ? 'is-active' : ''}${
                            proposalKeys.includes(cellKey) ||
                            proposalRanges.some((area) => inRange(cell, area))
                              ? ' has-ai-proposal'
                              : ''
                          }`}
                        >
                          {inlineProposal && proposalKeys.includes(cellKey) ? (
                            <OfficeInlineProposalReview
                              key={`${inlineProposal.proposalId}:${cellKey}`}
                              changeKey={cellKey}
                              label={interfaceCopy('{{v0}} {{v1}} 单元格', {
                                v0: sheet.name,
                                v1: cell
                              })}
                              compact
                              proposal={inlineProposal}
                            />
                          ) : null}
                          {rotating ? (
                            <OfficeSheetCellText
                              text={displayValue}
                              rotation={style.textRotation!}
                              style={textStyle}
                            />
                          ) : null}
                          <DocumentCellInput
                            multiline={multiline}
                            hidden={rotating}
                            data-cell={cell}
                            tabIndex={-1}
                            readOnly={
                              editingCell?.sheetId !== sheet.sheetId || editingCell.cell !== cell
                            }
                            {...(multiline ? { rows: 1 } : {})}
                            aria-label={`${sheet.name} ${cell}`}
                            disabled={
                              cellLocked ||
                              pivotCellLocked(cell) ||
                              value?.truncated ||
                              Boolean(merge && !fullMerge)
                            }
                            value={
                              (editingCell?.sheetId === sheet.sheetId &&
                                editingCell.cell === cell) ||
                              session.values[`cell:${sheet.sheetId}:${cell}`] !== undefined
                                ? valueOf(cell)
                                : value?.calculation === 'deferred'
                                  ? '待重算'
                                  : sheet.showFormulas && value?.formula
                                    ? `=${value.formula}`
                                    : hideZero
                                      ? ''
                                      : (value?.displayValue ?? value?.value ?? '')
                            }
                            title={
                              value?.formula
                                ? sheetFormulaTitle(value)
                                : cellLink
                                  ? `${cellLink} · Ctrl/⌘ 单击打开`
                                  : undefined
                            }
                            style={
                              rotating
                                ? { ...textStyle, display: 'none' }
                                : cellLink
                                  ? {
                                      ...textStyle,
                                      color: 'var(--color-primary)',
                                      textDecoration: 'underline'
                                    }
                                  : textStyle
                            }
                            onFocus={() => {
                              // Only F2/double-click/programmatic editing focuses the inner input.
                              if (
                                editingCell?.cell !== cell ||
                                editingCell.sheetId !== sheet.sheetId
                              )
                                beginCellEdit(cell);
                            }}
                            onBlur={() => setEditingCell(undefined)}
                            onKeyDown={(event) => {
                              if (event.nativeEvent.isComposing) return;
                              if (event.key === 'Escape') {
                                event.preventDefault();
                                event.stopPropagation();
                                if (editingCell) change(cell, editingCell.before);
                                selectCell(cell);
                              } else if (
                                ['Enter', 'Tab'].includes(event.key) &&
                                !event.altKey &&
                                !event.ctrlKey &&
                                !event.metaKey
                              ) {
                                event.preventDefault();
                                event.stopPropagation();
                                moveCell(event.key, event.shiftKey);
                              }
                            }}
                            onChange={(event) => change(cell, event.target.value)}
                          />
                          {annotations?.some(
                            (item) =>
                              item.status === 'open' &&
                              item.selection.sheetId === sheet.sheetId &&
                              (item.selection.cell === cell ||
                                item.selection.range?.split(':')[0] === cell)
                          ) ? (
                            <span className="office-grid-cell-note" aria-hidden />
                          ) : null}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
          <OfficeSheetCharts
            sheet={sheetWindow.sheet ?? sheet}
            rowStart={start + 1}
            columnStart={columnStart + 1}
            onDelete={
              !cellLocked && !session.busy && xlsxCommands?.includes('deleteChart')
                ? (chartId) =>
                    session.run('transact', {
                      commands: [{ type: 'deleteChart', sheetId: sheet.sheetId, chartId }]
                    })
                : undefined
            }
            onMove={
              !cellLocked && !session.busy && xlsxCommands?.includes('moveChart')
                ? (chartId, deltaX, deltaY) =>
                    session.run('transact', {
                      commands: [
                        { type: 'moveChart', sheetId: sheet.sheetId, chartId, deltaX, deltaY }
                      ]
                    })
                : undefined
            }
          />
        </div>
      </div>
      {statusContainers?.formula
        ? createPortal(
            <div className="office-formula-bar office-sheet-status-formula">
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  const selectedAddress = sheetReferenceRange(address);
                  if (selectedAddress && address.includes(':')) {
                    const cell = selectedAddress.address.split(':')[0]!;
                    const position = sheetCellPosition(cell)!;
                    navigate(
                      Math.floor((position.row - 1) / 50) * 50,
                      Math.floor((position.column - 1) / 20) * 20,
                      cell,
                      selectedAddress.address
                    );
                    return;
                  }
                  const position = sheetCellPosition(address);
                  if (!position) {
                    setAddressError('请输入 A1–XFD1048576 范围内的单元格地址');
                    return;
                  }
                  navigate(
                    Math.floor((position.row - 1) / 50) * 50,
                    Math.floor((position.column - 1) / 20) * 20,
                    address.trim().toUpperCase()
                  );
                }}
              >
                <TextInput
                  size="small"
                  aria-label={interfaceCopy('跳转到单元格')}
                  title={interfaceCopy('输入单元格地址或区域，按回车跳转或选择')}
                  value={address}
                  onChange={(event) => setAddress(event.target.value)}
                />
              </form>
              <span aria-hidden>fx</span>
              <MultilineInput
                aria-label={interfaceCopy('单元格值或公式')}
                className="office-sheet-formula-value"
                size="small"
                autoSize={{ minRows: 1, maxRows: 1 }}
                value={valueOf(activeCell)}
                disabled={cellLocked}
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    !event.shiftKey &&
                    !event.altKey &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    gridRoot.current
                      ?.querySelector<HTMLElement>(`[data-focus-cell="${activeCell}"]`)
                      ?.focus({ preventScroll: true });
                  }
                }}
                onChange={(event) => change(activeCell, event.target.value)}
              />
              {(onReferenceSelection || onReferenceSelections) && hasCellSelection ? (
                <TextButton
                  type="text"
                  aria-label={interfaceCopy('引用选中单元格')}
                  title={interfaceCopy('引用 {{v0}}{{v1}}', {
                    v0: range?.address ?? interfaceCopy('选区'),
                    v1:
                      selectedCellCount > 1
                        ? interfaceCopy(' · {{v0}} 格', { v0: selectedCellCount })
                        : ''
                  })}
                  disabled={locked || !range}
                  onClick={() => void referenceSelectedCells()}
                >
                  <Link2 size={14} aria-hidden />
                  {interfaceCopy('引用选区')}
                </TextButton>
              ) : null}
              {cells.get(activeCell)?.formula &&
              cells.get(activeCell)?.calculation === 'deferred' ? (
                <small>{interfaceCopy('公式已保留，结果需在 Excel 中重算')}</small>
              ) : null}
              <OfficeAnnotationChrome
                active={active && hasCellSelection}
                onReturnFocus={() =>
                  gridRoot.current
                    ?.querySelector<HTMLElement>(`[data-focus-cell="${activeCell}"]`)
                    ?.focus({ preventScroll: true })
                }
                disabled={!hasCellSelection || !range}
                target={selectionForTarget?.({
                  sheetId: sheet.sheetId,
                  ...(range && selectedCellCount > 1
                    ? { range: range.address }
                    : { cell: activeCell }),
                  label: `${sheet.name} · ${selectedCellCount > 1 ? range?.address : activeCell}`
                })}
                annotations={annotations}
                submittedAnnotationIds={submittedAnnotationIds}
                proposalReviewScopes={proposalReviewScopes}
                locked={locked || session.dirty}
                blockedReason={
                  session.dirty ? '请先保存文档，再保存或引用批注。草稿会保留。' : undefined
                }
                onAdd={onAddAnnotation}
                onUpdate={onUpdateAnnotation}
                onRebind={onRebindAnnotation}
                onDelete={onDeleteAnnotation}
                onReference={onReferenceSelection}
              />
            </div>,
            statusContainers.formula
          )
        : null}
      {statusContainers?.tabs ? createPortal(sheetTabs, statusContainers.tabs) : sheetTabs}
      {statusContainers?.navigation
        ? createPortal(
            <OfficeToolbarPopover
              placement="topLeft"
              open={rangeOpen}
              onOpenChange={setRangeOpen}
              trigger={(open) => (
                <TextButton
                  hoverStyle="highlight"
                  type="text"
                  htmlType="button"
                  ref={rangeTrigger}
                  aria-label={interfaceCopy('导航')}
                  title={interfaceCopy('导航')}
                  aria-expanded={open}
                >
                  <Compass size={14} aria-hidden />
                  {interfaceCopy('导航')}
                </TextButton>
              )}
            >
              <div
                className="office-sheet-range-navigation"
                role="group"
                aria-label={interfaceCopy('范围导航')}
              >
                <header className="office-grid-pages" aria-label={interfaceCopy('当前范围')}>
                  <strong>
                    {interfaceCopy('当前显示范围：{{v0}}', {
                      v0: `${columnName(columnStart)}${start + 1}:${columnName(columnStart + columns - 1)}${start + rows}`
                    })}
                  </strong>
                  <TextButton
                    hoverStyle="highlight"
                    htmlType="button"
                    type="text"
                    aria-label={interfaceCopy('关闭范围')}
                    title={interfaceCopy('关闭范围 · Esc')}
                    onClick={() => {
                      setRangeOpen(false);
                      rangeTrigger.current?.focus();
                    }}
                  >
                    <X size={16} aria-hidden />
                  </TextButton>
                </header>
                <small className="office-sheet-range-step">
                  {interfaceCopy('行步长：50，列步长：20')}
                </small>
                <TextButton
                  hoverStyle="highlight"
                  className="office-sheet-range-up"
                  aria-label={interfaceCopy('上一段')}
                  title={interfaceCopy('上一段')}
                  type="text"
                  disabled={!start}
                  onClick={() => navigate(Math.max(0, start - 50), columnStart)}
                >
                  <ArrowUp size={16} aria-hidden />
                  {interfaceCopy('上一段')}
                </TextButton>
                <TextButton
                  hoverStyle="highlight"
                  className="office-sheet-range-down"
                  aria-label={interfaceCopy('下一段')}
                  title={interfaceCopy('下一段')}
                  type="text"
                  disabled={start + 50 >= 1048576}
                  onClick={() => navigate(start + 50, columnStart)}
                >
                  <ArrowDown size={16} aria-hidden />
                  {interfaceCopy('下一段')}
                </TextButton>
                <TextButton
                  hoverStyle="highlight"
                  className="office-sheet-range-left"
                  aria-label={interfaceCopy('前一组列')}
                  title={interfaceCopy('前一组列')}
                  type="text"
                  disabled={!columnStart}
                  onClick={() => navigate(start, Math.max(0, columnStart - 20))}
                >
                  <ArrowLeft size={16} aria-hidden />
                  {interfaceCopy('前一组列')}
                </TextButton>
                <TextButton
                  hoverStyle="highlight"
                  className="office-sheet-range-right"
                  aria-label={interfaceCopy('后一组列')}
                  title={interfaceCopy('后一组列')}
                  type="text"
                  disabled={columnStart + 20 >= 16384}
                  onClick={() => navigate(start, columnStart + 20)}
                >
                  <ArrowRight size={16} aria-hidden />
                  {interfaceCopy('后一组列')}
                </TextButton>
              </div>
            </OfficeToolbarPopover>,
            statusContainers.navigation
          )
        : null}
      {renamingSheet ? (
        <Modal
          title={interfaceCopy('重命名工作表')}
          open
          centered
          overlaySize="compact"
          destroyOnHidden
          onCancel={() => {
            setRenamingSheet(undefined);
            setRenameError('');
          }}
          footer={
            <>
              <TextButton
                type="text"
                onClick={() => {
                  setRenamingSheet(undefined);
                  setRenameError('');
                }}
              >
                {interfaceCopy('取消')}
              </TextButton>
              <TextButton type="primary" disabled={locked} onClick={submitSheetRename}>
                {interfaceCopy('确定')}
              </TextButton>
            </>
          }
        >
          <label className="office-sheet-rename-field">
            <span>{interfaceCopy('工作表名称')}</span>
            <TextInput
              aria-label={interfaceCopy('工作表名称')}
              value={renamingSheet.name}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !event.altKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  submitSheetRename();
                }
              }}
              onChange={(event) => {
                setRenameError('');
                setRenamingSheet((current) =>
                  current ? { ...current, name: event.target.value } : current
                );
              }}
            />
          </label>
          {renameError ? (
            <StatusNotice as="p" tone="error" className="office-sheet-rename-error" role="alert">
              {renameError}
            </StatusNotice>
          ) : null}
        </Modal>
      ) : null}
      {dataValidationOpen && sheet && range ? (
        <OfficeSheetDataValidationDialog
          sheetId={sheet.sheetId}
          range={range}
          session={session}
          disabled={cellLocked || !xlsxCommands?.includes('setDataValidation')}
          onClose={() => setDataValidationOpen(false)}
        />
      ) : null}
      {conditionalFormatOpen && sheet && range ? (
        <OfficeSheetConditionalFormatDialog
          sheetId={sheet.sheetId}
          range={range}
          session={session}
          disabled={cellLocked || !xlsxCommands?.includes('setConditionalFormat')}
          onClose={() => setConditionalFormatOpen(false)}
        />
      ) : null}
      {linkCell && sheet ? (
        <OfficeSheetLinkDialog
          sheetId={sheet.sheetId}
          cell={linkCell}
          current={cells.get(linkCell)?.hyperlink}
          session={session}
          onClose={() => setLinkCell(undefined)}
        />
      ) : null}
      {nameManagerOpen ? (
        <OfficeSheetNameManagerDialog
          session={session}
          names={definedNames}
          disabled={cellLocked || !xlsxCommands?.includes('setDefinedName')}
          onClose={() => setNameManagerOpen(false)}
        />
      ) : null}
      {quickNameOpen && sheet && range ? (
        <OfficeSheetQuickNameDialog
          session={session}
          sheetName={sheet.name}
          range={range}
          names={definedNames}
          disabled={cellLocked || !xlsxCommands?.includes('setDefinedName')}
          onClose={() => setQuickNameOpen(false)}
        />
      ) : null}
      {functionLibraryOpen ? (
        <OfficeSheetFunctionDialog
          onPick={(draft) => beginCellEdit(activeCell, draft)}
          onClose={() => setFunctionLibraryOpen(false)}
        />
      ) : null}
      {sheetPrinting ? (
        <OfficeSheetPrintPreview
          sheet={sheetWindow.sheet ?? sheet}
          cells={cells}
          cellFormat={cellFormat}
          onClose={() => setSheetPrinting(false)}
        />
      ) : null}
    </div>
  );
}
