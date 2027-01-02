import { officeVersion, savedRevision } from './officeVersions';
import { App } from '@keeco/components/basic';
import { officeTypingDraft, editingSheetCell, type Draft } from './officeTypingDraft';
import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import { withRequestDeadline } from '@keeco/shared/api/requestDeadline';
import {
  downloadOfficeAttachment,
  fetchOfficeCapabilities,
  invokeOffice,
  listOfficeProposals
} from '@keeco/plugins/documents/client/api/office';
import { isSourceDocumentFormat } from '@keeco/shared/domain/documentFormat';
import {
  type OfficeCapabilities,
  type OfficeCommand,
  type OfficeDocument,
  type OfficeOperation,
  type OfficeProposalSummary
} from '@keeco/shared/api/types/office';
import { useEditorDraft } from '@keeco/shared/pluginUI/editorDraftStorage';
import { pptTextCommands } from './officeTextEdit';
import { officeFailureMessage } from './officeFailureMessage';
import { stageWordCommands, wordSegmentCommand } from './officeWordEditing';
import { useOfficeWriter } from './OfficeWritingFeedback';
import {
  sheetCellInputValue,
  sheetColumnName,
  sheetReferenceRange,
  stageSheetCommands
} from './officeSheetEditing';
import { sheetCellPosition } from './officeSheetWindow';

export interface OfficeSource {
  attachmentId?: string;
  documentId?: string;
  name: string;
}
type Pending = { operation: OfficeOperation; input: Record<string, unknown>; key: string };

// These read-only plugin calls travel over POST, outside the shared GET deadline.
const POLL_READ_MS = 30_000;
function inspectRevision(
  input: { documentId: string; targetVersion?: number },
  pollSignal?: AbortSignal
) {
  return pollSignal
    ? withRequestDeadline(pollSignal, POLL_READ_MS, (signal) =>
        invokeOffice('inspect', input, undefined, signal)
      )
    : invokeOffice('inspect', input);
}

function cascadeNoticeText(
  entries: NonNullable<NonNullable<OfficeDocument['result']>['sheetDeletionCascade']>
): string {
  const labels = entries.map((entry) => {
    const kind = entry.kind === 'timeline' ? '时间线' : '切片器';
    return entry.name
      ? `「${entry.sheet}」上的${kind}「${entry.name}」`
      : `「${entry.sheet}」上的 1 个${kind}`;
  });
  return labels.length > 0 ? `已同时删除${labels.join('、')}（其数据源透视表随工作表删除）` : '';
}

function isDefinitiveStorageLimit(reason: unknown): boolean {
  return reason instanceof ApiError && apiProblemCode(reason) === 'document_state_limit';
}

type RecoveryDraft = {
  baseline: OfficeDocument;
  draft: Draft;
  pending?: Pending;
  acknowledged?: OfficeDocument;
  inFlight: Draft;
  sourceBaseline?: { version: number; digest: string };
  sourceRebasePending: boolean;
  sourceWindow?: OfficeDocument;
};

function canStageDuringSave(
  format: OfficeDocument['format'] | undefined,
  key: string,
  commands: OfficeCommand[],
  partialSource: boolean
): boolean {
  const types = (allowed: string[]) => commands.every((command) => allowed.includes(command.type));
  if (format === 'docx') {
    if (key.startsWith('word-selection-input:')) return types(['replaceParagraphRange']);
    if (key.startsWith('word-typing:'))
      return types(['setTextBody', 'setTextSegment', 'setRunStyle']);
    if (key.startsWith('word-segment:'))
      return Boolean(wordSegmentCommand(key, '')) && types(['setTextSegment']);
    if (key.startsWith('block:')) return types(['setTextBody']);
    if (key.startsWith('format:')) return types(['setParagraphStyle']);
    if (key.startsWith('run:')) return types(['setRunStyle']);
  }
  if (format === 'xlsx') {
    if (key.startsWith('cell:')) return types(['setTableCell', 'setCellFormula', 'setRangeValues']);
    if (key.startsWith('cell-format:')) return types(['setCellStyle']);
    if (key.startsWith('range-format:')) return types(['setRangeStyle']);
    if (key.startsWith('paste:')) return types(['setRangeValues']);
  }
  if (format === 'pptx' && key.startsWith('text:'))
    return types(['replaceTextRange', 'setTextBody']);
  if (isSourceDocumentFormat(format) && key === 'source-window' && !partialSource)
    return types(['patchSourceRange']);
  return false;
}

function inspectedSheetCell(document: OfficeDocument | undefined, sheetId: string, cell: string) {
  const sheet = document?.result?.inspect?.sheets?.find((item) => item.sheetId === sheetId);
  return sheet?.cells.find((item) => item.cell.toUpperCase() === cell.toUpperCase());
}

function rangeCommandCellValue(
  command: OfficeCommand,
  sheetId: string,
  pos: { row: number; column: number } | undefined
): { value: unknown } | undefined {
  if (command.type !== 'setRangeValues' || command.sheetId !== sheetId || !pos) return undefined;
  const bounds = sheetReferenceRange(String(command.range));
  if (
    !bounds ||
    pos.row < bounds.top ||
    pos.row > bounds.bottom ||
    pos.column < bounds.left ||
    pos.column > bounds.right
  )
    return undefined;
  const row = Array.isArray(command.values)
    ? (command.values as unknown[][])[pos.row - bounds.top]
    : undefined;
  return { value: Array.isArray(row) ? row[pos.column - bounds.left] : undefined };
}

function pendingWritesFormula(commands: unknown, sheetId: string, cell: string): boolean {
  if (!Array.isArray(commands)) return false;
  const pos = sheetCellPosition(cell);
  const target = cell.toUpperCase();
  let writesFormula = false;
  for (const command of commands as OfficeCommand[]) {
    if (command.sheetId !== sheetId) continue;
    if (command.type === 'setCellFormula' && String(command.cell).toUpperCase() === target) {
      writesFormula = true;
    } else if (command.type === 'setTableCell' && String(command.cell).toUpperCase() === target) {
      writesFormula = false;
    } else {
      const cellEntry = rangeCommandCellValue(command, sheetId, pos);
      if (cellEntry) {
        if (cellEntry.value === null) writesFormula = false;
        else if (
          command.parseFormulas &&
          typeof cellEntry.value === 'string' &&
          cellEntry.value.startsWith('=')
        )
          writesFormula = true;
      }
    }
  }
  return writesFormula;
}

function hasCellClearBeforeWrite(
  commands: OfficeCommand[],
  sheetId: string,
  cell: string
): boolean {
  const pos = sheetCellPosition(cell);
  const target = cell.toUpperCase();
  for (const command of commands) {
    if (
      (command.type === 'setTableCell' || command.type === 'setCellFormula') &&
      command.sheetId === sheetId &&
      String(command.cell).toUpperCase() === target
    )
      return false;
    const entry = rangeCommandCellValue(command, sheetId, pos);
    if (entry) return entry.value === null;
  }
  return false;
}

