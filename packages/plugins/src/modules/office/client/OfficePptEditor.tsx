import { useOfficeRevisionRequest } from './OfficeWritingFeedback';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  Select as AntSelect,
  ResizeHandle,
  Button as TextButton,
  CanvasSelectionTarget
} from '@keeco/components/basic';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { FilePicker } from '@keeco/components/basic/SpecialFields';
import {
  AArrowDown,
  AArrowUp,
  AlignCenter,
  AlignHorizontalDistributeCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Bold,
  ChartColumn,
  ChevronDown,
  Copy,
  Eraser,
  ImagePlus,
  Highlighter,
  IndentDecrease,
  IndentIncrease,
  Italic,
  Link2,
  Layers2,
  List,
  ListOrdered,
  MessageSquareText,
  PaintRoller,
  Sparkles,
  Square,
  Subscript,
  Superscript,
  Strikethrough,
  Trash2,
  Underline
} from 'lucide-react';
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode
} from 'react';
import { z } from 'zod';
import { OfficeViewActive, useOfficeViewState } from './officeViewState';
import { pptAlignBounds, type PptAlignKind } from './OfficePptAlign';
import { OfficePptLayers } from './OfficePptLayers';
import { OfficePptPrintPreview } from './OfficePptPrintPreview';
import { createOfficeSlideRenderer } from './OfficeSlideThumbnails';
import { uploadAgentAttachment } from '@keeco/shared/api/agentAttachments';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import {
  sameOfficeSelection,
  sameOfficeSelectionLocation
} from '@keeco/plugins/documents/client/api/office';
import {
  type OfficeCommand,
  type OfficeElement,
  type OfficeModificationAnnotation,
  type OfficeAnnotationSaveResult,
  type OfficeReviewScope,
  type OfficeSelection,
  type OfficeSlide,
  type OfficeThemeInfo
} from '@keeco/shared/api/types/office';
import { OfficePptScene } from './OfficePptScene';
import { OfficePptRuler } from './OfficePptRuler';
import { replaceSvgDraftText } from './officePptTextLayout';
import { OfficeChartComposer } from './OfficeChartComposer';
import {
  OfficePptTextBoxTools,
  OfficePptTableMenu,
  OfficePptChartMenu,
  OfficePptThemeGallery
} from './OfficePptInsertMenus';
import { OfficeShapeGallery } from './OfficeShapeGallery';
import { OfficePptThemeMenu } from './OfficePptThemeMenu';
import { ARROW_LINE_PRESETS } from './officeShapeCatalog';
import { OfficePptFontTools } from './OfficePptFontTools';
import { OfficePptCharacterSpacing } from './OfficePptCharacterSpacing';
import { OfficePptLineSpacing } from './OfficePptLineSpacing';
import { OfficePptParagraphSpacing } from './OfficePptParagraphSpacing';
import { OfficePptTextAnchor } from './OfficePptTextAnchor';
import { OfficePptFillTransparency } from './OfficePptFillTransparency';
import { OfficePptLineArrow } from './OfficePptLineArrow';
import { OfficePptRotateMenu } from './OfficePptRotateMenu';
import { OfficePptLineTransparency } from './OfficePptLineTransparency';
import { OfficePptTextInsets } from './OfficePptTextInsets';
import { OfficePptPictureCropMenu } from './OfficePptPictureCropMenu';
import { OfficePptTextColumnsMenu } from './OfficePptTextColumnsMenu';
import { OfficePptTextDirectionMenu } from './OfficePptTextDirectionMenu';
import { OfficePptPictureAdjustMenu } from './OfficePptPictureAdjustMenu';
import { OfficePptShapePresetMenu } from './OfficePptShapePresetMenu';
import { OfficePptPictureTransparencyMenu } from './OfficePptPictureTransparencyMenu';
import { OfficePptPictureGrayscaleMenu } from './OfficePptPictureGrayscaleMenu';
import { OfficePptTextAutoFit } from './OfficePptTextAutoFit';
import { OfficePptAdvancedTools } from './OfficePptAdvancedTools';
import {
  OfficePptLineDashMenu,
  OfficePptSoftEdgeMenu,
  officePptSlideSize
} from './OfficePptStartMenus';
import {
  OfficeColorPicker,
  OFFICE_THEME_EA_FONTS,
  OFFICE_THEME_LATIN_FONTS
} from './OfficeStylePickers';
import { pptTextCommands } from './officeTextEdit';
import type { OfficeSession } from './useOfficeSession';
import { OfficeSuiteToolbar } from './OfficeSuiteToolbar';
import { OfficeAnnotationChrome } from './OfficeAnnotationChrome';
import {
  OfficePptTextEditor,
  selectedSvgTextStyles,
  selectOfficeTextRange
} from './OfficePptTextEditor';

interface Props {
  zoom?: number;
  /** The deck's document zoom in percent, shared with the status bar. */
  zoomPercent?: number;
  onZoom?: (zoom: number) => void;
  session: OfficeSession;
  slide: OfficeSlide;
  svg: string;
  label: string;
  onSelection: (target: Partial<OfficeSelection>) => void;
  focusedElementId?: string;
  focusRequest?: { id: string; selection: OfficeSelection; preview?: boolean };
  annotations?: OfficeModificationAnnotation[];
  selectionForElement: (element?: OfficeElement) => OfficeSelection | undefined;
  onReferenceSelection?: (
    selection: OfficeSelection,
    annotations?: OfficeModificationAnnotation[]
  ) => void;
  onReferenceSelections?: (selections: OfficeSelection[]) => void;
  onAddAnnotation?: (
    selection: OfficeSelection,
    text: string,
    selections?: OfficeSelection[]
  ) => OfficeAnnotationSaveResult;
  onUpdateAnnotation?: (id: string, text: string) => OfficeModificationAnnotation | undefined;
  onRebindAnnotation?: (
    id: string,
    selection: OfficeSelection,
    selections?: OfficeSelection[]
  ) => OfficeModificationAnnotation | undefined;
  onDeleteAnnotation?: (id: string) => void;
  submittedAnnotationIds?: string[];
  proposalReviewScopes?: OfficeReviewScope[];
  proposalElementIds?: string[];
  reviewOverlay?: ReactNode;
  onPresent?: (fromStart: boolean) => void;
  toolbarContainer?: HTMLElement | null;
}
type Bounds = { xEmu: number; yEmu: number; cxEmu: number; cyEmu: number };
type PptTextStylePatch = {
  fillColor?: string;
  fillTransparency?: number;
  lineColor?: string;
  lineWidthPt?: number;
  lineDash?: string;
  lineStartArrow?: boolean;
  lineEndArrow?: boolean;
  lineTransparency?: number;
  glow?: boolean;
  highlightColor?: string;
  textColor?: string;
  fontSizePt?: number;
  characterSpacingPt?: number;
  /** OOXML baseline shift in 1/1000 percent; 30000 superscript, -25000 subscript, 0 baseline. */
  baseline?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  align?: 'left' | 'center' | 'right';
  fontLatin?: string;
  fontEa?: string;
  textAnchor?: 'top' | 'center' | 'bottom';
  shadow?: boolean;
  softEdgePt?: number;
  textInsets?: { left?: number; right?: number; top?: number; bottom?: number };
  autoFit?: 'none' | 'shrinkText' | 'resizeShape';
};
type PptParagraphPatch = {
  align?: 'left' | 'center' | 'right' | 'justify' | 'distribute';
  bullet?: 'none' | 'char' | 'number';
  bulletChar?: string;
  bulletColor?: string;
  bulletNumberType?: string;
  indentLevel?: number;
  /** Percent of a single line, 100 = single spacing; matches the kernel command. */
  lineSpacingPercent?: number;
  spaceBeforePt?: number;
  spaceAfterPt?: number;
};
const geometry = (element: OfficeElement): Bounds => ({
  xEmu: element.xEmu ?? 0,
  yEmu: element.yEmu ?? 0,
  cxEmu: element.cxEmu ?? 0,
  cyEmu: element.cyEmu ?? 0
});
const sameBounds = (a: Bounds, b: Bounds) =>
  a.xEmu === b.xEmu && a.yEmu === b.yEmu && a.cxEmu === b.cxEmu && a.cyEmu === b.cyEmu;
/** Nudge a drag delta so the moved box's edges or centre land on the slide
 * centre lines. Only the delta changes; the drag stays free everywhere else. */
function snapDelta(
  start: Bounds,
  dx: number,
  dy: number,
  pageWidth: number,
  pageHeight: number
): { dx: number; dy: number } {
  const snapAxis = (value: number, size: number, extent: number, delta: number) => {
    const centre = extent / 2;
    const candidates = [0, centre - size / 2, extent - size];
    const moved = value + delta;
    for (const candidate of candidates)
      if (Math.abs(moved - candidate) <= SNAP_EMU) return candidate - value;
    return delta;
  };
  return {
    dx: snapAxis(start.xEmu, start.cxEmu, pageWidth, dx),
    dy: snapAxis(start.yEmu, start.cyEmu, pageHeight, dy)
  };
}
function composeSlideSvg(
  svg: string,
  elements: OfficeElement[],
  options: {
    dragBounds?: { id: string; bounds: Bounds };
    moveBounds?: Record<string, Bounds>;
    pendingBounds?: Record<string, Bounds>;
    pendingBaseBounds?: Record<string, Bounds>;
    values: Record<string, string | undefined>;
    softBreakOffsets?: Record<string, number[]>;
    includePendingBounds: boolean;
  }
) {
  const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const objects = new Map(
    [...parsed.querySelectorAll('[data-element]')].flatMap((node) => {
      const id = node.getAttribute('data-element');
      return id ? [[id, node] as const] : [];
    })
  );
  for (const original of elements) {
    const node = objects.get(original.elementId);
    if (!node) continue;
    const pending = options.includePendingBounds
      ? options.pendingBounds?.[original.elementId]
      : undefined;
    const preview =
      options.moveBounds?.[original.elementId] ??
      (options.dragBounds?.id === original.elementId ? options.dragBounds.bounds : undefined) ??
      pending;
    const current =
      pending && options.pendingBaseBounds?.[original.elementId]
        ? options.pendingBaseBounds[original.elementId]
        : geometry(original);
    if (
      preview &&
      current.cxEmu &&
      current.cyEmu &&
      (preview.xEmu !== current.xEmu ||
        preview.yEmu !== current.yEmu ||
        preview.cxEmu !== current.cxEmu ||
        preview.cyEmu !== current.cyEmu)
    ) {
      const x = current.xEmu / 9525,
        y = current.yEmu / 9525;
      const scale = `translate(${preview.xEmu / 9525} ${preview.yEmu / 9525}) scale(${preview.cxEmu / current.cxEmu} ${preview.cyEmu / current.cyEmu}) translate(${-x} ${-y})`;
      // A live resize stretches the box artwork with the pointer, but scaling
      // the whole group also stretched (and distorted) the glyphs for as long
      // as the gesture lasted. Keep the text at its authored size and only
      // move it with the box; the kernel re-lays it out when the transform
      // lands.
      const textLayout =
        options.dragBounds?.id === original.elementId
          ? [...node.children].find((child) => child.hasAttribute('data-office-text-layout'))
          : undefined;
      if (textLayout) {
        for (const child of [...node.children]) {
          if (child === textLayout) continue;
          const own = child.getAttribute('transform');
          child.setAttribute('transform', own ? `${scale} ${own}` : scale);
        }
        const dx = (preview.xEmu - current.xEmu) / 9525,
          dy = (preview.yEmu - current.yEmu) / 9525;
        if (dx || dy) {
          const own = textLayout.getAttribute('transform');
          textLayout.setAttribute(
            'transform',
            own ? `translate(${dx} ${dy}) ${own}` : `translate(${dx} ${dy})`
          );
        }
      } else {
        node.setAttribute('transform', scale);
      }
    }
    const text = options.values[`text:${original.elementId}`];
    if (text !== undefined && text !== original.text)
      replaceSvgDraftText(
        parsed,
        node,
        original,
        text,
        options.softBreakOffsets?.[original.elementId]
      );
  }
  return new XMLSerializer().serializeToString(parsed);
}

/** Mirrors the kernel's DECK_THEMES; replaced by live capabilities when the
 * plugin answers, so a new built-in theme needs no frontend change. */
const FALLBACK_THEMES: Record<string, OfficeThemeInfo> = {
  business: {
    get label() {
      return interfaceCopy('简约商务');
    },
    ink: '19344B',
    accent: '396FC5',
    paper: 'FFFFFF',
    soft: 'EEF3FA',
    muted: '5E7288'
  },
  training: {
    get label() {
      return interfaceCopy('培训讲义');
    },
    ink: '214A43',
    accent: '368476',
    paper: 'FCFAF5',
    soft: 'EAF1EA',
    muted: '63766A'
  },
  report: {
    get label() {
      return interfaceCopy('项目汇报');
    },
    ink: '202B46',
    accent: '327E99',
    paper: 'F8FAFD',
    soft: 'E7EEF6',
    muted: '64758E'
  },
  tech: {
    get label() {
      return interfaceCopy('科技紫');
    },
    ink: '141433',
    accent: '6C5CE7',
    paper: 'FFFFFF',
    soft: 'F0EEFC',
    muted: '6B6A8F'
  },
  vibrant: {
    get label() {
      return interfaceCopy('活力暖橙');
    },
    ink: '5C2E0D',
    accent: 'E8590C',
    paper: 'FFFDF8',
    soft: 'FFF0E0',
    muted: '8A6A55'
  },
  finance: {
    get label() {
      return interfaceCopy('稳健墨绿');
    },
    ink: '1F3325',
    accent: '2F9E44',
    paper: 'FFFFFF',
    soft: 'E6F4EA',
    muted: '5E7A64'
  },
  government: {
    get label() {
      return interfaceCopy('政务庄重');
    },
    ink: '33201C',
    accent: 'AF1E2D',
    paper: 'FFFCF8',
    soft: 'F7E9E6',
    muted: '7A5F58'
  },
  medical: {
    get label() {
      return interfaceCopy('医疗健康');
    },
    ink: '123F4B',
    accent: '1590A8',
    paper: 'F9FDFE',
    soft: 'E2F4F7',
    muted: '5F7E86'
  },
  education: {
    get label() {
      return interfaceCopy('教育学堂');
    },
    ink: '27364B',
    accent: '2D6CDF',
    paper: 'FDFCF8',
    soft: 'E9EFFA',
    muted: '5F6C82'
  },
  legal: {
    get label() {
      return interfaceCopy('法务严谨');
    },
    ink: '2B2F36',
    accent: '3E5C76',
    paper: 'FFFFFF',
    soft: 'EAEEF2',
    muted: '63696F'
  },
  industrial: {
    get label() {
      return interfaceCopy('智能制造');
    },
    ink: '22262B',
    accent: 'DB7A18',
    paper: 'FBFAF8',
    soft: 'F5EDE2',
    muted: '6E6A63'
  },
  luxury: {
    get label() {
      return interfaceCopy('轻奢雅金');
    },
    ink: '23201C',
    accent: '9C7C3C',
    paper: 'FFFEF9',
    soft: 'F4EDDE',
    muted: '7A6F5C'
  }
};
const FONT_SIZES = [12, 14, 16, 18, 20, 24, 28, 32, 40, 48, 56, 72];
const TEXT_COMMIT_DEBOUNCE = 500;
const DRAG_PREVIEW_INTERVAL_MS = 1000 / 60;

