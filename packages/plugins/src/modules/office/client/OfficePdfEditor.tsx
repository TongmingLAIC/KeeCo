import './OfficeReferenceSettings.css';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { MultilineInput, TextInput } from '@keeco/components/basic/TextFields';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { Button as TextButton, ContentState, Popover } from '@keeco/components/basic';
import {
  ChevronDown,
  ChevronUp,
  MessageSquarePlus,
  Quote,
  RotateCcw,
  RotateCw,
  Search,
  Undo2,
  Redo2,
  ScanSearch,
  X,
  Trash2,
  Printer,
  FilePlus2
} from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { loadPdf, usePdfPage } from '@keeco/components/advanced/resourceDocument/pdf/pdfRendering';
import {
  readPdfTextRange,
  restorePdfTextRange,
  type PdfTextRange
} from '@keeco/components/advanced/resourceDocument/pdf/pdfTextSelection';
import { pdfFindMatches } from '@keeco/components/advanced/resourceDocument/pdf/pdfFind';
import { OfficePdfPrintPreview } from './OfficePdfPrintPreview';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { type OfficeSelection, type PdfRegion } from '@keeco/shared/api/types/office';
import { OfficeAnnotationChrome, type OfficeCollaborationProps } from './OfficeAnnotationChrome';
import type { OfficeSession } from './useOfficeSession';
import { useEditorDraft } from '@keeco/shared/pluginUI/editorDraftStorage';
import { OfficeViewActive } from './officeViewState';
import { OfficePdfReadingBar } from './OfficePdfReadingBar';

type Props = {
  session: OfficeSession;
  onSelection: (selection: Partial<OfficeSelection>) => void;
} & OfficeCollaborationProps;
type NoteDraft = {
  xPt: number;
  yPt: number;
  text: string;
  clientRef: string;
  page: number;
  annotationId?: string;
};
type RegionDrag = { pointerId: number; startX: number; startY: number; endX: number; endY: number };

const clamp = (value: number, limit: number) => Math.max(0, Math.min(value, limit));
const roundPoint = (value: number) => Math.round(value * 100) / 100;

