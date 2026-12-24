import { annotationStoragePrefix, previewStoragePrefix } from './sessionResources';
import {
  SessionDocumentsContext,
  DocumentReferenceContext,
  useOpenSessionDocument,
  type SessionDocumentFile,
  type DocumentPaneResize,
  type SessionDocuments
} from '@keeco/shared/pluginUI/sessionDocuments';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { FileEditingTab } from '@keeco/components/advanced/FileEditingState';
import {
  EditorDraftScope,
  EditorDraftContinuation
} from '@keeco/shared/pluginUI/editorDraftStorage';
import { SplitHandle } from '@keeco/components/basic';
import type { DocumentCollaborationState } from '@keeco/contracts';
import { Button, ContentState, Modal, Popover } from '@keeco/components/basic';
import { CircleCheck, ChevronLeft, ChevronRight, FileSearch, Sparkles } from 'lucide-react';
import { createPortal } from 'react-dom';
import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import {
  invokeOffice,
  prepareOfficeAnnotation,
  officeAnnotationSelections,
  officeAnnotationMatches,
  sameOfficeSelections,
  sameOfficeSelection
} from '@keeco/plugins/documents/client/api/office';
import {
  type OfficeModificationAnnotation,
  type OfficeAnnotationSaveResult,
  type OfficeReviewScope,
  type OfficeSelection
} from '@keeco/shared/api/types/office';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import { officeFailureMessage } from './officeFailureMessage';
import { OfficeViewActive } from './officeViewState';
import type {
  OfficeProposalReviewActions,
  OfficeProposalReviewState
} from './OfficeDocumentEditor';
import {
  OfficeProposalChanges,
  officeProposalChanges,
  officeProposalSummary
} from './OfficeProposalChanges';
import { OfficeReferenceSettingsProvider, useOfficeDraftControls } from './OfficeReferenceSettings';
import { OfficeProposalFeedback } from './OfficeProposalFeedback';
import './OfficePreview.css';

const OfficeDocumentEditor = lazy(() =>
  import('./OfficeDocumentEditor').then((module) => ({ default: module.OfficeDocumentEditor }))
);

export type PreviewFile = SessionDocumentFile;
export interface OfficeAgentRequest {
  id: string;
  selection: OfficeSelection;
  annotations: OfficeModificationAnnotation[];
  references: { selection: OfficeSelection; annotations: OfficeModificationAnnotation[] }[];
}
export interface OfficeFocusRequest {
  preview?: boolean;
  id: string;
  selection: OfficeSelection;
}
export interface OfficeReviewAnnotationReference {
  selection: OfficeSelection;
  annotations: OfficeModificationAnnotation[];
}
export interface OfficeReviewDecisionScope {
  documentId: string;
  baseVersion: number;
  reviewScopes?: OfficeReviewScope[];
}
export interface OfficeReviewDecisionResult {
  resolved: number;
  retained: number;
}
interface SubmittedAnnotationSnapshot {
  id: string;
  selection: OfficeSelection;
  selections?: OfficeSelection[];
  remainingSelections?: OfficeSelection[];
  updatedAt: string;
}
interface WorkspaceValue {
  instance: object;
  openOfficePreview: (file: PreviewFile) => boolean | Promise<boolean>;
  openError?: string;
  docFile?: PreviewFile;
  resolvedDocumentId?: string;
  setResolvedDocumentId: (id: string | undefined) => void;
  previewVisible: boolean;
  openRevision: number;
  closeDoc: () => void;
  cancelPendingOpen: () => void;
  canLeave: () => boolean | Promise<boolean>;
  registerCloseGuard: (guard: (() => boolean | Promise<boolean>) | undefined) => void;
  retainDocuments: (enabled: boolean) => void;
  registerDocumentGuard: (key: string, guard?: () => boolean | Promise<boolean>) => void;
  canCloseDocument: (file: PreviewFile) => boolean | Promise<boolean>;
  setSelection: (selection?: OfficeSelection) => void;
  selection?: OfficeSelection;
  requestAgentEdit: (
    selection: OfficeSelection,
    annotations?: OfficeModificationAnnotation[]
  ) => void;
  requestAgentEdits: (
    selections: OfficeSelection[],
    annotations?: OfficeModificationAnnotation[]
  ) => void;
  focusSelection: (selection: OfficeSelection) => void;
  focusRequest?: OfficeFocusRequest;
  collaborationId?: string;
  setCollaborationId: (collaborationId?: string, options?: { restorePreview: boolean }) => void;
  annotations: OfficeModificationAnnotation[];
  collaborationState: DocumentCollaborationState;
  getCollaborationState: (documentId: string) => DocumentCollaborationState;
  restoreCollaborationState: (documentId: string, state: DocumentCollaborationState) => void;
  addAnnotation: (
    selection: OfficeSelection,
    text: string,
    selections?: OfficeSelection[]
  ) => OfficeAnnotationSaveResult;
  updateAnnotation: (id: string, text: string) => OfficeModificationAnnotation | undefined;
  rebindAnnotation: (
    id: string,
    selection: OfficeSelection,
    selections?: OfficeSelection[]
  ) => OfficeModificationAnnotation | undefined;
  deleteAnnotation: (id: string) => void;
  resolveAnnotations: (ids: string[]) => void;
  submittedAnnotationIds: string[];
  snapshotReviewAnnotations: (references: OfficeReviewAnnotationReference[]) => void;
  rollbackReviewAnnotations: (references: OfficeReviewAnnotationReference[]) => void;
  resolveSubmittedAnnotations: (scope: OfficeReviewDecisionScope) => OfficeReviewDecisionResult;
  discardSubmittedAnnotations: (scope: OfficeReviewDecisionScope) => OfficeReviewDecisionResult;
  agentRequest?: OfficeAgentRequest;
  clearAgentRequest: () => void;
  proposalReview?: OfficeProposalReviewState;
  setProposalReview: (state?: OfficeProposalReviewState) => void;
  reviewContainer: HTMLElement | null;
  setReviewContainer: (element: HTMLElement | null) => void;
  registerProposalReviewActions: (actions?: OfficeProposalReviewActions) => void;
  confirmOfficeProposal: (proposalId: string) => Promise<boolean>;
  rejectOfficeProposal: (proposalId: string, feedback?: boolean) => Promise<boolean>;
  stageProposalFeedback: (
    created: OfficeModificationAnnotation[],
    originals: OfficeModificationAnnotation[]
  ) => void;
  focusOfficeProposal: (proposalId: string) => void;
  focusOfficeProposalChange: (proposalId: string, changeKey: string) => void;
}
export type OfficePreviewResize = DocumentPaneResize;
const WorkspaceContext = createContext<WorkspaceValue | null>(null);

/** Links known exports back to their working document within one collaboration.
 * It does not create another editor session or persist authority in the browser. */
export function OfficeDocumentReferenceProvider({
  documentsByAttachment,
  children
}: {
  documentsByAttachment: Readonly<Record<string, string>>;
  children: ReactNode;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <DocumentReferenceContext.Provider value={documentsByAttachment}>
      {children}
    </DocumentReferenceContext.Provider>
  );
}