const selectedObjectsSchema = z.array(z.string().min(1).max(256)).max(512);
const emptySelectedObjects: string[] = [];
// Reading aids overlaid on the canvas; toggling them never edits the file.
const pptViewSchema = z.object({
  grid: z.boolean().optional(),
  guides: z.boolean().optional(),
  ruler: z.boolean().optional(),
  snap: z.boolean().optional()
});
const emptyPptView: z.infer<typeof pptViewSchema> = {};
// Snapping is a drawing aid: it nudges drags onto the slide centre lines and
// never changes what the file records beyond the final position the user drops.
const SNAP_EMU = 95_250; // 0.1 in — the same step the arrow keys use.

export function OfficePptEditor({
  session,
  zoom = 1,
  zoomPercent,
  onZoom,
  slide,
  svg,
  label,
  onSelection,
  focusedElementId,
  focusRequest,
  annotations = [],
  selectionForElement,
  onReferenceSelection,
  onReferenceSelections,
  onAddAnnotation,
  onUpdateAnnotation,
  onRebindAnnotation,
  onDeleteAnnotation,
  submittedAnnotationIds = [],
  proposalReviewScopes = [],
  proposalElementIds = [],
  reviewOverlay,
  onPresent,
  toolbarContainer
}: Props) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const requestRevision = useOfficeRevisionRequest(session.document?.documentId);
  const [selectedIds, setSelectedIds] = useOfficeViewState(
    session.document?.documentId,
    `ppt-objects:${slide.slideId}`,
    emptySelectedObjects,
    selectedObjectsSchema
  );
  const [pptView, setPptView] = useOfficeViewState(
    session.document?.documentId,
    'ppt-view',
    emptyPptView,
    pptViewSchema
  );
  const snapEnabled = pptView.snap === true;
  const rulerVisible = pptView.ruler === true;
  const guidesVisible = pptView.guides === true;
  const gridVisible = pptView.grid === true;
  const active = useContext(OfficeViewActive);
  const publishSelection = useRef(onSelection);
  publishSelection.current = onSelection;
  const [editing, setEditing] = useState('');
  const [printing, setPrinting] = useState(false);
  // Format painter: a copied text style waiting for the next object click.
  const [painter, setPainter] = useState<PptTextStylePatch>();
  const [textEntryPoint, setTextEntryPoint] = useState<{ x: number; y: number }>();
  const [localText, setLocalText] = useState<Record<string, string>>({});
  const [localSoftBreakOffsets, setLocalSoftBreakOffsets] = useState<Record<string, number[]>>({});
  const [annotationRequest, setAnnotationRequest] = useState<object>();
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [dragBounds, setDragBounds] = useState<{ id: string; bounds: Bounds }>();
  const [moveBounds, setMoveBounds] = useState<Record<string, Bounds>>();
  // Committed geometry kept as an optimistic overlay until the authoritative
  // SVG render replaces it. Without it the stage falls back to the pre-gesture
  // document for a full transaction round-trip and the object visibly snaps
  // back to where it started (#95).
  const [pendingBounds, setPendingBounds] = useState<Record<string, Bounds>>();
  const [pendingBaseBounds, setPendingBaseBounds] = useState<Record<string, Bounds>>();
  const pendingBoundsRef = useRef(pendingBounds);
  pendingBoundsRef.current = pendingBounds;
  const optimisticSequence = useRef(0);
  const gestureContext = JSON.stringify([
    session.document?.documentId,
    session.document?.version,
    session.document?.digest,
    slide.slideId
  ]);
  const theme = '';
  const textDraft = useRef<{ id: string; text: string; submitted?: string }>(undefined);
  const composition = useRef<{ id: string; blurred: boolean }>(undefined);
  const [textSelection, setTextSelection] = useState<{
    id: string;
    start: number;
    end: number;
    text: string;
    fullText: string;
  }>();
  const [handoffNotice, setHandoffNotice] = useState('');
  const [uploadingImage, setUploadingImage] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const brandMarkInput = useRef<HTMLInputElement>(null);
  const selectionAnchor = useRef('');
  const drag = useRef<
    | {
        id: string;
        x: number;
        y: number;
        stageWidth: number;
        stageHeight: number;
        pageWidth: number;
        pageHeight: number;
        start: Bounds;
        handle?: string;
        current: Bounds;
        lastPreviewAt: number;
        members?: { id: string; start: Bounds }[];
        context: string;
        owner: HTMLElement;
        pointerId: number;
        moved?: boolean;
      }
    | undefined
  >(undefined);
  const textTimers = useRef(new Map<string, number>());
  const inspect = session.document?.result?.inspect;
  // One renderer per document version, shared by the print preview so it can
  // draw every slide, not just the stage's.
  const renderSlide = useMemo(
    () => createOfficeSlideRenderer(session.document),
    [session.document]
  );
  const themes = useMemo(
    () => ({ ...FALLBACK_THEMES, ...(session.capabilities?.themes ?? {}) }),
    [session.capabilities?.themes]
  );
  const pageWidth = inspect?.pageWidthEmu ?? 9144000;
  const pageHeight = inspect?.pageHeightEmu ?? 5143500;
  const width = Math.max(0, Math.min(size.width, (size.height * pageWidth) / pageHeight)) * zoom;
  const height = (width * pageHeight) / pageWidth;
  const svgViewBoxWidth = Math.max(1, Math.round(pageWidth / 9525));
  const locked = Boolean(
    session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  const frozen = Boolean(session.conflict || session.uncertain || session.awaitingRefresh);
  // Real-time editing: every finished gesture commits its own atomic revision
  // at once, so the inspected document is always the truth and there is no
  // staged draft layer and no separate save step.
  const projected = slide.elements.map((element) => {
    const next = { ...element };
    if (pendingBounds?.[element.elementId]) Object.assign(next, pendingBounds[element.elementId]);
    if (moveBounds?.[element.elementId]) Object.assign(next, moveBounds[element.elementId]);
    if (dragBounds?.id === element.elementId) Object.assign(next, dragBounds.bounds);
    return next;
  });
  useEffect(() => {
    setLocalText((current) => {
      const next = { ...current };
      for (const item of slide.elements) {
        const key = `text:${item.elementId}`;
        if (next[key] === item.text) delete next[key];
      }
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
  }, [slide.elements]);
  useEffect(() => {
    setLocalSoftBreakOffsets((current) => {
      const next = { ...current };
      for (const item of slide.elements) {
        if (localText[`text:${item.elementId}`] === item.text) delete next[item.elementId];
      }
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
  }, [slide.elements, localText]);
  const selected = selectedIds.at(-1) ?? '';
  const element =
    selectedIds.length === 1 ? projected.find((item) => item.elementId === selected) : undefined;
  const canDeleteSelection =
    selectedIds.length > 1 &&
    selectedIds.every((id) => {
      const item = projected.find((candidate) => candidate.elementId === id);
      return item && !item.parentId && ['shape', 'picture', 'table', 'chart'].includes(item.kind);
    });
  const draftSvg = useMemo(
    () =>
      composeSlideSvg(svg, slide.elements, {
        dragBounds,
        moveBounds,
        pendingBounds,
        pendingBaseBounds,
        values: { ...session.values, ...localText },
        softBreakOffsets: localSoftBreakOffsets,
        includePendingBounds: true
      }),
    [
      svg,
      slide.elements,
      dragBounds,
      moveBounds,
      pendingBounds,
      pendingBaseBounds,
      session.values,
      localText,
      localSoftBreakOffsets
    ]
  );
  const svgBase = useRef({ slideId: slide.slideId, svg });
  useLayoutEffect(() => {
    const previous = svgBase.current;
    svgBase.current = { slideId: slide.slideId, svg };
    if (previous.slideId !== slide.slideId) return;
    const sourceChanged = previous.svg !== svg;
    if (!sourceChanged) return;
    const pending = pendingBoundsRef.current;
    if (!pending) return;

    // A refreshed SVG may acknowledge only the first of several quick edits.
    // Retain later optimistic positions and rebase them onto this newly
    // authoritative geometry instead of clearing the entire pending layer.
    const elements = new Map(slide.elements.map((item) => [item.elementId, item]));
    const remainingBounds: Record<string, Bounds> = {};
    const rebased: Record<string, Bounds> = {};
    for (const [id, bounds] of Object.entries(pending)) {
      const current = elements.get(id);
      if (!current) continue;
      const base = geometry(current);
      if (
        bounds.xEmu === base.xEmu &&
        bounds.yEmu === base.yEmu &&
        bounds.cxEmu === base.cxEmu &&
        bounds.cyEmu === base.cyEmu
      )
        continue;
      remainingBounds[id] = bounds;
      rebased[id] = base;
    }
    setPendingBounds(Object.keys(remainingBounds).length ? remainingBounds : undefined);
    setPendingBaseBounds(Object.keys(rebased).length ? rebased : undefined);
  }, [svg, slide.slideId, slide.elements]);
  useEffect(() => {
    const node = frame.current;
    if (!node) return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) setSize({ width: rect.width, height: rect.height });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    setEditing('');
    setTextEntryPoint(undefined);
    setLocalText({});
    selectionAnchor.current = '';
    textDraft.current = undefined;
    composition.current = undefined;
    setTextSelection(undefined);
    setPendingBounds(undefined);
    setPendingBaseBounds(undefined);
  }, [slide.slideId]);
  useEffect(() => {
    if (focusedElementId && slide.elements.some((item) => item.elementId === focusedElementId)) {
      setSelectedIds([focusedElementId]);
      selectionAnchor.current = focusedElementId;
    }
  }, [focusedElementId, slide.slideId]);
  const focusedRequest = useRef<string | undefined>(undefined);
  useEffect(() => {
    const target = focusRequest?.selection;
    if (
      !active ||
      !target ||
      target.slideId !== slide.slideId ||
      focusedRequest.current === focusRequest?.id
    )
      return;
    if (target.elementId && !slide.elements.some((item) => item.elementId === target.elementId))
      return;
    setSelectedIds(target.elementId ? [target.elementId] : []);
    selectionAnchor.current = target.elementId ?? '';
    const ranged = target.elementId && (target.endCharacter ?? 0) > 0;
    if (ranged && !focusRequest?.preview) {
      const item = slide.elements.find((item) => item.elementId === target.elementId)!;
      const chars = [...item.text];
      const start = target.startCharacter ?? 0,
        end = target.endCharacter!;
      if (start < 0 || end <= start || end > chars.length) return;
      setTextSelection({
        id: item.elementId,
        start,
        end,
        text: chars.slice(start, end).join(''),
        fullText: item.text
      });
      if (editing !== item.elementId) {
        textDraft.current = { id: item.elementId, text: item.text };
        setEditing(item.elementId);
        return;
      }
      const input = frame.current?.querySelector<HTMLElement>('[data-office-text-editor]');
      if (!input) return;
      input.focus({ preventScroll: true });
      selectOfficeTextRange(input, start, end);
      input.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      focusedRequest.current = focusRequest?.id;
      return;
    }
    setTextSelection(undefined);
    const node = target.elementId
      ? [...(frame.current?.querySelectorAll<HTMLElement>('[data-office-element]') ?? [])].find(
          (node) => node.dataset.officeElement === target.elementId
        )
      : frame.current;
    if (!node) return;
    node.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    if (!focusRequest?.preview) node.focus({ preventScroll: true });
    focusedRequest.current = focusRequest?.id;
  }, [active, focusRequest?.id, slide.slideId, svg, editing]);
  useEffect(() => {
    const available = new Set(slide.elements.map((item) => item.elementId));
    setSelectedIds((current) => {
      const kept = current.filter((id) => available.has(id));
      return kept.length === current.length ? current : kept;
    });
  }, [slide.elements, setSelectedIds]);
  const cancelGesture = () => {
    const moving = drag.current;
    drag.current = undefined;
    setDragBounds(undefined);
    setMoveBounds(undefined);
    if (moving?.owner.hasPointerCapture(moving.pointerId))
      moving.owner.releasePointerCapture(moving.pointerId);
  };
  useEffect(() => {
    if (drag.current && (!active || locked || drag.current.context !== gestureContext))
      cancelGesture();
  }, [active, locked, gestureContext]);
  const selectedObjectKey = JSON.stringify(selectedIds);
  useEffect(() => {
    if (!active) return;
    const single =
      selectedIds.length === 1 && slide.elements.find((item) => item.elementId === selectedIds[0]);
    publishSelection.current({
      slideId: slide.slideId,
      ...(single ? { elementId: single.elementId } : {}),
      label: single ? `${label} · ${single.name}` : label
    });
  }, [active, slide.slideId, selectedObjectKey]);
  useEffect(() => {
    const timers = textTimers.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);
  useEffect(() => {
    if (!handoffNotice) return;
    const timer = window.setTimeout(() => setHandoffNotice(''), 2200);
    return () => window.clearTimeout(timer);
  }, [handoffNotice]);

  const select = (item?: OfficeElement, mode: 'replace' | 'toggle' | 'range' = 'replace') => {
    const id = item?.elementId;
    setTextSelection(undefined);
    const order = projected
      .filter((candidate) => Boolean(candidate.cxEmu && candidate.cyEmu) && !candidate.parentId)
      .map((candidate) => candidate.elementId);
    let next: string[] = id ? [id] : [];
    if (id && mode === 'toggle') {
      next = selectedIds.includes(id)
        ? selectedIds.filter((selectedId) => selectedId !== id)
        : [...selectedIds, id];
    } else if (
      id &&
      mode === 'range' &&
      selectionAnchor.current &&
      order.includes(selectionAnchor.current) &&
      order.includes(id)
    ) {
      const start = order.indexOf(selectionAnchor.current);
      const end = order.indexOf(id);
      next = order.slice(Math.min(start, end), Math.max(start, end) + 1);
    }
    if (mode !== 'range' || !selectionAnchor.current) selectionAnchor.current = id ?? '';
    setSelectedIds(next);
    const single =
      next.length === 1
        ? projected.find((candidate) => candidate.elementId === next[0])
        : undefined;
    onSelection({
      slideId: slide.slideId,
      elementId: next.length === 1 ? next[0] : undefined,
      label:
        next.length > 1
          ? interfaceCopy('{{v0}} · {{v1}} 个对象', { v0: label, v1: next.length })
          : single
            ? `${label} · ${single.name}`
            : label
    });
  };
  const selectedTextTarget = () => {
    if (!textSelection || selectedIds.length !== 1 || selected !== textSelection.id)
      return undefined;
    const original = slide.elements.find((item) => item.elementId === textSelection.id);
    if (!original || original.text !== textSelection.fullText || composition.current)
      return undefined;
    const target = selectionForElement(original);
    return target
      ? {
          ...target,
          startCharacter: textSelection.start,
          endCharacter: textSelection.end,
          label: `${target.label} · ${textSelection.text.slice(0, 36)}`
        }
      : undefined;
  };
  const referenceSelected = async () => {
    const exact = selectedTextTarget();
    if (textSelection && !exact) return;
    const selections = exact
      ? [exact]
      : selectedIds.flatMap((id) => {
          const item = projected.find((candidate) => candidate.elementId === id);
          const selection = item && selectionForElement(item);
          return selection ? [selection] : [];
        });
    if (!selections.length) return;
    if (selections.length > 16) {
      setHandoffNotice('一次最多引用 16 个对象，请缩小选区');
      return;
    }
    const saved = await session.prepareAgentReference();
    if (!saved || selections.some((selection) => selection.documentId !== saved.documentId)) return;
    if (
      exact &&
      saved.result?.inspect?.slides
        ?.find((s) => s.slideId === slide.slideId)
        ?.elements.find((e) => e.elementId === exact.elementId)?.text !== textSelection?.fullText
    )
      return;
    const stable = selections.map((selection) => ({
      ...selection,
      version: saved.version,
      digest: saved.digest
    }));
    if (requestRevision) {
      requestRevision(stable, exact ? textSelection?.text : undefined);
      return;
    }
    if (onReferenceSelections) onReferenceSelections(stable);
    else if (stable.length === 1) onReferenceSelection?.(stable[0]);
    setHandoffNotice(
      exact
        ? '已引用选中文字，可在对话中补充要求'
        : `已引用 ${selections.length} 个对象，可在对话中补充要求`
    );
  };
  const apply = (key: string, commands: OfficeCommand[], value?: string) => {
    if (frozen) return undefined;
    return session.apply(key, commands, value);
  };
  // Hold the committed geometry optimistically until the refreshed render
  // lands; drop it at once when the transaction fails so the stage never
  // keeps promising an uncommitted position (#95).
  const holdOptimistic = (
    saved: Promise<boolean> | undefined,
    bounds: Record<string, Bounds>,
    bases: Record<string, Bounds>
  ) => {
    if (!saved) return;
    const sequence = ++optimisticSequence.current;
    setPendingBounds((previous) => ({ ...previous, ...bounds }));
    setPendingBaseBounds((previous) => {
      // Until the authoritative SVG arrives, every optimistic transform is
      // still composed over that same SVG snapshot. Keep each object's first
      // base bounds so a rapid second drag remains an absolute transform from
      // the source artwork instead of treating the first drag as baked in.
      const current = previous ?? {};
      const next = { ...current };
      for (const [id, base] of Object.entries(bases))
        if (!Object.hasOwn(current, id)) next[id] = base;
      return next;
    });
    void saved.then((committed) => {
      if (!committed && sequence === optimisticSequence.current) {
        setPendingBounds(undefined);
        setPendingBaseBounds(undefined);
      }
    });
  };
  const style = (patch: PptTextStylePatch) => {
    if (!element || locked) return;
    if (patch.highlightColor !== undefined && textSelection && !selectedTextTarget()) return;
    // textAnchor, autoFit, fillColor, the outline and the shadow are shape-level
    // properties; they bypass the text-range path and go through setElementStyle.
    if (
      textSelection &&
      selectedTextTarget() &&
      patch.fillColor === undefined &&
      patch.fillTransparency === undefined &&
      patch.textAnchor === undefined &&
      patch.textInsets === undefined &&
      patch.autoFit === undefined &&
      patch.lineColor === undefined &&
      patch.lineWidthPt === undefined &&
      patch.lineDash === undefined &&
      patch.lineStartArrow === undefined &&
      patch.lineEndArrow === undefined &&
      patch.lineTransparency === undefined &&
      patch.shadow === undefined &&
      patch.glow === undefined &&
      patch.softEdgePt === undefined
    ) {
      if (patch.align !== undefined) {
        let cursor = 0;
        const commands = element.paragraphs.flatMap((paragraph) => {
          const start = cursor;
          cursor += [...paragraph.text].length + 1;
          return start < textSelection.end && cursor - 1 > textSelection.start
            ? [
                {
                  type: 'setParagraphProps' as const,
                  elementId: element.elementId,
                  paragraphId: paragraph.paragraphId,
                  align: patch.align!
                }
              ]
            : [];
        });
        if (commands.length) apply(`style:${element.elementId}`, commands);
        return;
      }
      apply(`style:${element.elementId}`, [
        {
          type: 'setTextRangeStyle',
          elementId: element.elementId,
          range: { startScalar: textSelection.start, endScalar: textSelection.end },
          expectedText: textSelection.text,
          ...(patch.highlightColor !== undefined ? { highlightColor: patch.highlightColor } : {}),
          ...(patch.textColor !== undefined ? { textColor: patch.textColor } : {}),
          ...(patch.fontSizePt !== undefined ? { fontSizePt: patch.fontSizePt } : {}),
          ...(patch.characterSpacingPt !== undefined
            ? { characterSpacingPt: patch.characterSpacingPt }
            : {}),
          ...(patch.baseline !== undefined ? { baseline: patch.baseline } : {}),
          ...(patch.bold !== undefined ? { bold: patch.bold } : {}),
          ...(patch.italic !== undefined ? { italic: patch.italic } : {}),
          ...(patch.underline !== undefined ? { underline: patch.underline } : {}),
          ...(patch.strike !== undefined ? { strike: patch.strike } : {}),
          ...(patch.fontLatin !== undefined ? { fontLatin: patch.fontLatin } : {}),
          ...(patch.fontEa !== undefined ? { fontEa: patch.fontEa } : {})
        }
      ]);
      return;
    }
    apply(`style:${element.elementId}`, [
      { type: 'setElementStyle', elementId: element.elementId, ...patch }
    ]);
  };
  // The format painter copies the source object's explicit text styling and
  // re-applies it to the next object the reader clicks. Only fields that are
  // actually set travel: copying an inherited size would pin it, and clearing
  // is a separate action. Highlight needs a colour value even when unset, so it
  // is deliberately left out — that is what 清除格式 is for.
  const painterPatch = (source: OfficeElement): PptTextStylePatch => ({
    ...(source.fontSizePt !== undefined ? { fontSizePt: source.fontSizePt } : {}),
    ...(source.bold !== undefined ? { bold: source.bold } : {}),
    ...(source.italic !== undefined ? { italic: source.italic } : {}),
    ...(source.underline !== undefined ? { underline: source.underline } : {}),
    ...(source.strike !== undefined ? { strike: source.strike } : {}),
    ...(source.characterSpacingPt !== undefined
      ? { characterSpacingPt: source.characterSpacingPt }
      : {}),
    ...(source.textColor ? { textColor: source.textColor } : {}),
    ...(source.fontLatin ? { fontLatin: source.fontLatin } : {}),
    ...(source.fontEa ? { fontEa: source.fontEa } : {}),
    ...(source.align ? { align: source.align } : {})
  });
  const copyFormat = () => {
    if (!element || locked) return;
    const patch = painterPatch(element);
    setPainter(Object.keys(patch).length ? patch : undefined);
  };
  const applyFormat = (target: OfficeElement) => {
    if (!painter || locked) return;
    apply(`style:${target.elementId}`, [
      { type: 'setElementStyle', elementId: target.elementId, ...painter }
    ]);
    setPainter(undefined);
  };
  const formatPainterAction = (
    <TextButton
      type="text"
      size="small"
      autoInsertSpace={false}
      aria-label={interfaceCopy('格式刷')}
      aria-pressed={Boolean(painter)}
      title={
        painter
          ? interfaceCopy('已复制格式 · 点击目标对象套用')
          : element
            ? interfaceCopy('格式刷 · 复制所选对象的文字格式')
            : interfaceCopy('格式刷 · 请先选择一个对象')
      }
      disabled={locked || !element}
      onClick={copyFormat}
    >
      <PaintRoller size={14} />
    </TextButton>
  );
  // Paragraph-level formatting (bullet / indent) targets every paragraph that
  // intersects the text selection, or all paragraphs when nothing is selected.
  // Unlike character styles it never goes through setElementStyle, which has
  // no bullet/indent fields. A function patch lets indentation step each
  // paragraph from its own level instead of forcing a shared absolute level.
  const styleParagraphs = (
    patch:
      | PptParagraphPatch
      | ((paragraph: OfficeElement['paragraphs'][number]) => PptParagraphPatch | undefined)
  ) => {
    if (!element || locked) return;
    let cursor = 0;
    const commands = element.paragraphs.flatMap((paragraph) => {
      const start = cursor;
      const end = start + [...paragraph.text].length;
      cursor = end + 1;
      const inSelection =
        !textSelection || (start < textSelection.end && end > textSelection.start);
      const resolved = typeof patch === 'function' ? patch(paragraph) : patch;
      return inSelection && resolved
        ? [
            {
              type: 'setParagraphProps' as const,
              elementId: element.elementId,
              paragraphId: paragraph.paragraphId,
              ...resolved
            }
          ]
        : [];
    });
    if (commands.length) apply(`paragraphs:${element.elementId}`, commands);
  };
  const styleSelectedTextBaseline = (baseline: number) => {
    if (!element || locked || !textSelection || !selectedTextTarget()) return;
    apply(`style:${element.elementId}`, [
      {
        type: 'setTextRangeStyle',
        elementId: element.elementId,
        range: { startScalar: textSelection.start, endScalar: textSelection.end },
        expectedText: textSelection.text,
        baseline
      }
    ]);
  };
  const transform = (item: OfficeElement, bounds: Bounds) => {
    const saved = apply(`position:${item.elementId}`, [
      { type: 'setTransform', elementId: item.elementId, ...bounds }
    ]);
    holdOptimistic(saved, { [item.elementId]: bounds }, { [item.elementId]: geometry(item) });
    return saved;
  };
  // Rotation and mirroring reuse setTransform: the geometry stays fixed and only
  // the orientation fields travel.
  const styleTransform = (
    item: OfficeElement,
    patch: { rotationDeg?: number; flipH?: boolean; flipV?: boolean }
  ) => {
    if (locked) return undefined;
    return apply(`transform:${item.elementId}`, [
      { type: 'setTransform', elementId: item.elementId, ...geometry(item), ...patch }
    ]);
  };
  const moveObjects = (members: { id: string; start: Bounds }[], dx: number, dy: number) => {
    if (locked || !active || !members.length || (!dx && !dy)) return undefined;
    const moved: Record<string, Bounds> = Object.fromEntries(
      members.map(({ id, start }) => [
        id,
        { ...start, xEmu: start.xEmu + dx, yEmu: start.yEmu + dy }
      ])
    );
    const bases = Object.fromEntries(members.map(({ id, start }) => [id, start]));
    const saved = apply(
      `position:${members
        .map((member) => member.id)
        .sort()
        .join(':')}`,
      members.map(({ id, start }) => ({
        type: 'setTransform',
        elementId: id,
        ...start,
        xEmu: start.xEmu + dx,
        yEmu: start.yEmu + dy
      }))
    );
    holdOptimistic(saved, moved, bases);
    return saved;
  };
  const movementMembers = (item: OfficeElement) => {
    const ids = selectedIds.includes(item.elementId) ? selectedIds : [item.elementId];
    return projected
      .filter(
        (candidate) =>
          ids.includes(candidate.elementId) && candidate.transformEditable && !candidate.parentId
      )
      .map((candidate) => ({ id: candidate.elementId, start: geometry(candidate) }));
  };
  const remove = () => {
    if (
      !element ||
      locked ||
      element.parentId ||
      !['shape', 'picture', 'table', 'chart'].includes(element.kind)
    )
      return;
    apply(`delete:${element.elementId}`, [{ type: 'deleteElement', elementId: element.elementId }]);
    setEditing('');
    select();
  };
  // Clone the selected object just above its source in z-order, nudged down-right
  // so the copy is visibly distinct. Charts have no duplicateElement support.
  const duplicate = () => {
    if (
      !element ||
      locked ||
      element.parentId ||
      !['shape', 'picture', 'table'].includes(element.kind)
    )
      return;
    const bounds = geometry(element);
    const nudge = Math.round(Math.min(pageWidth, pageHeight) * 0.03);
    apply(`duplicate:${element.elementId}`, [
      {
        type: 'duplicateElement',
        elementId: element.elementId,
        clientRef: createClientCorrelationToken(),
        xEmu: bounds.xEmu + nudge,
        yEmu: bounds.yEmu + nudge,
        cxEmu: bounds.cxEmu,
        cyEmu: bounds.cyEmu
      }
    ]);
    setEditing('');
    select();
  };
  const removeMultiple = () => {
    if (!canDeleteSelection || locked) return;
    apply(
      `delete:selection:${createClientCorrelationToken()}`,
      selectedIds.map((elementId) => ({ type: 'deleteElement', elementId }))
    );
    select();
  };
  const add = (command: OfficeCommand) => {
    if (frozen) return;
    session.apply(`add:${createClientCorrelationToken()}`, [command]);
  };
  const insertImage = async (file?: File) => {
    if (!file || locked) return;
    if (!['image/png', 'image/jpeg'].includes(file.type)) {
      setHandoffNotice('仅支持 PNG 或 JPEG 图片');
      return;
    }
    setUploadingImage(true);
    try {
      const attachment = await uploadAgentAttachment(file);
      add({
        type: 'insertImage',
        slideId: slide.slideId,
        clientRef: createClientCorrelationToken(),
        assetId: attachment.id,
        name: file.name,
        xEmu: Math.round(pageWidth * 0.22),
        yEmu: Math.round(pageHeight * 0.2),
        cxEmu: Math.round(pageWidth * 0.56),
        cyEmu: Math.round(pageHeight * 0.56)
      });
      setHandoffNotice('图片已插入，可直接拖动和缩放');
    } catch {
      setHandoffNotice('图片上传失败，请重试');
    } finally {
      setUploadingImage(false);
      if (imageInput.current) imageInput.current.value = '';
    }
  };
  // A brand mark lands on every slide master (setBrandMark), so it is a deck-level
  // property rather than a per-slide element. Only native PNG/JPEG is accepted by
  // the engine; the host uploads the bytes and hands back an assetId.
  const applyBrandMark = async (file?: File) => {
    if (!file || locked) return;
    if (!['image/png', 'image/jpeg'].includes(file.type)) {
      setHandoffNotice('仅支持 PNG 或 JPEG 图片');
      return;
    }
    setUploadingImage(true);
    try {
      const attachment = await uploadAgentAttachment(file);
      apply(`brand-mark:${createClientCorrelationToken()}`, [
        { type: 'setBrandMark', assetId: attachment.id }
      ]);
      setHandoffNotice('母版 Logo 已应用');
    } catch {
      setHandoffNotice('Logo 上传失败，请重试');
    } finally {
      setUploadingImage(false);
      if (brandMarkInput.current) brandMarkInput.current.value = '';
    }
  };
  const themePalette = inspect?.theme ?? themes[theme] ?? themes.business;

  const insertSoftBreak = (
    item: OfficeElement,
    offset: number,
    text: string,
    softBreakOffsets: number[]
  ) => {
    const original = slide.elements.find((candidate) => candidate.elementId === item.elementId);
    if (!original || frozen) return;
    let paragraphOffset = 0;
    const paragraph = original.paragraphs.find((candidate) => {
      const end = paragraphOffset + [...candidate.text].length;
      if (offset <= end) return true;
      paragraphOffset = end + 1;
      return false;
    });
    if (!paragraph) return;
    const key = `text:${item.elementId}`;
    const timer = textTimers.current.get(key);
    if (timer) window.clearTimeout(timer);
    textTimers.current.delete(key);
    textDraft.current = { ...textDraft.current, id: item.elementId, text, submitted: text };
    setLocalSoftBreakOffsets((current) => ({ ...current, [item.elementId]: softBreakOffsets }));
    apply(
      key,
      [
        {
          type: 'setSoftBreak',
          elementId: item.elementId,
          paragraphId: paragraph.paragraphId,
          offset: offset - paragraphOffset,
          expectedText: paragraph.text,
          action: 'insert'
        }
      ],
      text
    );
  };

  const commitTextNow = (item: OfficeElement, text: string) => {
    if (session.coediting) return;
    const key = `text:${item.elementId}`;
    const timer = textTimers.current.get(key);
    if (timer) {
      window.clearTimeout(timer);
      textTimers.current.delete(key);
    }
    const original = slide.elements.find((candidate) => candidate.elementId === item.elementId);
    if (
      !original ||
      frozen ||
      (textDraft.current?.id === item.elementId && textDraft.current.submitted === text) ||
      (original.text === text && session.values[key] === undefined)
    )
      return;
    if (textDraft.current?.id === item.elementId) textDraft.current.submitted = text;
    apply(key, pptTextCommands(original, text), text);
  };
  const editText = (item: OfficeElement, text: string, softBreakOffsets: number[]) => {
    setTextSelection(undefined);
    if (!session.coediting)
      setLocalText((current) => ({ ...current, [`text:${item.elementId}`]: text }));
    setLocalSoftBreakOffsets((current) => ({ ...current, [item.elementId]: softBreakOffsets }));
    textDraft.current = { ...textDraft.current, id: item.elementId, text };
    const key = `text:${item.elementId}`;
    const timer = textTimers.current.get(key);
    if (timer) window.clearTimeout(timer);
    textTimers.current.delete(key);
    if (composition.current?.id === item.elementId || textDraft.current.submitted === text) return;
    if (session.coediting) {
      if (frozen) return;
      textDraft.current.submitted = text;
      session.stage(key, pptTextCommands(item, text), text);
      return;
    }
    textTimers.current.set(
      key,
      window.setTimeout(() => {
        textTimers.current.delete(key);
        commitTextNow(item, text);
      }, TEXT_COMMIT_DEBOUNCE)
    );
  };
  const focusObject = (id = selected) => {
    const node = [
      ...(frame.current?.querySelectorAll<HTMLElement>('[data-office-element]') ?? [])
    ].find((node) => node.dataset.officeElement === id);
    (node ?? frame.current)?.focus({ preventScroll: true });
  };
  const exactTextTarget = selectedTextTarget();
  const annotationTargets = exactTextTarget
    ? [exactTextTarget]
    : selectedIds.flatMap((id) => {
        const item = projected.find((candidate) => candidate.elementId === id);
        const target = item && selectionForElement(item);
        return target ? [target] : [];
      });
  const returnToTextSelection = () => {
    if (!textSelection) {
      focusObject();
      return;
    }
    const item = slide.elements.find((item) => item.elementId === textSelection.id);
    if (!item || item.text !== textSelection.fullText) {
      focusObject();
      return;
    }
    textDraft.current = { id: item.elementId, text: item.text };
    setEditing(item.elementId);
    requestAnimationFrame(() => {
      const input = frame.current?.querySelector<HTMLElement>('[data-office-text-editor]');
      if (!input) return;
      input.focus({ preventScroll: true });
      selectOfficeTextRange(input, textSelection.start, textSelection.end);
    });
  };
  const canAnnotate =
    annotationTargets.length === 1 &&
    (!editing || Boolean(exactTextTarget)) &&
    (!textSelection || Boolean(exactTextTarget));
  const finishText = (item: OfficeElement, restoreFocus = false) => {
    if (composition.current?.id === item.elementId) {
      composition.current.blurred = true;
      return;
    }
    if (textDraft.current?.id === item.elementId) commitTextNow(item, textDraft.current.text);
    textDraft.current = undefined;
    setEditing('');
    setTextEntryPoint(undefined);
    if (restoreFocus) requestAnimationFrame(() => focusObject(item.elementId));
  };

  const insertTextBox = (direction?: 'eaVert') =>
    add({
      type: 'insertTextBox',
      slideId: slide.slideId,
      clientRef: createClientCorrelationToken(),
      text: '输入文字',
      xEmu: Math.round(pageWidth * 0.1),
      yEmu: Math.round(pageHeight * 0.4),
      cxEmu: Math.round(pageWidth * 0.5),
      cyEmu: Math.round(pageHeight * 0.2),
      ...(direction ? { direction } : {})
    });
  const textBoxAction = (
    <OfficePptTextBoxTools
      disabled={locked}
      onInsert={() => insertTextBox()}
      onInsertVertical={() => insertTextBox('eaVert')}
    />
  );
  const tableAction = (inline?: boolean) => (
    <OfficePptTableMenu
      inline={inline}
      disabled={locked}
      onInsert={(rows, columns) =>
        add({
          type: 'insertTable',
          slideId: slide.slideId,
          clientRef: createClientCorrelationToken(),
          rows,
          columns,
          xEmu: Math.round(pageWidth * 0.15),
          yEmu: Math.round(pageHeight * 0.25),
          cxEmu: Math.round(pageWidth * 0.7),
          cyEmu: Math.round(pageHeight * 0.5)
        })
      }
    />
  );
  const chartAction = (inline?: boolean) => (
    <OfficePptChartMenu
      inline={inline}
      disabled={locked}
      onInsert={(draft) =>
        add({
          type: 'insertChart',
          slideId: slide.slideId,
          clientRef: createClientCorrelationToken(),
          chartType: draft.chartType,
          ...(draft.title ? { title: draft.title } : {}),
          categories: draft.categories,
          series: draft.series,
          xEmu: Math.round(pageWidth * 0.15),
          yEmu: Math.round(pageHeight * 0.2),
          cxEmu: Math.round(pageWidth * 0.7),
          cyEmu: Math.round(pageHeight * 0.6)
        })
      }
    />
  );
  const imageAction = (
    <>
      <FilePicker
        ref={imageInput}
        hidden
        accept="image/png,image/jpeg"
        aria-label={interfaceCopy('选择要插入的图片')}
        onChange={(event) => void insertImage(event.target.files?.[0])}
      />
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        disabled={locked || uploadingImage}
        aria-label={interfaceCopy('插入图片')}
        onClick={() => imageInput.current?.click()}
        type="text"
      >
        <ImagePlus size={14} />
        {interfaceCopy('图片')}
      </TextButton>
    </>
  );
  const brandMarkAction = (
    <>
      <FilePicker
        ref={brandMarkInput}
        hidden
        accept="image/png,image/jpeg"
        aria-label={interfaceCopy('选择母版Logo')}
        onChange={(event) => void applyBrandMark(event.target.files?.[0])}
      />
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        disabled={locked || uploadingImage}
        aria-label={interfaceCopy('母版Logo')}
        onClick={() => brandMarkInput.current?.click()}
        type="text"
      >
        <ImagePlus size={14} />
        {interfaceCopy('母版Logo')}
      </TextButton>
    </>
  );
  const textStyleEnabled = element?.capability === 'editableVerified';
  const styleDisabled = locked;
  const spacingValues = new Set(
    element?.paragraphs.flatMap((paragraph) =>
      paragraph.runs?.length
        ? paragraph.runs.map((run) => run.characterSpacingPt ?? element.characterSpacingPt ?? 0)
        : [element.characterSpacingPt ?? 0]
    ) ?? [0]
  );
  const spacingMixed = spacingValues.size > 1;
  const currentSpacing = [...spacingValues][0] ?? 0;
  const selectedTextRuns =
    element && textSelection && exactTextTarget && element.elementId === textSelection.id
      ? element.paragraphs
          .flatMap((paragraph) => paragraph.runs ?? [])
          .filter(
            (run) => run.startScalar < textSelection.end && run.endScalar > textSelection.start
          )
      : [];
  const renderedTextRuns = useMemo(
    () =>
      element && textSelection && exactTextTarget
        ? selectedSvgTextStyles(
            svg,
            element.elementId,
            element.paragraphs,
            textSelection.start,
            textSelection.end
          )
        : [],
    [
      svg,
      element?.elementId,
      element?.paragraphs,
      textSelection?.start,
      textSelection?.end,
      Boolean(exactTextTarget)
    ]
  );
  const highlightValues = new Set(
    textSelection &&
      renderedTextRuns.length &&
      renderedTextRuns.every((run) => run.highlightColor !== undefined)
      ? renderedTextRuns.map((run) => (run.highlightColor ?? 'transparent').toLowerCase())
      : textSelection && selectedTextRuns.length
        ? selectedTextRuns.map((run) =>
            (run.highlightColor ?? element?.highlightColor ?? 'transparent').toLowerCase()
          )
        : (element?.paragraphs.flatMap((paragraph) =>
            paragraph.runs?.length
              ? paragraph.runs.map((run) =>
                  (run.highlightColor ?? element.highlightColor ?? 'transparent').toLowerCase()
                )
              : [(element.highlightColor ?? 'transparent').toLowerCase()]
          ) ?? [])
  );
  const highlightMixed = highlightValues.size > 1;
  const currentHighlight = [...highlightValues][0] ?? 'transparent';
  const highlightDisabled = styleDisabled || Boolean(textSelection && !exactTextTarget);
  const selectedBaselineKinds = new Set(
    selectedTextRuns.map((run) =>
      (run.baseline ?? 0) > 0 ? 'superscript' : (run.baseline ?? 0) < 0 ? 'subscript' : 'normal'
    )
  );
  const selectedRunState = (
    key: 'bold' | 'italic' | 'underline' | 'strike',
    fallback?: boolean
  ): boolean | 'mixed' => {
    if (!selectedTextRuns.length) return Boolean(fallback);
    const values = new Set(
      renderedTextRuns.length
        ? renderedTextRuns.map((run) => run[key])
        : selectedTextRuns.map((run) => run[key] ?? fallback ?? false)
    );
    return values.size > 1 ? 'mixed' : Boolean(values.values().next().value);
  };
  const selectedBaselineState = (kind: 'superscript' | 'subscript'): boolean | 'mixed' => {
    if (!selectedTextRuns.length) return false;
    if (selectedBaselineKinds.size > 1) return 'mixed';
    return selectedBaselineKinds.has(kind);
  };
  const baselineStyleDisabled = locked || !selectedTextRuns.length;
  const currentFontSizePt =
    (selectedTextRuns.length ? selectedTextRuns[0]?.fontSizePt : undefined) ??
    element?.fontSizePt ??
    18;
  const selectedFontSizes = new Set(
    renderedTextRuns.length
      ? renderedTextRuns.map((run) => run.fontSize ?? element?.fontSizePt ?? 18)
      : selectedTextRuns.map((run) => run.fontSizePt ?? element?.fontSizePt ?? 18)
  );
  const fontSizeMixed = selectedFontSizes.size > 1;
  const largerFontSize = FONT_SIZES.find((value) => value > currentFontSizePt);
  const smallerFontSize = [...FONT_SIZES].reverse().find((value) => value < currentFontSizePt);
  const selectionFont = selectedTextRuns.length
    ? (selectedTextRuns[0]?.ea ?? selectedTextRuns[0]?.latin)
    : undefined;
  // Compare the semantic typeface, not the rendered CSS stack: cssFontFamily
  // orders a CJK piece's family list differently from a Latin piece, so a run
  // that mixes scripts (e.g. "第1页") would otherwise read as two fonts.
  // With the box selected and no text range, aggregate every run the way the
  // highlight and spacing meters do, so a box of genuinely different typefaces
  // still reports 混合格式 before a box-level font change rewrites them all.
  // Runs without an explicit typeface inherit the element default, matching
  // the kernel projection.
  const selectedFonts = new Set(
    selectedTextRuns.length
      ? selectedTextRuns.map(
          (run) =>
            run.ea ?? run.latin ?? selectionFont ?? element?.fontEa ?? element?.fontLatin ?? ''
        )
      : (element?.paragraphs.flatMap((paragraph) =>
          paragraph.runs?.length
            ? paragraph.runs.map(
                (run) => run.ea ?? run.latin ?? element?.fontEa ?? element?.fontLatin ?? ''
              )
            : [element?.fontEa ?? element?.fontLatin ?? '']
        ) ?? [])
  );
  const fontNameMixed = selectedFonts.size > 1;
  const boxFont =
    !selectedTextRuns.length && selectedFonts.size === 1
      ? selectedFonts.values().next().value
      : undefined;
  const selectedFont = selectionFont ?? boxFont ?? element?.fontEa ?? element?.fontLatin ?? '';
  const selectedTextColor =
    (renderedTextRuns.length
      ? renderedTextRuns[0]?.color
      : selectedTextRuns.length
        ? selectedTextRuns[0]?.color
        : undefined) ?? element?.textColor;
  const textColorMixed =
    new Set(
      renderedTextRuns.length
        ? renderedTextRuns.map((run) => run.color ?? selectedTextColor ?? '')
        : selectedTextRuns.map((run) => run.color ?? selectedTextColor ?? '')
    ).size > 1;
  let paragraphCursor = 0;
  const selectedParagraphAlignments =
    element && textSelection
      ? element.paragraphs.flatMap((paragraph) => {
          const start = paragraphCursor;
          const end = start + [...paragraph.text].length;
          paragraphCursor = end + 1;
          return start < textSelection.end && end > textSelection.start
            ? [paragraph.align ?? element.align ?? 'left']
            : [];
        })
      : [];
  const selectedParagraphAlignmentKinds = new Set(selectedParagraphAlignments);
  // styleParagraphs applies to every paragraph when there is no text
  // selection, so the button state must read the same set of paragraphs.
  let bulletCursor = 0;
  const paragraphFormatTargets = element
    ? element.paragraphs.filter((paragraph) => {
        const start = bulletCursor;
        const end = start + [...paragraph.text].length;
        bulletCursor = end + 1;
        return !textSelection || (start < textSelection.end && end > textSelection.start);
      })
    : [];
  const paragraphBulletState = (kind: 'char' | 'number'): boolean | 'mixed' => {
    const has = paragraphFormatTargets.filter((paragraph) => paragraph.bullet === kind).length;
    if (!paragraphFormatTargets.length || !has) return false;
    return has === paragraphFormatTargets.length ? true : 'mixed';
  };
  const bulletColors = new Set(
    paragraphFormatTargets
      .filter((paragraph) => paragraph.bullet === 'char' || paragraph.bullet === 'number')
      .map((paragraph) => paragraph.bulletColor ?? '')
  );
  const bulletColorMixed = bulletColors.size > 1;
  const currentBulletColor = [...bulletColors][0] || undefined;
  const indentLevels = paragraphFormatTargets.map((paragraph) => paragraph.indentLevel ?? 0);
  // Indent steps act on each paragraph's own level, so the buttons only need
  // to know whether *every* target is already at a bound.
  const canOutdent = indentLevels.some((level) => level > 0);
  const canIndent = indentLevels.some((level) => level < 8);
  // Paragraphs without an explicit a:lnSpc render at PowerPoint's single
  // spacing, so the meter reads them as 1 rather than "unset".
  const lineSpacingValues = new Set(
    paragraphFormatTargets.map((paragraph) => paragraph.lineSpacing ?? 1)
  );
  const lineSpacingMixed = lineSpacingValues.size > 1;
  const currentLineSpacing = [...lineSpacingValues][0] ?? 1;
  // Paragraph spacing defaults to 0; before and after share one preset, so a
  // target whose two sides disagree (or a mix across paragraphs) reads mixed.
  const paragraphSpacingValues = new Set(
    paragraphFormatTargets.flatMap((paragraph) => [
      paragraph.spaceBeforePt ?? 0,
      paragraph.spaceAfterPt ?? 0
    ])
  );
  const paragraphSpacingMixed = paragraphSpacingValues.size > 1;
  const currentParagraphSpacing = [...paragraphSpacingValues][0] ?? 0;
  const paragraphDisabled =
    styleDisabled || Boolean(textSelection && !exactTextTarget) || !paragraphFormatTargets.length;
  const bulletColorAction = textStyleEnabled ? (
    <OfficeColorPicker
      label={interfaceCopy('项目符号颜色')}
      value={bulletColorMixed ? 'mixed' : currentBulletColor}
      theme={themePalette}
      disabled={paragraphDisabled}
      closeOnPick
      onChange={(color) => styleParagraphs({ bulletColor: color ?? '' })}
    >
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('项目符号颜色')}
        aria-description={bulletColorMixed ? interfaceCopy('混合格式') : undefined}
        disabled={paragraphDisabled}
        type="text"
      >
        <List
          size={14}
          style={{ color: bulletColorMixed ? undefined : currentBulletColor }}
          aria-hidden
        />
        <ChevronDown size={10} aria-hidden />
      </TextButton>
    </OfficeColorPicker>
  ) : undefined;
  // Number style only applies to numbered bullets; read the current type from
  // the selected paragraphs (default arabicPeriod).
  const numberBulletTargets = paragraphFormatTargets.filter(
    (paragraph) => paragraph.bullet === 'number'
  );
  const numberBulletTypes = new Set(
    numberBulletTargets.map((paragraph) => paragraph.bulletNumberType ?? 'arabicPeriod')
  );
  const currentNumberBulletType = [...numberBulletTypes][0] ?? 'arabicPeriod';
  const bulletNumberAction =
    textStyleEnabled && numberBulletTargets.length ? (
      <AntSelect
        size="small"
        aria-label={interfaceCopy('编号样式')}
        disabled={paragraphDisabled}
        value={currentNumberBulletType}
        onChange={(bulletNumberType: string) =>
          styleParagraphs({
            bullet: 'number',
            bulletNumberType: bulletNumberType as PptParagraphPatch['bulletNumberType']
          })
        }
        options={[
          { value: 'arabicPeriod', label: <>{interfaceCopy('1, 2, 3')}</> },
          { value: 'alphaLcPeriod', label: <>{interfaceCopy('a, b, c')}</> },
          { value: 'alphaUcPeriod', label: <>{interfaceCopy('A, B, C')}</> },
          { value: 'romanLcPeriod', label: <>{interfaceCopy('i, ii, iii')}</> },
          { value: 'romanUcPeriod', label: <>{interfaceCopy('I, II, III')}</> }
        ]}
      />
    ) : undefined;
  // Justify is a paragraph property, not a shape one: setElementStyle's align
  // only accepts left/center/right, so 两端对齐 goes through styleParagraphs.
  const alignmentTargets = paragraphFormatTargets.map(
    (paragraph) => paragraph.align ?? element?.align ?? 'left'
  );
  const alignmentKinds = new Set(alignmentTargets);
  const alignmentState = (
    align: 'left' | 'center' | 'right' | 'justify' | 'distribute'
  ): boolean | 'mixed' =>
    alignmentKinds.size > 1
      ? 'mixed'
      : alignmentTargets.length > 0 && alignmentTargets[0] === align;
  // Clear formatting resets every explicit run style to the theme default,
  // matching Word's 清除格式: the text stays, its local formatting does not.
  const clearFormatAction =
    textStyleEnabled && element ? (
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('清除格式')}
        // A range with no exact target cannot be styled, and the patch always
        // carries highlightColor, so the highlight gate is the right guard.
        disabled={highlightDisabled}
        onClick={() =>
          style({
            bold: false,
            italic: false,
            underline: false,
            strike: false,
            // Reset to the shape's own inherited size, not a fixed 18pt: a
            // 32–40pt title placeholder must stay a title. When no size is
            // known, fall back to PowerPoint's 18pt body default.
            fontSizePt: element.fontSizePt ?? 18,
            // An empty colour removes the explicit fill so the text inherits
            // the placeholder/master colour again — pinning the theme ink
            // would break inherited white text on dark cover layouts.
            textColor: '',
            highlightColor: 'transparent',
            characterSpacingPt: 0,
            baseline: 0,
            fontLatin: '',
            fontEa: ''
          })
        }
        type="text"
      >
        <Eraser size={14} />
      </TextButton>
    ) : undefined;
  const fontTools = (
    <OfficePptFontTools
      fontName={element?.fontEa ?? element?.fontLatin}
      highlightAction={
        textStyleEnabled && element?.kind === 'shape' && !element.parentId ? (
          <OfficeColorPicker
            label={interfaceCopy('文本高亮颜色')}
            value={
              highlightMixed
                ? 'mixed'
                : currentHighlight === 'transparent'
                  ? undefined
                  : currentHighlight
            }
            theme={themePalette}
            disabled={highlightDisabled}
            allowTransparent
            transparentLabel={interfaceCopy('无高亮')}
            closeOnPick
            onChange={(color) => style({ highlightColor: color ?? 'transparent' })}
          >
            <TextButton
              type="text"
              htmlType="button"
              aria-label={interfaceCopy('文本高亮颜色')}
              aria-description={highlightMixed ? interfaceCopy('混合格式') : undefined}
              title={
                textSelection && !exactTextTarget
                  ? interfaceCopy('请先保存文字修改，再设置选区高亮')
                  : interfaceCopy('文本高亮颜色')
              }
              disabled={highlightDisabled}
              onMouseDown={(event) => event.preventDefault()}
            >
              <Highlighter
                size={14}
                style={{
                  borderBottom: '2px solid',
                  borderBottomColor:
                    highlightMixed || currentHighlight === 'transparent'
                      ? 'transparent'
                      : currentHighlight
                }}
              />
            </TextButton>
          </OfficeColorPicker>
        ) : undefined
      }
      spacingAction={
        textStyleEnabled && element?.kind === 'shape' && !element.parentId ? (
          <OfficePptCharacterSpacing
            key={element.elementId}
            value={currentSpacing}
            mixed={spacingMixed}
            disabled={styleDisabled || Boolean(textSelection)}
            disabledReason={
              textSelection
                ? interfaceCopy('字符间距作用于整个文本框，请先取消文字选区')
                : undefined
            }
            onChange={(value) => {
              if (!textSelection)
                apply(`style:${element.elementId}`, [
                  {
                    type: 'setElementStyle',
                    elementId: element.elementId,
                    characterSpacingPt: value
                  }
                ]);
            }}
          />
        ) : undefined
      }
      fontAction={
        textStyleEnabled ? (
          <AntSelect
            size="small"
            data-control="font-name"
            aria-label={interfaceCopy('幻灯片字体')}
            value={fontNameMixed ? 'mixed' : selectedFont}
            disabled={styleDisabled}
            onChange={(value) =>
              value !== 'mixed' &&
              style(value ? { fontEa: value, fontLatin: value } : { fontEa: '', fontLatin: '' })
            }
            options={[
              ...(fontNameMixed
                ? [{ value: 'mixed', label: <>{interfaceCopy('混合格式')}</> }]
                : []),
              { value: '', label: <>{interfaceCopy('跟随当前主题')}</> },
              ...(selectedFont &&
              ![...OFFICE_THEME_EA_FONTS, ...OFFICE_THEME_LATIN_FONTS].includes(selectedFont)
                ? [{ value: selectedFont, label: <>{selectedFont}</> }]
                : []),
              {
                label: interfaceCopy('中文字体'),
                options: OFFICE_THEME_EA_FONTS.map((font) => ({ value: font, label: <>{font}</> }))
              },
              {
                label: interfaceCopy('西文字体'),
                options: OFFICE_THEME_LATIN_FONTS.map((font) => ({
                  value: font,
                  label: <>{font}</>
                }))
              }
            ]}
          />
        ) : undefined
      }
      sizeStepActions={
        textStyleEnabled ? (
          <>
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              data-control="font-size-increase"
              aria-label={interfaceCopy('增大字号')}
              disabled={styleDisabled || currentFontSizePt >= 400}
              onClick={() =>
                style({ fontSizePt: largerFontSize ?? Math.min(currentFontSizePt + 4, 400) })
              }
              type="text"
            >
              <AArrowUp size={14} />
            </TextButton>
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              data-control="font-size-decrease"
              aria-label={interfaceCopy('减小字号')}
              disabled={styleDisabled || currentFontSizePt <= 1}
              onClick={() =>
                style({ fontSizePt: smallerFontSize ?? Math.max(currentFontSizePt - 2, 1) })
              }
              type="text"
            >
              <AArrowDown size={14} />
            </TextButton>
          </>
        ) : undefined
      }
      sizeAction={
        textStyleEnabled ? (
          <AntSelect
            size="small"
            data-control="font-size"
            aria-label={interfaceCopy('字号')}
            value={fontSizeMixed ? 'mixed' : String(currentFontSizePt)}
            disabled={styleDisabled}
            onChange={(selectedValue) => {
              const value = Number(selectedValue);
              if (value >= 1 && value <= 400) style({ fontSizePt: value });
            }}
            options={[
              ...(fontSizeMixed
                ? [{ value: 'mixed', label: <>{interfaceCopy('混合格式')}</> }]
                : []),
              ...(FONT_SIZES.includes(currentFontSizePt)
                ? FONT_SIZES
                : [currentFontSizePt, ...FONT_SIZES]
              ).map((value) => ({ value: String(value), label: <>{value}</> }))
            ]}
          />
        ) : undefined
      }
      styleActions={
        textStyleEnabled
          ? [
              <TextButton
                key="bold"
                autoInsertSpace={false}
                htmlType="button"
                data-control="font-bold"
                aria-label={interfaceCopy('加粗')}
                aria-pressed={selectedRunState('bold', element.bold)}
                disabled={styleDisabled}
                onClick={() => style({ bold: selectedRunState('bold', element.bold) !== true })}
                type="text"
              >
                <Bold size={14} />
              </TextButton>,
              <TextButton
                key="italic"
                autoInsertSpace={false}
                htmlType="button"
                aria-label={interfaceCopy('斜体')}
                aria-pressed={selectedRunState('italic', element.italic)}
                disabled={styleDisabled}
                onClick={() =>
                  style({ italic: selectedRunState('italic', element.italic) !== true })
                }
                type="text"
              >
                <Italic size={14} />
              </TextButton>,
              <TextButton
                key="underline"
                autoInsertSpace={false}
                htmlType="button"
                aria-label={interfaceCopy('下划线')}
                aria-pressed={selectedRunState('underline', element.underline)}
                disabled={styleDisabled}
                onClick={() =>
                  style({ underline: selectedRunState('underline', element.underline) !== true })
                }
                type="text"
              >
                <Underline size={14} />
              </TextButton>,
              <TextButton
                key="strike"
                autoInsertSpace={false}
                htmlType="button"
                data-control="font-strike"
                aria-label={interfaceCopy('删除线')}
                aria-pressed={selectedRunState('strike', element.strike)}
                disabled={styleDisabled}
                onClick={() =>
                  style({ strike: selectedRunState('strike', element.strike) !== true })
                }
                type="text"
              >
                <Strikethrough size={14} />
              </TextButton>,
              <TextButton
                key="superscript"
                autoInsertSpace={false}
                htmlType="button"
                data-control="font-superscript"
                aria-label={interfaceCopy('上标')}
                aria-pressed={selectedBaselineState('superscript')}
                disabled={baselineStyleDisabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() =>
                  styleSelectedTextBaseline(
                    selectedBaselineState('superscript') === true ? 0 : 30000
                  )
                }
                type="text"
              >
                <Superscript size={14} />
              </TextButton>,
              <TextButton
                key="subscript"
                autoInsertSpace={false}
                htmlType="button"
                data-control="font-subscript"
                aria-label={interfaceCopy('下标')}
                aria-pressed={selectedBaselineState('subscript')}
                disabled={baselineStyleDisabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() =>
                  styleSelectedTextBaseline(
                    selectedBaselineState('subscript') === true ? 0 : -25000
                  )
                }
                type="text"
              >
                <Subscript size={14} />
              </TextButton>
            ]
          : undefined
      }
      colorAction={
        textStyleEnabled ? (
          <OfficeColorPicker
            label={interfaceCopy('文字颜色')}
            value={selectedTextColor}
            theme={themePalette}
            disabled={styleDisabled}
            onChange={(color) => style({ textColor: color ?? '#19344B' })}
          >
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              aria-label={interfaceCopy('文字颜色')}
              aria-description={textColorMixed ? interfaceCopy('选区包含混合文字颜色') : undefined}
              disabled={styleDisabled}
              type="text"
            >
              <span className="office-color-dot" aria-hidden>
                <span
                  className="office-color-dot-fill"
                  style={{ background: selectedTextColor ?? '#19344B' }}
                />
              </span>
            </TextButton>
          </OfficeColorPicker>
        ) : undefined
      }
    />
  );
  // Each palette is a full deck theme: applyTheme re-skins colors, fonts and
  // effects deck-wide while keeping content and geometry (protocol.ts).
  const shapeAction = (inline?: boolean) => (
    <OfficeShapeGallery
      inline={inline}
      disabled={locked}
      onInsert={(preset, label) => {
        const arrowLine = ARROW_LINE_PRESETS.has(preset);
        const doubleArrow = preset === 'twoEndArrowStraight';
        add({
          type: 'insertDrawing',
          slideId: slide.slideId,
          layers: [
            {
              kind: arrowLine ? 'line' : preset,
              name: label,
              x: 30,
              y: 30,
              w: 40,
              h: 30,
              // Line presets are stroke-only: their fill region is degenerate,
              // so inserting them without a fill matches how PowerPoint saves lines.
              ...(preset === 'line' || arrowLine ? {} : { fill: 'accent1' }),
              stroke: 'accent1',
              strokeWidth: 1.5,
              ...(arrowLine ? { tailEnd: 'triangle' as const } : {}),
              ...(doubleArrow ? { headEnd: 'triangle' as const } : {})
            }
          ]
        });
      }}
    />
  );
  // Compare the deck's active theme by id, not by its translated label: the
  // gallery labels come from the UI locale while inspect reports the kernel's
  // source label, so label equality would never match outside zh-CN. Colours
  // are stable across locales, so they identify the active entry.
  const activeThemeId = inspect?.theme
    ? Object.entries(themes).find(
        ([, info]) => info.ink === inspect.theme?.ink && info.accent === inspect.theme?.accent
      )?.[0]
    : undefined;
  // Keep the gallery mounted while locked so an in-flight command disables the
  // swatches instead of swapping the whole palette for the dead placeholder.
  const themeAction = !session.document ? undefined : (
    <OfficePptThemeGallery
      disabled={locked}
      activeTheme={activeThemeId}
      themes={Object.entries(themes).map(([id, info]) => ({
        id,
        label: info.label,
        colors: [info.ink, info.accent, info.soft, info.paper]
      }))}
      onApply={(id) => apply(`theme:${id}`, [{ type: 'applyTheme', theme: id }])}
    />
  );
  // The master background is a deck-level property: it belongs to no element,
  // so it never goes through style(). setMasterBackground already backs the
  // theme authoring panel; this exposes the same command from the 美化 tab.
  const backgroundAction =
    locked || !session.document ? undefined : (
      <OfficeColorPicker
        label={interfaceCopy('设置背景')}
        value={inspect?.masterBackground?.startsWith('#') ? inspect.masterBackground : undefined}
        theme={themePalette}
        disabled={styleDisabled}
        allowTransparent
        transparentLabel={interfaceCopy('透明')}
        closeOnPick
        onChange={(color) =>
          apply('background', [{ type: 'setMasterBackground', color: color ?? 'transparent' }])
        }
      >
        <TextButton
          autoInsertSpace={false}
          htmlType="button"
          aria-label={interfaceCopy('设置背景')}
          disabled={styleDisabled}
          type="text"
        >
          <span className="office-color-dot" aria-hidden>
            <span
              className="office-color-dot-fill"
              style={{
                background:
                  inspect?.masterBackground === 'transparent'
                    ? 'linear-gradient(45deg, #d9dde3 25%, transparent 25%, transparent 75%, #d9dde3 75%)'
                    : (inspect?.masterBackground ?? '#ffffff')
              }}
            />
          </span>
          {interfaceCopy('设置背景')}
        </TextButton>
      </OfficeColorPicker>
    );
  // 更换主题 swaps the deck master, layouts and theme (rearrangeTheme); unlike
  // applyTheme it restacks placeholders onto the new layout. The structural
  // themes and their color variants come from the plugin's capabilities view.
  const rearrangeThemes = session.capabilities?.formatCapabilities?.find(
    (entry) => entry.format === 'pptx'
  )?.rearrangeThemes;
  const rearrangeThemeAction =
    session.document && rearrangeThemes ? (
      <OfficePptThemeMenu
        themes={rearrangeThemes}
        disabled={locked}
        onApply={(theme, variant) =>
          apply(`rearrange-theme:${theme}${variant ? `:${variant}` : ''}`, [
            { type: 'rearrangeTheme', theme, ...(variant ? { variant } : {}) }
          ])
        }
        onConvertLegacy={() => apply('convert-legacy', [{ type: 'convertLegacy' }])}
      />
    ) : undefined;
  // Per-slide background override; "inherit" clears it so the layout/master
  // shows again. Only this slide changes, unlike the master background above.
  const slideBackgroundAction =
    locked || !session.document ? undefined : (
      <OfficeColorPicker
        label={interfaceCopy('本页背景')}
        value={slide.backgroundColor?.startsWith('#') ? slide.backgroundColor : undefined}
        theme={themePalette}
        disabled={styleDisabled}
        allowTransparent
        transparentLabel={interfaceCopy('透明')}
        closeOnPick
        onChange={(color) =>
          apply(`slide-background:${slide.slideId}`, [
            { type: 'setSlideBackground', slideId: slide.slideId, color: color ?? 'transparent' }
          ])
        }
      >
        <TextButton
          autoInsertSpace={false}
          htmlType="button"
          aria-label={interfaceCopy('本页背景')}
          disabled={styleDisabled}
          type="text"
        >
          <span className="office-color-dot" aria-hidden>
            <span
              className="office-color-dot-fill"
              style={{
                background: slide.backgroundColor?.startsWith('#')
                  ? slide.backgroundColor
                  : 'linear-gradient(45deg, #d9dde3 25%, transparent 25%, transparent 75%, #d9dde3 75%)'
              }}
            />
          </span>
          {interfaceCopy('本页背景')}
        </TextButton>
      </OfficeColorPicker>
    );
  // Slide size is deck-level, so the checked entry comes from the inspected
  // aspect ratio rather than any element selection.
  const slideSize = officePptSlideSize(inspect?.pageWidthEmu, inspect?.pageHeightEmu);
  const slideSizeAction =
    locked || !session.document
      ? undefined
      : (size: 'standard' | 'widescreen') =>
          apply(`slideSize:${size}`, [{ type: 'setSlideSize', size }]);
  // Z-order is per-object: only a single top-level selection can be restacked.
  const orderTarget =
    selectedIds.length === 1 &&
    element &&
    !element.parentId &&
    ['shape', 'picture', 'table', 'chart'].includes(element.kind)
      ? element
      : undefined;
  const reorder = (order: 'forward' | 'backward' | 'front' | 'back') => {
    if (!orderTarget || locked) return;
    apply(`order:${order}:${orderTarget.elementId}`, [
      { type: 'setElementOrder', elementId: orderTarget.elementId, order }
    ]);
  };
  const orderAction = orderTarget && !locked ? reorder : undefined;
  // 组合 needs two or more top-level, transform-editable objects; 取消组合 needs a
  // single selected group. Both keep child absolute positions, so the refreshed
  // SVG carries the new structure without an optimistic geometry guess.
  const groupMembers = projected.filter(
    (candidate) =>
      selectedIds.includes(candidate.elementId) &&
      !candidate.parentId &&
      ['shape', 'picture', 'table', 'chart'].includes(candidate.kind)
  );
  const groupAction =
    groupMembers.length >= 2 && !locked
      ? () =>
          apply(
            `group:${groupMembers
              .map((candidate) => candidate.elementId)
              .sort()
              .join(':')}`,
            [
              {
                type: 'groupElements',
                slideId: slide.slideId,
                elementIds: groupMembers.map((candidate) => candidate.elementId)
              }
            ]
          )
      : undefined;
  const ungroupTarget =
    selectedIds.length === 1 && element && element.kind === 'group' ? element : undefined;
  const ungroupAction =
    ungroupTarget && !locked
      ? () =>
          apply(`ungroup:${ungroupTarget.elementId}`, [
            { type: 'ungroupElement', elementId: ungroupTarget.elementId }
          ])
      : undefined;
  // Alignment rewrites geometry across the whole selection, so it only takes
  // top-level transform-editable objects: a placeholder inside a group never
  // moves on its own.
  const alignMembers = projected.filter(
    (candidate) =>
      selectedIds.includes(candidate.elementId) &&
      candidate.transformEditable &&
      !candidate.parentId
  );
  const align = (kind: PptAlignKind) => {
    if (locked || alignMembers.length < 2) return;
    const bases = alignMembers.map(geometry);
    const targets = alignMembers.map((_, index) => pptAlignBounds(bases, index, kind));
    if (targets.every((target, index) => sameBounds(target, bases[index]!))) return;
    const saved = apply(
      `align:${kind}:${alignMembers
        .map((candidate) => candidate.elementId)
        .sort()
        .join(':')}`,
      alignMembers.map((candidate, index) => ({
        type: 'setTransform',
        elementId: candidate.elementId,
        ...targets[index]!
      }))
    );
    holdOptimistic(
      saved,
      Object.fromEntries(
        alignMembers.map((candidate, index) => [candidate.elementId, targets[index]!])
      ),
      Object.fromEntries(
        alignMembers.map((candidate) => [candidate.elementId, geometry(candidate)])
      )
    );
  };
  const alignAction = alignMembers.length >= 2 && !locked ? align : undefined;
  const alignCount = alignMembers.length;
  // 全部图层 lists every top-level object; a group's placeholders live under it
  // and are not listed on their own. Selecting a row is a selection gesture.
  const layerElements = projected.filter(
    (candidate) => !candidate.parentId && Boolean(candidate.cxEmu && candidate.cyEmu)
  );
  const layersAction = (
    <OfficePptLayers
      elements={layerElements}
      selectedIds={selectedIds}
      disabled={frozen}
      onSelect={(item, mode) => select(item, mode)}
    />
  );
  const paragraphActions = textStyleEnabled ? (
    <>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('项目符号')}
        aria-pressed={paragraphBulletState('char')}
        disabled={paragraphDisabled}
        onClick={() =>
          styleParagraphs(
            paragraphBulletState('char') === true
              ? { bullet: 'none' }
              : { bullet: 'char', bulletChar: '•' }
          )
        }
        type="text"
      >
        <List size={14} />
      </TextButton>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('数字编号')}
        aria-pressed={paragraphBulletState('number')}
        disabled={paragraphDisabled}
        onClick={() =>
          styleParagraphs(
            paragraphBulletState('number') === true ? { bullet: 'none' } : { bullet: 'number' }
          )
        }
        type="text"
      >
        <ListOrdered size={14} />
      </TextButton>
      {bulletColorAction}
      {bulletNumberAction}
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('减少缩进')}
        disabled={paragraphDisabled || !canOutdent}
        onClick={() =>
          styleParagraphs((paragraph) => ({
            indentLevel: Math.max(0, (paragraph.indentLevel ?? 0) - 1)
          }))
        }
        type="text"
      >
        <IndentDecrease size={14} />
      </TextButton>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('增加缩进')}
        disabled={paragraphDisabled || !canIndent}
        onClick={() =>
          styleParagraphs((paragraph) => ({
            indentLevel: Math.min(8, (paragraph.indentLevel ?? 0) + 1)
          }))
        }
        type="text"
      >
        <IndentIncrease size={14} />
      </TextButton>
    </>
  ) : null;
  const lineSpacingAction = textStyleEnabled ? (
    <OfficePptLineSpacing
      key={element?.elementId}
      value={currentLineSpacing}
      mixed={lineSpacingMixed}
      disabled={paragraphDisabled}
      onChange={(value) => styleParagraphs({ lineSpacingPercent: Math.round(value * 100) })}
    />
  ) : null;
  const paragraphSpacingAction = textStyleEnabled ? (
    <OfficePptParagraphSpacing
      key={element?.elementId}
      value={currentParagraphSpacing}
      mixed={paragraphSpacingMixed}
      disabled={paragraphDisabled}
      onChange={(spacingPt) =>
        styleParagraphs({ spaceBeforePt: spacingPt, spaceAfterPt: spacingPt })
      }
    />
  ) : null;
  // Vertical anchor is a body-level property: it applies to the whole text body
  // regardless of a run selection, so it goes through setElementStyle.
  const verticalAlignAction = textStyleEnabled ? (
    <OfficePptTextAnchor
      key={element?.elementId}
      value={element?.textAnchor}
      disabled={styleDisabled}
      onChange={(textAnchor) => style({ textAnchor })}
    />
  ) : null;
  // Auto-fit is likewise a body-level property applied to the whole text body.
  const autoFitAction = textStyleEnabled ? (
    <OfficePptTextAutoFit
      key={`auto-fit-${element?.elementId ?? ''}`}
      value={element?.autoFit}
      disabled={styleDisabled}
      onChange={(autoFit) => style({ autoFit })}
    />
  ) : null;
  // Outline is a shape-level property, so it targets the selected shape itself
  // regardless of any run selection. 'none' removes the line.
  const outlineAction =
    element?.kind === 'shape' && !element.parentId ? (
      <OfficeColorPicker
        label={interfaceCopy('边框颜色')}
        value={element.lineColor}
        theme={themePalette}
        disabled={styleDisabled}
        allowTransparent
        transparentLabel={interfaceCopy('无边框')}
        onChange={(color) => style({ lineColor: color ?? 'none' })}
      >
        <TextButton
          autoInsertSpace={false}
          htmlType="button"
          aria-label={interfaceCopy('边框设置')}
          disabled={styleDisabled}
          type="text"
        >
          <Square size={14} style={{ color: element.lineColor }} />
        </TextButton>
      </OfficeColorPicker>
    ) : undefined;
  const effectAction =
    element?.kind === 'shape' && !element.parentId ? (
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('阴影')}
        aria-pressed={Boolean(element.shadow)}
        disabled={styleDisabled}
        onClick={() => style({ shadow: !element.shadow })}
        type="text"
      >
        <Layers2 size={14} />
        <span>{interfaceCopy('阴影')}</span>
      </TextButton>
    ) : undefined;
  const glowAction =
    element?.kind === 'shape' && !element.parentId ? (
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('发光效果')}
        aria-pressed={Boolean(element.glow)}
        disabled={styleDisabled}
        onClick={() => style({ glow: !element.glow })}
        type="text"
      >
        <Sparkles size={14} />
      </TextButton>
    ) : undefined;
  const dashAction =
    element?.kind === 'shape' && !element.parentId ? (
      <OfficePptLineDashMenu
        value={element.lineDash}
        disabled={styleDisabled || element.lineColor === undefined}
        onChange={(dash) => style({ lineDash: dash })}
      />
    ) : undefined;
  const softEdgeAction =
    element?.kind === 'shape' && !element.parentId ? (
      <OfficePptSoftEdgeMenu
        value={element.softEdgePt}
        disabled={styleDisabled}
        onChange={(softEdgePt) => style({ softEdgePt })}
      />
    ) : undefined;
  // Arrowheads attach to a visible line; a lineless shape cannot show them.
  const lineArrowAction =
    element?.kind === 'shape' && !element.parentId ? (
      <OfficePptLineArrow
        key={element.elementId}
        start={element.lineStartArrow}
        end={element.lineEndArrow}
        disabled={styleDisabled || element.lineColor === undefined}
        onChange={(patch) => style(patch)}
      />
    ) : undefined;
  // Rotation and mirroring are xfrm-level; only top-level objects have their own
  // transform. Both write through setTransform with the current geometry.
  const rotateAction =
    element?.kind === 'shape' && !element.parentId && element.transformEditable ? (
      <OfficePptRotateMenu
        key={element.elementId}
        rotationDeg={element.rotationDeg}
        flipH={element.flipH}
        flipV={element.flipV}
        disabled={styleDisabled}
        onRotate={(rotationDeg) => styleTransform(element, { rotationDeg })}
        onFlip={(patch) => styleTransform(element, patch)}
      />
    ) : undefined;
  // Line transparency attenuates a visible outline; a lineless shape has no
  // line to fade.
  const lineTransparencyAction =
    element?.kind === 'shape' && !element.parentId ? (
      <OfficePptLineTransparency
        key={element.elementId}
        value={element.lineTransparency}
        disabled={styleDisabled || element.lineColor === undefined}
        onChange={(lineTransparency) => style({ lineTransparency })}
      />
    ) : undefined;
  // Text-body margins target an editable text body on the selected shape.
  const textInsetAction =
    element?.kind === 'shape' && !element.parentId && element.capability === 'editableVerified' ? (
      <OfficePptTextInsets
        key={element.elementId}
        value={element.textInsetsEmu}
        disabled={styleDisabled}
        onChange={(inset) =>
          style({ textInsets: { left: inset, right: inset, top: inset, bottom: inset } })
        }
      />
    ) : undefined;
  // Text direction writes a:bodyPr@vert on an editable text body.
  const directionAction =
    element?.kind === 'shape' && !element.parentId && element.capability === 'editableVerified' ? (
      <OfficePptTextDirectionMenu
        key={`direction-${element.elementId}`}
        session={session}
        element={element}
        locked={styleDisabled}
      />
    ) : undefined;
  // Text columns write a:bodyPr@numCol on an editable text body.
  const columnsAction =
    element?.kind === 'shape' && !element.parentId && element.capability === 'editableVerified' ? (
      <OfficePptTextColumnsMenu
        key={`columns-${element.elementId}`}
        session={session}
        element={element}
        locked={styleDisabled}
      />
    ) : undefined;
  // Picture cropping writes a:srcRect; only a selected picture can be trimmed.
  const cropAction =
    element?.kind === 'picture' && !element.parentId ? (
      <OfficePptPictureCropMenu
        key={`crop-${element.elementId}`}
        session={session}
        element={element}
        locked={styleDisabled}
      />
    ) : undefined;
  // Brightness/contrast adjustment applies to a selected picture.
  const pictureAdjustAction =
    element?.kind === 'picture' && !element.parentId ? (
      <OfficePptPictureAdjustMenu
        key={element.elementId}
        session={session}
        element={element}
        locked={styleDisabled}
      />
    ) : undefined;
  // Swapping the geometry preset keeps the frame, fill, line and text; only a
  // top-level editable shape carries a prstGeom the kernel can rewrite.
  const shapePresetAction =
    element?.kind === 'shape' && !element.parentId && element.capability === 'editableVerified' ? (
      <OfficePptShapePresetMenu
        key={`preset-${element.elementId}`}
        session={session}
        element={element}
        locked={styleDisabled}
      />
    ) : undefined;
  // Grayscale converts a selected picture; the toggle reads its current state.
  const pictureGrayscaleAction =
    element?.kind === 'picture' && !element.parentId ? (
      <OfficePptPictureGrayscaleMenu
        key={`gray-${element.elementId}`}
        session={session}
        element={element}
        locked={styleDisabled}
      />
    ) : undefined;
  // Transparency fades a selected picture.
  const pictureTransparencyAction =
    element?.kind === 'picture' && !element.parentId ? (
      <OfficePptPictureTransparencyMenu
        key={`alpha-${element.elementId}`}
        session={session}
        element={element}
        locked={styleDisabled}
      />
    ) : undefined;
  return (
    <div
      className="office-ppt-editor office-content-surface"
      onKeyDownCapture={(event) => {
        if (event.key === 'Escape' && painter) {
          event.preventDefault();
          setPainter(undefined);
        }
      }}
    >
      <OfficePptAdvancedTools
        outlineAction={outlineAction}
        effectAction={effectAction}
        glowAction={glowAction}
        dashAction={dashAction}
        softEdgeAction={softEdgeAction}
        lineTransparencyAction={lineTransparencyAction}
        lineArrowAction={lineArrowAction}
        rotateAction={rotateAction}
        textInsetAction={textInsetAction}
        cropAction={cropAction}
        columnsAction={columnsAction}
        directionAction={directionAction}
        pictureAdjustAction={pictureAdjustAction}
        shapePresetAction={shapePresetAction}
        pictureTransparencyAction={pictureTransparencyAction}
        pictureGrayscaleAction={pictureGrayscaleAction}
        toolbarContainer={toolbarContainer}
        onPresent={onPresent}
        onPrint={session.document ? () => setPrinting(true) : undefined}
        zoom={zoomPercent}
        onZoom={onZoom}
        snap={snapEnabled}
        onToggleSnap={() => setPptView((current) => ({ ...current, snap: current.snap !== true }))}
        ruler={rulerVisible}
        onToggleRuler={() =>
          setPptView((current) => ({ ...current, ruler: current.ruler !== true }))
        }
        guides={guidesVisible}
        onToggleGuides={() =>
          setPptView((current) => ({ ...current, guides: current.guides !== true }))
        }
        grid={gridVisible}
        onToggleGrid={() => setPptView((current) => ({ ...current, grid: current.grid !== true }))}
        leadingActions={
          <OfficeSuiteToolbar section="history" session={session} zoom={100} onZoom={() => {}} />
        }
        fontTools={fontTools}
        paragraphActions={paragraphActions}
        lineSpacingAction={
          lineSpacingAction || paragraphSpacingAction ? (
            <>
              {lineSpacingAction}
              {paragraphSpacingAction}
            </>
          ) : undefined
        }
        verticalAlignAction={
          verticalAlignAction || autoFitAction ? (
            <>
              {verticalAlignAction}
              {autoFitAction}
            </>
          ) : undefined
        }
        onOrder={orderAction}
        orderDisabled={locked || !orderTarget}
        layersAction={layersAction}
        onAlign={alignAction}
        alignDisabled={locked}
        alignCount={alignCount}
        onGroup={groupAction}
        onUngroup={ungroupAction}
        backgroundAction={
          backgroundAction || slideBackgroundAction ? (
            <>
              {backgroundAction}
              {slideBackgroundAction}
            </>
          ) : undefined
        }
        slideSize={slideSize}
        onSlideSize={slideSizeAction}
        alignmentActions={
          textStyleEnabled ? (
            <>
              {(
                [
                  ['left', AlignLeft, '左对齐'],
                  ['center', AlignCenter, '居中对齐'],
                  ['right', AlignRight, '右对齐']
                ] as const
              ).map(([align, Icon, title]) => (
                <TextButton
                  autoInsertSpace={false}
                  key={align}
                  htmlType="button"
                  aria-label={title}
                  aria-pressed={
                    selectedParagraphAlignmentKinds.size > 1
                      ? 'mixed'
                      : selectedParagraphAlignments.length
                        ? selectedParagraphAlignments[0] === align
                        : (element.align ?? 'left') === align
                  }
                  disabled={styleDisabled}
                  onClick={() => style({ align })}
                  type="text"
                >
                  <Icon size={14} />
                </TextButton>
              ))}
              <TextButton
                autoInsertSpace={false}
                htmlType="button"
                aria-label={interfaceCopy('两端对齐')}
                aria-pressed={alignmentState('justify')}
                disabled={paragraphDisabled}
                onClick={() => styleParagraphs({ align: 'justify' })}
                type="text"
              >
                <AlignJustify size={14} />
              </TextButton>
              <TextButton
                autoInsertSpace={false}
                htmlType="button"
                aria-label={interfaceCopy('分散对齐')}
                aria-pressed={alignmentState('distribute')}
                disabled={paragraphDisabled}
                onClick={() => styleParagraphs({ align: 'distribute' })}
                type="text"
              >
                <AlignHorizontalDistributeCenter size={14} />
              </TextButton>
            </>
          ) : null
        }
        fillAction={
          element?.kind === 'shape' && !element.parentId ? (
            <OfficeColorPicker
              label={interfaceCopy('填充颜色')}
              value={element.fillColor === 'transparent' ? undefined : element.fillColor}
              theme={themePalette}
              disabled={styleDisabled}
              allowTransparent
              onChange={(color) => style({ fillColor: color ?? 'transparent' })}
            >
              <TextButton
                autoInsertSpace={false}
                htmlType="button"
                aria-label={interfaceCopy('填充颜色')}
                disabled={styleDisabled}
                type="text"
              >
                <span className="office-color-dot" aria-hidden>
                  <span
                    className="office-color-dot-fill"
                    style={{
                      background:
                        element.fillColor === 'transparent'
                          ? 'linear-gradient(45deg, #d9dde3 25%, transparent 25%, transparent 75%, #d9dde3 75%)'
                          : (element.fillColor ?? '#ffffff')
                    }}
                  />
                </span>
                {interfaceCopy('填充颜色')}
              </TextButton>
            </OfficeColorPicker>
          ) : null
        }
        fillTransparencyAction={
          element?.kind === 'shape' && !element.parentId ? (
            <OfficePptFillTransparency
              key={element.elementId}
              value={element.fillTransparency}
              // Transparency attenuates an explicit solid fill; a theme,
              // gradient or transparent fill has no rgb to fade.
              disabled={
                styleDisabled ||
                element.fillColor === undefined ||
                element.fillColor === 'transparent'
              }
              onChange={(fillTransparency) => style({ fillTransparency })}
            />
          ) : null
        }
        imageAction={imageAction}
        textBoxAction={textBoxAction}
        tableAction={tableAction}
        chartAction={chartAction}
        themeAction={themeAction}
        rearrangeThemeAction={rearrangeThemeAction}
        brandMarkAction={brandMarkAction}
        shapeAction={shapeAction}
        clearFormatAction={clearFormatAction}
        formatPainterAction={formatPainterAction}
        insertActions={
          <>
            {textBoxAction}
            {imageAction}
          </>
        }
        session={session}
        slide={slide}
        element={element}
        pageWidth={pageWidth}
        pageHeight={pageHeight}
      />
      <div
        ref={frame}
        tabIndex={-1}
        className="office-ppt-edit-frame"
        onKeyDownCapture={(event) => {
          if (event.key === 'Escape' && drag.current) {
            event.preventDefault();
            event.stopPropagation();
            cancelGesture();
          }
          // Escape also cancels a pending format painter before it can paint.
          if (event.key === 'Escape' && painter) {
            event.preventDefault();
            event.stopPropagation();
            setPainter(undefined);
          }
        }}
      >
        {/* #91: selection action rows float over the canvas viewport instead of
            occupying a row above it, so the slide never moves on selection. */}
        {selectedIds.length > 1 ? (
          <div
            className="office-edit-toolbar is-contextual office-context-actions"
            aria-label={interfaceCopy('多选对象操作')}
          >
            <span className="office-edit-object-name">
              {interfaceCopy('已选 ')}
              {selectedIds.length}
              {interfaceCopy(' 个对象')}
            </span>
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              disabled={locked || (!requestRevision && !onReferenceSelections)}
              onClick={referenceSelected}
              type="text"
            >
              <Link2 size={14} />
              {requestRevision ? interfaceCopy('让智能体修改') : interfaceCopy('引用选中')}
            </TextButton>
            <ConfirmActionButton
              htmlType="button"
              aria-label={interfaceCopy('删除选中对象')}
              disabled={locked || !canDeleteSelection}
              onConfirm={removeMultiple}
              type="text"
            >
              <Trash2 size={14} />
            </ConfirmActionButton>
          </div>
        ) : null}
        <div
          hidden={!element}
          className="office-edit-toolbar is-contextual office-context-actions office-ppt-object-actions"
          aria-label={interfaceCopy('选中对象属性')}
        >
          <OfficeAnnotationChrome
            target={annotationTargets[0]}
            contextKey={JSON.stringify([
              session.document?.documentId,
              slide.slideId,
              selectedIds,
              exactTextTarget?.startCharacter,
              exactTextTarget?.endCharacter
            ])}
            active={active && canAnnotate && !dragBounds && !moveBounds}
            disabled={!canAnnotate}
            openRequest={annotationRequest}
            onReturnFocus={returnToTextSelection}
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
          >
            <TextButton
              type="text"
              hidden={!canAnnotate}
              aria-label={interfaceCopy('给 {{v0}} 添加批注', {
                v0: element?.name ?? interfaceCopy('对象')
              })}
              aria-keyshortcuts="Control+Alt+M Meta+Alt+A"
              onMouseDown={(event) => {
                if (exactTextTarget) event.preventDefault();
              }}
              title={
                exactTextTarget
                  ? interfaceCopy('选中文字批注')
                  : interfaceCopy('对象批注 · Ctrl+Alt+M / ⌘+Option+A')
              }
            >
              <MessageSquareText size={14} aria-hidden />
              {interfaceCopy('批注')}
            </TextButton>
          </OfficeAnnotationChrome>
          {element ? (
            <>
              <span className="office-edit-object-name" title={element.name}>
                {element.name || element.text.slice(0, 32) || interfaceCopy('图形')}
              </span>
              {requestRevision || onReferenceSelection || onReferenceSelections ? (
                <TextButton
                  type="text"
                  disabled={locked || Boolean(textSelection && !exactTextTarget)}
                  onMouseDown={(event) => {
                    if (exactTextTarget) event.preventDefault();
                  }}
                  onClick={() => void referenceSelected()}
                >
                  <Link2 size={14} aria-hidden />
                  {requestRevision
                    ? interfaceCopy('让智能体修改')
                    : exactTextTarget
                      ? interfaceCopy('引用选中文字')
                      : interfaceCopy('引用对象')}
                </TextButton>
              ) : null}
              <i className="office-toolbar-divider" aria-hidden />
              {element.kind === 'chart' && element.chart ? (
                <OfficeChartComposer
                  element={element}
                  disabled={styleDisabled}
                  onSubmit={(draft) =>
                    apply(`chart:${element.elementId}`, [
                      { type: 'setChartData', elementId: element.elementId, ...draft }
                    ])
                  }
                >
                  <TextButton
                    autoInsertSpace={false}
                    htmlType="button"
                    disabled={styleDisabled}
                    aria-label={interfaceCopy('编辑图表数据')}
                    type="text"
                  >
                    <ChartColumn size={14} />
                    {interfaceCopy('编辑数据')}
                  </TextButton>
                </OfficeChartComposer>
              ) : null}
              <TextButton
                autoInsertSpace={false}
                htmlType="button"
                aria-label={interfaceCopy('复制选中对象')}
                title={interfaceCopy('复制所选对象')}
                disabled={
                  locked ||
                  Boolean(element.parentId) ||
                  !['shape', 'picture', 'table'].includes(element.kind)
                }
                onClick={duplicate}
                type="text"
              >
                <Copy size={14} />
              </TextButton>
              <i className="office-toolbar-divider" aria-hidden />
              <ConfirmActionButton
                htmlType="button"
                aria-label={interfaceCopy('删除选中对象')}
                disabled={
                  locked ||
                  Boolean(element.parentId) ||
                  !['shape', 'picture', 'table', 'chart'].includes(element.kind)
                }
                onConfirm={remove}
                type="text"
              >
                <Trash2 size={14} />
              </ConfirmActionButton>
            </>
          ) : null}
        </div>
        <div
          className={`office-ppt-board${gridVisible ? ' is-grid' : ''}${guidesVisible ? ' is-guides' : ''}`}
          data-office-slide={slide.slideId}
          style={{
            width: width || '100%',
            height: height || 'auto',
            aspectRatio: `${pageWidth}/${pageHeight}`
          }}
        >
          {rulerVisible ? <OfficePptRuler widthEmu={pageWidth} /> : null}
          <OfficePptScene
            svg={draftSvg}
            label={label}
            onClick={() => {
              if (editing) finishText(projected.find((item) => item.elementId === editing)!);
              select();
            }}
          />
          {projected.map((item) => {
            // transformEditable only gates moving/resizing: an inherited placeholder
            // (geometry from the layout, no explicit a:xfrm) cannot be written back,
            // but it is still selectable and its text is still editable. Gating the
            // whole overlay on it made built-in titles unselectable (#184).
            if (!item.cxEmu || !item.cyEmu || item.parentId) return null;
            const textEditable = item.capability === 'editableVerified';
            const annotationTarget = selectionForElement(item);
            const locatedAnnotations = annotationTarget
              ? annotations.filter(
                  (annotation) =>
                    annotation.status === 'open' &&
                    sameOfficeSelectionLocation(annotation.selection, annotationTarget)
                )
              : [];
            const currentAnnotations = annotationTarget
              ? locatedAnnotations.filter((annotation) =>
                  sameOfficeSelection(annotation.selection, annotationTarget)
                )
              : [];
            const submittedCurrentAnnotations = currentAnnotations.filter((annotation) =>
              submittedAnnotationIds.includes(annotation.id)
            );
            const annotationUnderReview = submittedCurrentAnnotations.some((annotation) =>
              proposalReviewScopes.some((scope) => sameOfficeSelection(annotation.selection, scope))
            );
            const annotationProcessing =
              submittedCurrentAnnotations.length > 0 && !annotationUnderReview;
            const rect: CSSProperties = {
              left: `${((item.xEmu ?? 0) * 100) / pageWidth}%`,
              top: `${((item.yEmu ?? 0) * 100) / pageHeight}%`,
              width: `${(item.cxEmu * 100) / pageWidth}%`,
              height: `${(item.cyEmu * 100) / pageHeight}%`
            };
            const pendingText =
              localText[`text:${item.elementId}`] ?? session.values[`text:${item.elementId}`];
            const textStyle: CSSProperties = {
              display: 'flex',
              flexDirection: 'column',
              justifyContent:
                item.textAnchor === 'center'
                  ? 'safe center'
                  : item.textAnchor === 'bottom'
                    ? 'safe flex-end'
                    : 'flex-start',
              boxSizing: 'border-box',
              padding: `${(((item.textInsetsEmu?.top ?? 45720) * width) / pageWidth).toFixed(2)}px ${(((item.textInsetsEmu?.right ?? 91440) * width) / pageWidth).toFixed(2)}px ${(((item.textInsetsEmu?.bottom ?? 45720) * width) / pageWidth).toFixed(2)}px ${(((item.textInsetsEmu?.left ?? 91440) * width) / pageWidth).toFixed(2)}px`,
              fontSize: Math.max(8, ((item.fontSizePt ?? 18) * 12700 * width) / pageWidth),
              color: item.textColor,
              fontWeight: item.bold ? 700 : 400,
              fontStyle: item.italic ? 'italic' : 'normal',
              textDecoration:
                [item.underline && 'underline', item.strike && 'line-through']
                  .filter(Boolean)
                  .join(' ') || undefined,
              fontFamily: [
                item.fontEa,
                item.fontLatin,
                'PingFang SC',
                'Microsoft YaHei',
                'sans-serif'
              ]
                .filter(Boolean)
                .join(', '),
              textAlign: item.align,
              lineHeight: 1.2,
              whiteSpace: 'pre-wrap',
              background: 'transparent'
            };
            return (
              <div
                key={item.elementId}
                className={`office-ppt-object${selectedIds.includes(item.elementId) ? ' is-selected' : ''}${editing === item.elementId ? ' is-editing' : ''}${proposalElementIds.includes(item.elementId) ? ' has-ai-proposal' : ''}`}
                style={rect}
              >
                {editing === item.elementId ? (
                  <OfficePptTextEditor
                    element={pendingText === undefined ? item : { ...item, text: pendingText }}
                    svg={svg}
                    svgScale={width / svgViewBoxWidth}
                    ariaLabel={interfaceCopy('编辑 {{v0}}', {
                      v0: item.name || item.text.slice(0, 32) || interfaceCopy('图形')
                    })}
                    autoFocus
                    initialPoint={textEntryPoint}
                    style={textStyle}
                    disabled={frozen}
                    onInput={(text, softBreakOffsets) => editText(item, text, softBreakOffsets)}
                    onSoftBreak={(offset, text, softBreakOffsets) =>
                      insertSoftBreak(item, offset, text, softBreakOffsets)
                    }
                    onSelect={(range) => {
                      if (composition.current) return;
                      setTextSelection(range ? { id: item.elementId, ...range } : undefined);
                    }}
                    onBlur={(event) => {
                      const target = event.relatedTarget;
                      const toolbar = event.currentTarget.closest('.office-ppt-editor');
                      const focusTarget = target instanceof HTMLElement ? target : undefined;
                      const popover = focusTarget?.closest(
                        '.ant-select-dropdown, .ant-color-picker, [role="dialog"], [role="menu"], [role="listbox"]'
                      );
                      if (focusTarget && (toolbar?.contains(focusTarget) || popover)) return;
                      finishText(item);
                    }}
                    onCompositionStart={() => {
                      setTextSelection(undefined);
                      // Flush only the text confirmed before the new IME session.
                      if (textDraft.current?.id === item.elementId)
                        commitTextNow(item, textDraft.current.text);
                      composition.current = { id: item.elementId, blurred: false };
                    }}
                    onCompositionEnd={(text, softBreakOffsets) => {
                      if (composition.current?.id !== item.elementId) return;
                      const blurred = composition.current.blurred;
                      composition.current = undefined;
                      editText(item, text, softBreakOffsets);
                      if (blurred) finishText(item);
                    }}
                    onKeyDown={(event) => {
                      if (
                        event.nativeEvent.isComposing ||
                        composition.current?.id === item.elementId
                      )
                        return;
                      if (
                        exactTextTarget &&
                        !event.repeat &&
                        event.altKey &&
                        !event.shiftKey &&
                        ((event.ctrlKey && !event.metaKey && event.code === 'KeyM') ||
                          (event.metaKey && !event.ctrlKey && event.code === 'KeyA'))
                      ) {
                        event.preventDefault();
                        setAnnotationRequest({});
                        return;
                      }
                      if (
                        event.key === 'Escape' ||
                        (event.key === 'Enter' && (event.metaKey || event.ctrlKey))
                      ) {
                        event.preventDefault();
                        finishText(item, true);
                      }
                    }}
                  />
                ) : (
                  <>
                    <CanvasSelectionTarget
                      className="office-ppt-hit-target"
                      data-office-element={item.elementId}
                      aria-label={interfaceCopy('选择 {{v0}}', {
                        v0:
                          item.name ||
                          item.text.slice(0, 32) ||
                          (item.kind === 'picture' ? interfaceCopy('图片') : interfaceCopy('图形'))
                      })}
                      aria-pressed={selectedIds.includes(item.elementId)}
                      onClick={(event) => {
                        // A pending format painter consumes the click: paint the
                        // target and drop the copy instead of moving the selection.
                        if (painter && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
                          select(item);
                          applyFormat(item);
                          return;
                        }
                        if (event.metaKey || event.ctrlKey) select(item, 'toggle');
                        else if (event.shiftKey) select(item, 'range');
                        else if (!selectedIds.includes(item.elementId) || selectedIds.length === 1)
                          select(item);
                      }}
                      onDoubleClick={(event) => {
                        if (textEditable && !frozen) {
                          select(item);
                          setTextEntryPoint({ x: event.clientX, y: event.clientY });
                          textDraft.current = {
                            id: item.elementId,
                            text: pendingText ?? item.text
                          };
                          setEditing(item.elementId);
                        }
                      }}
                      onPointerDown={(event) => {
                        if (event.button !== 0 || locked || editing || !active) return;
                        if (event.metaKey || event.ctrlKey || event.shiftKey) return;
                        // An inherited placeholder cannot be moved (no explicit
                        // a:xfrm), but pointer-down still selects it; onClick below
                        // handles that. Skip starting a drag that can never commit.
                        if (!item.transformEditable) return;
                        const members = movementMembers(item);
                        if (!selectedIds.includes(item.elementId)) select(item);
                        drag.current = {
                          id: item.elementId,
                          x: event.clientX,
                          y: event.clientY,
                          stageWidth: width,
                          stageHeight: height,
                          pageWidth,
                          pageHeight,
                          start: geometry(item),
                          current: geometry(item),
                          lastPreviewAt: performance.now() - DRAG_PREVIEW_INTERVAL_MS,
                          members,
                          context: gestureContext,
                          owner: event.currentTarget,
                          pointerId: event.pointerId
                        };
                        event.currentTarget.setPointerCapture(event.pointerId);
                      }}
                      onPointerMove={(event) => {
                        const moving = drag.current;
                        if (
                          !moving ||
                          moving.id !== item.elementId ||
                          moving.pointerId !== event.pointerId ||
                          !moving.stageWidth ||
                          !moving.stageHeight
                        )
                          return;
                        if (locked || !active || moving.context !== gestureContext) {
                          cancelGesture();
                          return;
                        }
                        if (
                          !moving.moved &&
                          Math.hypot(event.clientX - moving.x, event.clientY - moving.y) < 3
                        )
                          return;
                        moving.moved = true;
                        const raw = {
                          dx: Math.round(
                            ((event.clientX - moving.x) * moving.pageWidth) / moving.stageWidth
                          ),
                          dy: Math.round(
                            ((event.clientY - moving.y) * moving.pageHeight) / moving.stageHeight
                          )
                        };
                        const { dx, dy } = snapEnabled
                          ? snapDelta(
                              moving.start,
                              raw.dx,
                              raw.dy,
                              moving.pageWidth,
                              moving.pageHeight
                            )
                          : raw;
                        moving.current = {
                          ...moving.start,
                          xEmu: moving.start.xEmu + dx,
                          yEmu: moving.start.yEmu + dy
                        };
                        const now = performance.now();
                        if (now - moving.lastPreviewAt >= DRAG_PREVIEW_INTERVAL_MS) {
                          moving.lastPreviewAt = now;
                          setMoveBounds(
                            Object.fromEntries(
                              (moving.members ?? []).map(({ id, start }) => [
                                id,
                                { ...start, xEmu: start.xEmu + dx, yEmu: start.yEmu + dy }
                              ])
                            )
                          );
                        }
                      }}
                      onPointerUp={(event) => {
                        const moving = drag.current;
                        if (moving?.id !== item.elementId || moving.pointerId !== event.pointerId)
                          return;
                        const raw = {
                          dx: moving.stageWidth
                            ? Math.round(
                                ((event.clientX - moving.x) * moving.pageWidth) / moving.stageWidth
                              )
                            : 0,
                          dy: moving.stageHeight
                            ? Math.round(
                                ((event.clientY - moving.y) * moving.pageHeight) /
                                  moving.stageHeight
                              )
                            : 0
                        };
                        const { dx, dy } = snapEnabled
                          ? snapDelta(
                              moving.start,
                              raw.dx,
                              raw.dy,
                              moving.pageWidth,
                              moving.pageHeight
                            )
                          : raw;
                        if (
                          moving.context === gestureContext &&
                          (moving.moved ||
                            Math.hypot(event.clientX - moving.x, event.clientY - moving.y) >= 3) &&
                          (dx || dy)
                        ) {
                          moving.moved = true;
                          moving.current = {
                            ...moving.start,
                            xEmu: moving.start.xEmu + dx,
                            yEmu: moving.start.yEmu + dy
                          };
                          moveObjects(moving.members ?? [], dx, dy);
                        }
                        cancelGesture();
                      }}
                      onPointerCancel={cancelGesture}
                      onLostPointerCapture={cancelGesture}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || !active) return;
                        if (
                          !event.repeat &&
                          event.altKey &&
                          !event.shiftKey &&
                          ((event.ctrlKey && !event.metaKey && event.code === 'KeyM') ||
                            (event.metaKey && !event.ctrlKey && event.code === 'KeyA'))
                        ) {
                          event.preventDefault();
                          select(item);
                          setAnnotationRequest({});
                          return;
                        }
                        if (locked && !(event.key === 'Enter' && textEditable && !frozen)) return;
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          select();
                          return;
                        }
                        if (
                          event.key === ' ' &&
                          (event.metaKey || event.ctrlKey || event.shiftKey)
                        ) {
                          event.preventDefault();
                          select(item, event.shiftKey ? 'range' : 'toggle');
                          return;
                        }
                        if (event.key === 'Enter' && textEditable) {
                          event.preventDefault();
                          setTextEntryPoint(undefined);
                          textDraft.current = {
                            id: item.elementId,
                            text: pendingText ?? item.text
                          };
                          setEditing(item.elementId);
                          return;
                        }
                        if (event.key === 'Delete' || event.key === 'Backspace') {
                          event.preventDefault();
                          if (selectedIds.length > 1) removeMultiple();
                          else remove();
                          return;
                        }
                        if (event.altKey || event.ctrlKey || event.metaKey) return;
                        const step = 9525 * (event.shiftKey ? 10 : 1);
                        const dx =
                          event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
                        const dy =
                          event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
                        if (!dx && !dy) return;
                        event.preventDefault();
                        const members = movementMembers(item);
                        if (!selectedIds.includes(item.elementId)) select(item);
                        moveObjects(members, dx, dy);
                      }}
                    />
                  </>
                )}
                {selectedIds.length === 1 &&
                selected === item.elementId &&
                !editing &&
                !locked &&
                item.transformEditable
                  ? (['nw', 'ne', 'sw', 'se'] as const).map((handle) => (
                      <ResizeHandle
                        key={handle}
                        corner={handle}
                        aria-label={interfaceCopy('调整 {{v0}} {{v1}} 尺寸', {
                          v0: item.name,
                          v1: handle
                        })}
                        aria-valuenow={Math.round(item.cxEmu! / 9525)}
                        aria-valuemin={1}
                        aria-valuemax={Math.round(pageWidth / 9525)}
                        onPointerDown={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          drag.current = {
                            id: item.elementId,
                            handle,
                            context: gestureContext,
                            owner: event.currentTarget,
                            pointerId: event.pointerId,
                            x: event.clientX,
                            y: event.clientY,
                            stageWidth: width,
                            stageHeight: height,
                            pageWidth,
                            pageHeight,
                            start: geometry(item),
                            current: geometry(item),
                            lastPreviewAt: performance.now() - DRAG_PREVIEW_INTERVAL_MS
                          };
                          event.currentTarget.setPointerCapture(event.pointerId);
                        }}
                        onPointerMove={(event) => {
                          const moving = drag.current;
                          if (!moving || moving.pointerId !== event.pointerId || !width || !height)
                            return;
                          if (locked || !active || moving.context !== gestureContext) {
                            cancelGesture();
                            return;
                          }
                          if (
                            !moving.moved &&
                            Math.hypot(event.clientX - moving.x, event.clientY - moving.y) < 3
                          )
                            return;
                          moving.moved = true;
                          const dx = Math.round(((event.clientX - moving.x) * pageWidth) / width),
                            dy = Math.round(((event.clientY - moving.y) * pageHeight) / height);
                          const w = Math.max(
                            9525,
                            moving.start.cxEmu + (handle.includes('w') ? -dx : dx)
                          );
                          const h = Math.max(
                            9525,
                            event.shiftKey
                              ? (w * moving.start.cyEmu) / moving.start.cxEmu
                              : moving.start.cyEmu + (handle.includes('n') ? -dy : dy)
                          );
                          moving.current = {
                            xEmu:
                              moving.start.xEmu +
                              (handle.includes('w') ? moving.start.cxEmu - w : 0),
                            yEmu:
                              moving.start.yEmu +
                              (handle.includes('n') ? moving.start.cyEmu - h : 0),
                            cxEmu: Math.round(w),
                            cyEmu: Math.round(h)
                          };
                          setDragBounds({ id: item.elementId, bounds: moving.current });
                        }}
                        onPointerUp={(event) => {
                          const moving = drag.current;
                          if (!moving || moving.pointerId !== event.pointerId) return;
                          if (
                            moving.moved &&
                            moving.context === gestureContext &&
                            active &&
                            !locked &&
                            Object.keys(moving.start).some(
                              (key) =>
                                moving.start[key as keyof Bounds] !==
                                moving.current[key as keyof Bounds]
                            )
                          )
                            transform(item, moving.current);
                          cancelGesture();
                        }}
                        onPointerCancel={cancelGesture}
                        onLostPointerCapture={cancelGesture}
                        onKeyDown={(event) => {
                          if (
                            !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)
                          )
                            return;
                          event.preventDefault();
                          const bounds = geometry(item),
                            step = 9525 * (event.shiftKey ? 10 : 1);
                          if (event.key === 'ArrowLeft')
                            bounds.cxEmu = Math.max(9525, bounds.cxEmu - step);
                          if (event.key === 'ArrowRight') bounds.cxEmu += step;
                          if (event.key === 'ArrowUp')
                            bounds.cyEmu = Math.max(9525, bounds.cyEmu - step);
                          if (event.key === 'ArrowDown') bounds.cyEmu += step;
                          transform(item, bounds);
                        }}
                      />
                    ))
                  : null}
                {proposalElementIds.includes(item.elementId) ? (
                  <span className="office-ppt-proposal-marker" aria-hidden>
                    <Sparkles size={11} />
                    AI
                  </span>
                ) : null}
                {annotationTarget && locatedAnnotations.length > 0 && !editing ? (
                  <TextButton
                    autoInsertSpace={false}
                    htmlType="button"
                    className={`office-ppt-annotation-bubble${annotationProcessing ? ' is-processing' : ''}${annotationUnderReview ? ' is-review' : ''}`}
                    color={
                      annotationUnderReview ? 'gold' : annotationProcessing ? 'primary' : 'default'
                    }
                    aria-label={interfaceCopy('批注 {{v0}} {{v1}} 条{{v2}}', {
                      v0: item.name,
                      v1: locatedAnnotations.length,
                      v2: annotationUnderReview
                        ? interfaceCopy('，AI 修改待核对')
                        : annotationProcessing
                          ? interfaceCopy('，AI 正在处理')
                          : ''
                    })}
                    title={
                      annotationUnderReview
                        ? interfaceCopy('AI 修改待核对')
                        : annotationProcessing
                          ? interfaceCopy('AI 正在处理这条批注')
                          : interfaceCopy('查看批注')
                    }
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      select(item);
                      setAnnotationRequest({});
                    }}
                    type="text"
                  >
                    {annotationUnderReview ? (
                      <Sparkles size={13} aria-hidden />
                    ) : (
                      <MessageSquareText size={13} aria-hidden />
                    )}
                    <span>{locatedAnnotations.length}</span>
                  </TextButton>
                ) : null}
              </div>
            );
          })}
          {handoffNotice ? (
            <StatusNotice
              as="div"
              tone="info"
              className="office-ppt-handoff-notice"
              role="status"
              aria-label={interfaceCopy('操作提示')}
              aria-live="polite"
            >
              <Sparkles size={13} aria-hidden />
              {handoffNotice}
            </StatusNotice>
          ) : null}
          {reviewOverlay}
        </div>
      </div>
      {theme ? (
        <p className="office-editor-note">
          {interfaceCopy(
            '视觉规范已应用到整份文稿；配色、字体和效果已统一，模板、版式与形状保持不变，可通过撤销恢复。'
          )}
        </p>
      ) : null}
      {element && !element.transformEditable ? (
        <p className="office-editor-note">
          {interfaceCopy('组合、旋转或继承布局的对象暂不可在画布拖动；原始对象仍保留。')}
        </p>
      ) : null}
      {printing ? (
        <OfficePptPrintPreview
          slides={inspect?.slides ?? []}
          renderSlide={renderSlide}
          onClose={() => setPrinting(false)}
        />
      ) : null}
    </div>
  );
}