export default function OfficePdfEditor({
  session,
  onSelection,
  annotations: collaborationAnnotations,
  submittedAnnotationIds,
  proposalReviewScopes,
  proposalKeys = [],
  selectionForTarget,
  onAddAnnotation,
  onUpdateAnnotation,
  onRebindAnnotation,
  onDeleteAnnotation,
  onReferenceSelection,
  focusRequest
}: Props) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const active = useContext(OfficeViewActive);
  const document = session.document;
  const { store: readingStore } = useEditorDraft<{ page: number; zoom?: number }>();
  const readingKey = `pdf-view:${document?.documentId ?? ''}`;
  const readPage = () => {
    try {
      const saved = document && readingStore.read(readingKey)?.page;
      return typeof saved === 'number' && Number.isSafeInteger(saved) && saved > 0 ? saved : 1;
    } catch {
      return 1;
    }
  };
  const readZoom = () => {
    try {
      const saved = document && readingStore.read(readingKey)?.zoom;
      return typeof saved === 'number' && Number.isFinite(saved) && saved > 0 ? saved : 1;
    } catch {
      return 1;
    }
  };
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPageValue] = useState(readPage);
  const [zoom, setZoomValue] = useState(readZoom);
  useEffect(() => {
    setPageValue(readPage());
    setZoomValue(readZoom());
  }, [readingKey, readingStore]);
  const setPage = (next: number) => {
    setPageValue(next);
    if (document) readingStore.write(readingKey, { page: next, zoom });
  };
  // Zoom is a view preference like the current page: it persists per document
  // and never touches the PDF bytes.
  const setZoom = (next: number) => {
    setZoomValue(next);
    if (document) readingStore.write(readingKey, { page, zoom: next });
  };
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [placing, setPlacing] = useState(false);
  const [selectingRegion, setSelectingRegion] = useState(false);
  const [selectedRegion, setSelectedRegion] = useState<PdfRegion>();
  const [selectedText, setSelectedText] = useState<PdfTextRange>();
  const [textRect, setTextRect] = useState<{ left: number; top: number }>();
  const [printing, setPrinting] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState('');
  const [findIndex, setFindIndex] = useState(0);
  const [findPageTexts, setFindPageTexts] = useState<Map<number, string>>(new Map());
  const [findLoading, setFindLoading] = useState(false);
  const [findError, setFindError] = useState(false);
  const [findRetry, setFindRetry] = useState(0);
  const selectionPanelOpen = useRef(false);
  const [regionDrag, setRegionDrag] = useState<RegionDrag>();
  const [note, setNote] = useState<NoteDraft>();
  const [selectedNote, setSelectedNote] = useState<string>();
  const inspect = document?.result?.inspect;
  const readOnlyReason =
    inspect?.readOnlyCode === 'encrypted'
      ? '加密 PDF 仅预览，编辑前请提供有权修改的未加密副本。'
      : inspect?.readOnlyCode === 'signed'
        ? '已签名 PDF 仅预览，避免编辑破坏签名。'
        : inspect?.readOnlyCode === 'unsupported'
          ? '此 PDF 当前仅支持阅读，无法安全写入批注。'
          : inspect?.readOnlyReason;
  const count = inspect?.pageCount ?? 1;
  const currentPage = Math.min(page, count);
  const { viewport, rendering, renderError, textError, frame, canvas, textLayer, textIndex } =
    usePdfPage(pdf, currentPage, zoom);
  const pageData = inspect?.pages?.find((item) => item.page === currentPage);
  const locked = Boolean(
    session.busy ||
    session.conflict ||
    session.uncertain ||
    session.awaitingRefresh ||
    inspect?.editable === false
  );
  const referenceBlocked = Boolean(
    session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  const commands = Object.values(session.staged).flat();
  const annotations = (pageData?.annotations ?? [])
    .filter(
      (item) =>
        !commands.some(
          (command) =>
            command.type === 'removePdfNote' && command.annotationId === item.annotationId
        )
    )
    .map((item) => {
      const update = commands.find(
        (command) =>
          command.type === 'setPdfNote' &&
          command.page === currentPage &&
          command.annotationId === item.annotationId
      );
      return update ? { ...item, text: String(update.text) } : item;
    });
  const pendingNotes = commands.filter(
    (command) => command.type === 'addPdfNote' && command.page === currentPage
  );
  const selected = annotations.find(
    (item) => (item.annotationId || String(item.objectNumber)) === selectedNote
  );
  const referenceTarget = selectionForTarget?.({
    page: currentPage,
    ...(selectedText
      ? selectedText
      : selectedRegion
        ? { region: selectedRegion }
        : selected?.annotationId
          ? { annotationId: selected.annotationId }
          : {}),
    label: selectedText
      ? interfaceCopy('PDF · 第 {{v0}} 页文字 · {{v1}}', {
          v0: currentPage,
          v1: [...(textIndex?.text ?? '')]
            .slice(
              selectedText.startCharacter,
              Math.min(selectedText.endCharacter, selectedText.startCharacter + 32)
            )
            .join('')
        })
      : selectedRegion
        ? interfaceCopy('PDF · 第 {{v0}} 页区域', { v0: currentPage })
        : selected?.annotationId
          ? interfaceCopy('第 {{v0}} 页原件批注 · {{v1}}', {
              v0: currentPage,
              v1: selected.text.slice(0, 32)
            })
          : interfaceCopy('PDF · 第 {{v0}} 页', { v0: currentPage })
  });
  const clearRegion = () => {
    const selection = window.getSelection();
    if (selection?.anchorNode && textLayer.current?.contains(selection.anchorNode))
      selection.removeAllRanges();
    setSelectingRegion(false);
    setRegionDrag(undefined);
    setSelectedRegion(undefined);
    setSelectedText(undefined);
    onSelection({
      page: currentPage,
      label: interfaceCopy('PDF · 第 {{v0}} 页', { v0: currentPage })
    });
  };
  const collaboration = {
    annotations: collaborationAnnotations,
    submittedAnnotationIds,
    proposalReviewScopes,
    locked: referenceBlocked || session.dirty,
    blockedReason: session.dirty ? '请先保存文档，再保存或引用批注。草稿会保留。' : undefined,
    onAdd: onAddAnnotation,
    onUpdate: onUpdateAnnotation,
    onRebind: onRebindAnnotation,
    onDelete: onDeleteAnnotation,
    onReference: onReferenceSelection
  };
  useEffect(() => {
    if (!active) {
      setSelectingRegion(false);
      setRegionDrag(undefined);
      setPlacing(false);
    }
  }, [active]);
  const noteCommands = (draft: NoteDraft) => {
    if (
      draft.annotationId &&
      inspect?.pages
        ?.find((page) => page.page === draft.page)
        ?.annotations.find((note) => note.annotationId === draft.annotationId)?.text === draft.text
    )
      return [];
    return draft.annotationId
      ? [
          {
            type: 'setPdfNote',
            page: draft.page,
            annotationId: draft.annotationId,
            text: draft.text
          }
        ]
      : [
          {
            type: 'addPdfNote',
            page: draft.page,
            xPt: draft.xPt,
            yPt: draft.yPt,
            text: draft.text,
            clientRef: draft.clientRef
          }
        ];
  };

  useEffect(() => {
    if (!document) return;
    const controller = new AbortController();
    const { signal } = controller;
    let destroy: (() => Promise<void>) | undefined;
    setPdf(undefined);
    setError('');
    void (async () => {
      const rendered = await invokeOffice(
        'render',
        { documentId: document.documentId, targetVersion: document.version },
        undefined,
        signal
      );
      if (signal.aborted) return;
      if (
        rendered.documentId !== document.documentId ||
        rendered.version !== document.version ||
        rendered.digest !== document.digest
      )
        throw new Error('文档已有新版本，请刷新后继续。');
      if (!rendered.result?.pdfBytes && !rendered.result?.pdfBase64)
        throw new Error('服务尚未返回原始 PDF 预览，请更新服务后重试。');
      const bytes =
        rendered.result.pdfBytes ??
        Uint8Array.from(atob(rendered.result.pdfBase64!), (character) => character.charCodeAt(0));
      const loading = await loadPdf(bytes);
      if (signal.aborted) {
        await loading.destroy();
        return;
      }
      destroy = () => loading.destroy();
      const loaded = await loading.promise;
      if (loaded.numPages !== document.result?.inspect?.pageCount) {
        await loading.destroy();
        throw new Error('PDF 页数与当前文档版本不一致，请刷新后重试。');
      }
      if (!signal.aborted) setPdf(loaded);
    })().catch((reason) => {
      if (!signal.aborted) {
        setError(reason instanceof Error ? reason.message : 'PDF 无法载入。');
      }
    });
    return () => {
      controller.abort();
      void destroy?.().catch(() => {});
    };
  }, [document?.documentId, document?.version, document?.digest, retry]);

  useEffect(() => {
    setSelectedNote(undefined);
    setNote(undefined);
    setPlacing(false);
    setSelectingRegion(false);
    setSelectedRegion(undefined);
    setSelectedText(undefined);
    setRegionDrag(undefined);
    onSelection({
      page: currentPage,
      label: interfaceCopy('PDF · 第 {{v0}} 页', { v0: currentPage })
    });
  }, [currentPage]);
  useEffect(() => {
    setPlacing(false);
    setRegionDrag(undefined);
    setSelectedRegion(undefined);
    setSelectedText(undefined);
    setSelectedNote(undefined);
    if (note && !note.annotationId) {
      const created = inspect?.createdPdfNotes?.find((item) => item.clientRef === note.clientRef);
      if (created) setNote({ ...note, annotationId: created.annotationId });
    }
  }, [document?.version]);
  const appliedFocus = useRef<string | undefined>(undefined);
  const focusedRequest = useRef<string | undefined>(undefined);
  useEffect(() => {
    const target = focusRequest?.selection;
    if (!target) {
      if (appliedFocus.current) {
        setSelectedRegion(undefined);
        setSelectedText(undefined);
        setSelectedNote(undefined);
        appliedFocus.current = undefined;
      }
      return;
    }
    if (appliedFocus.current === focusRequest?.id || !target.page || target.page > count) return;
    if (target.page !== currentPage) {
      setPage(target.page);
      return;
    }
    if (
      target.endCharacter &&
      (!textIndex ||
        !restorePdfTextRange(textIndex, {
          startCharacter: target.startCharacter ?? 0,
          endCharacter: target.endCharacter
        }))
    )
      return;
    const note = target.annotationId
      ? annotations.find((item) => item.annotationId === target.annotationId)
      : undefined;
    if (target.annotationId && !note) return;
    setSelectedNote(note?.annotationId);
    setNote(undefined);
    setPlacing(false);
    setSelectingRegion(false);
    setRegionDrag(undefined);
    setSelectedRegion(target.region);
    setSelectedText(
      target.endCharacter
        ? { startCharacter: target.startCharacter ?? 0, endCharacter: target.endCharacter }
        : undefined
    );
    onSelection({
      page: currentPage,
      ...(target.endCharacter
        ? { startCharacter: target.startCharacter ?? 0, endCharacter: target.endCharacter }
        : note
          ? { annotationId: note.annotationId }
          : target.region
            ? { region: target.region }
            : {}),
      label: target.label
    });
    appliedFocus.current = focusRequest?.id;
  }, [focusRequest?.id, currentPage, textIndex]);
  useEffect(() => {
    const target = focusRequest?.selection;
    if (
      !target ||
      target.page !== currentPage ||
      !viewport ||
      rendering ||
      focusedRequest.current === focusRequest?.id
    )
      return;
    const textRange =
      target.endCharacter && textIndex
        ? restorePdfTextRange(textIndex, {
            startCharacter: target.startCharacter ?? 0,
            endCharacter: target.endCharacter
          })
        : undefined;
    if (target.endCharacter && !textRange) return;
    const node = textRange
      ? textRange.startContainer.parentElement
      : target.annotationId
        ? [...(frame.current?.querySelectorAll<HTMLElement>('[data-pdf-annotation]') ?? [])].find(
            (node) => node.dataset.pdfAnnotation === target.annotationId
          )
        : target.region
          ? frame.current?.querySelector<HTMLElement>('.office-pdf-selected-region')
          : frame.current;
    if (!node) return;
    node.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    if (!focusRequest?.preview)
      (target.annotationId ? node : frame.current)?.focus({ preventScroll: true });
    if (textRange && !focusRequest?.preview) {
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(textRange);
    }
    focusedRequest.current = focusRequest?.id;
  }, [focusRequest?.id, currentPage, viewport, rendering, selectedNote, selectedRegion, textIndex]);

  const onSelectionRef = useRef(onSelection);
  useEffect(() => {
    const target = focusRequest?.selection;
    if (!focusRequest?.preview || !target || target.page !== currentPage || rendering) return;
    const id = focusRequest.id;
    let nodes: HTMLElement[] = [];
    if (target.endCharacter && textIndex) {
      const range = restorePdfTextRange(textIndex, {
        startCharacter: target.startCharacter ?? 0,
        endCharacter: target.endCharacter
      });
      if (range)
        nodes = [
          ...(frame.current?.querySelectorAll<HTMLElement>('.office-pdf-text-layer span') ?? [])
        ].filter((node) => range.intersectsNode(node));
    } else if (target.annotationId) {
      nodes = [
        ...(frame.current?.querySelectorAll<HTMLElement>('[data-pdf-annotation]') ?? [])
      ].filter((node) => node.dataset.pdfAnnotation === target.annotationId);
    } else if (target.region) {
      const region = frame.current?.querySelector<HTMLElement>('.office-pdf-selected-region');
      if (region) nodes = [region];
    }
    nodes.forEach((node) => {
      node.dataset.officeReferenceTarget = id;
    });
    return () =>
      nodes.forEach((node) => {
        if (node.dataset.officeReferenceTarget === id) delete node.dataset.officeReferenceTarget;
      });
  }, [focusRequest, currentPage, rendering, textIndex, selectedRegion, selectedNote]);
  onSelectionRef.current = onSelection;
  useEffect(() => {
    if (!active || !textIndex || selectingRegion || placing) return;
    let dragging = false;
    const read = () => {
      if (dragging || selectionPanelOpen.current) return;
      const selection = window.getSelection();
      if (!selection?.rangeCount) return;
      const target = readPdfTextRange(textIndex, selection.getRangeAt(0));
      if (!target) {
        const focused = textIndex.root.ownerDocument.activeElement;
        if (
          selection.isCollapsed &&
          selection.anchorNode &&
          textIndex.root.contains(selection.anchorNode) &&
          (focused === frame.current || (focused && textIndex.root.contains(focused)))
        ) {
          setSelectedText(undefined);
          onSelectionRef.current({
            page: currentPage,
            label: interfaceCopy('PDF · 第 {{v0}} 页', { v0: currentPage })
          });
        }
        return;
      }
      setSelectedText(target);
      setSelectedRegion(undefined);
      setSelectedNote(undefined);
      onSelectionRef.current({
        ...target,
        page: currentPage,
        label: interfaceCopy('PDF · 第 {{v0}} 页文字 · {{v1}}', {
          v0: currentPage,
          v1: [...textIndex.text]
            .slice(target.startCharacter, Math.min(target.endCharacter, target.startCharacter + 32))
            .join('')
        })
      });
    };
    const down = () => {
      dragging = true;
      setSelectedText(undefined);
      setSelectedRegion(undefined);
      onSelectionRef.current({
        page: currentPage,
        label: interfaceCopy('PDF · 第 {{v0}} 页', { v0: currentPage })
      });
    };
    const up = () => {
      dragging = false;
      read();
    };
    const owner = textIndex.root.ownerDocument;
    textIndex.root.addEventListener('pointerdown', down);
    owner.addEventListener('pointerup', up);
    owner.addEventListener('selectionchange', read);
    textIndex.root.addEventListener('keyup', read);
    return () => {
      textIndex.root.removeEventListener('pointerdown', down);
      owner.removeEventListener('pointerup', up);
      owner.removeEventListener('selectionchange', read);
      textIndex.root.removeEventListener('keyup', read);
    };
  }, [active, textIndex, currentPage, selectingRegion, placing]);
  useEffect(() => {
    if (!active || !selectedText || !textIndex) return;
    const range = restorePdfTextRange(textIndex, selectedText);
    if (!range) return;
    const bounds = range.getBoundingClientRect?.();
    const pageBounds = textIndex.root.getBoundingClientRect();
    if (bounds)
      setTextRect({ left: bounds.left - pageBounds.left, top: bounds.top - pageBounds.top });
    if (typeof Highlight === 'undefined' || typeof CSS === 'undefined' || !CSS.highlights) return;
    const highlight = new Highlight(range);
    CSS.highlights.set('office-pdf-text-selection', highlight);
    return () => {
      if (CSS.highlights.get('office-pdf-text-selection') === highlight)
        CSS.highlights.delete('office-pdf-text-selection');
    };
  }, [active, textIndex, selectedText]);

  const findTerm = findText.trim();
  useEffect(() => {
    setFindPageTexts(new Map());
    setFindError(false);
    if (!findOpen || !pdf) {
      setFindLoading(false);
      return;
    }
    let current = true;
    setFindLoading(true);
    void (async () => {
      const texts = new Map<number, string>();
      for (let page = 1; page <= pdf.numPages; page++) {
        const source = await pdf.getPage(page);
        if (!current) return;
        const content = await source.getTextContent();
        if (!current) return;
        texts.set(
          page,
          content.items.flatMap((item) => ('str' in item && item.str ? [item.str] : [])).join(' ')
        );
      }
      if (current) {
        setFindPageTexts(texts);
        setFindLoading(false);
      }
    })().catch(() => {
      if (current) {
        setFindError(true);
        setFindLoading(false);
      }
    });
    return () => {
      current = false;
    };
  }, [pdf, findOpen, findRetry]);
  const inspectPageText = findPageTexts;
  const currentText = textIndex?.text ?? inspectPageText.get(currentPage) ?? '';
  const pageMatches = useMemo(
    () => (findTerm ? pdfFindMatches(currentText, findTerm) : []),
    [currentText, findTerm]
  );
  const documentId = document?.documentId;
  useEffect(() => {
    setFindIndex(0);
  }, [findTerm, documentId]);
  useEffect(() => {
    if (pageMatches.length && findIndex >= pageMatches.length) setFindIndex(0);
  }, [findIndex, pageMatches.length]);
  const currentMatch = pageMatches[findIndex];
  // Highlight every hit on the page, and the focused hit distinctly. The
  // highlight registry is cleared on unmount or when the query/page changes.
  useEffect(() => {
    if (
      typeof Highlight === 'undefined' ||
      typeof CSS === 'undefined' ||
      !CSS.highlights ||
      !findOpen ||
      !textIndex ||
      !pageMatches.length
    )
      return;
    const ranges = pageMatches.flatMap((match) => {
      const range = restorePdfTextRange(textIndex, match);
      return range ? [range] : [];
    });
    const all = new Highlight(...ranges);
    CSS.highlights.set('office-pdf-find', all);
    const focused = currentMatch ? restorePdfTextRange(textIndex, currentMatch) : undefined;
    const active = focused ? new Highlight(focused) : undefined;
    if (active) CSS.highlights.set('office-pdf-find-current', active);
    return () => {
      if (CSS.highlights.get('office-pdf-find') === all) CSS.highlights.delete('office-pdf-find');
      if (active && CSS.highlights.get('office-pdf-find-current') === active)
        CSS.highlights.delete('office-pdf-find-current');
    };
  }, [findOpen, textIndex, pageMatches, currentMatch]);
  // Bring the focused hit into view as the user steps through results.
  useEffect(() => {
    if (!findOpen || !textIndex || !currentMatch) return;
    const range = restorePdfTextRange(textIndex, currentMatch);
    const host = range?.startContainer.parentElement;
    host?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  }, [findOpen, textIndex, currentMatch]);
  const findTotal = useMemo(() => {
    if (!findTerm) return 0;
    let total = 0;
    for (let page = 1; page <= count; page += 1) {
      const text = page === currentPage ? currentText : (inspectPageText.get(page) ?? '');
      total += pdfFindMatches(text, findTerm).length;
    }
    return total;
  }, [findTerm, count, currentPage, currentText, inspectPageText]);
  const findBefore = useMemo(() => {
    if (!findTerm) return 0;
    let before = 0;
    for (let page = 1; page < currentPage; page += 1)
      before += pdfFindMatches(inspectPageText.get(page) ?? '', findTerm).length;
    return before + findIndex;
  }, [findTerm, currentPage, findIndex, inspectPageText]);
  const findLabel = findLoading
    ? interfaceCopy('正在查找…')
    : findError || !findTerm
      ? ''
      : !findTotal
        ? interfaceCopy('无匹配')
        : currentMatch
          ? interfaceCopy('第 {{v0}}/{{v1}} 处', { v0: findBefore + 1, v1: findTotal })
          : interfaceCopy('{{v0}} 个匹配{{v1}}', { v0: findTotal, v1: '' });
  const stepFind = (direction: 1 | -1) => {
    if (!findTerm || findLoading || findError) return;
    const next = findIndex + direction;
    if (next >= 0 && next < pageMatches.length) {
      setFindIndex(next);
      return;
    }
    // Move to the nearest page that holds a match, wrapping the document.
    for (let offset = 1; offset <= count; offset += 1) {
      const page = ((currentPage - 1 + direction * offset + count * 2) % count) + 1;
      const matches = pdfFindMatches(
        page === currentPage ? currentText : (inspectPageText.get(page) ?? ''),
        findTerm
      );
      if (!matches.length) continue;
      setFindIndex(direction > 0 ? 0 : matches.length - 1);
      if (page !== currentPage) setPage(page);
      return;
    }
  };
  const hasLocalSelection = Boolean(selectedRegion || selectedText);

  const localPoint = (element: HTMLElement, clientX: number, clientY: number) => {
    if (!viewport) return [0, 0] as const;
    const rect = element.getBoundingClientRect();
    const width = rect.width || viewport.width;
    const height = rect.height || viewport.height;
    return [
      clamp(((clientX - rect.left) / width) * viewport.width, viewport.width),
      clamp(((clientY - rect.top) / height) * viewport.height, viewport.height)
    ] as const;
  };
  const regionRect = regionDrag
    ? {
        left: Math.min(regionDrag.startX, regionDrag.endX),
        top: Math.min(regionDrag.startY, regionDrag.endY),
        width: Math.abs(regionDrag.endX - regionDrag.startX),
        height: Math.abs(regionDrag.endY - regionDrag.startY)
      }
    : selectedRegion && viewport
      ? {
          left: selectedRegion.xMinPt * viewport.scale,
          top: selectedRegion.yMinPt * viewport.scale,
          width: (selectedRegion.xMaxPt - selectedRegion.xMinPt) * viewport.scale,
          height: (selectedRegion.yMaxPt - selectedRegion.yMinPt) * viewport.scale
        }
      : undefined;

  const markerStyle = (rect: number[]) => {
    if (!viewport) return undefined;
    const [x1, y1] = viewport.convertToViewportPoint(rect[0], rect[1]);
    const [x2, y2] = viewport.convertToViewportPoint(rect[2], rect[3]);
    return { left: `${Math.min(x1, x2)}px`, top: `${Math.min(y1, y2)}px` };
  };
  return (
    <div
      className="office-pdf-editor office-content-surface"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || !active) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault();
          setFindOpen(true);
          return;
        }
        // Page keys navigate pages, but never while typing in the note field or
        // another editable control, which own those keys.
        const editing = (event.target as HTMLElement).closest('input, textarea, [contenteditable]');
        if (!editing && !event.altKey && !event.ctrlKey && !event.metaKey) {
          const last = count;
          if (event.key === 'PageDown' && currentPage < last) {
            event.preventDefault();
            setPage(currentPage + 1);
            return;
          }
          if (event.key === 'PageUp' && currentPage > 1) {
            event.preventDefault();
            setPage(currentPage - 1);
            return;
          }
          if (event.key === 'Home' && currentPage !== 1) {
            event.preventDefault();
            setPage(1);
            return;
          }
          if (event.key === 'End' && currentPage !== last) {
            event.preventDefault();
            setPage(last);
            return;
          }
        }
        if (event.key !== 'Escape') return;
        if (!selectedText && !selectedRegion && !regionDrag && !selectingRegion && !placing) return;
        event.preventDefault();
        event.stopPropagation();
        clearRegion();
        setPlacing(false);
        frame.current?.focus({ preventScroll: true });
      }}
    >
      <div
        className="office-edit-toolbar office-context-actions office-hover-actions"
        aria-label={
          inspect?.editable === false
            ? interfaceCopy('PDF 阅读工具')
            : interfaceCopy('PDF 批注工具')
        }
        role="toolbar"
      >
        {inspect?.editable ? (
          <>
            <TextButton
              type="text"
              aria-label={interfaceCopy('撤销')}
              size="small"
              title={interfaceCopy('撤销 · Ctrl/⌘ Z')}
              disabled={locked || !session.canUndo}
              onClick={() => void session.undo()}
            >
              <Undo2 size={14} />
            </TextButton>
            <TextButton
              type="text"
              aria-label={interfaceCopy('重做')}
              size="small"
              title={interfaceCopy('重做 · Ctrl/⌘ Shift Z')}
              disabled={locked || !session.canRedo}
              onClick={() => void session.redo()}
            >
              <Redo2 size={14} />
            </TextButton>
          </>
        ) : null}
        <Popover
          trigger="click"
          placement="bottomLeft"
          destroyOnHidden
          open={findOpen}
          onOpenChange={(open) => {
            setFindOpen(open);
            if (!open) setFindText('');
          }}
          content={
            <form
              className="office-pdf-find"
              role="search"
              aria-label={interfaceCopy('在 PDF 中查找')}
              onSubmit={(event) => {
                event.preventDefault();
                stepFind(1);
              }}
            >
              <TextInput
                autoFocus
                aria-label={interfaceCopy('查找内容')}
                placeholder={interfaceCopy('查找文字')}
                value={findText}
                onChange={(event) => setFindText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    stepFind(event.shiftKey ? -1 : 1);
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    setFindOpen(false);
                    setFindText('');
                  }
                }}
              />
              <span role="status" className="office-pdf-find-count">
                {findLabel}
              </span>
              {findError ? (
                <StatusNotice tone="error" role="alert">
                  {interfaceCopy('PDF 文字读取失败。')}
                  <TextButton type="text" onClick={() => setFindRetry((value) => value + 1)}>
                    {interfaceCopy('重试')}
                  </TextButton>
                </StatusNotice>
              ) : null}
              <TextButton
                type="text"
                size="small"
                htmlType="button"
                aria-label={interfaceCopy('上一处')}
                title={interfaceCopy('上一处')}
                disabled={!findTotal || findLoading || findError}
                onClick={() => stepFind(-1)}
              >
                <ChevronUp size={14} />
              </TextButton>
              <TextButton
                type="text"
                size="small"
                htmlType="button"
                aria-label={interfaceCopy('下一处')}
                title={interfaceCopy('下一处')}
                disabled={!findTotal || findLoading || findError}
                onClick={() => stepFind(1)}
              >
                <ChevronDown size={14} />
              </TextButton>
            </form>
          }
        >
          <TextButton
            type="text"
            size="small"
            aria-label={interfaceCopy('查找')}
            aria-pressed={findOpen}
            title={interfaceCopy('在 PDF 中查找 · Ctrl/⌘ F')}
          >
            <Search size={14} />
          </TextButton>
        </Popover>
        {onReferenceSelection && !hasLocalSelection ? (
          <TextButton
            className="office-reference-page-action"
            hoverStyle="outlined"
            autoInsertSpace={false}
            htmlType="button"
            disabled={
              referenceBlocked || session.dirty || !referenceTarget || !onReferenceSelection
            }
            aria-label={
              selected?.annotationId ? interfaceCopy('引用此批注') : interfaceCopy('引用本页')
            }
            title={
              session.dirty
                ? interfaceCopy('先保存或撤销当前修改再引用')
                : selected?.annotationId
                  ? interfaceCopy('引用此批注到对话')
                  : interfaceCopy('引用本页到对话')
            }
            onClick={() => {
              if (referenceTarget) onReferenceSelection?.(referenceTarget);
            }}
            type="text"
          >
            <Quote size={14} />
            <span className="office-pdf-command-label">
              {selected?.annotationId ? interfaceCopy('引用此批注') : interfaceCopy('引用本页')}
            </span>
          </TextButton>
        ) : null}
        {onReferenceSelection ? (
          <TextButton
            autoInsertSpace={false}
            htmlType="button"
            disabled={referenceBlocked || !viewport || rendering}
            aria-pressed={selectingRegion}
            aria-label={interfaceCopy('框选引用区域')}
            size="small"
            title={
              selectingRegion ? interfaceCopy('取消框选 · Esc') : interfaceCopy('框选引用区域')
            }
            onClick={() => {
              clearRegion();
              setSelectingRegion(!selectingRegion);
              setPlacing(false);
              setSelectedNote(undefined);
            }}
            type="text"
          >
            <ScanSearch size={14} />
            <span className="office-pdf-command-label">{interfaceCopy('框选引用')}</span>
          </TextButton>
        ) : null}
        {inspect?.editable !== false && inspect?.annotationEditable !== false ? (
          <TextButton
            autoInsertSpace={false}
            htmlType="button"
            disabled={locked || !viewport || rendering}
            aria-pressed={placing}
            aria-label={interfaceCopy('添加原件批注')}
            size="small"
            title={
              placing
                ? interfaceCopy('点击 PDF 页面添加原件批注 · Esc 取消')
                : interfaceCopy('添加原件批注 · 随 PDF 保存')
            }
            onClick={() => {
              clearRegion();
              setPlacing(!placing);
              setSelectedNote(undefined);
            }}
            type="text"
          >
            <MessageSquarePlus size={14} />
            <span className="office-pdf-command-label">{interfaceCopy('原件批注')}</span>
          </TextButton>
        ) : null}
        {inspect?.editable !== false && inspect?.pageRotationEditable ? (
          <span className="office-pdf-rotate-group" role="group" aria-label={interfaceCopy('旋转')}>
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              disabled={locked || session.dirty}
              aria-label={interfaceCopy('逆时针旋转页面')}
              size="small"
              title={interfaceCopy('逆时针旋转页面 90°')}
              onClick={() =>
                void session.run('transact', {
                  commands: [{ type: 'rotatePdfPage', page: currentPage, degrees: -90 }]
                })
              }
              type="text"
            >
              <RotateCcw size={14} />
            </TextButton>
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              disabled={locked || session.dirty}
              aria-label={interfaceCopy('旋转页面')}
              size="small"
              title={interfaceCopy('顺时针旋转页面 90°')}
              onClick={() =>
                void session.run('transact', {
                  commands: [{ type: 'rotatePdfPage', page: currentPage, degrees: 90 }]
                })
              }
              type="text"
            >
              <RotateCw size={14} />
              <span className="office-pdf-command-label">{interfaceCopy('旋转')}</span>
            </TextButton>
          </span>
        ) : null}
        {inspect?.editable !== false && inspect?.pageStructureEditable ? (
          <TextButton
            autoInsertSpace={false}
            htmlType="button"
            aria-label={interfaceCopy('插入页面')}
            title={interfaceCopy('在当前页后插入空白页')}
            disabled={locked || session.dirty}
            onClick={() =>
              void session.run('transact', {
                commands: [{ type: 'insertPdfPage', page: currentPage }]
              })
            }
            type="text"
          >
            <FilePlus2 size={14} />
            <span className="office-pdf-command-label">{interfaceCopy('插入页面')}</span>
          </TextButton>
        ) : null}
        {inspect?.editable !== false && count > 1 && inspect?.pageStructureEditable ? (
          <ConfirmActionButton
            htmlType="button"
            aria-label={interfaceCopy('删除页面')}
            title={interfaceCopy('删除当前 PDF 页面')}
            disabled={locked || session.dirty || count <= 1}
            onConfirm={async () => {
              const completed = await session.run('transact', {
                commands: [{ type: 'deletePdfPage', page: currentPage }]
              });
              if (!completed) throw new Error('页面删除未完成');
            }}
            type="text"
          >
            <Trash2 size={14} />
            <span className="office-pdf-command-label">{interfaceCopy('删除页面')}</span>
          </ConfirmActionButton>
        ) : null}
        <TextButton
          autoInsertSpace={false}
          htmlType="button"
          aria-label={interfaceCopy('打印')}
          size="small"
          title={interfaceCopy('打印预览')}
          aria-haspopup="dialog"
          disabled={!pdf}
          onClick={() => setPrinting(true)}
          type="text"
        >
          <Printer size={14} />
          <span className="office-pdf-command-label">{interfaceCopy('打印')}</span>
        </TextButton>
      </div>
      {placing || selectingRegion ? (
        <StatusNotice as="p" tone="info" className="office-editor-note" role="status">
          {placing
            ? interfaceCopy('点击页面定位原件批注 · Esc 取消')
            : interfaceCopy('在页面上拖拽框选来源区域 · Esc 取消')}
        </StatusNotice>
      ) : null}
      {readOnlyReason ? <p className="office-editor-note">{readOnlyReason}</p> : null}
      {error || renderError ? (
        <StatusNotice as="div" tone="error" role="alert" className="office-pdf-error">
          {error || renderError}
          <TextButton
            autoInsertSpace={false}
            htmlType="button"
            onClick={() => setRetry((value) => value + 1)}
            type="text"
          >
            {interfaceCopy('重试 PDF 预览')}
          </TextButton>
        </StatusNotice>
      ) : null}
      {textError ? (
        <StatusNotice as="p" tone="error" role="status" className="office-editor-note">
          {textError}
        </StatusNotice>
      ) : null}
      <div
        className="office-pdf-page-frame"
        data-office-page={!rendering && viewport ? currentPage : undefined}
        ref={frame}
        tabIndex={-1}
        aria-label={interfaceCopy('PDF 第 {{v0}} 页阅读区', { v0: currentPage })}
      >
        {!viewport && !error && !renderError ? (
          <ContentState
            layout="fill"
            busy
            loadingSize={40}
            title={interfaceCopy('正在载入 PDF 页面…')}
          />
        ) : null}
        <div
          className={`office-pdf-page${placing ? ' is-placing' : ''}${
            selectingRegion ? ' is-selecting-region' : ''
          }${proposalKeys.includes(`pdf-page:${currentPage}`) ? ' has-ai-proposal' : ''}`}
          style={{
            width: viewport?.width || 1,
            height: viewport?.height || 1,
            visibility: viewport ? 'visible' : 'hidden'
          }}
          onClick={(event) => {
            if (!placing || !viewport || locked || rendering) return;
            const rect = event.currentTarget.getBoundingClientRect();
            const [xPt, yPt] = viewport.convertToPdfPoint(
              event.clientX - rect.left,
              event.clientY - rect.top
            );
            setNote({
              xPt,
              yPt,
              text: '',
              clientRef: createClientCorrelationToken(),
              page: currentPage
            });
            setPlacing(false);
          }}
          onPointerDown={(event) => {
            if (
              !selectingRegion ||
              !viewport ||
              rendering ||
              referenceBlocked ||
              (event.target as HTMLElement).closest('button')
            )
              return;
            event.preventDefault();
            event.currentTarget.setPointerCapture?.(event.pointerId);
            const [x, y] = localPoint(event.currentTarget, event.clientX, event.clientY);
            setRegionDrag({ pointerId: event.pointerId, startX: x, startY: y, endX: x, endY: y });
          }}
          onPointerMove={(event) => {
            if (!regionDrag || regionDrag.pointerId !== event.pointerId) return;
            const [x, y] = localPoint(event.currentTarget, event.clientX, event.clientY);
            setRegionDrag({ ...regionDrag, endX: x, endY: y });
          }}
          onPointerUp={(event) => {
            if (!regionDrag || regionDrag.pointerId !== event.pointerId || !viewport) return;
            event.currentTarget.releasePointerCapture?.(event.pointerId);
            const [x, y] = localPoint(event.currentTarget, event.clientX, event.clientY);
            const xMin = Math.min(regionDrag.startX, x);
            const yMin = Math.min(regionDrag.startY, y);
            const xMax = Math.max(regionDrag.startX, x);
            const yMax = Math.max(regionDrag.startY, y);
            setRegionDrag(undefined);
            if (xMax - xMin < 5 || yMax - yMin < 5) return;
            const region: PdfRegion = {
              coordinateSpace: 'displayedCropPageTopLeftPt',
              xMinPt: roundPoint(xMin / viewport.scale),
              yMinPt: roundPoint(yMin / viewport.scale),
              xMaxPt: roundPoint(xMax / viewport.scale),
              yMaxPt: roundPoint(yMax / viewport.scale)
            };
            if (region.xMaxPt <= region.xMinPt || region.yMaxPt <= region.yMinPt) return;
            setSelectedRegion(region);
            setSelectingRegion(false);
            onSelection({
              page: currentPage,
              region,
              label: interfaceCopy('PDF · 第 {{v0}} 页区域', { v0: currentPage })
            });
          }}
          onPointerCancel={() => setRegionDrag(undefined)}
          onLostPointerCapture={() => setRegionDrag(undefined)}
        >
          <canvas
            ref={canvas}
            role="img"
            aria-label={interfaceCopy('PDF 第 {{v0}} 页', { v0: currentPage })}
            aria-busy={rendering}
          />
          <div
            ref={textLayer}
            className="office-pdf-text-layer"
            role="region"
            aria-label={interfaceCopy('PDF 第 {{v0}} 页文字，可选择复制', { v0: currentPage })}
            aria-busy={rendering}
          />
          {regionRect ? (
            <div className="office-pdf-selected-region" style={regionRect} aria-hidden />
          ) : null}
          <div
            className="office-pdf-selection-actions"
            role="toolbar"
            aria-label={interfaceCopy('PDF 选区操作')}
            hidden={
              !active || !hasLocalSelection || rendering || (Boolean(selectedText) && !textIndex)
            }
            style={{
              left: Math.max(
                8,
                Math.min(
                  (selectedText ? textRect?.left : regionRect?.left) ?? 8,
                  (viewport?.width ?? 0) - 250
                )
              ),
              top: Math.max(8, ((selectedText ? textRect?.top : regionRect?.top) ?? 8) - 44)
            }}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <TextButton
              type="text"
              disabled={
                referenceBlocked || session.dirty || !referenceTarget || !onReferenceSelection
              }
              title={session.dirty ? interfaceCopy('先保存或撤销当前修改再引用') : undefined}
              onClick={() => {
                if (referenceTarget) onReferenceSelection?.(referenceTarget);
              }}
            >
              <Quote size={14} aria-hidden />
              {selectedText ? interfaceCopy('引用选中文字') : interfaceCopy('引用选中区域')}
            </TextButton>
            <OfficeAnnotationChrome
              {...collaboration}
              target={hasLocalSelection ? referenceTarget : undefined}
              active={active && hasLocalSelection}
              onPanelChange={(open) => {
                selectionPanelOpen.current = open;
              }}
              onReturnFocus={() => {
                frame.current?.focus({ preventScroll: true });
                const range =
                  selectedText && textIndex
                    ? restorePdfTextRange(textIndex, selectedText)
                    : undefined;
                if (range) {
                  const selection = window.getSelection();
                  selection?.removeAllRanges();
                  selection?.addRange(range);
                }
              }}
            />
            <TextButton
              type="text"
              aria-label={
                selectedText
                  ? interfaceCopy('取消 PDF 文字选择')
                  : interfaceCopy('取消 PDF 区域选择')
              }
              title={interfaceCopy('取消选择 · Esc')}
              onClick={() => {
                clearRegion();
                frame.current?.focus({ preventScroll: true });
              }}
            >
              <X size={14} aria-hidden />
            </TextButton>
          </div>
          {annotations
            .filter((item) => item.type === 'Text')
            .map((item, index) => (
              <TextButton
                autoInsertSpace={false}
                htmlType="button"
                className="office-pdf-note-marker"
                data-pdf-annotation={item.annotationId}
                key={item.annotationId || `${item.objectNumber}:${index}`}
                style={markerStyle(item.rect)}
                title={item.text}
                aria-label={interfaceCopy('批注：{{v0}}', { v0: item.text.slice(0, 40) })}
                aria-pressed={(item.annotationId || String(item.objectNumber)) === selectedNote}
                onClick={(event) => {
                  event.stopPropagation();
                  setSelectedNote(item.annotationId || String(item.objectNumber));
                  setNote(undefined);
                  setSelectedRegion(undefined);
                  setSelectedText(undefined);
                  setSelectingRegion(false);
                  onSelection({
                    page: currentPage,
                    annotationId: item.annotationId || undefined,
                    label: interfaceCopy('第 {{v0}} 页批注 · {{v1}}', {
                      v0: currentPage,
                      v1: item.text.slice(0, 32)
                    })
                  });
                }}
                type="text"
              >
                <MessageSquarePlus size={14} />
              </TextButton>
            ))}
          {pendingNotes.map((item) => (
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              className="office-pdf-note-marker is-draft"
              key={String(item.clientRef)}
              title={String(item.text)}
              aria-label={interfaceCopy('编辑草稿批注：{{v0}}', {
                v0: String(item.text).slice(0, 40)
              })}
              disabled={locked}
              style={markerStyle([
                Number(item.xPt),
                Number(item.yPt),
                Number(item.xPt) + 22,
                Number(item.yPt) + 22
              ])}
              onClick={(event) => {
                event.stopPropagation();
                setPlacing(false);
                setSelectedNote(undefined);
                setNote({
                  xPt: Number(item.xPt),
                  yPt: Number(item.yPt),
                  text: String(item.text),
                  clientRef: String(item.clientRef),
                  page: currentPage
                });
              }}
              type="text"
            >
              <MessageSquarePlus size={14} />
            </TextButton>
          ))}
        </div>
      </div>
      {note ? (
        <form
          className="office-pdf-note-editor"
          onSubmit={(event) => {
            event.preventDefault();
            if (!locked && note.text.trim()) {
              session.stage(`pdf-note:${note.clientRef}`, noteCommands(note));
              setNote(undefined);
            }
          }}
        >
          <p>{interfaceCopy('原件批注 · 随 PDF 保存')}</p>
          <MultilineInput
            autoFocus
            aria-label={interfaceCopy('PDF 批注内容')}
            placeholder={interfaceCopy('写下批注，不会覆盖原文…')}
            value={note.text}
            maxLength={8000}
            disabled={locked}
            onChange={(event) => {
              const draft = { ...note, text: event.target.value };
              setNote(draft);
              session.stage(
                `pdf-note:${draft.clientRef}`,
                draft.text.trim() ? noteCommands(draft) : []
              );
            }}
          />
          <div>
            <TextButton
              autoInsertSpace={false}
              htmlType="submit"
              disabled={locked || !note.text.trim()}
              type="primary"
            >
              {interfaceCopy('完成批注')}
            </TextButton>
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              onClick={() => {
                session.stage(`pdf-note:${note.clientRef}`, []);
                setNote(undefined);
              }}
              type="text"
            >
              {interfaceCopy('取消')}
            </TextButton>
          </div>
        </form>
      ) : selected ? (
        <aside className="office-pdf-note-editor">
          <small>{interfaceCopy('原件批注')}</small>
          <p>{selected.text}</p>
          {!locked && selected.editable ? (
            <TextButton
              type="text"
              onClick={() => {
                setNote({
                  xPt: selected.rect[0],
                  yPt: selected.rect[1],
                  text: selected.text,
                  page: currentPage,
                  annotationId: selected.annotationId,
                  clientRef: createClientCorrelationToken()
                });
                setSelectedNote(undefined);
              }}
            >
              {interfaceCopy('编辑批注')}
            </TextButton>
          ) : null}
          {!locked && selected.editable ? (
            <ConfirmActionButton
              htmlType="button"
              onConfirm={() => {
                session.stage(`pdf-remove:${selected.annotationId}`, [
                  { type: 'removePdfNote', page: currentPage, annotationId: selected.annotationId }
                ]);
                setSelectedNote(undefined);
              }}
              type="text"
            >
              {interfaceCopy('删除此批注')}
            </ConfirmActionButton>
          ) : null}
        </aside>
      ) : null}
      <OfficePdfReadingBar
        page={currentPage}
        count={count}
        scale={viewport?.scale}
        zoom={zoom}
        pdf={pdf}
        outline={inspect?.outline}
        onZoom={setZoom}
        onPageChange={setPage}
      />
      {printing && pdf ? (
        <OfficePdfPrintPreview pdf={pdf} count={count} onClose={() => setPrinting(false)} />
      ) : null}
    </div>
  );
}