const maxAnnotations = 100;
const maxAnnotationLength = 1000;
const emptyOfficeAnnotations: OfficeModificationAnnotation[] = [];
const noopOfficePreview = () => false;
const noopOfficeCollaborationId = () => undefined;
const noopOfficeClearAgentRequest = () => undefined;
const noopOfficeResolveAnnotations = () => undefined;
const noopOfficeSnapshotAnnotations = () => undefined;
const noopOfficeUpdateAnnotation = () => undefined;
const noopOfficeFocusSelection = () => undefined;

function annotationStorageKey(collaborationId: string): string {
  return `${annotationStoragePrefix}${collaborationId}`;
}

function previewStorageKey(collaborationId: string): string {
  return `${previewStoragePrefix}${collaborationId}`;
}

function validPreviewIdentity(value: string | undefined): value is string {
  return (
    typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 128
  );
}

function previewIdentity(file?: Pick<PreviewFile, 'attachmentId' | 'documentId'>): string {
  return file?.documentId?.trim() || file?.attachmentId?.trim() || '';
}

function validPreviewFile(value: unknown): value is PreviewFile {
  if (!value || typeof value !== 'object') return false;
  const file = value as Partial<PreviewFile>;
  return (
    (validPreviewIdentity(file.attachmentId) || validPreviewIdentity(file.documentId)) &&
    typeof file.name === 'string' &&
    file.name.trim() === file.name &&
    file.name.length > 0 &&
    file.name.length <= 1024
  );
}