function stagedCoversCell(
  staged: Record<string, OfficeCommand[]>,
  sheetId: string,
  cell: string
): boolean {
  const target = cell.toUpperCase();
  if (staged[`cell:${sheetId}:${cell}`]?.length || staged[`cell:${sheetId}:${target}`]?.length)
    return true;
  const pos = sheetCellPosition(target);
  if (!pos) return false;
  const pastePrefix = `paste:${sheetId}:`;
  return Object.entries(staged).some(([entryKey, commands]) => {
    if (!entryKey.startsWith(pastePrefix) || !commands.length) return false;
    const bounds = sheetReferenceRange(entryKey.slice(pastePrefix.length));
    return Boolean(
      bounds &&
      pos.row >= bounds.top &&
      pos.row <= bounds.bottom &&
      pos.column >= bounds.left &&
      pos.column <= bounds.right
    );
  });
}

function pruneFormulaClears(
  clears: readonly string[] | undefined,
  view: OfficeDocument,
  staged: Record<string, OfficeCommand[]>
): string[] | undefined {
  if (!clears?.length) return undefined;
  const next = clears.filter((entry) => {
    const colon = entry.indexOf(':');
    if (colon <= 0) return false;
    const sheetId = entry.slice(0, colon);
    const cell = entry.slice(colon + 1);
    if (!stagedCoversCell(staged, sheetId, cell)) return false;
    const inspected = inspectedSheetCell(view, sheetId, cell);
    return inspected ? Boolean(inspected.formula) : true;
  });
  return next.length ? [...new Set(next)] : undefined;
}

function stageSheetDraft(
  previous: Draft,
  key: string,
  commands: OfficeCommand[],
  committing: unknown,
  editingDuringSave: boolean
): { staged: Record<string, OfficeCommand[]>; formulaClears?: string[] } {
  const clears = new Set(previous.formulaClears ?? []);
  let nextCommands = commands;
  if (!commands.length) {
    if (!editingDuringSave) {
      if (key.startsWith('cell:')) {
        const [, sheetId, cell] = key.split(':');
        if (sheetId && cell) clears.delete(`${sheetId}:${cell.toUpperCase()}`);
      } else if (key.startsWith('paste:') || key.startsWith('clear:')) {
        const firstColon = key.indexOf(':');
        const secondColon = key.indexOf(':', firstColon + 1);
        const sheetId = secondColon > firstColon ? key.slice(firstColon + 1, secondColon) : '';
        const bounds =
          secondColon > firstColon ? sheetReferenceRange(key.slice(secondColon + 1)) : undefined;
        if (sheetId && bounds) {
          for (const entry of [...clears]) {
            if (!entry.startsWith(`${sheetId}:`)) continue;
            const pos = sheetCellPosition(entry.slice(sheetId.length + 1));
            if (
              pos &&
              pos.row >= bounds.top &&
              pos.row <= bounds.bottom &&
              pos.column >= bounds.left &&
              pos.column <= bounds.right
            )
              clears.delete(entry);
          }
        }
      }
    }
  } else if (key.startsWith('cell:')) {
    const [, sheetId, cell] = key.split(':');
    if (sheetId && cell) {
      const coordKey = `${sheetId}:${cell.toUpperCase()}`;
      if (editingDuringSave && pendingWritesFormula(committing, sheetId, cell))
        clears.add(coordKey);
      if (
        commands.some((command) => command.type === 'setTableCell') &&
        !hasCellClearBeforeWrite(commands, sheetId, cell) &&
        clears.has(coordKey)
      ) {
        nextCommands = [
          { type: 'setRangeValues', sheetId, range: cell, values: [[null]] },
          ...commands
        ];
      }
    }
  } else if (key.startsWith('paste:')) {
    const firstColon = key.indexOf(':');
    const secondColon = key.indexOf(':', firstColon + 1);
    if (secondColon > firstColon) {
      const sheetId = key.slice(firstColon + 1, secondColon);
      const cleared = new Set<string>();
      const prepends: OfficeCommand[] = [];
      for (const command of commands) {
        if (
          command.type !== 'setRangeValues' ||
          command.sheetId !== sheetId ||
          !Array.isArray(command.values)
        )
          continue;
        const bounds = sheetReferenceRange(String(command.range));
        if (!bounds) continue;
        for (let row = bounds.top; row <= bounds.bottom; row++) {
          const rowValues = (command.values as unknown[][])[row - bounds.top];
          if (!Array.isArray(rowValues)) continue;
          for (let column = bounds.left; column <= bounds.right; column++) {
            const coord = `${sheetColumnName(column)}${row}`;
            const coordKey = `${sheetId}:${coord}`;
            if (editingDuringSave && pendingWritesFormula(committing, sheetId, coord))
              clears.add(coordKey);
            const cellValue = rowValues[column - bounds.left];
            if (cellValue === null) cleared.add(coord);
            if (cellValue == null || cleared.has(coord)) continue;
            const isFormulaCell =
              Boolean(command.parseFormulas) &&
              typeof cellValue === 'string' &&
              cellValue.startsWith('=');
            if (!isFormulaCell && clears.has(coordKey)) {
              cleared.add(coord);
              prepends.push({ type: 'setRangeValues', sheetId, range: coord, values: [[null]] });
            }
          }
        }
      }
      if (prepends.length) nextCommands = [...prepends, ...commands];
    }
  }
  const staged = stageSheetCommands(previous.staged, key, nextCommands);
  return {
    staged,
    ...(clears.size ? { formulaClears: [...clears] } : {})
  };
}

function cellValueCommands(
  key: string,
  value: string,
  document: OfficeDocument | undefined
): OfficeCommand[] {
  const [, sheetId, cell] = key.split(':');
  if (value === '') return [{ type: 'setRangeValues', sheetId, range: cell, values: [[null]] }];
  if (value.startsWith('='))
    return [{ type: 'setCellFormula', sheetId, cell, formula: value.slice(1) }];
  const inspected = inspectedSheetCell(document, sheetId, cell);
  const preserveText =
    inspected && !inspected.formula && inspected.rawValue !== undefined
      ? inspected.rawValue !== value
      : value.length >= 16;
  const typed = preserveText ? value : sheetCellInputValue(value);
  return [
    {
      type: 'setTableCell',
      sheetId,
      cell,
      ...(typeof typed === 'number' ? { number: typed } : { value: typed })
    }
  ];
}

