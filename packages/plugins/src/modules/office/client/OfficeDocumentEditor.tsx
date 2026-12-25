import { OfficeWritingStatus } from './OfficeWritingStatus';
import { useOfficeWriter } from './OfficeWritingFeedback';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useFileReadOnlyPresentation } from '@keeco/shared/hooks/useFileReadOnlyPresentation';
import { OfficeReadOnlyPreview } from './OfficeReadOnlyPreview';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import {
  Alert,
  App,
  Button,
  ContentState,
  Dropdown,
  Input,
  Modal,
  Popover,
  Space
} from '@keeco/components/basic';
import {
  Check,
  MoreHorizontal,
  Minus,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Download,
  FileSpreadsheet,
  FileText,
  History,
  ListTree,
  MessageSquarePlus,
  PanelLeft,
  Play,
  Presentation,
  RefreshCw,
  Save,
  Sparkles,
  X
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { FileTabActions } from '@keeco/components/advanced/FileTabActions';
import {
  OfficeReferenceSettings,
  useOfficeReferenceCount,
  useOfficeReferencePreview,
  useOfficeReferenceHighlight
} from './OfficeReferenceSettings';
import { useFileEditingState } from '@keeco/components/advanced/FileEditingState';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import {
  downloadOfficeAttachment,
  invokeOffice,
  sameOfficeSelection
} from '@keeco/plugins/documents/client/api/office';
import {
  isSourceDocumentFormat,
  resolveOfficeDocumentFormat
} from '@keeco/shared/domain/documentFormat';
import {
  type DocumentFormat,
  type OfficeElement,
  type OfficeInspectResult,
  type OfficeModificationAnnotation,
  type OfficeAnnotationSaveResult,
  type OfficeProposalSummary,
  type OfficeReviewScope,
  type OfficeSelection,
  type OfficeSlide
} from '@keeco/shared/api/types/office';
import { officeVersion } from './officeVersions';
import { OfficeDocumentHistory } from './OfficeDocumentHistory';
import { wordDraftText, wordStructuralDraft } from './officeWordEditing';
import './OfficeEditor.css';
import {
  officeLatestGenerationPage,
  officePresentableSlides,
  officePresentStart,
  officeVisibleSlides
} from './officeGeneration';
import { OfficeGenerationProgress } from './OfficeGenerationProgress';
import type { OfficeInlineProposal } from './OfficeInlineProposalReview';
import { OfficeOutlineEditor } from './OfficeOutlineEditor';
import { OfficePptPageActions } from './OfficePptAdvancedTools';
import {
  OfficeProposalChanges,
  officeProposalChanges,
  officeProposalChangeTarget,
  sourceProposalPatches
} from './OfficeProposalChanges';
import { SlideShow as OfficeSlideShow } from '@keeco/components/advanced/SlideShow';
import { EditorTabAction } from '@keeco/components/advanced/EditorTabStrip';
import { useOverflowScroll } from '@keeco/components/advanced/useOverflowScroll';
import {
  clampFilmstripWidth,
  createOfficeSlideRenderer,
  FILMSTRIP_WIDTH,
  OfficeSlideThumbnails
} from './OfficeSlideThumbnails';
import {
  OfficeWordSurface,
  OfficeSheetSurface,
  OfficeSlidesSurface,
  OfficePdfSurface,
  OfficeSourceSurface
} from './officeUI/surfaces';
import './OfficeSuite.css';
import { OfficeSuiteToolbar } from './OfficeSuiteToolbar';
import { OfficeToolbarPopover } from './OfficeToolbarPopover';
import { useOfficeSession, type OfficeSource } from './useOfficeSession';
import { useOfficeViewState } from './officeViewState';
import { z } from 'zod';

const slideCursorSchema = z.object({
  index: z.number().int().min(0).max(100_000),
  id: z.string().max(256)
});
const emptySlideCursor = { index: 0, id: '' };

function officeElementLabel(element: OfficeElement): string {
  if (/title/i.test(element.name)) return interfaceCopy('标题');
  if (/(body|content|text)/i.test(element.name)) return interfaceCopy('正文');
  if (element.kind === 'picture') return interfaceCopy('图片');
  if (element.kind === 'table') return interfaceCopy('表格');
  if (element.kind === 'chart') return interfaceCopy('图表');
  return element.name || element.text.slice(0, 32) || interfaceCopy('图形');
}

export function officeProposalSummary(proposal: OfficeProposalSummary): string {
  if (proposal.candidate?.summary?.trim()) return proposal.candidate.summary.trim();
  const sourceCount = sourceProposalPatches(proposal.candidate).length;
  if (sourceCount) return interfaceCopy('{{v0}} 处原文修改', { v0: sourceCount });
  const slideCount = proposal.candidate?.slides?.length ?? 0;
  return slideCount
    ? interfaceCopy('{{v0}} 页候选内容', { v0: slideCount })
    : interfaceCopy('修改内容待核对');
}

function partialDecision(
  candidate: OfficeInspectResult,
  indexes: number[],
  changes: ReturnType<typeof officeProposalChanges>
) {
  const accepted = new Set<string>();
  const pending = new Set<string>();
  candidate.commands?.forEach((command, index) => {
    const key =
      candidate.kind === 'xlsx'
        ? `cell:${command.sheetId}:${String(command.cell).toUpperCase()}`
        : `word:${command.blockId}`;
    (indexes.includes(index) ? accepted : pending).add(key);
  });
  const label = changes.find((change) => accepted.has(change.key))?.label;
  return interfaceCopy('已采纳 {{v0}}，另有 {{v1}} 处待核对。', {
    v0:
      accepted.size > 1
        ? interfaceCopy('{{v0}} 个单元格', { v0: accepted.size })
        : label || (candidate.kind === 'xlsx' ? interfaceCopy('单元格') : interfaceCopy('段落')),
    v1: pending.size
  });
}

function OfficePptProposalReview({
  proposal,
  before,
  currentVersion,
  index,
  total,
  dirty,
  locked,
  busy,
  changeCount,
  activeChangeKey,
  expanded,
  onExpandedChange,
  onPrevious,
  onNext,
  onNavigateChange,
  onConfirm,
  onReject
}: {
  proposal: OfficeProposalSummary;
  before?: OfficeInspectResult;
  currentVersion: number;
  index: number;
  total: number;
  dirty: boolean;
  locked: boolean;
  busy: string;
  changeCount: number;
  activeChangeKey?: string;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onPrevious: () => void;
  onNext: () => void;
  onNavigateChange: (key: string) => void;
  onConfirm: () => void;
  onReject: () => void;
}) {
  useInterfaceLanguage();
  const stale = proposal.baseVersion !== currentVersion;
  return (
    <section
      className={`office-ppt-proposal-review${expanded ? ' is-expanded' : ''}${stale ? ' is-stale' : ''}`}
      aria-label={interfaceCopy('待确认提案')}
      aria-live="polite"
    >
      {!expanded ? (
        <ControlButton
          htmlType="button"
          className="office-ppt-proposal-peek"
          aria-label={interfaceCopy('核对 AI 修改')}
          onClick={() => onExpandedChange(true)}
        >
          <span className="office-ppt-proposal-icon" aria-hidden>
            <Sparkles size={15} />
          </span>
          <span className="office-ppt-proposal-copy">
            <strong>
              {stale ? interfaceCopy('AI 修改已过期') : interfaceCopy('AI 修改待确认')}
            </strong>
            <small>
              {dirty
                ? interfaceCopy('先保存或撤销当前修改')
                : stale
                  ? interfaceCopy('查看候选内容')
                  : changeCount
                    ? interfaceCopy('{{v0}} 处变化', { v0: changeCount })
                    : interfaceCopy('点击核对修改')}
            </small>
          </span>
          <ChevronUp size={14} aria-hidden />
        </ControlButton>
      ) : (
        <>
          <ControlButton
            htmlType="button"
            className="office-ppt-proposal-collapse"
            aria-label={interfaceCopy('收起 AI 修改核对')}
            onClick={() => onExpandedChange(false)}
          >
            <span className="office-ppt-proposal-icon" aria-hidden>
              <Sparkles size={15} />
            </span>
            <ChevronDown size={13} aria-hidden />
          </ControlButton>
          <span className="office-ppt-proposal-copy">
            <strong>{stale ? interfaceCopy('提案已过期') : interfaceCopy('AI 修改待确认')}</strong>
            <small
              title={
                dirty ? interfaceCopy('先保存或撤销当前修改') : officeProposalSummary(proposal)
              }
            >
              {dirty ? interfaceCopy('先保存或撤销当前修改') : officeProposalSummary(proposal)}
            </small>
          </span>
        </>
      )}
      {expanded && total > 1 ? (
        <span
          className="office-ppt-proposal-pagination"
          aria-label={interfaceCopy('第 {{v0}} 个，共 {{v1}} 个提案', { v0: index + 1, v1: total })}
        >
          <Button
            type="text"
            size="small"
            aria-label={interfaceCopy('上一个待确认提案')}
            disabled={index === 0 || Boolean(busy)}
            onClick={onPrevious}
            icon={<ChevronLeft size={14} />}
          />
          <small>
            {index + 1}/{total}
          </small>
          <Button
            type="text"
            size="small"
            aria-label={interfaceCopy('下一个待确认提案')}
            disabled={index === total - 1 || Boolean(busy)}
            onClick={onNext}
            icon={<ChevronRight size={14} />}
          />
        </span>
      ) : null}
      {expanded ? (
        <Popover
          trigger="click"
          placement="top"
          destroyOnHidden
          classNames={{ root: 'office-float-overlay office-ppt-proposal-popover' }}
          title={interfaceCopy('修改详情')}
          content={
            <section aria-label={interfaceCopy('提案修改详情')}>
              <OfficeProposalChanges
                before={before}
                after={proposal.candidate}
                stale={stale}
                activeChangeKey={activeChangeKey}
                onNavigate={onNavigateChange}
              />
            </section>
          }
        >
          <Button type="text" size="small" className="office-ppt-proposal-detail">
            {stale
              ? interfaceCopy('查看候选内容')
              : changeCount
                ? interfaceCopy('查看 {{v0}} 处修改', { v0: changeCount })
                : interfaceCopy('查看修改')}
          </Button>
        </Popover>
      ) : null}
      {expanded ? (
        <span className="office-ppt-proposal-actions">
          <Button
            size="small"
            disabled={locked || dirty}
            loading={busy === 'reject'}
            danger={stale}
            onClick={onReject}
          >
            {stale ? interfaceCopy('移除') : interfaceCopy('不采用')}
          </Button>
          {!stale ? (
            <Button
              size="small"
              color="primary"
              disabled={locked || dirty}
              loading={busy === 'confirm'}
              onClick={onConfirm}
              icon={<Check size={14} />}
            >
              {interfaceCopy('采纳')}
            </Button>
          ) : null}
        </span>
      ) : null}
    </section>
  );
}

function OfficePptProposalDecisionNotice({
  message,
  elevated
}: {
  message: string;
  elevated?: boolean;
}) {
  useInterfaceLanguage();
  return (
    <StatusNotice
      as="div"
      tone="info"
      className={`office-ppt-proposal-decision${elevated ? ' is-elevated' : ''}`}
      role="status"
      aria-label={interfaceCopy('提案处理结果')}
      aria-live="polite"
    >
      <Check size={14} aria-hidden />
      <span>{message}</span>
    </StatusNotice>
  );
}

interface Props extends OfficeSource {
  onLoadFailure?: (message: string) => void;
  onDocumentReady?: (documentId: string) => void;
  onClose: () => void;
  docked?: boolean;
  hideVersionInfo?: boolean;
  /** A tab host owns the title and close action; null means its toolbar is mounting. */
  actionsContainer?: HTMLElement | null;
  onSelection?: (selection?: OfficeSelection) => void;
  onRequestAgentEdit?: (
    selection: OfficeSelection,
    annotations?: OfficeModificationAnnotation[]
  ) => void;
  onRequestAgentEdits?: (
    selections: OfficeSelection[],
    annotations?: OfficeModificationAnnotation[]
  ) => void;
  focusRequest?: { id: string; selection: OfficeSelection; preview?: boolean };
  collaborationId?: string;
  annotations?: OfficeModificationAnnotation[];
  submittedAnnotationIds?: string[];
  onAddModificationAnnotation?: (
    selection: OfficeSelection,
    text: string,
    selections?: OfficeSelection[]
  ) => OfficeAnnotationSaveResult;
  onUpdateModificationAnnotation?: (
    id: string,
    text: string
  ) => OfficeModificationAnnotation | undefined;
  onRebindModificationAnnotation?: (
    id: string,
    selection: OfficeSelection,
    selections?: OfficeSelection[]
  ) => OfficeModificationAnnotation | undefined;
  onDeleteModificationAnnotation?: (id: string) => void;
  onConfirmModificationAnnotations?: (scope: {
    documentId: string;
    baseVersion: number;
    reviewScopes?: OfficeReviewScope[];
  }) => { resolved: number; retained: number };
  onRejectModificationAnnotations?: (scope: {
    documentId: string;
    baseVersion: number;
    reviewScopes?: OfficeReviewScope[];
  }) => { resolved: number; retained: number };
  externalProposalReview?: boolean;
  onProposalReviewStateChange?: (state?: OfficeProposalReviewState) => void;
  registerProposalReviewActions?: (actions?: OfficeProposalReviewActions) => void;
  registerCloseGuard?: (guard: (() => boolean | Promise<boolean>) | undefined) => void;
}

export interface OfficeProposalReviewState {
  documentId: string;
  version: number;
  digest: string;
  format: DocumentFormat;
  before?: OfficeInspectResult;
  proposals: OfficeProposalSummary[];
  dirty: boolean;
  locked: boolean;
  busy: string;
  decision: string;
  canRequestChanges?: boolean;
  decisionSummary?: string;
  focusedChange?: { proposalId: string; changeKey: string };
}

export interface OfficeProposalReviewActions {
  confirm: (proposalId: string) => Promise<boolean>;
  reject: (proposalId: string, feedback?: boolean) => Promise<boolean>;
  focus: (proposalId: string) => void;
  navigate: (proposalId: string, changeKey: string) => void;
}

export function OfficeDocumentEditor(props: Props) {
  const readOnly = useFileReadOnlyPresentation();
  return readOnly ? (
    <OfficeReadOnlyPreview {...props} allowDelivery />
  ) : (
    <EditableOfficeDocument {...props} />
  );
}

function EditableOfficeDocument({
  onLoadFailure,
  onDocumentReady,
  onClose,
  docked,
  hideVersionInfo = false,
  actionsContainer,
  onSelection,
  onRequestAgentEdit,
  onRequestAgentEdits,
  focusRequest,
  collaborationId,
  annotations = [],
  submittedAnnotationIds = [],
  onAddModificationAnnotation,
  onUpdateModificationAnnotation,
  onRebindModificationAnnotation,
  onDeleteModificationAnnotation,
  onConfirmModificationAnnotations,
  onRejectModificationAnnotations,
  externalProposalReview = false,
  onProposalReviewStateChange,
  registerProposalReviewActions,
  registerCloseGuard,
  ...source
}: Props) {
  useInterfaceLanguage();
  const { modal, message } = App.useApp();
  const [annotationSaving, setAnnotationSaving] = useState(false);
  const confirmingRemoval = useRef(false);
  const session = useOfficeSession(source);
  const {
    document,
    loading,
    busy,
    error,
    dirty,
    conflict,
    uncertain,
    awaitingRefresh,
    sourceRebasePending
  } = session;
  useFileEditingState(dirty || Boolean(busy) || Boolean(uncertain));
  useEffect(() => {
    if (document?.documentId) onDocumentReady?.(document.documentId);
  }, [document?.documentId, onDocumentReady]);
  useEffect(() => {
    if (error && !loading && !document) onLoadFailure?.(error);
  }, [error, loading, document, onLoadFailure]);
  const [zoom, setZoom] = useState(100);
  const [sheetFormula, setSheetFormula] = useState<HTMLDivElement | null>(null);
  const [sheetNavigation, setSheetNavigation] = useState<HTMLDivElement | null>(null);
  const [sheetTabs, setSheetTabs] = useState<HTMLDivElement | null>(null);
  const [statusActions, setStatusActions] = useState<HTMLSpanElement | null>(null);
  // The merged status row scrolls sideways like the editor tab list.
  const {
    ref: statusRow,
    edges: statusEdges,
    nudge: statusNudge
  } = useOverflowScroll<HTMLDivElement>();
  // The slide filmstrip width is a durable preference (issue #93).
  const [filmstripWidth, setFilmstripWidth] = useState(() => {
    try {
      const saved = Number(window.localStorage.getItem('keeco.office.filmstrip-width'));
      return Number.isFinite(saved) && saved > 0
        ? clampFilmstripWidth(saved)
        : FILMSTRIP_WIDTH.default;
    } catch {
      return FILMSTRIP_WIDTH.default;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem('keeco.office.filmstrip-width', String(filmstripWidth));
    } catch {
      /* The width stays for this visit only. */
    }
  }, [filmstripWidth]);
  const [slidesToolbar, setSlidesToolbar] = useState<HTMLDivElement | null>(null);
  const [thumbnailsVisible, setThumbnailsVisible] = useState(true);
  const [manualWordZoomDocumentId, setManualWordZoomDocumentId] = useState<string>();
  const [presentationStartIndex, setPresentationStartIndex] = useState<number>();
  const presenting = presentationStartIndex !== undefined;
  const [editingOutline, setEditingOutline] = useState(false);
  const [exportDocumentId, setExportDocumentId] = useState<string>();
  const [templateDraft, setTemplateDraft] = useState<string | null>(null);
  const [templateSaving, setTemplateSaving] = useState(false);
  const writer = useOfficeWriter(document?.documentId);
  const [sheetFollow, setSheetFollow] = useState<Props['focusRequest']>();
  const followSequence = useRef(0);
  const generationProgress = useRef('');
  // `slide` is a snapshot of the page this preview belongs to: when that page
  // is deleted, the retained stage still has a self-contained pair to show.
  const [preview, setPreview] = useState<{
    slideId: string;
    slide: OfficeSlide;
    label: string;
    svg: string;
  }>();
  const [renderError, setRenderError] = useState('');
  const [renderRetry, setRenderRetry] = useState(0);
  const [proposalIndex, setProposalIndex] = useState(0);
  const [proposalReviewExpanded, setProposalReviewExpanded] = useState(false);
  const reviewFocusSequence = useRef(0);
  const [reviewFocus, setReviewFocus] = useState<{
    externalRequestId?: string;
    request: { id: string; selection: OfficeSelection; preview?: boolean };
    proposalId: string;
    changeKey?: string;
  }>();
  const referenceSurface = useRef<HTMLElement>(null);
  const referenceCount = useOfficeReferenceCount(document?.documentId);
  const { request: referencePreview } = useOfficeReferencePreview();
  useOfficeReferenceHighlight(referenceSurface, document);
  const explicitFocusRequest =
    reviewFocus && reviewFocus.externalRequestId === focusRequest?.id
      ? reviewFocus.request
      : focusRequest;
  const previousFocusBeforePreview = useRef<string | undefined>(undefined);
  const documentPreview =
    referencePreview?.selection.documentId === document?.documentId ? referencePreview : undefined;
  if (documentPreview) previousFocusBeforePreview.current = explicitFocusRequest?.id;
  // Leaving a hover must not replay an older click and steal focus from the card.
  const currentFocusRequest =
    documentPreview ??
    (explicitFocusRequest?.id === previousFocusBeforePreview.current
      ? undefined
      : explicitFocusRequest);
  const [proposalOutcome, setProposalOutcome] = useState<{ message: string; summary?: string }>();
  const proposalDecision = proposalOutcome?.message ?? '';
  const setProposalDecision = (message: string, proposal?: OfficeProposalSummary) =>
    setProposalOutcome({ message, summary: proposal && officeProposalSummary(proposal) });
  const [historyDocumentId, setHistoryDocumentId] = useState<string>();
  const historyButton = useRef<HTMLButtonElement>(null);
  const historyVisible = Boolean(document && historyDocumentId === document.documentId);
  const [annotationEditor, setAnnotationEditor] = useState<{
    id?: string;
    selection: OfficeSelection;
    text: string;
  }>();
  const [selectedTarget, setSelectedTarget] = useState<{
    version?: number;
    digest?: string;
    value: Partial<OfficeSelection>;
  }>({ value: {} });
  // A locator belongs to the content the user actually selected, including
  // stable object IDs: edits may remove the object or change its text range.
  const selection = selectedTarget.value;
  const setSelection = (value: Partial<OfficeSelection>) =>
    setSelectedTarget({ version: document?.version, digest: document?.digest, value });
  const requestedSelection = focusRequest?.selection;
  const staleFocusedSelection =
    document &&
    requestedSelection?.documentId === document.documentId &&
    (requestedSelection.version !== document.version ||
      requestedSelection.digest !== document.digest)
      ? requestedSelection
      : undefined;
  const inspect = document?.result?.inspect;
  const format: DocumentFormat =
    resolveOfficeDocumentFormat(document?.format, inspect?.kind, source.name) ?? 'pptx';
  const sourceFormat = isSourceDocumentFormat(format);
  const [slideCursor, setSlideCursor] = useOfficeViewState(
    format === 'pptx' ? document?.documentId : undefined,
    'ppt-slide',
    emptySlideCursor,
    slideCursorSchema
  );
  const fitWordWidth = format === 'docx' && manualWordZoomDocumentId !== document?.documentId;
  const slides = officeVisibleSlides(document);
  const selectedIndex = slides.findIndex((item) => item.slideId === slideCursor.id);
  const index =
    selectedIndex >= 0
      ? selectedIndex
      : Math.min(slideCursor.index, Math.max(0, slides.length - 1));
  const slide = slides[index];
  const setSlideIndex = (next: number) => {
    const id = slides[next]?.slideId ?? '';
    setSlideCursor((current) =>
      current.index === next && current.id === id ? current : { index: next, id }
    );
  };
  const svg = preview?.slideId === slide?.slideId ? (preview?.svg ?? '') : '';
  // Switching slides must not unmount the slides surface: it portals the
  // toolbar and ribbon, so a spinner placeholder makes the whole window
  // flash and resets toolbar state (#79). While the next page renders, the
  // stage keeps showing the previous page straight from `preview`, which
  // holds the last rendered page until the new one arrives. Deleting that
  // page removes it from `slides`, so the lookup falls back to the snapshot
  // stored in `preview` — the stage stays mounted until its replacement
  // renders instead of collapsing to the spinner.
  const retainedSlide =
    !svg && preview?.slide
      ? (slides.find((item) => item.slideId === preview.slideId) ?? preview.slide)
      : undefined;
  const stageSlide = (svg ? slide : retainedSlide) ?? slide;
  const stageSvg = svg || (retainedSlide ? (preview?.svg ?? '') : '');
  const renderSlide = useMemo(() => createOfficeSlideRenderer(document), [document]);
  useEffect(() => {
    if (slide && (slideCursor.id !== slide.slideId || slideCursor.index !== index)) {
      setSlideCursor({ id: slide.slideId, index });
    }
  }, [slide?.slideId, index]);
  useEffect(() => {
    const generation = document?.generation;
    if (!generation?.completedPages) return;
    const latest = officeLatestGenerationPage(generation)?.page;
    if (!latest) return;
    const key = `${generation.id}:${generation.completedPages}:${latest.version ?? ''}`;
    if (generationProgress.current === key) return;
    if (dirty || busy) return;
    generationProgress.current = key;
    if (writer) return;
    const page = latest;
    if (page.slideId) {
      const next = slides.findIndex((slide) => slide.slideId === page.slideId);
      if (next >= 0) setSlideIndex(next);
    }
    setSelection({
      slideId: page.slideId,
      blockId: page.blockId,
      sheetId: page.sheetId,
      label: page.title
    });
  }, [document?.generation, dirty, busy]);
  const locked = Boolean(busy || conflict || uncertain || awaitingRefresh || sourceRebasePending);
  // Editor shortcuts live at document level: focus legitimately leaves the
  // editor surface (a toolbar button disables itself, dialogs return focus to
  // <body>), and keys landing outside the section would never reach a React
  // handler attached to it. The ref keeps the listener mounted once while
  // reading the latest session state on every keystroke.
  const shortcuts = useRef({ session, dirty, locked });
  shortcuts.current = { session, dirty, locked };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.metaKey && !event.ctrlKey) return;
      const state = shortcuts.current;
      const key = event.key.toLowerCase();
      if (key === 's') {
        event.preventDefault();
        if (state.dirty && !state.locked) void state.session.save();
        return;
      }
      if (!['z', 'y'].includes(key)) return;
      const target = event.target as HTMLElement | null;
      if (
        target?.closest?.(
          'input, textarea, .monaco-editor, [contenteditable="true"], [contenteditable="plaintext-only"]'
        )
      )
        return;
      // The presentation overlay owns the keyboard while it is open.
      if (target?.closest?.('.keeco-slide-show')) return;
      event.preventDefault();
      if (!state.locked)
        void (event.shiftKey || key === 'y' ? state.session.redo() : state.session.undo());
    };
    // The component shadows the global with its document prop; address the
    // real DOM document explicitly.
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, []);
  // Bare ArrowUp/ArrowDown move between slides (#88). The filmstrip is a
  // roving tabindex: until one of its thumbnails is focused the keys land on
  // <body> or unrelated chrome and no React handler runs, so a freshly opened
  // deck ignored them until the first click. Like the shortcuts above, the
  // fallback lives at document level; surfaces that own their arrows (text
  // entry, the object-nudging canvas, the filmstrip itself, open menus, the
  // presentation overlay) keep them.
  const slideKeys = useRef({ format, slides, index, presenting, setSlideIndex, setSelection });
  slideKeys.current = { format, slides, index, presenting, setSlideIndex, setSelection };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
      const state = slideKeys.current;
      if (state.format !== 'pptx' || state.presenting || state.slides.length < 2) return;
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      const target = event.target as HTMLElement | null;
      if (
        target?.closest?.(
          'input, textarea, select, .monaco-editor, [contenteditable="true"], [contenteditable="plaintext-only"], [role="combobox"], [role="menu"], [role="listbox"], [role="tree"], [role="dialog"], .keeco-slide-show, .office-ppt-edit-frame, .office-slide-filmstrip'
        )
      )
        return;
      // Docked tabs stay mounted while hidden; only the visible deck owns the
      // keys. Hidden panels carry the hidden attribute up the tree.
      const root = referenceSurface.current;
      if (!root?.isConnected) return;
      for (let node = root as HTMLElement | null; node; node = node.parentElement)
        if (node.hidden) return;
      const next = event.key === 'ArrowUp' ? state.index - 1 : state.index + 1;
      // At the edges the key keeps its native meaning (page scrolling).
      if (next < 0 || next >= state.slides.length) return;
      event.preventDefault();
      state.setSlideIndex(next);
      state.setSelection({});
      // Seed the roving tabindex so later arrows flow through the filmstrip's
      // own handler; focusing into a hidden strip is a no-op and still moves.
      root
        .querySelector('.office-slide-filmstrip')
        ?.querySelectorAll<HTMLButtonElement>('ol button')
        .item(next)
        ?.focus({ preventScroll: true });
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, []);
  const label = interfaceCopy('第 {{v0}} 页：{{v1}}', {
    v0: index + 1,
    v1: slide?.elements.find((item) => item.text)?.text || interfaceCopy('幻灯片')
  });
  const stageLabel = retainedSlide && preview ? preview.label : label;
  const completeTarget = (
    value: Partial<OfficeSelection>,
    fallbackLabel = label
  ): OfficeSelection | undefined =>
    document
      ? {
          ...value,
          documentId: document.documentId,
          version: document.version,
          digest: document.digest,
          format,
          name: source.name,
          attachmentId: source.attachmentId,
          label: value.label || (format === 'pptx' ? fallbackLabel : source.name),
          ...(format === 'pptx' && !value.slideId ? { slideId: slide?.slideId } : {})
        }
      : undefined;
  const sourceSelectionReady =
    !sourceFormat ||
    (selectedTarget.version === document?.version &&
      typeof selection.startCharacter === 'number' &&
      typeof selection.endCharacter === 'number' &&
      selection.endCharacter > selection.startCharacter);
  const selectionBaselineReady =
    selectedTarget.version === undefined
      ? !staleFocusedSelection
      : selectedTarget.version === document?.version && selectedTarget.digest === document?.digest;
  const target =
    sourceSelectionReady && selectionBaselineReady ? completeTarget(selection) : undefined;
  const pdfSourceReference =
    format === 'pdf' &&
    (Boolean(selection.region) || Boolean(selection.endCharacter) || inspect?.editable === false);
  const documentAnnotations = document
    ? annotations.filter((item) => item.selection.documentId === document.documentId)
    : [];
  const targetAnnotations = target
    ? documentAnnotations.filter(
        (item) => item.status === 'open' && sameOfficeSelection(item.selection, target)
      )
    : [];
  const pendingProposals = useMemo(
    () => session.proposals.filter((item) => item.status === 'pending'),
    [session.proposals]
  );
  const activeProposalIndex = Math.min(proposalIndex, Math.max(0, pendingProposals.length - 1));
  const activeProposal = pendingProposals[activeProposalIndex];
  const activeProposalChanges = useMemo(
    () =>
      activeProposal?.candidate && activeProposal.baseVersion === document?.version
        ? officeProposalChanges(inspect, activeProposal.candidate)
        : [],
    [
      activeProposal?.proposalId,
      activeProposal?.candidate,
      activeProposal?.baseVersion,
      document?.version,
      inspect
    ]
  );
  const pendingProposalReviewScopes = useMemo(
    () =>
      pendingProposals.flatMap((proposal) =>
        proposal.baseVersion === document?.version ? (proposal.reviewScopes ?? []) : []
      ),
    [pendingProposals, document?.version]
  );
  const activeProposalElementIds = useMemo(
    () =>
      activeProposal && document && activeProposal.baseVersion === document.version
        ? [
            ...new Set([
              ...(activeProposal.reviewScopes?.flatMap((scope) =>
                scope.elementId ? [scope.elementId] : []
              ) ?? []),
              ...activeProposalChanges.flatMap((change) =>
                change.key.startsWith('element:') ? [change.key.slice('element:'.length)] : []
              )
            ])
          ]
        : [],
    [
      activeProposal?.baseVersion,
      activeProposal?.reviewScopes,
      activeProposalChanges,
      document?.version
    ]
  );
  const activeProposalKeys = useMemo(() => {
    if (!activeProposal || !document || activeProposal.baseVersion !== document.version) return [];
    return [
      ...new Set([
        ...(activeProposal.reviewScopes ?? []).flatMap((scope) => [
          ...(scope.blockId ? [`word:${scope.blockId}`] : []),
          ...(scope.sheetId && scope.cell ? [`cell:${scope.sheetId}:${scope.cell}`] : []),
          ...(scope.sheetId && scope.range ? [`range:${scope.sheetId}:${scope.range}`] : []),
          ...(scope.sheetId && !scope.cell ? [`sheet:${scope.sheetId}`] : []),
          ...(scope.page ? [`pdf-page:${scope.page}`] : [])
        ]),
        ...activeProposalChanges.map((change) => change.key)
      ])
    ];
  }, [
    activeProposal?.baseVersion,
    activeProposal?.reviewScopes,
    activeProposalChanges,
    document?.version
  ]);
  const collaboration = {
    annotations: documentAnnotations,
    submittedAnnotationIds,
    proposalReviewScopes: pendingProposalReviewScopes,
    proposalKeys: activeProposalKeys,
    selectionForTarget: (value: Partial<OfficeSelection>) => completeTarget(value),
    onAddAnnotation: onAddModificationAnnotation,
    onUpdateAnnotation: onUpdateModificationAnnotation,
    onRebindAnnotation: onRebindModificationAnnotation,
    onDeleteAnnotation: onDeleteModificationAnnotation,
    onReferenceSelection: onRequestAgentEdit,
    onReferenceSelections: onRequestAgentEdits,
    focus: selection,
    focusRequest:
      currentFocusRequest?.selection.documentId === document?.documentId &&
      currentFocusRequest?.selection.version === document?.version &&
      currentFocusRequest?.selection.digest === document?.digest
        ? currentFocusRequest
        : undefined
  };
  const proposalNeedsFallbackRail =
    (!sourceFormat && format !== 'pptx') ||
    (Boolean(document) && format === 'pptx' && (!slide || Boolean(renderError)));

  useEffect(() => {
    registerCloseGuard?.(session.canLeave);
    return () => registerCloseGuard?.(undefined);
  }, [registerCloseGuard, session.canLeave]);
  useEffect(() => {
    onSelection?.(dirty || locked ? undefined : target);
  }, [
    document?.version,
    document?.digest,
    document?.documentId,
    selectedTarget,
    dirty,
    locked,
    slide?.slideId
  ]);
  useEffect(() => () => onSelection?.(undefined), [onSelection]);
  useEffect(() => {
    const requested = currentFocusRequest?.selection;
    if (!requested || !document || requested.documentId !== document.documentId) return;
    if (requested.version !== document.version || requested.digest !== document.digest) {
      if (currentFocusRequest?.preview) return;
      // Keep the stale scope unavailable until the user selects again. Clearing
      // it would make the AI action silently refer to the whole document.
      setSelectedTarget({ version: requested.version, digest: requested.digest, value: requested });
      return;
    }
    if (requested.slideId) {
      const requestedIndex = slides.findIndex((item) => item.slideId === requested.slideId);
      if (requestedIndex >= 0) setSlideIndex(requestedIndex);
    }
    if (currentFocusRequest?.preview) return;
    setSelectedTarget({
      version: document.version,
      digest: document.digest,
      value: {
        slideId: requested.slideId,
        elementId: requested.elementId,
        blockId: requested.blockId,
        sheetId: requested.sheetId,
        cell: requested.cell,
        range: requested.range,
        startCharacter: requested.startCharacter,
        endCharacter: requested.endCharacter,
        page: requested.page,
        region: requested.region,
        annotationId: requested.annotationId,
        label: requested.label
      }
    });
  }, [currentFocusRequest?.id, document?.documentId, document?.version, document?.digest]);
  useEffect(() => {
    let active = true;
    setRenderError('');
    if (format !== 'pptx' || !slide) {
      setPreview(undefined);
      return;
    }
    // A new revision of the same slide — or a first render of a different
    // slide — can take seconds. Keep the previous SVG mounted (the retained
    // stage derived from `preview` above) so the editable canvas, portal
    // toolbar and any local text overlay stay visible until the replacement
    // arrives. `svg` itself stays scoped to the selected slide ID.
    void renderSlide(slide.slideId)
      .then((view) => {
        if (active) setPreview({ slideId: slide.slideId, slide, label, svg: view });
      })
      .catch(() => {
        if (active) setRenderError(interfaceCopy('这一页暂时无法预览，请重试或载入最新版。'));
      });
    return () => {
      active = false;
    };
  }, [renderSlide, slide?.slideId, format, renderRetry]);
  useEffect(() => {
    setProposalIndex((value) => Math.min(value, Math.max(0, pendingProposals.length - 1)));
  }, [pendingProposals.length]);
  useEffect(() => {
    if (!activeProposal) setProposalReviewExpanded(false);
  }, [activeProposal]);
  useEffect(() => {
    if (!proposalOutcome) return;
    const timer = window.setTimeout(() => setProposalOutcome(undefined), 2600);
    return () => window.clearTimeout(timer);
  }, [proposalOutcome]);

  const confirmProposal = async (
    proposal: OfficeProposalSummary,
    acceptedPatchIndexes?: number[],
    acceptedCommandIndexes?: number[]
  ) => {
    if (!document || proposal.baseVersion !== document.version) {
      setProposalDecision(interfaceCopy('AI 建议基于旧版本，请重新生成后再采纳'));
      return false;
    }
    if (session.dirty) {
      setProposalDecision(interfaceCopy('先保存或撤销当前修改，再处理 AI 建议'));
      return false;
    }
    const decisionScope = document
      ? {
          documentId: document.documentId,
          baseVersion: proposal.baseVersion,
          reviewScopes: proposal.reviewScopes
        }
      : undefined;
    const confirmed = await session.run('confirm', {
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest,
      ...(acceptedPatchIndexes && document
        ? {
            acceptedPatchIndexes,
            baseVersion: document.version,
            baseDigest: document.digest
          }
        : {}),
      ...(acceptedCommandIndexes && document
        ? {
            acceptedCommandIndexes,
            baseVersion: document.version,
            baseDigest: document.digest
          }
        : {})
    });
    if (confirmed) {
      const decision =
        !acceptedPatchIndexes && !acceptedCommandIndexes && decisionScope
          ? onConfirmModificationAnnotations?.(decisionScope)
          : undefined;
      setProposalDecision(
        acceptedPatchIndexes
          ? interfaceCopy('已采纳第 {{v0}} 处；其余建议已按新版本继续待审', {
              v0: acceptedPatchIndexes.map((index) => index + 1).join('、')
            })
          : acceptedCommandIndexes && proposal.candidate
            ? partialDecision(proposal.candidate, acceptedCommandIndexes, activeProposalChanges)
            : decision?.retained
              ? interfaceCopy('已采纳 AI 修改；{{v0}} 条已更新批注仍保留', {
                  v0: decision.retained
                })
              : interfaceCopy('已采纳 AI 修改，可从顶部撤销'),
        proposal
      );
      // Sealed review scopes prove what the user explicitly referenced. Only
      // whole-document scopes can follow the accepted revision without moving
      // or expanding a selection; narrower scopes require a new user selection.
      const wholeDocumentScope = proposal.reviewScopes?.some((scope) =>
        sameOfficeSelection(scope, {
          documentId: document.documentId,
          version: document.version,
          digest: document.digest,
          format
        })
      );
      if (
        wholeDocumentScope &&
        !acceptedPatchIndexes &&
        !acceptedCommandIndexes &&
        (onRequestAgentEdit || onRequestAgentEdits)
      ) {
        const accepted = await session.prepareAgentReference();
        if (
          accepted &&
          accepted.documentId === document.documentId &&
          accepted.version > document.version
        ) {
          const reference: OfficeSelection = {
            documentId: accepted.documentId,
            version: accepted.version,
            digest: accepted.digest,
            format,
            name: source.name,
            attachmentId: source.attachmentId,
            label: source.name
          };
          if (onRequestAgentEdit) onRequestAgentEdit(reference, []);
          else onRequestAgentEdits?.([reference], []);
        }
      }
    }
    return confirmed;
  };
  const rejectProposal = async (proposal: OfficeProposalSummary, feedback = false) => {
    if (session.dirty) {
      setProposalDecision(interfaceCopy('先保存或撤销当前修改，再处理 AI 建议'));
      return false;
    }
    if (document && proposal.baseVersion !== document.version) {
      if (confirmingRemoval.current) return false;
      confirmingRemoval.current = true;
      try {
        const confirmed = await Promise.resolve(
          modal.confirm({
            title: interfaceCopy('移除过期的 AI 建议？'),
            content: interfaceCopy('此建议将被标记为不采用，当前文档和批注仍会保留。'),
            okText: interfaceCopy('移除建议'),
            cancelText: interfaceCopy('取消'),
            okButtonProps: { danger: true }
          })
        );
        if (!confirmed) return false;
      } finally {
        confirmingRemoval.current = false;
      }
    }
    const decisionScope = document
      ? {
          documentId: document.documentId,
          baseVersion: proposal.baseVersion,
          reviewScopes: proposal.reviewScopes
        }
      : undefined;
    const rejected = await session.run('reject', {
      proposalId: proposal.proposalId,
      proposalDigest: proposal.proposalDigest
    });
    if (rejected) {
      if (decisionScope) onRejectModificationAnnotations?.(decisionScope);
      setProposalDecision(
        feedback
          ? interfaceCopy('已退回，调整意见已加入草稿，请核对后发送。')
          : interfaceCopy('未采用，文档没有变化；批注仍然保留'),
        proposal
      );
    } else if (feedback) {
      setProposalDecision(interfaceCopy('意见已加入草稿，退回结果待核实，请刷新提案。'), proposal);
    }
    return rejected;
  };
  const focusProposal = (proposalId: string) => {
    const nextIndex = pendingProposals.findIndex((proposal) => proposal.proposalId === proposalId);
    if (nextIndex < 0) return;
    setProposalIndex(nextIndex);
    setProposalReviewExpanded(true);
    const proposal = pendingProposals[nextIndex];
    if (!proposal || !document || proposal.baseVersion !== document.version) return;
    const scope = proposal.reviewScopes?.find(
      (item) => item.blockId || item.sheetId || item.page || item.slideId
    );
    const firstChange = proposal.candidate
      ? officeProposalChanges(inspect, proposal.candidate).find((change) =>
          officeProposalChangeTarget(change.key, inspect)
        )
      : undefined;
    const location = scope ?? (firstChange && officeProposalChangeTarget(firstChange.key, inspect));
    if (location) focusReviewLocation(proposalId, location, scope ? undefined : firstChange?.key);
  };
  const focusReviewLocation = (
    proposalId: string,
    location: Partial<OfficeSelection>,
    changeKey?: string
  ) => {
    const target = completeTarget(location);
    if (!target) return;
    if (target.slideId) {
      const position = slides.findIndex((item) => item.slideId === target.slideId);
      if (position >= 0) setSlideIndex(position);
    }
    setSelection(location);
    setReviewFocus({
      externalRequestId: focusRequest?.id,
      request: { id: `review-focus:${++reviewFocusSequence.current}`, selection: target },
      proposalId,
      changeKey
    });
  };
  const navigateProposalChange = (proposalId: string, changeKey: string) => {
    const proposal = pendingProposals.find((item) => item.proposalId === proposalId);
    if (!proposal || !document || proposal.baseVersion !== document.version) return;
    const location = officeProposalChangeTarget(changeKey, inspect);
    if (!location) return;
    setProposalIndex(pendingProposals.indexOf(proposal));
    setProposalReviewExpanded(true);
    focusReviewLocation(proposalId, location, changeKey);
  };
  const focusedChange =
    reviewFocus?.changeKey && collaboration.focusRequest === reviewFocus.request
      ? { proposalId: reviewFocus.proposalId, changeKey: reviewFocus.changeKey }
      : undefined;
  useEffect(() => {
    // Completing one review advances to the next proposal. A row click already
    // supplies its exact location and must not be replaced by the first scope.
    if (
      proposalReviewExpanded &&
      activeProposal &&
      reviewFocus?.proposalId !== activeProposal.proposalId
    )
      focusProposal(activeProposal.proposalId);
  }, [proposalReviewExpanded, activeProposal?.proposalId]);
  const inlineProposal: OfficeInlineProposal | undefined =
    activeProposal?.candidate && activeProposal.baseVersion === document?.version
      ? {
          proposalId: activeProposal.proposalId,
          before: inspect,
          after: activeProposal.candidate,
          changeCount: activeProposalChanges.length,
          decisionDisabled: locked || dirty,
          onConfirm: () => void confirmProposal(activeProposal),
          onConfirmChange: (indexes) => void confirmProposal(activeProposal, undefined, indexes),
          onReject: () => void rejectProposal(activeProposal)
        }
      : undefined;

  const canRequestChanges = Boolean(onAddModificationAnnotation && onRequestAgentEdits);
  useEffect(() => {
    if (!onProposalReviewStateChange) return;
    if (!document) {
      onProposalReviewStateChange(undefined);
      return;
    }
    onProposalReviewStateChange({
      documentId: document.documentId,
      version: document.version,
      digest: document.digest,
      format,
      before: inspect,
      proposals: pendingProposals,
      dirty,
      locked,
      busy,
      canRequestChanges,
      decision: proposalDecision,
      decisionSummary: proposalOutcome?.summary,
      focusedChange
    });
  }, [
    onProposalReviewStateChange,
    document?.documentId,
    document?.version,
    document?.digest,
    format,
    inspect,
    pendingProposals,
    dirty,
    locked,
    busy,
    canRequestChanges,
    proposalDecision,
    proposalOutcome?.summary,
    reviewFocus,
    currentFocusRequest?.id
  ]);
  useEffect(() => {
    if (!registerProposalReviewActions) return;
    registerProposalReviewActions({
      confirm: async (proposalId) => {
        const proposal = pendingProposals.find((item) => item.proposalId === proposalId);
        return proposal ? confirmProposal(proposal) : false;
      },
      reject: async (proposalId, feedback) => {
        const proposal = pendingProposals.find((item) => item.proposalId === proposalId);
        return proposal ? rejectProposal(proposal, feedback) : false;
      },
      focus: focusProposal,
      navigate: navigateProposalChange
    });
    return () => registerProposalReviewActions(undefined);
  });

  const Icon = format === 'pptx' ? Presentation : format === 'xlsx' ? FileSpreadsheet : FileText;
  const meta = `${format === 'markdown' ? 'Markdown' : format === 'text' ? interfaceCopy('纯文本') : format === 'code' ? interfaceCopy('代码') : format.toUpperCase()}${slides.length ? interfaceCopy(' · {{v0}} 页', { v0: slides.length }) : inspect?.pageCount ? interfaceCopy(' · {{v0}} 页', { v0: inspect.pageCount }) : ''}`;
  const tabHosted = actionsContainer !== undefined;
  const compactOffice = tabHosted && ['docx', 'xlsx', 'pptx', 'pdf'].includes(format);
  const editingActions = (
    <>
      {!tabHosted && onRequestAgentEdit && target ? (
        <Button
          size="small"
          type="text"
          className="office-ai-edit-action"
          icon={<Sparkles size={14} />}
          aria-label={
            format === 'pdf' && selection.endCharacter
              ? interfaceCopy('引用 PDF 文字')
              : selection.region
                ? interfaceCopy('引用 PDF 区域')
                : pdfSourceReference
                  ? interfaceCopy('引用 PDF 页面')
                  : interfaceCopy('交给 AI 修改')
          }
          title={
            format === 'pdf' && selection.endCharacter
              ? interfaceCopy('将选中文字作为只读来源交给 AI')
              : selection.region
                ? interfaceCopy('将框选区域作为只读来源交给 AI')
                : pdfSourceReference
                  ? interfaceCopy('将当前 PDF 页面作为只读来源交给 AI')
                  : selection.elementId
                    ? interfaceCopy('将选中对象交给 AI 修改')
                    : interfaceCopy('将当前页面交给 AI 修改')
          }
          disabled={dirty || locked}
          onClick={() => onRequestAgentEdit(target, targetAnnotations)}
        />
      ) : null}
      {document && format !== 'pdf' && !sourceFormat ? (
        <OfficeSuiteToolbar
          section="status"
          compact={false}
          session={session}
          zoom={zoom}
          presentation={format === 'pptx'}
          fitWidth={fitWordWidth}
          onFitWidth={format === 'docx' ? () => setManualWordZoomDocumentId(undefined) : undefined}
          onZoom={(value) => {
            setZoom(value);
            if (format === 'docx') setManualWordZoomDocumentId(document.documentId);
          }}
        ></OfficeSuiteToolbar>
      ) : null}
      {document &&
      inspect?.editable !== false &&
      (tabHosted || dirty || uncertain) &&
      (!tabHosted || !sourceFormat) ? (
        <Button
          size="small"
          type="text"
          className="office-save-action"
          aria-label={uncertain ? interfaceCopy('确认保存结果') : interfaceCopy('保存')}
          title={uncertain ? interfaceCopy('确认保存结果') : interfaceCopy('保存文档')}
          loading={busy === 'transact'}
          disabled={conflict || Boolean(busy) || sourceRebasePending || (!dirty && !uncertain)}
          onClick={() => void (uncertain ? session.retryPending() : session.save())}
          icon={<Save size={14} />}
        >
          {uncertain ? interfaceCopy('确认保存') : compactOffice ? null : interfaceCopy('保存')}
        </Button>
      ) : null}
    </>
  );
  const fileActions = (
    <>
      {tabHosted && document?.generation?.status === 'completed' ? (
        <Button
          type="text"
          size="small"
          aria-label={interfaceCopy('编辑生成大纲')}
          title={interfaceCopy('编辑生成大纲')}
          onClick={() => setEditingOutline(true)}
          icon={<ListTree size={14} />}
        />
      ) : null}
      {document && !externalProposalReview ? (
        <Button
          ref={historyButton}
          type="text"
          size="small"
          aria-label={interfaceCopy('查看保存记录')}
          title={interfaceCopy('查看保存记录 #{{v0}}', { v0: officeVersion(document) })}
          aria-expanded={historyVisible}
          onClick={() => setHistoryDocumentId(historyVisible ? undefined : document.documentId)}
          icon={<History size={14} />}
        />
      ) : null}
      {document ? (
        <Button
          type="text"
          size="small"
          aria-label={interfaceCopy('刷新文档')}
          title={interfaceCopy('刷新文档')}
          disabled={Boolean(busy) || uncertain}
          onClick={() => void session.discard().then(() => setRenderRetry((value) => value + 1))}
          icon={<RefreshCw size={14} />}
        />
      ) : null}
      <Button
        type="text"
        size="small"
        aria-label={interfaceCopy('下载 {{v0}}', { v0: document?.name ?? source.name })}
        title={interfaceCopy('下载文档')}
        disabled={locked || loading}
        loading={busy === 'export'}
        onClick={() => {
          if (document) setExportDocumentId(document.documentId);
          else if (source.attachmentId)
            void downloadOfficeAttachment(source.attachmentId, source.name);
        }}
        icon={<Download size={15} />}
      >
        {compactOffice ? null : interfaceCopy('下载')}
      </Button>
      {document && (format === 'pptx' || format === 'docx' || format === 'xlsx') ? (
        <Button
          type="text"
          size="small"
          aria-label={interfaceCopy('存为模板')}
          title={dirty ? interfaceCopy('先保存文档') : interfaceCopy('存为模板')}
          disabled={dirty || Boolean(busy) || locked}
          onClick={() =>
            setTemplateDraft((document.name || source.name).replace(/\.(pptx|docx|xlsx)$/i, ''))
          }
        >
          {interfaceCopy('存为模板')}
        </Button>
      ) : null}
    </>
  );
  return (
    <section
      ref={referenceSurface}
      data-office-document-id={document?.documentId}
      className={`office-preview-surface${docked ? ' is-docked' : ' is-inline'} office-document-editor`}
      aria-label={interfaceCopy('文档预览：{{v0}}', { v0: document?.name ?? source.name })}
      data-format={format}
      style={{ '--office-document-zoom': zoom / 100 } as CSSProperties}
    >
      {tabHosted && sourceFormat ? (
        <FileTabActions container={actionsContainer} more={fileActions}>
          {!sourceFormat ? editingActions : null}
        </FileTabActions>
      ) : compactOffice ? null : (
        /* The compact office head merged into the statusbar below (issue #93):
           the tab strip already identifies the file, so the document area
           keeps only its toolbar and the merged footer row. */
        <header
          className="office-preview-head"
          role="toolbar"
          aria-label={interfaceCopy('文档操作')}
        >
          <span className={`office-preview-badge is-${format}`}>
            <Icon size={17} aria-hidden />
          </span>
          <div className="office-preview-title">
            <strong title={document?.name ?? source.name}>{document?.name ?? source.name}</strong>
            <small>
              {tabHosted
                ? format === 'pdf'
                  ? inspect?.editable
                    ? interfaceCopy('阅读与批注')
                    : interfaceCopy('阅读原件')
                  : interfaceCopy('编辑文档')
                : meta}
              {document && !hideVersionInfo ? ` · v${officeVersion(document)}` : ''}
              {dirty && (!tabHosted || format === 'pdf' || sourceFormat)
                ? interfaceCopy(' · 未保存')
                : ''}
              {awaitingRefresh ? interfaceCopy(' · 已保存，待刷新') : ''}
            </small>
          </div>
          <div className="office-preview-actions">
            {editingActions}
            {compactOffice ? (
              <>
                <OfficeToolbarPopover
                  trigger={(open) => (
                    <Button
                      type="text"
                      size="small"
                      aria-label={interfaceCopy('更多文件操作')}
                      aria-expanded={open}
                      title={interfaceCopy('更多文件操作')}
                      icon={<MoreHorizontal size={16} />}
                    />
                  )}
                >
                  <div className="office-file-more-actions">{fileActions}</div>
                </OfficeToolbarPopover>
              </>
            ) : (
              fileActions
            )}
            {!tabHosted ? (
              <Button
                type="text"
                size="small"
                aria-label={interfaceCopy('关闭文档预览')}
                title={interfaceCopy('关闭文档预览')}
                onClick={async () => {
                  if (await session.canLeave()) onClose();
                }}
                icon={<X size={16} />}
              />
            ) : null}
          </div>
        </header>
      )}
      {historyVisible && document ? (
        <OfficeDocumentHistory
          document={document}
          dirty={dirty}
          onClose={() => {
            setHistoryDocumentId(undefined);
            historyButton.current?.focus();
          }}
        />
      ) : null}
      {presenting
        ? (() => {
            // A slide show skips slides hidden during a show, matching PowerPoint
            // and the print preview; the editor's thumbnail list still shows them.
            const presentable = officePresentableSlides(slides);
            return (
              <OfficeSlideShow
                slides={presentable}
                initialIndex={officePresentStart(
                  slides,
                  presentable,
                  slides[presentationStartIndex]?.slideId
                )}
                renderSlide={renderSlide}
                onClose={() => setPresentationStartIndex(undefined)}
              />
            );
          })()
        : null}
      {document?.generation && (!tabHosted || document.generation.status !== 'completed') ? (
        <OfficeGenerationProgress
          key={document.generation.id + document.version}
          generation={document.generation}
          onRestore={
            locked ? undefined : (version) => session.run('undo', { targetVersion: version })
          }
          compact
          onEditOutline={() => setEditingOutline(true)}
          onOpenPage={(page) => {
            if (page.slideId) {
              const next = slides.findIndex((slide) => slide.slideId === page.slideId);
              if (next >= 0) setSlideIndex(next);
            }
            setSelection({
              slideId: page.slideId,
              blockId: page.blockId,
              sheetId: page.sheetId,
              label: page.title
            });
          }}
        />
      ) : null}
      {editingOutline && document?.generation ? (
        <OfficeOutlineEditor
          session={session}
          generation={document.generation}
          onClose={() => setEditingOutline(false)}
        />
      ) : null}
      {session.recovered && dirty && !error ? (
        <StatusNotice as="p" tone="info" role="status" className="office-upgrade-banner">
          {interfaceCopy('已恢复未保存草稿')}
        </StatusNotice>
      ) : null}
      {session.refreshError ? (
        <Alert
          type="warning"
          title={session.refreshError}
          action={
            <Button
              size="small"
              disabled={session.refreshing || Boolean(busy)}
              onClick={() => void session.refresh().catch(() => undefined)}
            >
              {interfaceCopy('检查文档更新')}
            </Button>
          }
        />
      ) : null}
      {error ? (
        <Alert
          type="error"
          title={error}
          action={
            uncertain ? (
              <Button
                variant="outlined"
                size="small"
                disabled={Boolean(busy)}
                onClick={() => void session.retryPending()}
              >
                {interfaceCopy('重试同一操作')}
              </Button>
            ) : conflict ? (
              <Space>
                <Button size="small" onClick={() => void session.keepDraft()}>
                  {interfaceCopy('保留修改并继续编辑')}
                </Button>
                <Button size="small" onClick={() => void session.discard()}>
                  {interfaceCopy('放弃我的修改')}
                </Button>
              </Space>
            ) : awaitingRefresh ? (
              <Button size="small" onClick={() => void session.discard()}>
                {interfaceCopy('载入最新版')}
              </Button>
            ) : !document ? (
              <Button size="small" onClick={session.reload}>
                {interfaceCopy('重新加载')}
              </Button>
            ) : undefined
          }
        />
      ) : null}
      {inspect?.upgraded ? (
        <StatusNotice as="p" tone="info" className="office-upgrade-banner" role="status">
          {interfaceCopy('已从旧版 .')}
          {inspect.sourceFormat || 'office'} {interfaceCopy(' 升级为可编辑 ')}
          {format.toUpperCase()}
          {interfaceCopy('，版式可能简化。')}
        </StatusNotice>
      ) : null}
      {staleFocusedSelection && document ? (
        <Alert
          type="warning"
          title={
            hideVersionInfo
              ? interfaceCopy('引用内容已变化，原位置可能已移动。请重新选择文档范围。')
              : officeVersion(document, staleFocusedSelection.version) === officeVersion(document)
                ? interfaceCopy(
                    '引用与当前 v{{v0}} 的内容摘要不一致，未定位原位置。请重新载入并核对来源。',
                    { v0: officeVersion(document) }
                  )
                : interfaceCopy(
                    '引用来自 v{{v0}}，当前文档为 v{{v1}}；原位置可能已变化，未在当前版本定位。',
                    {
                      v0: officeVersion(document, staleFocusedSelection.version),
                      v1: officeVersion(document)
                    }
                  )
          }
          action={
            !hideVersionInfo &&
            officeVersion(document, staleFocusedSelection.version) < officeVersion(document) ? (
              <Button size="small" onClick={() => setHistoryDocumentId(document.documentId)}>
                {interfaceCopy('比较保存记录')}
              </Button>
            ) : undefined
          }
        />
      ) : null}
      {!externalProposalReview && proposalNeedsFallbackRail && pendingProposals.length ? (
        <section className="office-proposals" aria-label={interfaceCopy('待确认提案')}>
          <ul className="office-proposals-list">
            {pendingProposals.map((proposal) => (
              <li key={proposal.proposalId}>
                <div className="office-proposals-summary">
                  <strong>{interfaceCopy('智能体修改提案')}</strong>
                  <small>{officeProposalSummary(proposal)}</small>
                  <Disclosure>
                    <Disclosure.Summary>{interfaceCopy('查看修改内容')}</Disclosure.Summary>
                    <OfficeProposalChanges
                      before={inspect}
                      after={proposal.candidate}
                      stale={proposal.baseVersion !== document?.version}
                      onNavigate={(key) => navigateProposalChange(proposal.proposalId, key)}
                    />
                  </Disclosure>
                </div>
                <div className="office-proposals-actions">
                  {proposal.baseVersion === document?.version ? (
                    <Button
                      size="small"
                      disabled={locked || dirty}
                      onClick={() => void confirmProposal(proposal)}
                    >
                      {interfaceCopy('采纳')}
                    </Button>
                  ) : null}
                  <Button
                    size="small"
                    disabled={locked || dirty}
                    danger={proposal.baseVersion !== document?.version}
                    onClick={() => void rejectProposal(proposal)}
                  >
                    {proposal.baseVersion === document?.version
                      ? interfaceCopy('不采用')
                      : interfaceCopy('移除')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {format === 'pptx' ? (
        <div
          className="office-document-toolbar"
          ref={setSlidesToolbar}
          aria-label={interfaceCopy('幻灯片工具栏区域')}
        />
      ) : null}
      <div
        className={`office-document-workspace${format === 'pptx' ? ' is-pptx' : ''}`}
        style={
          format === 'pptx'
            ? ({ '--office-filmstrip-width': `${filmstripWidth}px` } as CSSProperties)
            : undefined
        }
      >
        <Dropdown
          trigger={['contextMenu']}
          classNames={{ root: 'office-float-dropdown' }}
          disabled={!onRequestAgentEdit || !target}
          menu={{
            items: [
              {
                key: 'selection',
                label: interfaceCopy('当前范围：{{v0}}', { v0: target?.label ?? '' }),
                disabled: true
              },
              { type: 'divider' },
              {
                key: 'add-annotation',
                icon: <MessageSquarePlus size={14} aria-hidden />,
                label:
                  dirty || locked
                    ? interfaceCopy('保存后添加修改批注')
                    : interfaceCopy('添加修改批注'),
                disabled:
                  dirty || locked || !collaborationId || !onAddModificationAnnotation || !target
              },
              {
                key: 'ai-edit',
                icon: <Sparkles size={14} aria-hidden />,
                label:
                  dirty || locked
                    ? format === 'pdf' && selection.endCharacter
                      ? interfaceCopy('保存后引用 PDF 文字')
                      : selection.region
                        ? interfaceCopy('保存后引用 PDF 区域')
                        : pdfSourceReference
                          ? interfaceCopy('保存后引用 PDF 页面')
                          : interfaceCopy('保存后使用 AI 修改')
                    : format === 'pdf' && selection.endCharacter
                      ? interfaceCopy('引用 PDF 文字作为来源')
                      : selection.region
                        ? interfaceCopy('引用 PDF 区域作为来源')
                        : pdfSourceReference
                          ? interfaceCopy('引用 PDF 页面作为来源')
                          : targetAnnotations.length
                            ? interfaceCopy('使用 AI 修改 · {{v0}} 条批注', {
                                v0: targetAnnotations.length
                              })
                            : interfaceCopy('使用 AI 修改'),
                disabled: dirty || locked
              }
            ],
            onClick: ({ key }) => {
              if (key === 'add-annotation' && target && !dirty && !locked)
                setAnnotationEditor({ selection: target, text: '' });
              if (key === 'ai-edit' && target && !dirty && !locked) onRequestAgentEdit?.(target);
            }
          }}
        >
          <div
            className={`office-preview-stage${format === 'pptx' || format === 'pdf' ? ` is-${format}` : ''}`}
            aria-label={interfaceCopy('文档预览')}
            aria-busy={loading || Boolean(busy) || (format === 'pptx' && !svg && !renderError)}
          >
            {loading ? (
              <ContentState
                layout="fill"
                busy
                loadingSize={40}
                title={interfaceCopy('正在打开文档…')}
              />
            ) : !document ? (
              <StatusNotice as="div" tone="warning" className="office-preview-state">
                {interfaceCopy('无法打开这份文档，请重试。')}
              </StatusNotice>
            ) : renderError ? (
              <StatusNotice as="div" tone="error" className="office-preview-state" role="alert">
                <p>{renderError}</p>
                <Button onClick={() => setRenderRetry((value) => value + 1)}>
                  {interfaceCopy('重试本页')}
                </Button>
              </StatusNotice>
            ) : format === 'pptx' && !slide && document.generation ? (
              <StatusNotice as="div" tone="neutral" className="office-preview-state" role="status">
                <p>{interfaceCopy('大纲已就绪，尚未生成页面。')}</p>
                <Button onClick={() => setEditingOutline(true)}>
                  {interfaceCopy('查看模板与大纲')}
                </Button>
              </StatusNotice>
            ) : format === 'pptx' && !stageSvg ? (
              <ContentState
                layout="fill"
                busy
                loadingSize={40}
                title={interfaceCopy('正在渲染幻灯片…')}
              />
            ) : format === 'pptx' && stageSlide ? (
              <OfficeSlidesSurface
                toolbarContainer={slidesToolbar}
                onPresent={(fromStart) => {
                  if (locked || dirty) return;
                  setPresentationStartIndex(fromStart ? 0 : index);
                }}
                session={session}
                zoom={zoom / 100}
                zoomPercent={zoom}
                onZoom={setZoom}
                slide={stageSlide}
                svg={stageSvg}
                label={stageLabel}
                onSelection={setSelection}
                focusRequest={collaboration.focusRequest}
                focusedElementId={
                  selection.slideId === stageSlide.slideId ? selection.elementId : undefined
                }
                annotations={documentAnnotations}
                submittedAnnotationIds={submittedAnnotationIds}
                proposalReviewScopes={pendingProposalReviewScopes}
                selectionForElement={(item) =>
                  completeTarget(
                    {
                      slideId: stageSlide.slideId,
                      elementId: item?.elementId,
                      label: item ? `${stageLabel} · ${officeElementLabel(item)}` : stageLabel
                    },
                    stageLabel
                  )
                }
                onReferenceSelection={(value, items) => onRequestAgentEdit?.(value, items)}
                onReferenceSelections={onRequestAgentEdits}
                onAddAnnotation={onAddModificationAnnotation}
                onUpdateAnnotation={onUpdateModificationAnnotation}
                onRebindAnnotation={onRebindModificationAnnotation}
                onDeleteAnnotation={onDeleteModificationAnnotation}
                proposalElementIds={activeProposalElementIds}
                reviewOverlay={
                  !externalProposalReview && (proposalDecision || activeProposal) ? (
                    <>
                      {proposalDecision ? (
                        <OfficePptProposalDecisionNotice
                          message={proposalDecision}
                          elevated={Boolean(activeProposal)}
                        />
                      ) : null}
                      {activeProposal ? (
                        <OfficePptProposalReview
                          proposal={activeProposal}
                          before={inspect}
                          currentVersion={document.version}
                          index={activeProposalIndex}
                          total={pendingProposals.length}
                          dirty={dirty}
                          locked={locked}
                          busy={busy}
                          changeCount={activeProposalChanges.length}
                          activeChangeKey={
                            focusedChange?.proposalId === activeProposal.proposalId
                              ? focusedChange.changeKey
                              : undefined
                          }
                          expanded={proposalReviewExpanded}
                          onExpandedChange={(expanded) =>
                            expanded
                              ? focusProposal(activeProposal.proposalId)
                              : setProposalReviewExpanded(false)
                          }
                          onPrevious={() =>
                            focusProposal(
                              pendingProposals[Math.max(0, activeProposalIndex - 1)]!.proposalId
                            )
                          }
                          onNext={() =>
                            focusProposal(
                              pendingProposals[
                                Math.min(pendingProposals.length - 1, activeProposalIndex + 1)
                              ]!.proposalId
                            )
                          }
                          onNavigateChange={(key) =>
                            navigateProposalChange(activeProposal.proposalId, key)
                          }
                          onConfirm={() => confirmProposal(activeProposal)}
                          onReject={() => void rejectProposal(activeProposal)}
                        />
                      ) : null}
                    </>
                  ) : undefined
                }
              />
            ) : format === 'docx' ? (
              <OfficeWordSurface
                statusActionsContainer={statusActions}
                session={session}
                onSelection={setSelection}
                fitWidth={fitWordWidth}
                zoom={zoom}
                onZoom={(value) => {
                  setZoom(value);
                  setManualWordZoomDocumentId(document.documentId);
                }}
                onFitWidth={() => setManualWordZoomDocumentId(undefined)}
                inlineProposal={inlineProposal}
                {...collaboration}
              />
            ) : format === 'xlsx' ? (
              <OfficeSheetSurface
                statusContainers={{
                  formula: sheetFormula,
                  navigation: sheetNavigation,
                  tabs: sheetTabs
                }}
                session={session}
                onSelection={setSelection}
                inlineProposal={inlineProposal}
                {...collaboration}
                focusRequest={
                  collaboration.focusRequest ??
                  (writer &&
                  sheetFollow?.selection.documentId === document.documentId &&
                  sheetFollow.selection.version === document.version
                    ? sheetFollow
                    : undefined)
                }
              />
            ) : sourceFormat ? (
              <OfficeSourceSurface
                actionsContainer={actionsContainer}
                session={session}
                proposal={activeProposal}
                proposalIndex={activeProposalIndex}
                proposalTotal={pendingProposals.length}
                onPreviousProposal={() => setProposalIndex((value) => Math.max(0, value - 1))}
                onNextProposal={() =>
                  setProposalIndex((value) => Math.min(pendingProposals.length - 1, value + 1))
                }
                onConfirmProposal={(acceptedPatchIndexes) =>
                  activeProposal && void confirmProposal(activeProposal, acceptedPatchIndexes)
                }
                onRejectProposal={() => activeProposal && void rejectProposal(activeProposal)}
                onSelection={setSelection}
                focusRequest={collaboration.focusRequest}
                onReference={
                  onRequestAgentEdit || onRequestAgentEdits
                    ? (value) => {
                        const reference = completeTarget(value);
                        if (!reference) return;
                        if (onRequestAgentEdit) onRequestAgentEdit(reference, []);
                        else onRequestAgentEdits?.([reference]);
                      }
                    : undefined
                }
              />
            ) : (
              <OfficePdfSurface session={session} onSelection={setSelection} {...collaboration} />
            )}
          </div>
        </Dropdown>
        {format === 'pptx' && document && slides.length > 0 ? (
          <OfficeSlideThumbnails
            key={document.documentId}
            hidden={!thumbnailsVisible}
            slides={slides}
            selected={index}
            activeSvg={svg}
            renderSlide={renderSlide}
            width={filmstripWidth}
            onWidthChange={setFilmstripWidth}
            onSelect={(value) => {
              setSlideIndex(value);
              setSelection({});
            }}
            actions={{
              disabled: dirty || locked || format !== 'pptx',
              onReference:
                onRequestAgentEdit || onRequestAgentEdits
                  ? (positions) => {
                      if (dirty || locked) return;
                      const references = positions.flatMap((position) => {
                        const referencedSlide = slides[position];
                        if (!referencedSlide) return [];
                        const title =
                          referencedSlide.elements.find((item) => item.text)?.text ||
                          interfaceCopy('幻灯片');
                        const reference = completeTarget({
                          slideId: referencedSlide.slideId,
                          label: interfaceCopy('第 {{v0}} 页：{{v1}}', {
                            v0: position + 1,
                            v1: title
                          })
                        });
                        return reference ? [reference] : [];
                      });
                      if (references.length === 1) onRequestAgentEdit?.(references[0]!);
                      else if (references.length > 1) onRequestAgentEdits?.(references);
                    }
                  : undefined,
              onInsertAfter: (position) => {
                if (locked) return;
                void session.run('transact', {
                  commands: [
                    {
                      type: 'insertSlide',
                      clientRef: createClientCorrelationToken(),
                      afterSlideId: slides[position]?.slideId,
                      title: ''
                    }
                  ]
                });
              },
              onDuplicateSlides: (sourceSlideIds, afterIndex) => {
                if (locked || dirty) return;
                if (!sourceSlideIds.length) return;
                const afterSlideId = slides[afterIndex]?.slideId;
                // One transact chains every duplicate: each command's
                // afterSlideId references the previous duplicate's clientRef,
                // which the kernel resolves to the freshly created slide id,
                // so pasted pages land after the anchor in copied order.
                let previousRef: string | undefined;
                const commands = sourceSlideIds.map((sourceSlideId) => {
                  const clientRef = createClientCorrelationToken();
                  const command = {
                    type: 'duplicateSlide' as const,
                    clientRef,
                    sourceSlideId,
                    ...(previousRef
                      ? { afterSlideId: previousRef }
                      : afterSlideId
                        ? { afterSlideId }
                        : {})
                  };
                  previousRef = clientRef;
                  return command;
                });
                void session.run('transact', { commands });
              },
              onMoveUp: (position) => {
                if (locked || position === 0) return;
                void session.run('transact', {
                  commands: [
                    {
                      type: 'moveSlide',
                      slideId: slides[position]!.slideId,
                      ...(position > 1 ? { afterSlideId: slides[position - 2]!.slideId } : {})
                    }
                  ]
                });
              },
              onMoveDown: (position) => {
                if (locked || position >= slides.length - 1) return;
                void session.run('transact', {
                  commands: [
                    {
                      type: 'moveSlide',
                      slideId: slides[position]!.slideId,
                      afterSlideId: slides[position + 1]!.slideId
                    }
                  ]
                });
              },
              onToggleHidden: (position, hidden) => {
                if (locked) return;
                const slideId = slides[position]?.slideId;
                if (!slideId) return;
                void session.run('transact', {
                  commands: [{ type: 'setSlideHidden', slideId, hidden }]
                });
              },
              onDelete: (position) => {
                if (locked || slides.length <= 1) return;
                const slideId = slides[position]!.slideId;
                modal.confirm({
                  title: interfaceCopy('删除第 {{v0}} 页？', { v0: position + 1 }),
                  content: interfaceCopy('可通过撤销恢复。'),
                  okText: interfaceCopy('删除'),
                  cancelText: interfaceCopy('取消'),
                  okButtonProps: { danger: true },
                  onOk: () =>
                    session.run('transact', { commands: [{ type: 'deleteSlide', slideId }] })
                });
              },
              onDeleteSlides: (positions) => {
                if (locked || slides.length <= 1) return;
                // A deck keeps at least one page; deleting everything is refused.
                if (positions.length >= slides.length) return;
                const slideIds = positions
                  .map((position) => slides[position]?.slideId)
                  .filter((slideId): slideId is string => Boolean(slideId));
                if (!slideIds.length) return;
                modal.confirm({
                  title: interfaceCopy('删除选中的 {{v0}} 页？', { v0: positions.length }),
                  content: interfaceCopy('可通过撤销恢复。'),
                  okText: interfaceCopy('删除'),
                  cancelText: interfaceCopy('取消'),
                  okButtonProps: { danger: true },
                  onOk: () =>
                    session.run('transact', {
                      commands: slideIds.map((slideId) => ({ type: 'deleteSlide', slideId }))
                    })
                });
              }
            }}
          />
        ) : null}
      </div>
      {compactOffice ||
      (document && ((!sourceFormat && format !== 'pdf') || referenceCount > 0)) ? (
        <footer className="office-document-statusbar" aria-label={interfaceCopy('文档状态栏')}>
          {/* The merged compact office row: file and editing actions stay
             inline with the reading status; the row scrolls sideways with
             wheel and edge arrows like the editor tab list (issue #93). */}
          {statusEdges.overflow && (
            <EditorTabAction
              htmlType="button"
              className="office-statusbar-scroll"
              color="primary"
              data-hidden={!statusEdges.start || undefined}
              tabIndex={!statusEdges.start ? -1 : undefined}
              aria-label={interfaceCopy('向左滚动状态栏')}
              onClick={() => statusNudge(-1)}
            >
              <ChevronLeft size={16} aria-hidden />
            </EditorTabAction>
          )}
          <div
            className="office-document-statusbar-row"
            data-sheet={format === 'xlsx' || undefined}
            ref={statusRow}
          >
            {document ? <OfficeReferenceSettings documentId={document.documentId} /> : null}
            {format === 'xlsx' ? (
              <>
                <div className="office-sheet-status-formula-slot" ref={setSheetFormula} />
                <div className="office-sheet-status-navigation-slot" ref={setSheetNavigation} />
                <div className="office-sheet-status-tabs-slot" ref={setSheetTabs}>
                  <Minus className="office-sheet-tabs-separator" size={16} aria-hidden />
                </div>
              </>
            ) : null}
            {format === 'pptx' && slides.length > 0 ? (
              <div className="office-document-statusbar-left">
                <ControlButton
                  htmlType="button"
                  aria-label={
                    thumbnailsVisible ? interfaceCopy('收起缩略图') : interfaceCopy('展开缩略图')
                  }
                  title={
                    thumbnailsVisible ? interfaceCopy('收起缩略图') : interfaceCopy('展开缩略图')
                  }
                  aria-pressed={thumbnailsVisible}
                  onClick={() => setThumbnailsVisible((value) => !value)}
                >
                  <PanelLeft size={15} />
                </ControlButton>
                {slide ? (
                  <OfficePptPageActions
                    session={session}
                    slide={slide}
                    slides={slides}
                    onSelectSlide={setSlideIndex}
                  />
                ) : null}
              </div>
            ) : null}
            {compactOffice ? (
              <>
                {editingActions}
                {fileActions}
              </>
            ) : null}
            {writer && document ? (
              <OfficeWritingStatus
                key={writer.runId + writer.documentId}
                view={document}
                surface={referenceSurface}
                busy={locked || dirty || Boolean(documentPreview)}
                onFollow={({ slideId, sheetId, cell, label }) => {
                  if (slideId) {
                    const index = slides.findIndex((item) => item.slideId === slideId);
                    if (index >= 0) setSlideIndex(index);
                  }
                  if (sheetId && cell) {
                    const selection = completeTarget({ sheetId, cell, label });
                    if (selection)
                      setSheetFollow({
                        id: `writing:${writer.runId}:${++followSequence.current}`,
                        selection,
                        preview: true
                      });
                  }
                }}
              />
            ) : null}
            <span ref={setStatusActions} className="office-document-status-actions" />
            {document && (format === 'docx' || format === 'xlsx') ? (
              <span>
                {format === 'docx'
                  ? interfaceCopy('{{v0}} 字', {
                      v0: wordStructuralDraft(inspect?.blocks ?? [], session.staged).blocks.reduce(
                        (count, block) => count + [...wordDraftText(block, session.values)].length,
                        0
                      )
                    })
                  : interfaceCopy('工作表')}
              </span>
            ) : null}
            {format === 'pptx' && slides.length > 0 ? (
              <div className="office-slide-view-controls">
                <ControlButton
                  htmlType="button"
                  aria-label={interfaceCopy('上一页幻灯片')}
                  title={interfaceCopy('上一页幻灯片')}
                  disabled={index === 0}
                  onClick={() => {
                    setSlideIndex(index - 1);
                    setSelection({});
                  }}
                >
                  <ChevronLeft size={15} />
                </ControlButton>
                <span className="office-slide-position" aria-live="polite">
                  {interfaceCopy('第 ')}
                  {index + 1} / {slides.length} {interfaceCopy(' 页')}
                </span>
                <ControlButton
                  htmlType="button"
                  aria-label={interfaceCopy('下一页幻灯片')}
                  title={interfaceCopy('下一页幻灯片')}
                  disabled={index === slides.length - 1}
                  onClick={() => {
                    setSlideIndex(index + 1);
                    setSelection({});
                  }}
                >
                  <ChevronRight size={15} />
                </ControlButton>
              </div>
            ) : null}
            {format === 'pptx' && slides.length ? (
              <Button
                size="small"
                type="text"
                icon={<Play size={14} />}
                aria-label={interfaceCopy('放映')}
                title={interfaceCopy('放映幻灯片')}
                disabled={locked || dirty}
                onClick={() => setPresentationStartIndex(index)}
              />
            ) : null}
            {document && !sourceFormat && format !== 'pdf' ? (
              <OfficeSuiteToolbar
                section="view"
                session={session}
                zoom={zoom}
                presentation={format === 'pptx'}
                fitWidth={fitWordWidth}
                onFitWidth={
                  format === 'docx' ? () => setManualWordZoomDocumentId(undefined) : undefined
                }
                onZoom={(value) => {
                  setZoom(value);
                  if (format === 'docx') setManualWordZoomDocumentId(document.documentId);
                }}
              />
            ) : null}
          </div>
          {statusEdges.overflow && (
            <EditorTabAction
              htmlType="button"
              className="office-statusbar-scroll"
              color="primary"
              data-hidden={!statusEdges.end || undefined}
              tabIndex={!statusEdges.end ? -1 : undefined}
              aria-label={interfaceCopy('向右滚动状态栏')}
              onClick={() => statusNudge(1)}
            >
              <ChevronRight size={16} aria-hidden />
            </EditorTabAction>
          )}
        </footer>
      ) : null}
      {document && exportDocumentId === document.documentId && (
        <Modal
          open
          title={interfaceCopy('导出文档')}
          rootClassName="office-float-modal"
          overlaySize="prompt"
          okText={interfaceCopy('下载')}
          cancelText={interfaceCopy('取消')}
          cancelButtonProps={{ variant: 'outlined' }}
          okButtonProps={{ disabled: locked || loading }}
          onCancel={() => setExportDocumentId(undefined)}
          onOk={() => {
            setExportDocumentId(undefined);
            void session.run('export');
          }}
        >
          <dl className="office-document-metadata">
            <dt>{interfaceCopy('文件名')}</dt>
            <dd>{document.name ?? source.name}</dd>
            <dt>{interfaceCopy('格式')}</dt>
            <dd>{format.toUpperCase()}</dd>
          </dl>
        </Modal>
      )}
      <Modal
        open={templateDraft !== null}
        title={interfaceCopy('存为模板')}
        okText={interfaceCopy('保存')}
        cancelText={interfaceCopy('取消')}
        rootClassName="office-float-modal"
        destroyOnHidden
        confirmLoading={templateSaving}
        okButtonProps={{ disabled: !templateDraft?.trim() || templateSaving }}
        onCancel={() => {
          if (!templateSaving) setTemplateDraft(null);
        }}
        onOk={() => {
          const name = templateDraft?.trim();
          if (!name || !document || templateSaving) return;
          setTemplateSaving(true);
          void invokeOffice(
            'savetemplate',
            { name, format, kind: 'template', documentId: document.documentId },
            createClientCorrelationToken()
          )
            .then(() => {
              setTemplateDraft(null);
              void message.success(interfaceCopy('已存为模板'));
            })
            .catch((error: unknown) => {
              void message.error(
                error instanceof Error && error.message
                  ? error.message
                  : interfaceCopy('没有存成模板')
              );
            })
            .finally(() => setTemplateSaving(false));
        }}
      >
        <label className="office-modification-annotation-editor">
          <span>{interfaceCopy('名称')}</span>
          <Input
            aria-label={interfaceCopy('名称')}
            value={templateDraft ?? ''}
            maxLength={200}
            onChange={(event) => setTemplateDraft(event.target.value)}
          />
        </label>
      </Modal>
      <Modal
        open={Boolean(annotationEditor)}
        title={annotationEditor?.id ? interfaceCopy('编辑修改批注') : interfaceCopy('添加修改批注')}
        okText={interfaceCopy('保存批注')}
        cancelText={interfaceCopy('取消')}
        rootClassName="office-float-modal"
        destroyOnHidden
        confirmLoading={annotationSaving}
        okButtonProps={{ disabled: !annotationEditor?.text.trim() || annotationSaving }}
        onCancel={() => {
          if (!annotationSaving) setAnnotationEditor(undefined);
        }}
        onOk={async () => {
          if (!annotationEditor?.text.trim() || annotationSaving) return;
          const draft = annotationEditor;
          setAnnotationSaving(true);
          try {
            const saved = await (draft.id
              ? onUpdateModificationAnnotation?.(draft.id, draft.text)
              : onAddModificationAnnotation?.(draft.selection, draft.text));
            if (!saved) throw new Error('annotation_save_failed');
            setAnnotationEditor((current) => (current === draft ? undefined : current));
          } catch {
            void message.error(interfaceCopy('批注未保存，内容已保留，请重试。'));
          } finally {
            setAnnotationSaving(false);
          }
        }}
      >
        <label className="office-modification-annotation-editor">
          <span>{interfaceCopy('修改批注内容')}</span>
          <Input.TextArea
            aria-label={interfaceCopy('修改批注内容')}
            autoFocus
            maxLength={1000}
            rows={4}
            placeholder={interfaceCopy('例如：标题更简洁，保留现有配色…')}
            value={annotationEditor?.text ?? ''}
            onChange={(event) =>
              setAnnotationEditor((current) =>
                current ? { ...current, text: event.target.value } : current
              )
            }
          />
        </label>
      </Modal>
    </section>
  );
}