function readPreviewFile(collaborationId: string): PreviewFile | undefined {
  try {
    const value = JSON.parse(
      window.localStorage.getItem(previewStorageKey(collaborationId)) || 'null'
    );
    return validPreviewFile(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function writePreviewFile(collaborationId: string | undefined, file?: PreviewFile) {
  if (!collaborationId) return;
  try {
    if (file) window.localStorage.setItem(previewStorageKey(collaborationId), JSON.stringify(file));
    else window.localStorage.removeItem(previewStorageKey(collaborationId));
  } catch {
    // Preview continuity is an enhancement. A full or disabled browser store
    // must never block opening, editing, or closing the active document.
  }
}

function validAnnotation(value: unknown): value is OfficeModificationAnnotation {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<OfficeModificationAnnotation>;
  return (
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    item.id.length <= 128 &&
    typeof item.text === 'string' &&
    item.text.trim() === item.text &&
    item.text.length > 0 &&
    item.text.length <= maxAnnotationLength &&
    (item.status === 'open' || item.status === 'resolved') &&
    typeof item.createdAt === 'string' &&
    typeof item.updatedAt === 'string' &&
    Boolean(item.selection) &&
    typeof item.selection?.documentId === 'string' &&
    typeof item.selection?.version === 'number' &&
    typeof item.selection?.digest === 'string' &&
    typeof item.selection?.format === 'string' &&
    typeof item.selection?.name === 'string' &&
    typeof item.selection?.label === 'string' &&
    (item.selections === undefined ||
      (Array.isArray(item.selections) &&
        item.selections.length >= 2 &&
        item.selections.length <= 16 &&
        item.selections.every(
          (target) =>
            target &&
            target.documentId === item.selection?.documentId &&
            target.version === item.selection?.version &&
            target.digest === item.selection?.digest &&
            target.format === 'docx' &&
            typeof target.blockId === 'string' &&
            Number.isInteger(target.startCharacter) &&
            Number.isInteger(target.endCharacter) &&
            target.startCharacter! >= 0 &&
            target.endCharacter! > target.startCharacter!
        ) &&
        sameOfficeSelection(item.selection!, item.selections[0]!)))
  );
}

function readAnnotations(collaborationId: string): OfficeModificationAnnotation[] {
  try {
    const value = JSON.parse(
      window.localStorage.getItem(annotationStorageKey(collaborationId)) || '[]'
    );
    return Array.isArray(value) ? value.filter(validAnnotation).slice(0, maxAnnotations) : [];
  } catch {
    return [];
  }
}

function writeAnnotations(
  collaborationId: string | undefined,
  annotations: OfficeModificationAnnotation[]
) {
  if (!collaborationId) return;
  try {
    window.localStorage.setItem(
      annotationStorageKey(collaborationId),
      JSON.stringify(annotations.slice(0, maxAnnotations))
    );
  } catch {
    // A full or disabled browser store must not break document editing. The
    // in-memory annotation remains available for the active collaboration.
  }
}

function selectionMatchesDecision(
  snapshot: SubmittedAnnotationSnapshot,
  selection: OfficeSelection,
  scope: OfficeReviewDecisionScope
): boolean {
  if (selection.documentId !== scope.documentId || selection.version !== scope.baseVersion)
    return false;
  if (!scope.reviewScopes?.length) return true;
  return scope.reviewScopes.some(
    (reviewScope) =>
      sameOfficeSelection(selection, reviewScope) &&
      (reviewScope.reviewAnnotations === undefined ||
        reviewScope.reviewAnnotations.some(
          (annotation) =>
            annotation.id === snapshot.id && annotation.updatedAt === snapshot.updatedAt
        ))
  );
}
function submittedAnnotationMatchesDecision(
  snapshot: SubmittedAnnotationSnapshot,
  scope: OfficeReviewDecisionScope
): boolean {
  return (snapshot.remainingSelections ?? officeAnnotationSelections(snapshot)).some((selection) =>
    selectionMatchesDecision(snapshot, selection, scope)
  );
}

/** One document workspace for the whole conversation. Switching attachments
 * respects unsaved human edits; it never creates an independent editor state. */
export function OfficePreviewProvider({
  children,
  pane
}: {
  children: ReactNode;
  pane?: SessionDocuments['Pane'];
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const instance = useRef({}).current;
  const [file, setFile] = useState<PreviewFile>();
  const [openError, setOpenError] = useState('');
  const openSequence = useRef(0);
  useEffect(
    () => () => {
      openSequence.current++;
    },
    []
  );
  const [resolvedDocumentId, setResolvedDocumentId] = useState<string>();
  const [previewVisible, setPreviewVisible] = useState(false);
  const [openRevision, setOpenRevision] = useState(0);
  const [selection, setSelection] = useState<OfficeSelection>();
  const [agentRequest, setAgentRequest] = useState<OfficeAgentRequest>();
  const [focusRequest, setFocusRequest] = useState<OfficeFocusRequest>();
  const [collaborationId, setActiveCollaborationId] = useState<string>();
  const [annotations, setAnnotations] = useState<OfficeModificationAnnotation[]>([]);
  const [submittedAnnotationsRevision, setSubmittedAnnotationsRevision] = useState(0);
  const [proposalReview, setProposalReview] = useState<OfficeProposalReviewState>();
  const [reviewContainer, setReviewContainer] = useState<HTMLElement | null>(null);
  const closeGuard = useRef<(() => boolean | Promise<boolean>) | undefined>(undefined);
  const retaining = useRef(false);
  const documentGuards = useRef(new Map<string, () => boolean | Promise<boolean>>());
  const retainDocuments = useCallback((enabled: boolean) => {
    retaining.current = enabled;
  }, []);
  const registerDocumentGuard = useCallback(
    (key: string, guard?: () => boolean | Promise<boolean>) => {
      if (guard) documentGuards.current.set(key, guard);
      else documentGuards.current.delete(key);
    },
    []
  );
  const canCloseDocument = useCallback(
    (target: PreviewFile) => documentGuards.current.get(previewIdentity(target))?.() ?? true,
    []
  );
  const proposalReviewActions = useRef<OfficeProposalReviewActions | undefined>(undefined);
  const submittedAnnotations = useRef(new Map<string, SubmittedAnnotationSnapshot>());
  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;
  const fileRef = useRef(file);
  const collaborationIdRef = useRef(collaborationId);
  fileRef.current = file;
  collaborationIdRef.current = collaborationId;
  const openOfficePreview = useCallback(async (next: PreviewFile) => {
    const sequence = ++openSequence.current;
    const scope = collaborationIdRef.current;
    setOpenError('');
    if (!next.documentId && next.attachmentId) {
      try {
        const resolved = await invokeOffice(
          'open',
          { attachmentId: next.attachmentId },
          createClientCorrelationToken()
        );
        if (sequence !== openSequence.current || scope !== collaborationIdRef.current) return false;
        if (!resolved.documentId) throw new Error('Missing document identity');
        next = { ...next, documentId: resolved.documentId, name: resolved.name || next.name };
      } catch (reason) {
        if (sequence === openSequence.current)
          setOpenError(officeFailureMessage(reason, '无法打开这份文档，请检查文件权限后重试。'));
        return false;
      }
    }
    if (previewIdentity(next) && previewIdentity(next) === previewIdentity(fileRef.current)) {
      setFile(next);
      setOpenRevision((value) => value + 1);
      setPreviewVisible(true);
      writePreviewFile(collaborationIdRef.current, next);
      return true;
    }
    if (!retaining.current && closeGuard.current && !(await closeGuard.current())) return false;
    if (sequence !== openSequence.current || scope !== collaborationIdRef.current) return false;
    setOpenRevision((value) => value + 1);
    setSelection(undefined);
    setFocusRequest(undefined);
    setProposalReview(undefined);
    setResolvedDocumentId(next.documentId);
    setFile(next);
    setPreviewVisible(true);
    writePreviewFile(collaborationIdRef.current, next);
    return true;
  }, []);
  const cancelPendingOpen = useCallback(() => {
    // Switching to another tab cancels activation, not the mounted document or its draft.
    openSequence.current++;
  }, []);
  const closeDoc = useCallback(() => {
    openSequence.current++;
    // Keep the live document session mounted so a pending local proposal stays
    // actionable from the conversation after the document pane is closed.
    setPreviewVisible(false);
    setSelection(undefined);
    setFocusRequest(undefined);
    writePreviewFile(collaborationIdRef.current);
  }, []);
  const registerCloseGuard = useCallback(
    (guard: (() => boolean | Promise<boolean>) | undefined) => {
      closeGuard.current = guard;
    },
    []
  );
  const setCollaborationId = useCallback(
    (next?: string, options?: { restorePreview: boolean }) => {
      const normalized = next?.trim();
      if (normalized === collaborationIdRef.current) return;
      openSequence.current++;
      setOpenError('');
      collaborationIdRef.current = normalized || undefined;
      setActiveCollaborationId(normalized || undefined);
      setAnnotations(normalized ? readAnnotations(normalized) : []);
      const restoredFile =
        normalized && options?.restorePreview !== false ? readPreviewFile(normalized) : undefined;
      setResolvedDocumentId(restoredFile?.documentId);
      setFile(restoredFile);
      setPreviewVisible(Boolean(restoredFile));
      setProposalReview(undefined);
      proposalReviewActions.current = undefined;
      setSelection(undefined);
      setAgentRequest(undefined);
      setFocusRequest(undefined);
      submittedAnnotations.current.clear();
      setSubmittedAnnotationsRevision((value) => value + 1);
      if (restoredFile?.attachmentId && !restoredFile.documentId) {
        setFile(undefined);
        setPreviewVisible(false);
        void openOfficePreview(restoredFile);
      }
    },
    [openOfficePreview]
  );
  const updateAnnotations = useCallback(
    (change: (current: OfficeModificationAnnotation[]) => OfficeModificationAnnotation[]) => {
      setAnnotations((current) => {
        const next = change(current).slice(0, maxAnnotations);
        writeAnnotations(collaborationId, next);
        return next;
      });
    },
    [collaborationId]
  );
  const addAnnotation = useCallback(
    async (target: OfficeSelection, rawText: string, selections?: OfficeSelection[]) => {
      const text = rawText.trim().slice(0, maxAnnotationLength);
      const scope = collaborationId;
      if (!scope || !text) return;
      const created = await prepareOfficeAnnotation(target, text, selections);
      if (collaborationIdRef.current !== scope) return;
      updateAnnotations((current) => [...current, created]);
      return created;
    },
    [collaborationId, updateAnnotations]
  );
  const updateAnnotation = useCallback(
    (id: string, rawText: string) => {
      const text = rawText.trim().slice(0, maxAnnotationLength);
      if (!text) return;
      const existing = annotations.find((item) => item.id === id);
      if (!existing) return;
      const updated: OfficeModificationAnnotation = {
        ...existing,
        text,
        status: 'open',
        updatedAt: new Date().toISOString()
      };
      updateAnnotations((current) => current.map((item) => (item.id === id ? updated : item)));
      return updated;
    },
    [annotations, updateAnnotations]
  );
  const rebindAnnotation = useCallback(
    (id: string, target: OfficeSelection, selections?: OfficeSelection[]) => {
      const existing = annotations.find((item) => item.id === id);
      if (!existing) return;
      const updated: OfficeModificationAnnotation = {
        ...existing,
        selection: target,
        selections: selections?.length ? selections : undefined,
        status: 'open',
        updatedAt: new Date().toISOString(),
        resolvedAt: undefined
      };
      updateAnnotations((current) => current.map((item) => (item.id === id ? updated : item)));
      return updated;
    },
    [annotations, updateAnnotations]
  );
  const deleteAnnotation = useCallback(
    (id: string) => updateAnnotations((current) => current.filter((item) => item.id !== id)),
    [updateAnnotations]
  );
  const resolveAnnotations = useCallback(
    (ids: string[]) => {
      const selected = new Set(ids);
      const now = new Date().toISOString();
      updateAnnotations((current) =>
        current.map((item) =>
          selected.has(item.id)
            ? { ...item, status: 'resolved', updatedAt: now, resolvedAt: now }
            : item
        )
      );
      let changed = false;
      for (const id of selected) changed = submittedAnnotations.current.delete(id) || changed;
      if (changed) setSubmittedAnnotationsRevision((value) => value + 1);
    },
    [updateAnnotations]
  );
  const requestAgentEdit = useCallback(
    (target: OfficeSelection, explicitAnnotations?: OfficeModificationAnnotation[]) => {
      const matching = (explicitAnnotations ?? annotations).filter(
        (item) => item.status === 'open' && officeAnnotationMatches(item, target)
      );
      setAgentRequest({
        id: createClientCorrelationToken(),
        selection: target,
        annotations: matching,
        references: [{ selection: target, annotations: matching }]
      });
    },
    [annotations]
  );
  const requestAgentEdits = useCallback(
    (targets: OfficeSelection[], explicitAnnotations?: OfficeModificationAnnotation[]) => {
      if (!targets.length) return;
      const references = targets.map((selection) => ({
        selection,
        annotations: (explicitAnnotations ?? annotations).filter(
          (item) => item.status === 'open' && officeAnnotationMatches(item, selection)
        )
      }));
      setAgentRequest({
        id: createClientCorrelationToken(),
        selection: references[0]!.selection,
        annotations: references[0]!.annotations,
        references
      });
    },
    [annotations]
  );
  const focusSelection = useCallback(
    async (target: OfficeSelection) => {
      const current = fileRef.current;
      const sameDocument =
        current?.documentId === target.documentId ||
        (Boolean(target.attachmentId) && current?.attachmentId === target.attachmentId);
      const source =
        sameDocument && current ? current : { documentId: target.documentId, name: target.name };
      if (await openOfficePreview(source)) {
        setFocusRequest({ id: createClientCorrelationToken(), selection: target });
      }
    },
    [openOfficePreview]
  );
  const snapshotReviewAnnotations = useCallback((references: OfficeReviewAnnotationReference[]) => {
    let changed = false;
    for (const reference of references) {
      for (const item of reference.annotations) {
        if (item.status !== 'open' || !officeAnnotationMatches(item, reference.selection)) continue;
        submittedAnnotations.current.set(item.id, {
          id: item.id,
          selection: item.selection,
          selections: item.selections,
          updatedAt: item.updatedAt
        });
        changed = true;
      }
    }
    if (changed) setSubmittedAnnotationsRevision((value) => value + 1);
  }, []);
  const rollbackReviewAnnotations = useCallback((references: OfficeReviewAnnotationReference[]) => {
    let changed = false;
    for (const reference of references) {
      for (const annotation of reference.annotations) {
        const snapshot = submittedAnnotations.current.get(annotation.id);
        if (
          snapshot?.updatedAt === annotation.updatedAt &&
          sameOfficeSelections(
            officeAnnotationSelections(snapshot),
            officeAnnotationSelections(annotation)
          )
        )
          changed = submittedAnnotations.current.delete(annotation.id) || changed;
      }
    }
    if (changed) setSubmittedAnnotationsRevision((value) => value + 1);
  }, []);
  const resolveSubmittedAnnotations = useCallback(
    (scope: OfficeReviewDecisionScope): OfficeReviewDecisionResult => {
      const matched = [...submittedAnnotations.current.values()].filter((snapshot) =>
        submittedAnnotationMatchesDecision(snapshot, scope)
      );
      const current = new Map(annotations.map((annotation) => [annotation.id, annotation]));
      // Legacy proposals have no sealed provenance. They can still be accepted,
      // but comments stay open rather than being attributed to the wrong edit.
      const resolvable = scope.reviewScopes?.length
        ? matched.filter((snapshot) => {
            const annotation = current.get(snapshot.id);
            return (
              annotation?.status === 'open' &&
              annotation.updatedAt === snapshot.updatedAt &&
              sameOfficeSelections(
                officeAnnotationSelections(annotation),
                officeAnnotationSelections(snapshot)
              )
            );
          })
        : [];
      const resolvedIds = new Set<string>();
      for (const snapshot of matched) {
        if (!resolvable.includes(snapshot)) {
          submittedAnnotations.current.delete(snapshot.id);
          continue;
        }
        const remaining = (
          snapshot.remainingSelections ?? officeAnnotationSelections(snapshot)
        ).filter((selection) => !selectionMatchesDecision(snapshot, selection, scope));
        if (remaining.length)
          submittedAnnotations.current.set(snapshot.id, {
            ...snapshot,
            remainingSelections: remaining
          });
        else {
          resolvedIds.add(snapshot.id);
          submittedAnnotations.current.delete(snapshot.id);
        }
      }
      if (resolvedIds.size) {
        const now = new Date().toISOString();
        updateAnnotations((items) =>
          items.map((item) =>
            resolvedIds.has(item.id)
              ? { ...item, status: 'resolved', updatedAt: now, resolvedAt: now }
              : item
          )
        );
      }
      if (matched.length) setSubmittedAnnotationsRevision((value) => value + 1);
      return {
        resolved: resolvedIds.size,
        retained: matched.filter((snapshot) => {
          const annotation = current.get(snapshot.id);
          return annotation?.status === 'open' && !resolvedIds.has(snapshot.id);
        }).length
      };
    },
    [annotations, updateAnnotations]
  );
  const discardSubmittedAnnotations = useCallback(
    (scope: OfficeReviewDecisionScope): OfficeReviewDecisionResult => {
      const matched = [...submittedAnnotations.current.values()].filter((snapshot) =>
        submittedAnnotationMatchesDecision(snapshot, scope)
      );
      const current = new Map(annotations.map((annotation) => [annotation.id, annotation]));
      for (const snapshot of matched) submittedAnnotations.current.delete(snapshot.id);
      if (matched.length) setSubmittedAnnotationsRevision((value) => value + 1);
      return {
        resolved: 0,
        retained: matched.filter((snapshot) => current.get(snapshot.id)?.status === 'open').length
      };
    },
    [annotations]
  );
  const submittedAnnotationIds = useMemo(
    () =>
      [...submittedAnnotations.current.values()].flatMap((snapshot) => {
        const annotation = annotations.find((item) => item.id === snapshot.id);
        return annotation?.status === 'open' &&
          annotation.updatedAt === snapshot.updatedAt &&
          sameOfficeSelections(
            officeAnnotationSelections(annotation),
            officeAnnotationSelections(snapshot)
          )
          ? [snapshot.id]
          : [];
      }),
    [annotations, submittedAnnotationsRevision]
  );
  const clearAgentRequest = useCallback(() => setAgentRequest(undefined), []);
  const registerProposalReviewActions = useCallback((actions?: OfficeProposalReviewActions) => {
    proposalReviewActions.current = actions;
  }, []);
  const confirmOfficeProposal = useCallback(
    (proposalId: string) =>
      proposalReviewActions.current?.confirm(proposalId) ?? Promise.resolve(false),
    []
  );
  const rejectOfficeProposal = useCallback(
    (proposalId: string, feedback?: boolean) =>
      proposalReviewActions.current?.reject(proposalId, feedback) ?? Promise.resolve(false),
    []
  );
  const stageProposalFeedback = useCallback(
    (created: OfficeModificationAnnotation[], originals: OfficeModificationAnnotation[]) => {
      updateAnnotations((current) => [...current, ...created]);
      requestAgentEdits(
        created.map((item) => item.selection),
        [...originals, ...created]
      );
    },
    [requestAgentEdits, updateAnnotations]
  );
  const focusOfficeProposal = useCallback(
    (proposalId: string) => {
      if (fileRef.current) void openOfficePreview(fileRef.current);
      proposalReviewActions.current?.focus(proposalId);
    },
    [openOfficePreview]
  );
  const focusOfficeProposalChange = useCallback(
    (proposalId: string, changeKey: string) => {
      if (fileRef.current) void openOfficePreview(fileRef.current);
      proposalReviewActions.current?.navigate(proposalId, changeKey);
    },
    [openOfficePreview]
  );
  const getCollaborationState = useCallback(
    (documentId: string): DocumentCollaborationState => ({
      annotations: annotationsRef.current.filter(
        (annotation) => annotation.selection.documentId === documentId
      ),
      submitted: [...submittedAnnotations.current.values()].filter(
        (snapshot) => snapshot.selection.documentId === documentId
      )
    }),
    []
  );
  const restoreCollaborationState = useCallback(
    (documentId: string, state: DocumentCollaborationState) => {
      updateAnnotations((current) => [
        ...current.filter((annotation) => annotation.selection.documentId !== documentId),
        ...state.annotations
      ]);
      for (const [id, snapshot] of submittedAnnotations.current) {
        if (snapshot.selection.documentId === documentId) submittedAnnotations.current.delete(id);
      }
      for (const snapshot of state.submitted)
        submittedAnnotations.current.set(snapshot.id, snapshot);
      setSubmittedAnnotationsRevision((value) => value + 1);
    },
    [updateAnnotations]
  );
  const collaborationState = useMemo(
    (): DocumentCollaborationState => ({
      annotations,
      submitted: [...submittedAnnotations.current.values()]
    }),
    [annotations, submittedAnnotationsRevision]
  );
  const canLeave = useCallback(async () => {
    if (!retaining.current) return await (closeGuard.current?.() ?? true);
    for (const guard of documentGuards.current.values()) if (!(await guard())) return false;
    return true;
  }, []);
  const value = useMemo<WorkspaceValue>(
    () => ({
      instance,
      openOfficePreview,
      openError,
      docFile: file,
      resolvedDocumentId,
      setResolvedDocumentId,
      previewVisible,
      openRevision,
      closeDoc,
      cancelPendingOpen,
      canLeave,
      registerCloseGuard,
      retainDocuments,
      registerDocumentGuard,
      canCloseDocument,
      setSelection,
      selection,
      requestAgentEdit,
      requestAgentEdits,
      focusSelection,
      focusRequest,
      collaborationId,
      setCollaborationId,
      annotations,
      collaborationState,
      getCollaborationState,
      restoreCollaborationState,
      addAnnotation,
      updateAnnotation,
      rebindAnnotation,
      deleteAnnotation,
      resolveAnnotations,
      submittedAnnotationIds,
      snapshotReviewAnnotations,
      rollbackReviewAnnotations,
      resolveSubmittedAnnotations,
      discardSubmittedAnnotations,
      agentRequest,
      clearAgentRequest,
      proposalReview,
      setProposalReview,
      reviewContainer,
      setReviewContainer,
      registerProposalReviewActions,
      confirmOfficeProposal,
      rejectOfficeProposal,
      stageProposalFeedback,
      focusOfficeProposal,
      focusOfficeProposalChange
    }),
    [
      instance,
      openOfficePreview,
      openError,
      file,
      resolvedDocumentId,
      previewVisible,
      openRevision,
      closeDoc,
      cancelPendingOpen,
      canLeave,
      registerCloseGuard,
      retainDocuments,
      registerDocumentGuard,
      canCloseDocument,
      selection,
      requestAgentEdit,
      requestAgentEdits,
      focusSelection,
      focusRequest,
      collaborationId,
      setCollaborationId,
      annotations,
      collaborationState,
      getCollaborationState,
      restoreCollaborationState,
      addAnnotation,
      updateAnnotation,
      rebindAnnotation,
      deleteAnnotation,
      resolveAnnotations,
      submittedAnnotationIds,
      snapshotReviewAnnotations,
      rollbackReviewAnnotations,
      resolveSubmittedAnnotations,
      discardSubmittedAnnotations,
      agentRequest,
      clearAgentRequest,
      proposalReview,
      reviewContainer,
      registerProposalReviewActions,
      confirmOfficeProposal,
      rejectOfficeProposal,
      stageProposalFeedback,
      focusOfficeProposal,
      focusOfficeProposalChange
    ]
  );
  const documents = useMemo<SessionDocuments>(
    () => ({
      available: true,
      file,
      visible: !!file && previewVisible,
      error: openError,
      open: openOfficePreview,
      close: value.closeDoc,
      cancelPending: value.cancelPendingOpen,
      canClose: canCloseDocument,
      Pane: pane
    }),
    [
      file,
      previewVisible,
      openError,
      openOfficePreview,
      value.closeDoc,
      value.cancelPendingOpen,
      canCloseDocument,
      pane
    ]
  );
  return (
    <OfficeReferenceSettingsProvider>
      <WorkspaceContext.Provider value={value}>
        <SessionDocumentsContext.Provider value={documents}>
          {children}
        </SessionDocumentsContext.Provider>
      </WorkspaceContext.Provider>
    </OfficeReferenceSettingsProvider>
  );
}

/** The parent grid owns the split. No component floats over the conversation. */
export function OfficePreviewDock({
  resize,
  agentEditing = true,
  actionsContainer,
  files
}: {
  resize?: OfficePreviewResize;
  agentEditing?: boolean;
  actionsContainer?: HTMLElement | null;
  files?: PreviewFile[];
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const hostActive = useContext(OfficeViewActive);
  const mobile = useMobileForm();
  const workspace = useContext(WorkspaceContext);
  const draftScope = useContext(EditorDraftScope) ?? workspace?.collaborationId;
  const continuation = useContext(EditorDraftContinuation);
  const [retention, setRetention] = useState({ scope: draftScope, key: draftScope });
  if (retention.scope !== draftScope)
    setRetention({
      scope: draftScope,
      key:
        continuation && continuation.from === retention.scope && continuation.to === draftScope
          ? retention.key
          : draftScope
    });
  const drag = useRef<{ x: number; width: number } | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  const retain = workspace?.retainDocuments;
  const hasTabHost = files !== undefined;
  useEffect(() => {
    retain?.(hasTabHost);
    return () => retain?.(false);
  }, [retain, hasTabHost]);
  if (!workspace || (!workspace.docFile && !files?.length)) return null;
  const visible = hostActive && workspace.previewVisible;
  const reviewInPane =
    visible &&
    hasTabHost &&
    !mobile &&
    agentEditing &&
    workspace.proposalReview?.format === 'docx' &&
    workspace.proposalReview.documentId ===
      (workspace.docFile?.documentId || workspace.resolvedDocumentId);
  const retainedFiles =
    files &&
    (workspace.docFile
      ? [
          ...files.filter(
            (file) =>
              file.documentId && previewIdentity(file) !== previewIdentity(workspace.docFile)
          ),
          workspace.docFile
        ]
      : files.filter((file) => file.documentId));
  return (
    <aside
      ref={reviewInPane ? workspace.setReviewContainer : undefined}
      data-tab-host={hasTabHost && !mobile ? true : undefined}
      className={`office-preview-dock${dragging ? ' is-resizing' : ''}`}
      aria-label={interfaceCopy('文档工作区')}
      hidden={!visible}
    >
      {resize ? (
        <SplitHandle
          edge={resize.edge ?? 'right'}
          active={dragging}
          aria-label={interfaceCopy('调整文档预览宽度')}
          aria-orientation="vertical"
          aria-valuenow={resize.width}
          aria-valuemin={resize.min}
          aria-valuemax={resize.max}
          title={interfaceCopy('拖动调整宽度；双击恢复默认布局')}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            drag.current = { x: event.clientX, width: resize.width };
            event.currentTarget.setPointerCapture(event.pointerId);
            setDragging(true);
          }}
          onPointerMove={(event) => {
            if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
            resize.onResize(
              Math.max(
                resize.min,
                Math.min(
                  resize.max,
                  drag.current.width +
                    (event.clientX - drag.current.x) * (resize.edge === 'left' ? -1 : 1)
                )
              )
            );
          }}
          onPointerUp={(event) => {
            drag.current = undefined;
            if (event.currentTarget.hasPointerCapture(event.pointerId))
              event.currentTarget.releasePointerCapture(event.pointerId);
            setDragging(false);
          }}
          onLostPointerCapture={() => {
            drag.current = undefined;
            setDragging(false);
          }}
          onPointerCancel={() => {
            drag.current = undefined;
            setDragging(false);
          }}
          onDoubleClick={resize.onReset}
          onKeyDown={(event) => {
            const step = (event.shiftKey ? 80 : 24) * (resize.edge === 'left' ? -1 : 1);
            const next =
              event.key === 'ArrowRight'
                ? resize.width + step
                : event.key === 'ArrowLeft'
                  ? resize.width - step
                  : event.key === 'Home'
                    ? resize.min
                    : event.key === 'End'
                      ? resize.max
                      : undefined;
            if (next === undefined) return;
            event.preventDefault();
            resize.onResize(Math.max(resize.min, Math.min(resize.max, next)));
          }}
        />
      ) : null}
      {retainedFiles ? (
        retainedFiles.map((file) => (
          <RetainedOfficeDocument
            key={`${retention.key}:${previewIdentity(file)}`}
            file={file}
            workspace={workspace}
            active={visible && previewIdentity(file) === previewIdentity(workspace.docFile)}
            agentEditing={agentEditing}
            actionsContainer={actionsContainer}
          />
        ))
      ) : workspace.docFile ? (
        <OfficeViewActive.Provider value={visible}>
          <OfficePreviewSurface
            key={previewIdentity(workspace.docFile)}
            {...workspace.docFile}
            agentEditing={agentEditing}
            actionsContainer={visible ? actionsContainer : null}
            onClose={workspace.closeDoc}
            docked
          />
        </OfficeViewActive.Provider>
      ) : null}
    </aside>
  );
}

/** Keep each editor alive; only the selected document publishes conversation state. */
function RetainedOfficeDocument({
  file,
  workspace,
  active,
  agentEditing,
  actionsContainer
}: {
  file: PreviewFile;
  workspace: WorkspaceValue;
  active: boolean;
  agentEditing: boolean;
  actionsContainer?: HTMLElement | null;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  // A collapsed tab still owns the pending decision shown in the conversation.
  const reviewing =
    active ||
    (agentEditing &&
      !!file.documentId &&
      file.documentId === workspace.docFile?.documentId &&
      file.documentId === workspace.proposalReview?.documentId);
  const current = useRef({ workspace, active, reviewing });
  current.current = { workspace, active, reviewing };
  const cache = useRef<{
    id?: string;
    selection?: OfficeSelection;
    review?: OfficeProposalReviewState;
    actions?: OfficeProposalReviewActions;
  }>({ id: file.documentId });
  const key = previewIdentity(file);
  const setResolvedDocumentId = useCallback((id?: string) => {
    cache.current.id = id;
    if (current.current.active) current.current.workspace.setResolvedDocumentId(id);
  }, []);
  const setSelection = useCallback((selection?: OfficeSelection) => {
    cache.current.selection = selection;
    if (current.current.active) current.current.workspace.setSelection(selection);
  }, []);
  const setProposalReview = useCallback((review?: OfficeProposalReviewState) => {
    cache.current.review = review;
    if (current.current.reviewing) current.current.workspace.setProposalReview(review);
  }, []);
  const registerProposalReviewActions = useCallback((actions?: OfficeProposalReviewActions) => {
    cache.current.actions = actions;
    if (current.current.reviewing) current.current.workspace.registerProposalReviewActions(actions);
  }, []);
  const registerGuard = workspace.registerDocumentGuard;
  const registerCloseGuard = useCallback(
    (guard?: () => boolean | Promise<boolean>) => registerGuard(key, guard),
    [key, registerGuard]
  );
  useEffect(() => {
    if (!active) return;
    const host = current.current.workspace;
    host.setResolvedDocumentId(cache.current.id);
    host.setSelection(cache.current.selection);
    host.setProposalReview(cache.current.review);
    host.registerProposalReviewActions(cache.current.actions);
  }, [active, workspace.collaborationId]);
  const value = {
    ...workspace,
    docFile: file,
    resolvedDocumentId: cache.current.id,
    setResolvedDocumentId,
    setSelection,
    setProposalReview,
    registerProposalReviewActions,
    registerCloseGuard,
    focusRequest: active ? workspace.focusRequest : undefined
  };
  return (
    <div className="office-retained-document" hidden={!active}>
      <OfficeViewActive.Provider value={active}>
        <WorkspaceContext.Provider value={value}>
          <FileEditingTab
            tabKey={`${file.documentId ? 'document' : 'attachment'}:${file.documentId || file.attachmentId}`}
          >
            <OfficePreviewSurface
              {...file}
              onClose={workspace.closeDoc}
              docked
              agentEditing={agentEditing && active}
              actionsContainer={active ? actionsContainer : null}
            />
          </FileEditingTab>
        </WorkspaceContext.Provider>
      </OfficeViewActive.Provider>
    </div>
  );
}

export function useOfficePreview() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const workspace = useContext(WorkspaceContext);
  const openOfficePreview = useOpenSessionDocument(
    workspace?.openOfficePreview ?? noopOfficePreview
  );
  return {
    openOfficePreview,
    closeOfficePreview: workspace?.closeDoc ?? noopOfficePreview,
    cancelPendingOfficeOpen: workspace?.cancelPendingOpen ?? noopOfficePreview,
    officePreviewOpen: Boolean(workspace?.docFile && workspace.previewVisible),
    officeOpenRevision: workspace?.openRevision ?? 0,
    officeOpenError: workspace?.openError,
    officeSelection: workspace?.selection,
    officeFile: workspace?.docFile,
    officeDocumentId: workspace?.resolvedDocumentId,
    officeWorkspaceAvailable: Boolean(workspace),
    officeWorkspaceInstance: workspace?.instance,
    canLeaveOfficeDocument: workspace?.canLeave,
    canCloseOfficeDocument: workspace?.canCloseDocument,
    officeCollaborationKey: workspace?.collaborationId,
    officeCollaborationState: workspace?.collaborationState,
    getOfficeCollaborationState: workspace?.getCollaborationState,
    restoreOfficeCollaborationState: workspace?.restoreCollaborationState,
    officeAgentRequest: workspace?.agentRequest,
    clearOfficeAgentRequest: workspace?.clearAgentRequest ?? noopOfficeClearAgentRequest,
    officeModificationAnnotations: workspace?.annotations ?? emptyOfficeAnnotations,
    setOfficeCollaborationId: workspace?.setCollaborationId ?? noopOfficeCollaborationId,
    resolveOfficeModificationAnnotations:
      workspace?.resolveAnnotations ?? noopOfficeResolveAnnotations,
    snapshotOfficeReviewAnnotations:
      workspace?.snapshotReviewAnnotations ?? noopOfficeSnapshotAnnotations,
    rollbackOfficeReviewAnnotations:
      workspace?.rollbackReviewAnnotations ?? noopOfficeSnapshotAnnotations,
    updateOfficeModificationAnnotation: workspace?.updateAnnotation ?? noopOfficeUpdateAnnotation,
    focusOfficeSelection: workspace?.focusSelection ?? noopOfficeFocusSelection,
    officeProposalReview: workspace?.proposalReview
  };
}

/** Conversation-owned decision surface for sealed, local AI proposals. The
 * document canvas remains the locator; accepting and rejecting never depends
 * on that pane being open. */
export function useOfficeProposalReviewIndex(review?: OfficeProposalReviewState, scopeKey = '') {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const proposals = review?.proposals ?? [];
  const [active, setActive] = useState<{
    scopeKey: string;
    documentId: string;
    proposalId: string;
    index: number;
  }>();
  const sameDocument = Boolean(
    active && review && active.scopeKey === scopeKey && active.documentId === review.documentId
  );
  const activeIndex = sameDocument
    ? proposals.findIndex((item) => item.proposalId === active?.proposalId)
    : -1;
  useEffect(() => {
    if (sameDocument && active && activeIndex >= 0 && active.index !== activeIndex) {
      setActive({ ...active, index: activeIndex });
    }
  }, [active, activeIndex, sameDocument]);
  const index =
    activeIndex >= 0
      ? activeIndex
      : Math.min(sameDocument ? (active?.index ?? 0) : 0, Math.max(0, proposals.length - 1));
  const selectProposal = (nextIndex: number) => {
    const next = proposals[nextIndex];
    if (review && next) {
      setActive({
        scopeKey,
        documentId: review.documentId,
        proposalId: next.proposalId,
        index: nextIndex
      });
    }
  };
  return { index, selectProposal };
}

export function OfficeConversationReview() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const workspace = useContext(WorkspaceContext);
  const review = workspace?.proposalReview;
  const [detailsId, setDetailsId] = useState<string>();
  const [feedbackId, setFeedbackId] = useState<string>();
  const draft = useOfficeDraftControls();
  const proposals = review?.proposals ?? [];
  const { index, selectProposal } = useOfficeProposalReviewIndex(
    review,
    workspace?.collaborationId
  );
  if (!workspace || !review || (!proposals.length && !review.decision)) return null;
  const { reviewContainer } = workspace;
  const placeReview = (card: ReactNode) =>
    reviewContainer ? createPortal(card, reviewContainer) : card;
  const proposal = proposals[index];
  if (!proposal) {
    return placeReview(
      <section
        className="office-conversation-review is-decision"
        aria-label={interfaceCopy('AI 修改核对')}
      >
        <StatusNotice
          as="span"
          tone="success"
          icon={
            <span className="office-conversation-review-icon" aria-hidden>
              <CircleCheck size={23} />
            </span>
          }
          role="status"
          aria-label={interfaceCopy('提案处理结果')}
        >
          <span className="office-conversation-review-copy">
            <strong>{review.decision}</strong>
            {review.decisionSummary && (
              <small title={review.decisionSummary}>{review.decisionSummary}</small>
            )}
          </span>
        </StatusNotice>
      </section>
    );
  }
  const stale = proposal.baseVersion !== review.version;
  const changeCount =
    !stale && proposal.candidate
      ? officeProposalChanges(review.before, proposal.candidate).length
      : 0;
  const disabled = review.dirty || review.locked;
  const canAdjust = Boolean(
    draft &&
    workspace.collaborationId &&
    review.canRequestChanges &&
    ['docx', 'xlsx', 'pptx'].includes(review.format) &&
    workspace.docFile?.documentId === review.documentId &&
    proposal.reviewScopes?.length
  );
  const summary = stale
    ? interfaceCopy('请在当前文档中重新选择范围，再请求修改。')
    : officeProposalSummary(proposal);
  const details = (
    <section aria-label={interfaceCopy('提案修改详情')}>
      <OfficeProposalChanges
        before={review.before}
        after={proposal.candidate}
        stale={stale}
        activeChangeKey={
          review.focusedChange?.proposalId === proposal.proposalId
            ? review.focusedChange.changeKey
            : undefined
        }
        onNavigate={(key) => {
          setDetailsId(undefined);
          workspace.focusOfficeProposalChange(proposal.proposalId, key);
        }}
      />
    </section>
  );
  const actions = (expanded: boolean) => (
    <>
      {' '}
      <Button
        type={expanded ? 'default' : 'text'}
        size={expanded ? 'middle' : 'small'}
        disabled={disabled}
        loading={review.busy === 'reject'}
        danger={stale}
        onClick={() => void workspace.rejectOfficeProposal(proposal.proposalId)}
      >
        {stale ? interfaceCopy('移除') : interfaceCopy('不采用')}
      </Button>
      {canAdjust && !stale ? (
        <Button
          type={expanded ? 'default' : 'text'}
          size={expanded ? 'middle' : 'small'}
          disabled={disabled || draft?.disabled || Boolean(workspace.agentRequest)}
          onClick={() => {
            setDetailsId(undefined);
            setFeedbackId(proposal.proposalId);
          }}
        >
          {interfaceCopy('要求调整')}
        </Button>
      ) : null}
      {!stale ? (
        <Button
          size={expanded ? 'middle' : 'small'}
          type="primary"
          disabled={disabled}
          loading={review.busy === 'confirm'}
          onClick={() => void workspace.confirmOfficeProposal(proposal.proposalId)}
        >
          {interfaceCopy('采纳')}
        </Button>
      ) : null}
    </>
  );
  return placeReview(
    <section
      className={`office-conversation-review${stale ? ' is-stale' : ''}`}
      aria-label={interfaceCopy('AI 修改核对')}
      aria-live="polite"
    >
      <span className="office-conversation-review-icon" aria-hidden>
        <Sparkles size={23} />
      </span>
      <span className="office-conversation-review-copy">
        <strong>
          {stale
            ? interfaceCopy('AI 修改已过期')
            : reviewContainer
              ? interfaceCopy('AI 修改待确认')
              : interfaceCopy('局部修改待核对')}
        </strong>
        <small title={summary}>
          {reviewContainer ? summary : `${workspace.docFile?.name} · ${summary}`}
        </small>
      </span>
      {proposals.length > 1 || reviewContainer ? (
        <span
          className="office-conversation-review-pagination"
          aria-label={interfaceCopy('第 {{v0}} 个，共 {{v1}} 个提案', {
            v0: index + 1,
            v1: proposals.length
          })}
        >
          {proposals.length > 1 && (
            <Button
              type="text"
              size="small"
              aria-label={interfaceCopy('上一个待核对修改')}
              disabled={index === 0 || Boolean(review.busy)}
              onClick={() => selectProposal(Math.max(0, index - 1))}
              icon={<ChevronLeft size={14} />}
            />
          )}
          <small>
            {index + 1}/{proposals.length}
          </small>
          {proposals.length > 1 && (
            <Button
              type="text"
              size="small"
              aria-label={interfaceCopy('下一个待核对修改')}
              disabled={index === proposals.length - 1 || Boolean(review.busy)}
              onClick={() => selectProposal(Math.min(proposals.length - 1, index + 1))}
              icon={<ChevronRight size={14} />}
            />
          )}
        </span>
      ) : null}
      <div className="office-conversation-review-footer">
        <span className="office-conversation-review-tools">
          <Button
            type="text"
            size="small"
            className="office-conversation-review-locate"
            onClick={() => workspace.focusOfficeProposal(proposal.proposalId)}
            title={interfaceCopy('在文档中查看')}
            aria-label={interfaceCopy('在文档中查看')}
            icon={<FileSearch size={16} />}
          >
            {reviewContainer ? null : interfaceCopy('在文档中查看')}
          </Button>
          {reviewContainer ? (
            <>
              <Button type="text" size="small" onClick={() => setDetailsId(proposal.proposalId)}>
                {stale ? interfaceCopy('查看候选内容') : interfaceCopy('查看修改')}
              </Button>
              <Modal
                open={detailsId === proposal.proposalId}
                overlaySize="wide"
                rootClassName="office-float-modal"
                title={interfaceCopy('核对文档修改')}
                onCancel={() => setDetailsId(undefined)}
                footer={actions(true)}
                destroyOnHidden
              >
                <div className="office-review-details">
                  <dl className="office-document-metadata">
                    <dt>{interfaceCopy('文件')}</dt>
                    <dd>{workspace.docFile?.name}</dd>
                  </dl>
                  {details}
                </div>
              </Modal>
            </>
          ) : (
            <Popover
              trigger="click"
              placement="top"
              destroyOnHidden
              classNames={{ root: 'office-float-overlay office-ppt-proposal-popover' }}
              title={interfaceCopy('修改详情')}
              content={details}
            >
              <Button type="text" size="small">
                {stale
                  ? interfaceCopy('查看候选内容')
                  : changeCount
                    ? interfaceCopy('{{v0}} 处改动', { v0: changeCount })
                    : interfaceCopy('查看改动')}
              </Button>
            </Popover>
          )}
        </span>
        <span className="office-conversation-review-actions">{actions(false)}</span>
      </div>
      {canAdjust && (
        <OfficeProposalFeedback
          key={JSON.stringify([
            workspace.collaborationId,
            draft?.subjectId,
            review.documentId,
            proposal.proposalId,
            proposal.proposalDigest
          ])}
          review={review}
          proposal={proposal}
          name={workspace.docFile?.name ?? ''}
          annotations={workspace.annotations}
          capacity={maxAnnotations - workspace.annotations.length}
          pendingDraft={Boolean(workspace.agentRequest)}
          open={feedbackId === proposal.proposalId}
          onClose={() => setFeedbackId(undefined)}
          onStage={(created, originals) => {
            workspace.stageProposalFeedback(created, originals);
            setFeedbackId(undefined);
            void workspace.rejectOfficeProposal(proposal.proposalId, true);
          }}
        />
      )}
      {review.decision ? (
        <StatusNotice
          as="span"
          tone="info"
          className="office-conversation-review-decision"
          role="status"
          aria-label={interfaceCopy('提案处理结果')}
        >
          {review.decision}
        </StatusNotice>
      ) : null}
    </section>
  );
}

export function OfficePreviewSurface({
  agentEditing = true,
  registerCloseGuard,
  ...props
}: PreviewFile & {
  onLoadFailure?: (message: string) => void;
  onClose: () => void;
  docked?: boolean;
  agentEditing?: boolean;
  actionsContainer?: HTMLElement | null;
  registerCloseGuard?: (guard: (() => boolean | Promise<boolean>) | undefined) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const workspace = useContext(WorkspaceContext);
  return (
    <Suspense fallback={<ContentState layout="fill" busy title={interfaceCopy('加载中')} />}>
      <OfficeDocumentEditor
        {...props}
        attachmentId={props.documentId ? undefined : props.attachmentId}
        hideVersionInfo={Boolean(workspace)}
        onDocumentReady={workspace?.setResolvedDocumentId}
        onSelection={workspace?.setSelection}
        onRequestAgentEdit={agentEditing ? workspace?.requestAgentEdit : undefined}
        onRequestAgentEdits={agentEditing ? workspace?.requestAgentEdits : undefined}
        focusRequest={workspace?.focusRequest}
        collaborationId={workspace?.collaborationId}
        annotations={workspace?.annotations}
        submittedAnnotationIds={workspace?.submittedAnnotationIds}
        onAddModificationAnnotation={agentEditing ? workspace?.addAnnotation : undefined}
        onUpdateModificationAnnotation={agentEditing ? workspace?.updateAnnotation : undefined}
        onRebindModificationAnnotation={agentEditing ? workspace?.rebindAnnotation : undefined}
        onDeleteModificationAnnotation={agentEditing ? workspace?.deleteAnnotation : undefined}
        onConfirmModificationAnnotations={workspace?.resolveSubmittedAnnotations}
        onRejectModificationAnnotations={workspace?.discardSubmittedAnnotations}
        externalProposalReview={agentEditing && Boolean(workspace)}
        onProposalReviewStateChange={workspace?.setProposalReview}
        registerProposalReviewActions={workspace?.registerProposalReviewActions}
        registerCloseGuard={registerCloseGuard ?? workspace?.registerCloseGuard}
      />
    </Suspense>
  );
}