/** Only the native plugin commits bytes. */
export function useOfficeSession(source: OfficeSource) {
  const { modal } = App.useApp();
  const { store, error: recoveryError } = useEditorDraft<RecoveryDraft>();
  const [recovered, setRecovered] = useState(false);
  const recoveryReady = useRef(false);
  const recoveryOwner = useRef(store);
  const recoveryPredecessor = useRef<
    { store: typeof store; resource: string; targetScope: string | undefined } | undefined
  >(undefined);
  const recoverySourceWindow = useRef<OfficeDocument | undefined>(undefined);
  const [document, setDocument] = useState<OfficeDocument>();
  const activeWriter = useOfficeWriter(document?.documentId);
  const writer =
    activeWriter?.format && activeWriter.format !== document?.format ? undefined : activeWriter;
  const activeRun = useRef(writer?.runId);
  activeRun.current = writer?.runId;
  const [autoSave, setAutoSave] = useState(true);
  const typingRun = useRef<{ id: string; lastTyped: number; blocked?: boolean } | undefined>(
    undefined
  );
  const [composing, setComposing] = useState(false);
  const composition = useRef<{ refresh: boolean } | undefined>(undefined);
  const [staged, setStaged] = useState<Record<string, OfficeCommand[]>>({});
  const [values, setValues] = useState<Record<string, string>>({});
  const [formulaClears, setFormulaClears] = useState<string[] | undefined>(undefined);
  const draft = useRef<Draft>({ staged: {}, values: {} });
  const draftPast = useRef<Draft[]>([]);
  const draftFuture = useRef<Draft[]>([]);
  const undoVersions = useRef<number[]>([]);
  const redoVersions = useRef<number[]>([]);
  const localHistoryHead = useRef<number | undefined>(undefined);
  const redoHistoryHead = useRef<number | undefined>(undefined);
  const [, refreshHistory] = useState(0);
  draft.current = { staged, values, ...(formulaClears?.length ? { formulaClears } : {}) };
  const [proposals, setProposals] = useState<OfficeProposalSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [layoutNotice, setLayoutNotice] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const refreshOwner = useRef<object | undefined>(undefined);
  const [conflict, setConflict] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [awaitingRefresh, setAwaitingRefresh] = useState(false);
  const [sourceRebasePending, setSourceRebasePending] = useState(false);
  const [retry, setRetry] = useState(0);
  const [capabilities, setCapabilities] = useState<OfficeCapabilities>();
  const current = useRef(document);
  const dirty =
    !awaitingRefresh &&
    (sourceRebasePending || Object.values(staged).some((commands) => commands.length > 0));
  const dirtyRef = useRef(dirty);
  const pending = useRef<Pending | undefined>(undefined);
  const committingCommands = useRef<unknown>(undefined);
  const stagedSourceBaseline = useRef<{ version: number; digest: string } | undefined>(undefined);
  const acknowledged = useRef<OfficeDocument | undefined>(undefined);
  const requestLock = useRef(false);
  const activeOperation = useRef<OfficeOperation | undefined>(undefined);
  const inFlightEdits = useRef<Draft>({ staged: {}, values: {} });
  const sourceRebasePendingRef = useRef(false);
  const mounted = useRef(true);
  const generation = useRef(0);
  const openIdentity = useRef({ id: '', key: '' });
  current.current = document;
  dirtyRef.current = dirty;
  const recoveryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const persistDraft = useCallback(() => {
    clearTimeout(recoveryTimer.current);
    recoveryTimer.current = undefined;
    const baseline = current.current;
    if (!recoveryReady.current || recoveryOwner.current !== store || !baseline) return false;
    const hasDraft = Object.values(draft.current.staged).some((commands) => commands.length);
    const saved = store.write(
      `office:${baseline.documentId}`,
      hasDraft || pending.current || acknowledged.current
        ? {
            baseline,
            draft: draft.current,
            pending: pending.current,
            acknowledged: acknowledged.current,
            inFlight: inFlightEdits.current,
            sourceBaseline: stagedSourceBaseline.current,
            sourceRebasePending: sourceRebasePendingRef.current,
            sourceWindow: recoverySourceWindow.current
          }
        : undefined
    );
    const previous = recoveryPredecessor.current;
    if (
      saved &&
      previous &&
      previous.targetScope === store.scope &&
      previous.store.write(previous.resource)
    )
      recoveryPredecessor.current = undefined;
    return saved;
  }, [store]);
  const schedulePersistDraft = useCallback(() => {
    // Native text and in-memory drafts update synchronously. Serializing the
    // whole inspected document belongs outside the key event; throttle rather
    // than debounce so continuous typing still gets bounded recovery writes.
    recoveryTimer.current ??= setTimeout(persistDraft, 150);
  }, [persistDraft]);
  useEffect(() => {
    schedulePersistDraft();
  }, [schedulePersistDraft, staged, values, formulaClears]);
  // Identity, receipts and save outcomes are recovery boundaries, not typing.
  // Flush them immediately, including a save completing after scope admission.
  useEffect(() => {
    persistDraft();
  }, [persistDraft, document, busy, uncertain, awaitingRefresh]);
  useEffect(() => {
    const flush = () => {
      persistDraft();
    };
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    const onVisibility = () => {
      if (window.document.visibilityState === 'hidden') flush();
    };
    window.document.addEventListener('visibilitychange', onVisibility);
    return () => {
      // Closing a tab or changing its recovery owner must flush the old scope.
      flush();
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
      window.document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [persistDraft]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      committingCommands.current = undefined;
    };
  }, []);
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (dirtyRef.current || pending.current) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Theme palettes, layouts and technique guides come from the native plugin's
  // capabilities view; a failed read only costs the enriched pickers.
  useEffect(() => {
    let active = true;
    void fetchOfficeCapabilities()
      .then((view) => {
        if (active) setCapabilities(view);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const accept = useCallback(
    (view: OfficeDocument, resumed: Draft = { staged: {}, values: {} }) => {
      setRecovered(false);
      const previous = current.current;
      const nextFormulaClears = pruneFormulaClears(resumed.formulaClears, view, resumed.staged);
      const nextDraft: Draft = {
        staged: resumed.staged,
        values: resumed.values,
        ...(nextFormulaClears ? { formulaClears: nextFormulaClears } : {})
      };
      current.current = view;
      dirtyRef.current = Object.values(resumed.staged).some((commands) => commands.length > 0);
      if (!dirtyRef.current) typingRun.current = undefined;
      setDocument(view);
      setStaged(resumed.staged);
      setValues(resumed.values);
      setFormulaClears(nextFormulaClears);
      draft.current = nextDraft;
      draftPast.current = [];
      draftFuture.current = [];
      setError('');
      setRefreshError('');
      setConflict(false);
      setUncertain(false);
      setAwaitingRefresh(false);
      const rebaseSource =
        isSourceDocumentFormat(view.format) && Boolean(resumed.staged['source-window']);
      dirtyRef.current ||= rebaseSource;
      sourceRebasePendingRef.current = rebaseSource;
      setSourceRebasePending(rebaseSource);
      acknowledged.current = undefined;
      committingCommands.current = undefined;
      stagedSourceBaseline.current = undefined;
      recoverySourceWindow.current = undefined;
      persistDraft();
      if (previous?.documentId !== view.documentId || previous?.version !== view.version)
        window.dispatchEvent(
          new CustomEvent('office-document-updated', {
            detail: { documentId: view.documentId, version: view.version }
          })
        );
    },
    [persistDraft]
  );

  useEffect(() => {
    const id = source.documentId || source.attachmentId || '';
    if (
      store !== recoveryOwner.current &&
      store.continuationFrom &&
      store.continuationFrom === recoveryOwner.current.scope &&
      recoveryReady.current &&
      current.current &&
      openIdentity.current.id === id
    ) {
      // Admission changed the workspace owner, not this editing session. Keep
      // the DOM, undo history and in-flight receipt while rebinding recovery.
      recoveryPredecessor.current = {
        store: recoveryOwner.current,
        resource: `office:${current.current.documentId}`,
        targetScope: store.scope
      };
      recoveryOwner.current = store;
      persistDraft();
      return;
    }
    const requestGeneration = ++generation.current;
    if (openIdentity.current.id && openIdentity.current.id !== id) {
      persistDraft();
      current.current = undefined;
      draft.current = { staged: {}, values: {} };
      dirtyRef.current = false;
      pending.current = undefined;
      acknowledged.current = undefined;
      inFlightEdits.current = { staged: {}, values: {} };
      committingCommands.current = undefined;
      requestLock.current = false;
      activeOperation.current = undefined;
      setDocument(undefined);
      setStaged({});
      setValues({});
      setProposals([]);
      setBusy('');
    }
    typingRun.current = undefined;
    refreshOwner.current = undefined;
    setRefreshing(false);
    setRefreshError('');
    recoveryPredecessor.current = undefined;
    recoveryReady.current = false;
    setRecovered(false);
    undoVersions.current = [];
    redoVersions.current = [];
    queued.current.clear();
    let active = true;
    setLoading(true);
    setError('');
    if (openIdentity.current.id !== id)
      openIdentity.current = { id, key: createClientCorrelationToken() };
    void (async () => {
      const opened = source.documentId
        ? { documentId: source.documentId }
        : await invokeOffice(
            'open',
            { attachmentId: source.attachmentId },
            openIdentity.current.key
          );
      // An idempotent open receipt can describe revision 1 forever. Never use
      // that receipt as the current editable model after a save or a reopen.
      const view = await invokeOffice('inspect', { documentId: opened.documentId });
      if (!active || generation.current !== requestGeneration) return;
      if (view.documentId !== opened.documentId) throw new Error('office_document_changed');
      const recoveredDraft = store.read(`office:${view.documentId}`);
      if (recoveredDraft) {
        const { baseline, draft: savedDraft } = recoveredDraft;
        if (
          baseline?.documentId !== view.documentId ||
          !Number.isSafeInteger(baseline.version) ||
          typeof baseline.digest !== 'string' ||
          !savedDraft?.staged ||
          !savedDraft.values ||
          Object.values(savedDraft.staged).some((commands) => !Array.isArray(commands))
        )
          throw new Error('本地草稿无法读取，恢复记录已保留。');
        if (recoveredDraft.acknowledged) {
          if (view.version < recoveredDraft.acknowledged.version)
            throw new Error('保存结果尚未载入，恢复草稿已保留，请重试。');
          const newer =
            view.version > recoveredDraft.acknowledged.version &&
            Object.values(recoveredDraft.inFlight.staged).some((commands) => commands.length);
          accept(newer ? baseline : view, recoveredDraft.inFlight);
          if (newer) {
            sourceRebasePendingRef.current = false;
            setSourceRebasePending(false);
            setConflict(true);
            setError('上次保存已完成，但服务器之后又有更新。后续未保存草稿已恢复，请核对后继续。');
          }
        } else {
          accept(baseline, savedDraft);
          recoverySourceWindow.current = recoveredDraft.sourceWindow;
          pending.current = recoveredDraft.pending;
          inFlightEdits.current = recoveredDraft.inFlight;
          stagedSourceBaseline.current = recoveredDraft.sourceBaseline;
          sourceRebasePendingRef.current = recoveredDraft.sourceRebasePending;
          setSourceRebasePending(recoveredDraft.sourceRebasePending);
          if (pending.current) {
            setUncertain(true);
            setError('已恢复草稿，上次保存结果尚未确认。请重试同一操作以核对结果。');
          } else if (view.version !== baseline.version || view.digest !== baseline.digest) {
            setConflict(true);
            setError(
              '已恢复未保存草稿，但服务器内容已有更新。草稿和原始版本均已保留，请核对后继续。'
            );
          }
        }
        // Restored edits form one local undo step; undo must not revert a
        // committed server revision merely because in-memory history is empty.
        if (dirtyRef.current) draftPast.current = [{ staged: {}, values: {} }];
        setRecovered(true);
      } else accept(view);
      recoveryOwner.current = store;
      recoveryReady.current = true;
      persistDraft();
    })()
      .catch((reason) => {
        if (active) setError(officeFailureMessage(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [source.attachmentId, source.documentId, retry, accept, store, persistDraft]);

  const rebaseDraft = useCallback(
    (baseline: OfficeDocument, view: OfficeDocument) => {
      if (typingRun.current?.blocked) return;
      const next =
        typingRun.current &&
        typingRun.current.id === activeRun.current &&
        view.version > baseline.version
          ? officeTypingDraft(baseline, draft.current, view)
          : undefined;
      if (next && !next.conflict) {
        accept(view, next.draft);
        if (dirtyRef.current) draftPast.current = [{ staged: {}, values: {} }];
        return;
      }
      if (typingRun.current) typingRun.current.blocked = true;
      setConflict(true);
      setError(next?.conflict ?? '服务器内容已有更新，本地草稿和原始版本已保留，请核对后继续。');
    },
    [accept]
  );

  const acceptSaved = useCallback(
    async (receipt: OfficeDocument, latest: OfficeDocument, pollSignal?: AbortSignal) => {
      if (
        latest.documentId !== receipt.documentId ||
        latest.version < receipt.version ||
        (latest.version === receipt.version && latest.digest !== receipt.digest)
      )
        throw new Error('刚保存的内容尚未载入，请稍后重试。');
      let view = latest;
      // Keystrokes entered during a save belong to the acknowledged version. A newer
      // agent revision must pass the same checks as an ordinary refresh.
      if (
        (latest.format === 'docx' || typingRun.current) &&
        latest.version > receipt.version &&
        Object.keys(inFlightEdits.current.staged).length
      ) {
        view = await inspectRevision(
          { documentId: receipt.documentId, targetVersion: receipt.version },
          pollSignal
        );
        if (
          view.documentId !== receipt.documentId ||
          view.version !== receipt.version ||
          view.digest !== receipt.digest
        )
          throw new Error('刚保存的内容尚未载入，请稍后重试。');
      }
      if (pollSignal?.aborted || !mounted.current || acknowledged.current !== receipt) return;
      let resumed = inFlightEdits.current;
      if (view.format === 'pptx' && typingRun.current && Object.keys(resumed.staged).length) {
        // The next range and expected text refer to the acknowledged shape, not
        // the pre-save version still on screen as the user continued typing.
        const rebound = officeTypingDraft(view, resumed);
        if (!rebound || rebound.missing) throw new Error('无法确认文本框位置，草稿已保留。');
        resumed = rebound.draft;
      }
      inFlightEdits.current = { staged: {}, values: {} };
      accept(view, resumed);
      if (view !== latest) {
        if (dirtyRef.current) rebaseDraft(view, latest);
        else accept(latest);
      }
    },
    [accept, rebaseDraft]
  );

  const refresh = useCallback(
    async (pollSignal?: AbortSignal) => {
      const baseline = current.current;
      if (!baseline || requestLock.current || pending.current) return;
      const deferForComposition = () => {
        if (!composition.current) return false;
        composition.current.refresh = true;
        return true;
      };
      if (deferForComposition()) return;
      const requestGeneration = generation.current;
      const owner = {};
      refreshOwner.current = owner;
      setRefreshing(true);
      try {
        const view = await inspectRevision({ documentId: baseline.documentId }, pollSignal);
        if (
          pollSignal?.aborted ||
          !mounted.current ||
          generation.current !== requestGeneration ||
          refreshOwner.current !== owner ||
          current.current?.documentId !== baseline.documentId ||
          current.current?.version !== baseline.version ||
          requestLock.current
        )
          return;
        if (view.documentId !== baseline.documentId) throw new Error('office_document_changed');
        setRefreshError('');
        if (deferForComposition()) return;
        if (acknowledged.current) {
          await acceptSaved(acknowledged.current, view, pollSignal);
          return;
        }
        if (view.version < baseline.version) return;
        if (view.version !== baseline.version || view.digest !== baseline.digest) {
          if (dirtyRef.current) rebaseDraft(baseline, view);
          else accept(view);
        }
      } catch (reason) {
        if (
          !pollSignal?.aborted &&
          mounted.current &&
          generation.current === requestGeneration &&
          refreshOwner.current === owner
        )
          setRefreshError('暂时无法检查文档更新，当前内容和未保存修改仍保留。');
        throw reason;
      } finally {
        if (
          mounted.current &&
          generation.current === requestGeneration &&
          refreshOwner.current === owner
        )
          setRefreshing(false);
      }
    },
    [accept, acceptSaved, rebaseDraft]
  );

  // Proposals are discovered while an agent is working; no reopen required.
  const pollVersion = writer ? undefined : document?.version;
  useEffect(() => {
    if (!document) return;
    let polling: AbortController | undefined;
    const stopPoll = () => {
      polling?.abort();
      polling = undefined;
    };
    const poll = async () => {
      if (window.document.visibilityState === 'hidden') return stopPoll();
      if (polling) return;
      const request = new AbortController();
      polling = request;
      try {
        await Promise.allSettled([
          withRequestDeadline(request.signal, POLL_READ_MS, (signal) =>
            listOfficeProposals(document.documentId, signal)
          ).then((queue) => {
            if (polling === request) setProposals(queue);
          }),
          refresh(request.signal)
        ]);
      } finally {
        if (polling === request) polling = undefined;
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 10000);
    window.addEventListener('focus', poll);
    window.document.addEventListener('visibilitychange', poll);
    const onDocumentUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ documentId: string; version?: number }>).detail;
      if (detail?.documentId !== document.documentId) return;
      if (
        detail.version !== undefined &&
        current.current?.version !== undefined &&
        detail.version <= current.current.version
      )
        return;
      // A Collaboration receipt is an explicit revision signal. Read Document
      // immediately even if the proposal endpoint is unavailable or the tab is hidden.
      void refresh().catch(() => undefined);
    };
    window.addEventListener('office-document-updated', onDocumentUpdated);
    return () => {
      stopPoll();
      window.clearInterval(timer);
      window.removeEventListener('focus', poll);
      window.document.removeEventListener('visibilitychange', poll);
      window.removeEventListener('office-document-updated', onDocumentUpdated);
    };
  }, [document?.documentId, pollVersion, refresh]);

  const stage = (
    key: string,
    commands: OfficeCommand[],
    value?: string | Record<string, string>
  ) => {
    const editingDuringSave =
      requestLock.current &&
      activeOperation.current === 'transact' &&
      canStageDuringSave(
        current.current?.format,
        key,
        commands,
        Boolean(current.current?.result?.inspect?.partial)
      );
    if (
      (requestLock.current && !editingDuringSave) ||
      uncertain ||
      conflict ||
      (acknowledged.current && !editingDuringSave)
    )
      return;
    setRecovered(false);
    // A user may type back to the old inspected text while an earlier value
    // is being saved. That is still a new edit relative to the in-flight revision.
    const effectiveCommands =
      editingDuringSave && !commands.length && typeof value === 'string'
        ? key.startsWith('word-segment:')
          ? [wordSegmentCommand(key, value)!]
          : key.startsWith('block:')
            ? [{ type: 'setTextBody' as const, blockId: key.slice('block:'.length), text: value }]
            : key.startsWith('cell:')
              ? cellValueCommands(key, value, current.current)
              : commands
        : commands;
    const wasDirty = Object.values(draft.current.staged).some((items) => items.length > 0);
    draftPast.current = [...draftPast.current.slice(-39), draft.current];
    draftFuture.current = [];
    redoVersions.current = [];
    const applyStage = (previous: Draft): Draft => {
      const nextValues = {
        ...previous.values,
        ...(typeof value === 'string' ? { [key]: value } : (value ?? {}))
      };
      if (current.current?.format === 'docx') {
        return {
          staged: stageWordCommands(
            previous.staged,
            key,
            effectiveCommands,
            typeof value === 'string' ? value : undefined
          ),
          values: nextValues
        };
      }
      if (current.current?.format === 'xlsx') {
        const sheetResult = stageSheetDraft(
          previous,
          key,
          effectiveCommands,
          committingCommands.current,
          editingDuringSave
        );
        return {
          staged: sheetResult.staged,
          values: nextValues,
          ...(sheetResult.formulaClears ? { formulaClears: sheetResult.formulaClears } : {})
        };
      }
      const ordered = { ...previous.staged };
      delete ordered[key];
      return {
        staged: { ...ordered, [key]: effectiveCommands },
        values: nextValues,
        ...(previous.formulaClears?.length ? { formulaClears: previous.formulaClears } : {})
      };
    };
    const next = applyStage(draft.current);
    const nextDirty = Object.values(next.staged).some((items) => items.length > 0);
    if (!wasDirty)
      typingRun.current = writer ? { id: writer.runId, lastTyped: Date.now() } : undefined;
    if (!nextDirty && !editingDuringSave) typingRun.current = undefined;
    if (typingRun.current) typingRun.current.lastTyped = Date.now();
    if (isSourceDocumentFormat(current.current?.format)) {
      if (!wasDirty && nextDirty && current.current)
        stagedSourceBaseline.current = {
          version: current.current.version,
          digest: current.current.digest
        };
      if (!nextDirty) stagedSourceBaseline.current = undefined;
    }
    draft.current = next;
    dirtyRef.current = nextDirty || sourceRebasePendingRef.current;
    setStaged(next.staged);
    setValues(next.values);
    setFormulaClears(next.formulaClears);
    if (editingDuringSave) {
      inFlightEdits.current = applyStage(inFlightEdits.current);
    }
    schedulePersistDraft();
  };

  const rebaseSource = (
    version: number,
    digest: string,
    commands: OfficeCommand[],
    value: string
  ): boolean => {
    if (
      !sourceRebasePendingRef.current ||
      requestLock.current ||
      current.current?.version !== version ||
      current.current.digest !== digest
    )
      return false;
    stage('source-window', commands, value);
    stagedSourceBaseline.current = commands.length ? { version, digest } : undefined;
    sourceRebasePendingRef.current = false;
    setSourceRebasePending(false);
    dirtyRef.current = commands.length > 0;
    return true;
  };

  // Real-time editing (WPS-style): every finished gesture commits its own
  // atomic revision immediately. Commands fired while a request is in flight
  // queue per key and the newest one wins, so rapid clicks never pile up.
  const queued = useRef(new Map<string, { commands: OfficeCommand[]; value?: string }>());
  const applyRef = useRef<(key: string, commands: OfficeCommand[], value?: string) => void>(
    () => {}
  );
  const drainQueue = () => {
    while (queued.current.size) {
      const [key, queuedEdit] = queued.current.entries().next().value!;
      queued.current.delete(key);
      let commands = queuedEdit.commands;
      if (key.startsWith('text:') && queuedEdit.value !== undefined) {
        const element = current.current?.result?.inspect?.slides
          ?.flatMap((slide) => slide.elements ?? [])
          .find((item) => item.elementId === key.slice('text:'.length));
        if (!element) {
          const remaining = new Map([[key, queuedEdit], ...queued.current]);
          setStaged((previous) => ({
            ...previous,
            ...Object.fromEntries(
              [...remaining].map(([draftKey, item]) => [draftKey, item.commands])
            )
          }));
          dirtyRef.current = true;
          queued.current.clear();
          setConflict(true);
          setError('此幻灯片元素已被更改，本地文字已保留。请核对后再保存。');
          return;
        }
        commands = pptTextCommands(element, queuedEdit.value);
      }
      if (!commands.length) continue;
      applyRef.current(key, commands, queuedEdit.value);
      return;
    }
  };
  const apply = (
    key: string,
    commands: OfficeCommand[],
    value?: string,
    expected?: { version: number; digest: string }
  ): Promise<boolean> | undefined => {
    const baseline = current.current;
    if (!baseline || conflict || uncertain || awaitingRefresh || acknowledged.current)
      return undefined;
    if (
      expected &&
      (baseline.version !== expected.version ||
        baseline.digest !== expected.digest ||
        requestLock.current ||
        pending.current)
    )
      return Promise.resolve(false);
    if (writer && baseline.format === 'pptx' && !expected) {
      if (
        key.startsWith('text:') &&
        typeof value === 'string' &&
        canStageDuringSave('pptx', key, commands, false)
      ) {
        stage(key, commands, value);
        return;
      }
      if (dirtyRef.current) {
        if (requestLock.current || pending.current) return Promise.resolve(false);
        return run('transact', { commands });
      }
    }
    draft.current = {
      staged: { ...draft.current.staged, [key]: commands },
      values: { ...draft.current.values, ...(value === undefined ? {} : { [key]: value }) }
    };
    dirtyRef.current = true;
    setStaged(draft.current.staged);
    setValues(draft.current.values);
    persistDraft();
    if (requestLock.current || pending.current) {
      queued.current.set(key, { commands, value });
      inFlightEdits.current.staged[key] = commands;
      if (value !== undefined) inFlightEdits.current.values[key] = value;
      persistDraft();
      return undefined;
    }
    return (async () => {
      const saved = await execute({
        operation: 'transact',
        input: {
          documentId: baseline.documentId,
          commands,
          baseVersion: expected?.version ?? baseline.version,
          baseDigest: expected?.digest ?? baseline.digest
        },
        key: createClientCorrelationToken()
      });
      if (current.current?.documentId !== baseline.documentId) return false;
      if (!saved && !pending.current) {
        setStaged((previous) => ({ ...previous, [key]: commands }));
        dirtyRef.current = true;
      }
      if (saved) drainQueue();
      else if (!pending.current) {
        setStaged((previous) => ({
          ...previous,
          ...Object.fromEntries(
            [...queued.current].map(([queuedKey, item]) => [queuedKey, item.commands])
          )
        }));
        queued.current.clear();
      }
      return saved;
    })();
  };
  applyRef.current = apply;

  const execute = async (request: Pending): Promise<boolean> => {
    if (requestLock.current) return false;
    const baseline = current.current;
    if (!baseline || request.input.documentId !== baseline.documentId) return false;
    const requestGeneration = generation.current;
    let priorVersion = baseline?.version;
    let editConflict: string | undefined;
    const submitted = typingRun.current ? Object.values(draft.current.staged).flat() : [];
    const resumingPending = pending.current?.key === request.key;
    requestLock.current = true;
    activeOperation.current = request.operation;
    if (!resumingPending) {
      // Remaining real-time gestures must survive a refresh while this receipt
      // is pending, including gestures queued before the current request.
      inFlightEdits.current = {
        staged: Object.fromEntries([...queued.current].map(([key, edit]) => [key, edit.commands])),
        values: Object.fromEntries(
          [...queued.current].flatMap(([key, edit]) =>
            edit.value === undefined ? [] : [[key, edit.value]]
          )
        )
      };
    }
    pending.current = request;
    committingCommands.current = request.input.commands;
    persistDraft();
    setBusy(request.operation);
    setError('');
    setLayoutNotice('');
    try {
      const submit = async () => {
        try {
          return await invokeOffice(request.operation, request.input, request.key);
        } catch (reason) {
          const unknown =
            !isDefinitiveStorageLimit(reason) &&
            (!(reason instanceof ApiError) || reason.status === 0 || reason.status >= 500);
          if (!unknown || requestGeneration !== generation.current) throw reason;
          // The same persisted receipt resolves a lost response without duplicating the edit.
          return invokeOffice(request.operation, request.input, request.key);
        }
      };
      let result: OfficeDocument;
      try {
        result = await submit();
      } catch (reason) {
        if (
          !(reason instanceof ApiError) ||
          reason.status !== 409 ||
          apiProblemCode(reason) !== 'version_conflict' ||
          !typingRun.current ||
          typingRun.current.blocked ||
          typingRun.current.id !== activeRun.current ||
          request.operation !== 'transact' ||
          !Array.isArray(request.input.commands) ||
          request.input.commands.length !== submitted.length ||
          !request.input.commands.every((command, index) => command === submitted[index])
        )
          throw reason;
        const latest = await invokeOffice('inspect', { documentId: baseline.documentId }).catch(
          () => undefined
        );
        if (
          !latest ||
          latest.version <= baseline.version ||
          typingRun.current?.id !== activeRun.current ||
          !mounted.current ||
          requestGeneration !== generation.current ||
          baseline !== current.current
        )
          throw reason;
        const next = officeTypingDraft(baseline, draft.current, latest);
        editConflict = next?.conflict;
        if (!next || next.conflict) throw reason;
        // A rejected transaction committed nothing. Rebase the draft including
        // any keystrokes entered during the first attempt, exactly once.
        const commands = Object.values(next.draft.staged).flat();
        inFlightEdits.current = { staged: {}, values: {} };
        if (!commands.length) {
          pending.current = undefined;
          accept(latest);
          return true;
        }
        priorVersion = latest.version;
        request = {
          operation: 'transact',
          input: {
            ...request.input,
            commands,
            baseVersion: latest.version,
            baseDigest: latest.digest
          },
          key: createClientCorrelationToken()
        };
        pending.current = request;
        committingCommands.current = commands;
        current.current = latest;
        setDocument(latest);
        draftPast.current = [{ staged: {}, values: {} }];
        draftFuture.current = [];
        restoreDraft(next.draft);
        result = await submit();
      }
      // Once acknowledged, never retry the mutation merely because a later
      // inspect/download failed. It already has an immutable receipt.
      if (generation.current !== requestGeneration) return false;
      if (result.documentId !== request.input.documentId)
        throw new Error('office_document_changed');
      pending.current = undefined;
      if (request.operation === 'export') {
        if (!result.attachmentId) throw new Error('导出未返回可下载附件。');
        await downloadOfficeAttachment(result.attachmentId, result.name || source.name);
      } else {
        if (
          priorVersion !== undefined &&
          result.version > priorVersion &&
          ['transact', 'compose', 'confirm', 'updateoutline'].includes(request.operation)
        ) {
          const previous = savedRevision(result, officeVersion(result) - 1);
          if (previous > 0 && undoVersions.current.at(-1) !== previous)
            undoVersions.current = [...undoVersions.current.slice(-49), previous];
          redoVersions.current = [];
          localHistoryHead.current = result.version;
          redoHistoryHead.current = undefined;
        }
        acknowledged.current = result;
        persistDraft();
        // A mutation receipt may include metadata under `result.inspect` without
        // the full slide/block/sheet model. Never mount that partial view as the
        // editable document: it can leave the PPT canvas loading indefinitely.
        const view = await invokeOffice('inspect', { documentId: result.documentId });
        await acceptSaved(result, view);
      }
      if (mounted.current && generation.current === requestGeneration) {
        const stayed = result.result?.allocatedIds?.unmatched
          ?.split('\n')
          .map((name) => name.trim())
          .filter((name) => name !== '');
        const cascade = result.result?.sheetDeletionCascade;
        const cascadeNotice = cascade && cascade.length > 0 ? cascadeNoticeText(cascade) : '';
        setLayoutNotice(
          cascadeNotice || (stayed && stayed.length > 0 ? `留在页上：${stayed.join('、')}` : '')
        );
        setUncertain(false);
        void listOfficeProposals(result.documentId)
          .then((queue) => {
            if (mounted.current && current.current?.documentId === result.documentId)
              setProposals(queue);
          })
          .catch(() => undefined);
      }
      return true;
    } catch (reason) {
      if (!mounted.current || generation.current !== requestGeneration) return false;
      if (acknowledged.current) {
        // The plugin already committed the edit. Keep the visible draft but
        // freeze its baseline; recovering this state performs reads only.
        setAwaitingRefresh(true);
        setUncertain(false);
        setError('修改已保存，正在重新载入内容。');
        return false;
      }
      const isConflict = reason instanceof ApiError && reason.status === 409;
      const ambiguous =
        Boolean(pending.current) &&
        !isDefinitiveStorageLimit(reason) &&
        (!(reason instanceof ApiError) || reason.status === 0 || reason.status >= 500);
      if (!ambiguous) pending.current = undefined;
      if (isConflict && typingRun.current) typingRun.current.blocked = true;
      setConflict(isConflict);
      setUncertain(ambiguous);
      setError(
        isConflict
          ? (editConflict ?? '这处内容存在相互冲突的修改，草稿已保留。请核对这处内容。')
          : ambiguous
            ? '暂未能确认保存结果，修改已保留。恢复连接后可继续确认。'
            : `${officeFailureMessage(reason)}；未保存草稿已保留。`
      );
      return false;
    } finally {
      if (generation.current === requestGeneration) {
        requestLock.current = false;
        activeOperation.current = undefined;
        committingCommands.current = undefined;
        persistDraft();
        if (mounted.current) setBusy('');
      }
    }
  };

  const run = async (operation: OfficeOperation, extra: Record<string, unknown> = {}) => {
    if (
      !document ||
      conflict ||
      requestLock.current ||
      acknowledged.current ||
      sourceRebasePendingRef.current
    )
      return Promise.resolve(false);
    if (pending.current) return execute(pending.current);
    if (dirty && operation !== 'transact') {
      const savedBaseline = current.current;
      if (!savedBaseline || savedBaseline.documentId !== document.documentId) return false;
      const sourceBaseline = stagedSourceBaseline.current ?? {
        version: savedBaseline.version,
        digest: savedBaseline.digest
      };
      const saved = await execute({
        operation: 'transact',
        input: {
          documentId: document.documentId,
          commands: Object.values(staged).flat(),
          baseVersion: sourceBaseline.version,
          baseDigest: sourceBaseline.digest
        },
        key: createClientCorrelationToken()
      });
      if (!saved) return false;
    }
    // Export is pinned to the version actually inspected after saving. The
    // render's document may still hold the pre-save version in this async call.
    const baseline = current.current;
    if (!baseline || baseline.documentId !== document.documentId) return false;
    if (operation === 'transact') {
      const commands = [
        ...Object.values(draft.current.staged).flat(),
        ...((extra.commands as OfficeCommand[] | undefined) ?? [])
      ];
      if (!commands.length) return true;
      extra = { ...extra, commands };
    }
    const sourceBaseline = stagedSourceBaseline.current ?? {
      version: baseline.version,
      digest: baseline.digest
    };
    return execute({
      operation,
      input: {
        documentId: document.documentId,
        ...(operation === 'export' ? { targetVersion: baseline.version } : {}),
        ...extra,
        ...(['transact', 'propose', 'compose', 'undo', 'confirm'].includes(operation)
          ? { baseVersion: sourceBaseline.version, baseDigest: sourceBaseline.digest }
          : {})
      },
      key: createClientCorrelationToken()
    });
  };

  useEffect(() => {
    if (!writer?.documentId) return;
    const start = (event: Event) => {
      if (
        !(event.target instanceof Element) ||
        event.target
          .closest('[data-office-document-id]')
          ?.getAttribute('data-office-document-id') !== writer.documentId
      )
        return;
      composition.current = { refresh: false };
      setComposing(true);
    };
    const end = () => {
      if (!composition.current) return;
      const pendingRefresh = composition.current.refresh;
      composition.current = undefined;
      if (typingRun.current) typingRun.current.lastTyped = Date.now();
      setComposing(false);
      if (pendingRefresh) void refresh().catch(() => undefined);
    };
    window.document.addEventListener('compositionstart', start, true);
    window.document.addEventListener('compositionend', end, true);
    return () => {
      window.document.removeEventListener('compositionstart', start, true);
      window.document.removeEventListener('compositionend', end, true);
      composition.current = undefined;
      setComposing(false);
    };
  }, [writer?.documentId, refresh]);
  const saveTyping = useEffectEvent(() => {
    const view = current.current;
    if (
      !view ||
      writer?.documentId !== view.documentId ||
      typingRun.current?.id !== writer.runId ||
      typingRun.current.blocked ||
      !autoSave ||
      !dirtyRef.current ||
      composing ||
      pending.current ||
      requestLock.current ||
      (view.format === 'xlsx' && editingSheetCell(window.document.activeElement, view.documentId))
    )
      return;
    const next = officeTypingDraft(view, draft.current);
    if (!next || next.conflict) return;
    void run('transact');
  });
  useEffect(() => {
    if (
      !typingRun.current ||
      !autoSave ||
      writer?.runId !== typingRun.current.id ||
      typingRun.current.blocked ||
      !dirty ||
      composing ||
      busy ||
      loading ||
      error ||
      conflict ||
      uncertain ||
      awaitingRefresh ||
      recovered
    )
      return;
    // Incoming revisions may refresh staged data faster than the typing delay.
    const delay = Math.max(0, typingRun.current.lastTyped + 800 - Date.now());
    let timer = window.setTimeout(() => saveTyping(), delay);
    const onBlur = (event: FocusEvent) => {
      if (!(event.target instanceof Element) || !editingSheetCell(event.target, writer?.documentId))
        return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => saveTyping(), 100);
    };
    if (document?.format === 'xlsx') window.document.addEventListener('focusout', onBlur);
    return () => {
      window.clearTimeout(timer);
      window.document.removeEventListener('focusout', onBlur);
    };
  }, [
    autoSave,
    document?.format,
    writer?.runId,
    writer?.documentId,
    staged,
    dirty,
    composing,
    busy,
    loading,
    error,
    conflict,
    uncertain,
    awaitingRefresh,
    recovered
  ]);

  const keepDraft = async () => {
    if (!document || requestLock.current || pending.current) return;
    setLoading(true);
    try {
      const view = await invokeOffice('inspect', { documentId: document.documentId });
      if (
        current.current?.documentId !== document.documentId ||
        view.documentId !== document.documentId ||
        view.version < document.version ||
        (document.format === 'docx' && !view.result?.inspect?.blocks)
      )
        throw new Error('office_document_changed');
      const next =
        document.format === 'docx' || typingRun.current || writer
          ? officeTypingDraft(document, draft.current, view)
          : undefined;
      if (next?.missing) {
        setError(next.conflict + '请先复制草稿，再载入最新版。');
        return;
      }
      typingRun.current = undefined;
      if (next) accept(view, next.draft);
      else {
        current.current = view;
        setDocument(view);
      }
      const rebase =
        isSourceDocumentFormat(view.format) && Boolean(draft.current.staged['source-window']);
      sourceRebasePendingRef.current = rebase;
      setSourceRebasePending(rebase);
      stagedSourceBaseline.current = undefined;
      recoverySourceWindow.current = undefined;
      persistDraft();
      setConflict(false);
      setError(
        next?.conflict
          ? next.conflict +
              '手动保存会用草稿替换' +
              (document.format === 'docx' ? '该段' : '上述内容') +
              '，请先核对。'
          : '已载入当前内容，你的修改已保留，可以继续编辑并保存。'
      );
    } catch {
      setError('当前内容暂时无法载入，修改已保留。');
    } finally {
      setLoading(false);
    }
  };
  const discard = async () => {
    if (requestLock.current || pending.current) return;
    if (
      dirty &&
      !(await modal.confirm({
        title: '放弃未保存的本地修改并载入最新版？',
        okText: '放弃修改',
        cancelText: '继续编辑',
        okButtonProps: { danger: true }
      }))
    )
      return;
    setLoading(true);
    try {
      if (document) {
        const view = await invokeOffice('inspect', { documentId: document.documentId });
        if (
          current.current?.documentId !== document.documentId ||
          view.documentId !== document.documentId
        )
          throw new Error('office_document_changed');
        if (acknowledged.current) await acceptSaved(acknowledged.current, view);
        else accept(view);
      }
    } catch {
      setError(
        acknowledged.current
          ? '修改已保存，最新内容仍未载入，请重试刷新。'
          : '载入失败，本地修改仍然保留。'
      );
    } finally {
      setLoading(false);
    }
  };

  const restoreDraft = (next: Draft) => {
    draft.current = next;
    dirtyRef.current = Object.values(next.staged).some((commands) => commands.length > 0);
    setStaged(next.staged);
    setValues(next.values);
    setFormulaClears(next.formulaClears?.length ? next.formulaClears : undefined);
    persistDraft();
  };
  const undo = async () => {
    if (requestLock.current || pending.current || conflict || uncertain || awaitingRefresh)
      return false;
    if (dirtyRef.current && draftPast.current.length) {
      draftFuture.current.push(draft.current);
      restoreDraft(draftPast.current.pop()!);
      return true;
    }
    const before = current.current;
    if (!before || officeVersion(before) < 2) return false;
    // A newer Agent/other-client revision is the latest operation. Never
    // jump back across it using an older local undo stack.
    const ownHead = localHistoryHead.current === before.version;
    const target = ownHead
      ? undoVersions.current.at(-1)
      : savedRevision(before, officeVersion(before) - 1);
    // An empty local stack means the previous undo already reached the oldest
    // local edit. Falling through to an untargeted undo would "undo the undo"
    // and look like a redo, so refuse instead.
    if (target === undefined) return false;
    const saved = await run('undo', { targetVersion: target });
    if (saved) {
      if (ownHead) undoVersions.current.pop();
      else undoVersions.current = [];
      redoVersions.current.push(before.version);
      localHistoryHead.current = current.current?.version;
      redoHistoryHead.current = current.current?.version;
      refreshHistory((value) => value + 1);
    }
    return saved;
  };
  const redo = async () => {
    if (requestLock.current || pending.current || conflict || uncertain || awaitingRefresh)
      return false;
    const next = draftFuture.current.pop();
    if (next) {
      draftPast.current.push(draft.current);
      restoreDraft(next);
      return true;
    }
    const target = redoVersions.current.at(-1);
    const before = current.current;
    if (target === undefined || !before) return false;
    if (redoHistoryHead.current !== before.version) {
      redoVersions.current = [];
      refreshHistory((value) => value + 1);
      return false;
    }
    const saved = await run('undo', { targetVersion: target });
    if (saved) {
      redoVersions.current.pop();
      undoVersions.current.push(before.version);
      localHistoryHead.current = current.current?.version;
      redoHistoryHead.current = current.current?.version;
      refreshHistory((value) => value + 1);
    }
    return saved;
  };

  return {
    document,
    autoSave,
    setAutoSave,
    coediting: Boolean(writer),
    staged,
    values,
    dirty,
    proposals,
    capabilities,
    loading,
    busy,
    error: recoveryError || error,
    layoutNotice,
    refreshError,
    refreshing,
    recovered,
    recoverySourceWindow: recoverySourceWindow.current,
    rememberSourceWindow: (view: OfficeDocument) => {
      recoverySourceWindow.current = view;
    },
    conflict,
    uncertain,
    awaitingRefresh,
    sourceRebasePending,
    stage,
    rebaseSource,
    undo,
    redo,
    canUndo:
      dirty ||
      draftPast.current.length > 0 ||
      (localHistoryHead.current === document?.version
        ? undoVersions.current.length > 0
        : Boolean(document && officeVersion(document) >= 2)),
    canRedo:
      draftFuture.current.length > 0 ||
      (redoVersions.current.length > 0 && redoHistoryHead.current === document?.version),
    apply,
    run,
    refresh,
    discard,
    keepDraft,
    reload: () => setRetry((value) => value + 1),
    save: () => run('transact'),
    prepareAgentReference: async () => {
      if (!(await run('transact'))) return undefined;
      // Read the synchronous accepted view, never the pre-save render closure.
      if (dirtyRef.current || requestLock.current || pending.current || acknowledged.current)
        return undefined;
      return current.current;
    },
    retryPending: () => (pending.current ? execute(pending.current) : Promise.resolve(false)),
    canLeave: () =>
      !requestLock.current &&
      ((!dirtyRef.current && !pending.current) ||
        (store.enabled && persistDraft()) ||
        Promise.resolve(
          modal.confirm({
            title: '文档有未保存或尚未确认的修改，仍然关闭？',
            content: source.name,
            okText: '放弃修改并关闭',
            cancelText: '继续编辑',
            okButtonProps: { danger: true }
          })
        ).then(async (confirmed) => {
          if (!confirmed || requestLock.current) return false;
          const baseline = current.current;
          if (!baseline) return true;
          // Tab hosts retain document sessions for conversation proposals.
          // Closing a tab therefore cannot rely on unmount to discard drafts.
          requestLock.current = true;
          try {
            const view = pending.current
              ? await invokeOffice('inspect', { documentId: baseline.documentId })
              : { ...baseline };
            pending.current = undefined;
            inFlightEdits.current = { staged: {}, values: {} };
            accept(view);
            return true;
          } catch {
            setError('尚未确认保存结果，修改仍保留，请重试。');
            return false;
          } finally {
            requestLock.current = false;
          }
        }))
  };
}
export type OfficeSession = ReturnType<typeof useOfficeSession>;
