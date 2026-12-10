import { continueOfficeEdits, wholeDocumentEdit } from './edit-continuation.js';
import { documentReviewScope } from './document-reference.js';
import { sessionDocumentReferenceSchema } from '@keeco/contracts';
import type { StorageEngine } from '@keeco/storage/driver';
import type { ExecutionCommand, ExecutionReceipt } from '@keeco/contracts';
import { documentDigest, type DocumentActor } from '@keeco/document/portable';
import {
  OfficeServiceError,
  OfficeArgumentError,
  OfficeResourceError,
  OPERATIONS,
  FORMATS,
  OFFICE_CREATE_GUIDANCE,
  OFFICE_REPLY_GUIDANCE,
  DOCX_AUTHORING_GUIDANCE,
  PPTX_INSERT_SLIDE_GUIDANCE,
  SOURCE_EDIT_GUIDANCE,
  isMutation,
  parseInvocation,
  reviewScopeValid,
  hasDocxTextRange,
  hasPptxTextRange,
  selectedDocxMetadata,
  selectedPptxMetadata,
  xlsxCellPosition,
  xlsxRangeBounds,
  xlsxScopeContainsCell,
  type OfficeInvocationContext,
  type ReviewScope
} from '@keeco/office/portable';
import type {
  ExecutionRuntimeContext,
  ExecutionTarget,
  InvocationContext,
  ToolCapability
} from '@keeco/agent-runtime';
import { isOfficeOperation } from './executor.js';
import { officeOperationActivities } from './session-activity.js';
import { OFFICE_USE_CAPABILITY } from '@keeco/office/task-policy';
import { OFFICE_USE_WRITING_GUIDANCE } from './writing-guidance.js';

/**
 * B05/V87: one per-call Office resource's ACTUAL release outcome, reported by
 * the resource's owner. Shared services (the root Office mount, the Document
 * store) are NEVER reported here — only resources this call owns: the
 * per-call Cordis scope and the call lease.
 */
export interface OfficeResourceRelease {
  /** Which per-call resource this reports ('office-cordis-scope', 'call-lease'). */
  readonly resource: string;
  /** True only when the resource's owner acknowledged the release. */
  readonly released: boolean;
  /** Failure detail when released is false; recorded, never thrown into the business result. */
  readonly failure?: string;
}

/** B05/V87: the invoke owner reports each per-call resource release here. */
export type OfficeReleaseReporter = (release: OfficeResourceRelease) => void;

export type OfficeUseDatabase = Pick<StorageEngine, 'query'>;

export interface OfficeUseTargetOptions {
  engine?: OfficeUseDatabase;
  /** Host-owned authority adapter; model input never supplies this function. */
  authorize?: (invocation: InvocationContext) => Promise<ReviewScope[] | null>;
  committedEdits?: (
    runId: string
  ) => Promise<readonly import('@keeco/harness').CallCorrelationRecord[]>;
  invoke(
    context: OfficeInvocationContext,
    operation: string,
    body: string,
    key: string,
    report: OfficeReleaseReporter
  ): Promise<unknown>;
  /**
   * B05/V87: per-call resource release failures — recorded here (monitor or
   * log), never rewriting the settled business receipt. The receipt itself
   * carries the release status separately from the business result.
   */
  onResourceFailure?: (message: string) => void;
  /**
   * B05 lease fold: when provided, each call acquires a harness lease BEFORE
   * the per-call Office scope mounts, and the scope's release joins the
   * LEASE's release — the outer empty-Fiber proof is replaced by a real
   * admission-tracked boundary (admission closes, in-flight counted, office
   * scope confirmed by its owner before the lease leaves).
   */
  acquireCallLease?: (context: OfficeInvocationContext) => Promise<{
    release(): Promise<void>;
    readonly cancellation: { readonly signal: AbortSignal };
  } | null>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function narrowed(scope: ReviewScope): boolean {
  return Boolean(
    scope.slideId ||
    scope.elementId ||
    scope.blockId ||
    scope.sheetId ||
    scope.cell ||
    scope.range ||
    scope.startCharacter ||
    scope.endCharacter ||
    scope.page ||
    scope.region ||
    scope.annotationId
  );
}

function xlsxReadTarget(
  scopes: readonly ReviewScope[],
  requested: unknown
): Record<string, unknown> {
  const selected = scopes.filter((scope) => scope.format === 'xlsx');
  const sheetIds = new Set(selected.map((scope) => scope.sheetId).filter(Boolean));
  if (selected.length === 0 || sheetIds.size !== 1)
    throw new OfficeServiceError('review_scope_denied', 'select one worksheet per read');
  const sheetId = [...sheetIds][0]!;
  let top = 1;
  let left = 1;
  let bottom = 50;
  let right = 20;
  const selectedBounds = selected.flatMap((scope) => {
    const bounds = scope.range
      ? xlsxRangeBounds(scope.range)
      : scope.cell
        ? xlsxRangeBounds(scope.cell)
        : null;
    return bounds ? [bounds] : [];
  });
  if (selectedBounds.length > 0) {
    top = Math.min(...selectedBounds.map((bounds) => bounds.top));
    left = Math.min(...selectedBounds.map((bounds) => bounds.left));
    bottom = Math.min(...selectedBounds.map((bounds) => bounds.bottom));
    right = Math.min(...selectedBounds.map((bounds) => bounds.right));
  }
  if (requested !== undefined) {
    if (!isRecord(requested) || requested['sheetId'] !== sheetId)
      throw new OfficeServiceError('review_scope_denied', 'worksheet target is outside selection');
    if (typeof requested['cell'] === 'string') {
      const cell = xlsxCellPosition(requested['cell']);
      if (
        !cell ||
        !selected.some((scope) =>
          xlsxScopeContainsCell(scope, sheetId, requested['cell'] as string)
        )
      )
        throw new OfficeServiceError('review_scope_denied', 'cell is outside selection');
      top = bottom = cell.row;
      left = right = cell.column;
    } else {
      const rowStart = requested['rowStart'];
      const columnStart = requested['columnStart'];
      const rowCount = requested['rowCount'];
      const columnCount = requested['columnCount'];
      if (
        !Number.isInteger(rowStart) ||
        !Number.isInteger(columnStart) ||
        !Number.isInteger(rowCount) ||
        !Number.isInteger(columnCount) ||
        (rowStart as number) < 1 ||
        (columnStart as number) < 1 ||
        (rowCount as number) < 1 ||
        (columnCount as number) < 1 ||
        (rowCount as number) > 50 ||
        (columnCount as number) > 20 ||
        (rowStart as number) + (rowCount as number) > 1_048_577 ||
        (columnStart as number) + (columnCount as number) > 16_385
      )
        throw new OfficeServiceError('review_scope_denied', 'worksheet window is invalid');
      top = rowStart as number;
      left = columnStart as number;
      bottom = top + (rowCount as number) - 1;
      right = left + (columnCount as number) - 1;
      if (
        selectedBounds.length > 0 &&
        !selectedBounds.some(
          (bounds) =>
            top <= bounds.bottom &&
            bottom >= bounds.top &&
            left <= bounds.right &&
            right >= bounds.left
        )
      )
        throw new OfficeServiceError(
          'review_scope_denied',
          'worksheet window is outside selection'
        );
    }
  }
  return {
    sheetId,
    rowStart: top,
    columnStart: left,
    rowCount: Math.min(bottom - top + 1, 50),
    columnCount: Math.min(right - left + 1, 20)
  };
}

function scopedMetadata(
  metadata: unknown,
  scopes: readonly ReviewScope[]
): Record<string, unknown> {
  if (!isRecord(metadata))
    throw new OfficeServiceError('review_scope_denied', 'scoped view unavailable');
  const format = scopes[0]?.format;
  if (format === 'docx') {
    const selected = selectedDocxMetadata(metadata, scopes);
    if (!selected) throw new OfficeServiceError('review_scope_denied', 'scoped view unavailable');
    return selected;
  }
  if (format === 'code' || format === 'markdown' || format === 'text') {
    if (
      scopes.length !== 1 ||
      typeof metadata['text'] !== 'string' ||
      !Number.isInteger(metadata['startCharacter'])
    )
      throw new OfficeServiceError('review_scope_denied', 'scoped view unavailable');
    const scope = scopes[0]!;
    const windowStart = metadata['startCharacter'] as number;
    const start = Math.max(scope.startCharacter ?? 0, windowStart);
    const end = Math.min(scope.endCharacter ?? 0, windowStart + [...metadata['text']].length);
    return {
      kind: format,
      partial: true,
      startCharacter: start,
      endCharacter: Math.max(start, end),
      text: [...metadata['text']]
        .slice(start - windowStart, Math.max(start, end) - windowStart)
        .join('')
    };
  }
  if (format === 'pptx') {
    const selected = selectedPptxMetadata(metadata, scopes);
    if (!selected) throw new OfficeServiceError('review_scope_denied', 'scoped view unavailable');
    return selected;
  }
  if (format === 'xlsx') {
    if (!Array.isArray(metadata['sheets']))
      throw new OfficeServiceError('review_scope_denied', 'scoped worksheet view unavailable');
    const sheets = metadata['sheets'].flatMap((rawSheet: unknown) => {
      if (!isRecord(rawSheet) || typeof rawSheet['sheetId'] !== 'string') return [];
      const matching = scopes.filter((scope) => scope.sheetId === rawSheet['sheetId']);
      if (!matching.length) return [];
      if (!Array.isArray(rawSheet['cells']))
        throw new OfficeServiceError('review_scope_denied', 'scoped worksheet cells unavailable');
      return [
        {
          sheetId: rawSheet['sheetId'],
          name: rawSheet['name'],
          cells: rawSheet['cells'].filter(
            (cell: unknown) =>
              isRecord(cell) &&
              typeof cell['cell'] === 'string' &&
              matching.some((scope) =>
                xlsxScopeContainsCell(scope, rawSheet['sheetId'] as string, cell['cell'] as string)
              )
          )
        }
      ];
    });
    if (sheets.length === 0)
      throw new OfficeServiceError('review_scope_denied', 'selected worksheet was not returned');
    return { kind: 'xlsx', partial: true, sheets };
  }
  if (format === 'pdf') {
    if (!Array.isArray(metadata['pages']))
      throw new OfficeServiceError('review_scope_denied', 'scoped view unavailable');
    if (metadata['partial'] !== true) {
      const pages = metadata['pages'].flatMap((page: unknown) => {
        if (!isRecord(page) || typeof page['page'] !== 'number') return [];
        const matching = scopes.filter((scope) => !scope.page || scope.page === page['page']);
        if (!matching.length || matching.some((scope) => scope.region)) return [];
        const notes = Array.isArray(page['annotations']) ? page['annotations'] : [];
        return [
          {
            page: page['page'],
            rotation: page['rotation'],
            annotations: matching.some((scope) => !scope.annotationId)
              ? notes
              : notes.filter(
                  (note) =>
                    isRecord(note) &&
                    matching.some((scope) => scope.annotationId === note['annotationId'])
                )
          }
        ];
      });
      if (!pages.length)
        throw new OfficeServiceError('review_scope_denied', 'scoped page unavailable');
      return {
        kind: 'pdf',
        partial: true,
        coverage: 'human-selection-only',
        omittedContent:
          'Other pages and annotations are not returned. Absence from this view does not mean absence from the file.',
        pages
      };
    }
    return {
      kind: 'pdf',
      partial: true,
      coverage: 'human-selection-only',
      omittedContent:
        'Other pages and annotations are not returned. Absence from this view does not mean absence from the file.',
      pages: metadata['pages'],
      target: metadata['target'],
      textExtraction: metadata['textExtraction']
    };
  }
  throw new OfficeServiceError('review_scope_denied', 'scoped view unavailable');
}

function scopedResult(
  result: Record<string, unknown>,
  scopes: readonly ReviewScope[]
): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const field of [
    'documentId',
    'version',
    'digest',
    'format',
    'sourceName',
    'proposalId',
    'proposalDigest',
    'status'
  ]) {
    if (result[field] !== undefined) safe[field] = result[field];
  }
  if (result['metadata'] !== undefined)
    safe['metadata'] = scopedMetadata(result['metadata'], scopes);
  if (result['candidate'] !== undefined)
    safe['candidate'] = scopedMetadata(result['candidate'], scopes);
  return safe;
}

const SAFE_GATE_ERRORS = new Set([
  'office_capability_invalid',
  'office_invocation_unsealed',
  'office_session_access_denied',
  'office_operation_invalid',
  'office_operation_not_selected',
  'office_arguments_invalid',
  'office_result_invalid'
]);

function safeFailureCode(cause: unknown): string {
  if (cause instanceof OfficeArgumentError && cause.reason) return 'office.' + cause.reason;
  if (cause instanceof OfficeServiceError) return cause.code;
  if (cause instanceof Error && SAFE_GATE_ERRORS.has(cause.message)) return cause.message;
  return 'office_unavailable';
}

/** Argument guidance is returned to the model. Other failures stay on their code. */
function failureMessage(cause: unknown, code: string): string {
  if (
    cause instanceof OfficeResourceError ||
    (cause instanceof OfficeArgumentError && cause.reason)
  )
    return cause.message;
  if (cause instanceof OfficeServiceError && code === 'review_scope_denied') {
    if (
      cause.message === 'selected revision is stale' ||
      cause.message === 'office: selected revision is stale'
    )
      return 'The document changed after the human selected it. This run is authorized for the selected revision only. Stop retrying; ask the human to select the current document again in a new message.';
    if (cause.message === 'selected document edits require a human-reviewed proposal')
      return 'Selected-document runs allow capabilities, inspect and propose; a current whole-document reference also allows export. The human must accept or reject proposals in the editor. Do not retry this operation.';
    return 'The operation is outside the human-selected document scope. Do not retry by changing document IDs, versions or splitting the edit to bypass the selection. Request a new human selection if needed.';
  }
  if (
    !(cause instanceof OfficeServiceError) ||
    (cause.code !== 'invalid_request' && !(cause instanceof OfficeArgumentError))
  )
    return code;
  const message = cause.message.replace(/\s+/g, ' ').trim();
  if (!message || message === cause.code) return code;
  const retry = 'Supply correct parameters before retrying.';
  const guided = message.includes(retry) ? message : `${message.replace(/[.]+$/, '')}. ${retry}`;
  return guided.length > 500 ? guided.slice(0, 500) : guided;
}

function validInvocation(value: unknown): value is InvocationContext {
  if (!isRecord(value) || !isRecord(value['principal']) || !isRecord(value['tool'])) return false;
  const principal = value['principal'];
  const tool = value['tool'];
  return (
    typeof value['runId'] === 'string' &&
    typeof value['callId'] === 'string' &&
    typeof value['attemptId'] === 'string' &&
    principal['subjectKind'] === 'user' &&
    typeof principal['subjectId'] === 'string' &&
    typeof principal['tenantId'] === 'string' &&
    typeof principal['workspaceId'] === 'string' &&
    tool['capability'] === OFFICE_USE_CAPABILITY &&
    tool['capabilityVersion'] === '1.0.0' &&
    tool['plugin'] === null &&
    Array.isArray(tool['operations']) &&
    tool['operations'].every((operation) => typeof operation === 'string')
  );
}

/**
 * The sealed inner run must still belong to a durable lane with the same
 * principal. A free Agent run cannot borrow this target merely by naming its
 * capability, and model arguments never choose the actor.
 *
 * Unified Session membership remains the authority. Selected ranges come
 * from the accepted input's server-verified ceiling, following parent runs
 * for delegated work; model arguments cannot mint or replace them.
 */
export async function authorizeOfficeUse(
  engine: OfficeUseDatabase,
  invocation: {
    runId: string;
    principal: Pick<
      InvocationContext['principal'],
      'tenantId' | 'workspaceId' | 'subjectId' | 'subjectKind'
    >;
  }
): Promise<ReviewScope[] | null> {
  const principal = invocation.principal;
  const { rows } = await engine.query(
    `WITH RECURSIVE lineage AS (
       SELECT id, parent_run_id, tenant_id, session_id, 0 AS depth FROM agent_runs
       WHERE id=? AND tenant_id=?
       UNION ALL SELECT p.id, p.parent_run_id, p.tenant_id, p.session_id, l.depth+1
       FROM agent_runs p JOIN lineage l ON p.id=l.parent_run_id
       WHERE p.tenant_id=? AND l.depth<32
     ) SELECT CAST(i.authority_ceiling AS TEXT) AS ceiling FROM agent_runs n
     JOIN session_memberships m ON m.session_id=n.session_id AND m.tenant_id=n.tenant_id
       AND m.principal_type='human' AND m.principal_id=? AND m.status='active'
     LEFT JOIN lineage l ON 1=1
     LEFT JOIN session_inputs i ON i.tenant_id=l.tenant_id
       AND i.session_id=l.session_id AND i.claimed_by_run=l.id
     WHERE n.id=? AND n.tenant_id=? AND n.workspace_id=? AND n.session_id IS NOT NULL
       AND n.principal_subject_kind='user' AND n.principal_subject_id=?
     ORDER BY l.depth`,
    [
      invocation.runId,
      principal.tenantId,
      principal.tenantId,
      principal.subjectId,
      invocation.runId,
      principal.tenantId,
      principal.workspaceId,
      principal.subjectId
    ]
  );
  if (rows.length === 0) return null;
  const references = sealedDocumentReferences(rows.map((row) => row['ceiling']));
  if (references.length > 16) throw new Error('office_review_scope_invalid');
  return references.map((reference) => {
    const parsed = sessionDocumentReferenceSchema.safeParse(reference);
    if (!parsed.success || !reviewScopeValid(documentReviewScope(parsed.data.selection)))
      throw new Error('office_review_scope_invalid');
    const scope = documentReviewScope(parsed.data.selection, parsed.data.annotations);
    if (!reviewScopeValid(scope)) throw new Error('office_review_scope_invalid');
    return { ...scope, intent: parsed.data.intent ?? 'suggest' };
  });
}

/** The nearest claimed input in the run lineage that carries selected document references. */
function sealedDocumentReferences(ceilings: readonly unknown[]): unknown[] {
  for (const ceiling of ceilings) {
    if (ceiling === null || ceiling === undefined) continue;
    const parsed: unknown = JSON.parse(String(ceiling));
    const references =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)['documentReferences']
        : undefined;
    if (references === undefined || references === null) continue;
    if (!Array.isArray(references)) throw new Error('office_review_scope_invalid');
    if (references.length > 0) return references;
  }
  return [];
}

const capability: ToolCapability = {
  id: OFFICE_USE_CAPABILITY,
  sessionDocumentReferences: true,
  operationActivities: officeOperationActivities,
  version: '1.0.0',
  executionTimeoutMs: 330_000,
  // Conservative bound: reads share the target with Document mutations.
  sideEffect: 'idempotent',
  sideEffectForInput(input) {
    const operation = input['operation'];
    return typeof operation === 'string' &&
      isOfficeOperation(operation) &&
      isRecord(input['arguments']) &&
      !isMutation(operation)
      ? 'none'
      : 'idempotent';
  },
  description:
    'After the human accepts a proposal, use the fresh document reference supplied with their next message; inspect that current version, then continue editing or export. Never reuse the old reference or confirm/reject on their behalf. Export is allowed for a current whole-document reference, never for a partial selection. ' +
    OFFICE_CREATE_GUIDANCE +
    ' ' +
    'PDF supports native Text notes and page rotation only. For an explicit selected-note edit, use transact commands [{"type":"setPdfNote","page":2,"annotationId":"from inspect","text":"replacement note"}]. addPdfNote uses page, xPt, yPt and text in native PDF coordinates (points, bottom-left origin); removePdfNote uses page and annotationId; rotatePdfPage uses page and degrees:90. A page selection permits only that page; an annotation selection permits only that annotation. Region selections support analysis only. PDF body editing, page deletion, OCR and creation are not supported. Signed/encrypted originals remain read-only. ' +
    'Selected-range inspect omits targetVersion and automatically uses the sealed selection. partial:true / human-selection-only results contain only the selected objects, including after a save. Never infer that omitted annotations or pages do not exist, or report whole-document totals from a partial view. For separately authorized fixed resource revisions, inspect accepts {documentId,targetVersion:N}; render accepts {documentId,targetVersion:N,slideId?}. Copy N from authorized documentVersion metadata or the resource read next input. Without targetVersion, inspect reads the current saved head. Do not use version/versionRef fields or open a new copy to read a historical revision. Historical reads do not authorize writes. ' +
    DOCX_AUTHORING_GUIDANCE +
    ' ' +
    OFFICE_REPLY_GUIDANCE +
    ' ' +
    OFFICE_USE_WRITING_GUIDANCE +
    ' ' +
    PPTX_INSERT_SLIDE_GUIDANCE +
    ' ' +
    SOURCE_EDIT_GUIDANCE +
    ' ' +
    'Call envelope: {"operation":"transact","arguments":{"documentId":"...","baseVersion":1,"baseDigest":"...","commands":[{"type":"replaceSourceText","find":"old","replacement":"new","expectedMatches":1}]}}. The operation field belongs only at the top level; never put operation inside arguments. ' +
    'For XLSX, inspect sheetStructureEditable before renaming with {"type":"renameSheet","sheetId":"s1","name":"Data"}. Rename a new sheet before adding formulas: existing formula dependencies prevent later renames. Numeric arithmetic and bounded same-sheet SUM ranges can be calculated; inspect calculation to distinguish calculated values from deferred formulas. Never claim a deferred formula has a verified result. ' +
    'For a standalone webpage or HTML Canvas artifact, create format code with an .html filename, then inspect and transact its source text. Keep CSS and JavaScript inline: the saved HTML preview runs in an isolated frame without external resources. A create receipt alone contains only the initial blank source; write the actual page before claiming completion. ' +
    'Create, inspect, edit and export durable Office documents in this session. Use the documented operations directly; query capabilities only when required operation details are missing. Create with arguments {"title":"Document title","format":"pptx"} or format "docx" or "xlsx"; the title determines the filename. For a TypeScript source file use {"title":"example.ts","format":"code"}: code titles must be portable filenames with a supported source extension. Do not pass filename, name or slides to create. Inspect with {"documentId":"..."} to obtain version, digest, current text for source files and, for PPTX, slideId. XLSX inspect returns worksheet IDs and a bounded cell window; use target {"sheetId":"s1","cell":"A1"} for one cell. XLSX writes use setTableCell with sheetId, cell and value (string) or number, or setCellFormula with sheetId, cell and formula. XLSX styling uses setCellStyle or setRangeStyle; consult capabilities for supported style properties. XLSX sorting is not available. A selected document reference limits inspect output to the selected content and the exact reviewed revision. The sealed reference intent controls writes: analyze permits reading only; edit permits atomic transact calls and saves the document; a whole-document edit continues through successful writes from this same Run, using each returned version/digest; suggest (including omitted intent) turns transact into a pending proposal. Never call confirm on the human\'s behalf. A successful direct-write receipt proves the commit; a narrowed selection then expires, so do not repeat a successful write or change its baseline to bypass expiration. A new human selection is needed for a narrowed selection after writing. Whole-document edits may inspect, render and export their own saved revisions; an intervening external edit requires a fresh selection. To write, call transact with documentId, baseVersion, baseDigest and commands (a native JSON array of Office commands; avoid double-encoded strings). For code, Markdown and text, replaceSourceText accepts only type, find, replacement, expectedMatches, e.g. [{"type":"replaceSourceText","find":"old","replacement":"new","expectedMatches":1}]. To edit an exact inspected source range instead, patchSourceRange accepts only type, startCharacter, endCharacter, expectedText and replacement. A selected source range permits only patchSourceRange within that exact range; replaceSourceText is refused even when its text appears in the selection. Do not mix the two source command shapes; character positions are Unicode scalar indexes, not UTF-16 offsets. For a new DOCX with known content, create it in one call with arguments {"title":"Filename","format":"docx","plan":{"kind":"docx","title":"Document heading","blocks":[{"type":"paragraph","text":"Body paragraph"}]}}. The complete body is saved atomically in revision 1; no separate compose or transact is needed. The ordered blocks also support {"type":"table","rows":[["Header","Value"],["Item","Actual value"]]}. For a whole-body rewrite of an existing unscoped DOCX, use compose with documentId, baseVersion, baseDigest and plan {kind:"docx",title,replaceExisting:true,blocks:[...]}. replaceExisting belongs INSIDE plan, never alongside documentId. Compose table blocks accept only type and rows:string[][]; put column headers in the first row, never add headers or columns fields. Before editing an existing unscoped DOCX, inspect its current saved revision; use that returned block order and text rather than reconstructing the document from historical transaction receipts. For an entire paragraph correction, prefer setTextBody with blockId and the complete replacement text instead of repeating the old paragraph in replaceAllText. For a DOCX paragraph containing pictures, inspect its textSegments in native order. Use setTextSegment {blockId,segmentIndex,text} to edit one zero-based text region before/between/after pictures while retaining all image objects. Empty regions are valid. A text replacement spanning pictures is ambiguous: use separate segment commands rather than flattening the paragraph. For targeted DOCX edits, insertParagraph accepts type, text, optional style and optional afterBlockId; do not pass clientRef. DOCX commands execute sequentially. To append a section, omit afterBlockId on every insertParagraph and batch paragraphs in reading order. To fill the section under an existing heading, give every insertParagraph of the batch that heading as afterBlockId in reading order: one batch keeps the command order after a shared anchor. Inspect before using new blockIds. To correct an existing paragraph, use setTextBody with blockId and text; deleteParagraph accepts blockId. DOCX insertTable accepts only type, rows (integer 1-20), columns (integer 1-10) and optional afterBlockId, e.g. [{"type":"insertTable","afterBlockId":"p3","rows":3,"columns":2}]. It creates empty cells; never pass cell data, columnCount or array-valued rows. Inspect the saved table to obtain its cell paragraph blockIds, then fill each cell with DOCX setTextBody commands containing type, blockId and text using a new baseVersion and baseDigest. To replace text in one DOCX paragraph, use replaceAllText with find, replacement, expectedMatches and optional blockIds array, e.g. [{"type":"replaceAllText","find":"old","replacement":"new","expectedMatches":1,"blockIds":["p4"]}]. Do not use expectedText or blockId with DOCX replaceAllText. For an exact PPTX text selection, inspect returns element textRanges with paragraphId, startScalar, endScalar and text. Use replaceTextRange with elementId, paragraphId, range:{startScalar,endScalar}, expectedText, text and stylePolicy:"inheritRangeStart". Offsets count Unicode scalars within that paragraph. Whole-object commands are refused for text selections. For PPTX, replaceText accepts elementId, expectedText and text (not replacement); replaceAllText accepts find, replacement and expectedMatches. PPTX setTextBody accepts elementId and paragraphs:[{runs:[{text:"new text"}]}] and optional stylePolicy, not expectedText and not a top-level text field. An empty text box is written with setTextBody. PPTX duplicateElement takes elementId, clientRef, optional name and frame; insertTableRow/deleteTableRow take elementId and zero-based row. insertTableRow inserts after its source. PPTX insertTextBox requires slideId, clientRef, text and xEmu/yEmu/cxEmu/cyEmu; omitting slideId never creates a page. To create another PPTX page use insertSlide with clientRef, optional afterSlideId, title, layout and bullets. Bullets beyond that layout capacity are saved as consecutive slides in order. Inspect unscoped documents again to verify the saved revision. Never report a document as created or edited without succeeded tool calls and a matching saved Document revision.',
  inputSchema: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: [...OPERATIONS] },
      arguments: {
        type: 'object',
        additionalProperties: false,
        description:
          DOCX_AUTHORING_GUIDANCE +
          ' ' +
          'Do not include operation here; it belongs alongside arguments at the top level. ' +
          'Operation-specific controls only. create accepts title, format, optional theme, optional template {templateId, revisionId?}, optional variant and a DOCX plan {kind:"docx",title,blocks:[{type:"paragraph",text}]} for a complete initial document; code requires title to be a source filename such as example.ts. variant only changes colors on a shipped theme and is refused for a content template or an unknown id. Do not pass filename or slides. savetemplate accepts name, format, kind and documentId or attachmentId. setdefaults accepts themeId and brandId. inspect accepts documentId. transact accepts documentId, baseVersion, baseDigest and a native JSON array in commands. Source replaceSourceText uses find, replacement, expectedMatches; source patchSourceRange uses startCharacter, endCharacter, expectedText, replacement. Never put source range fields on replaceSourceText. DOCX insertParagraph accepts text, optional style and optional afterBlockId, but no clientRef. Omit afterBlockId to append; batch unanchored paragraphs in reading order. Commands execute sequentially; inserts in one batch after the same anchor keep their command order. A selected DOCX text range returns only selected text with absolute Unicode-scalar startCharacter/endCharacter offsets. Use replaceTextRange {blockId,start,count,text} or setRunStyle {blockId,start,count,...style}; offsets address the result of preceding commands in the batch. Whole-paragraph writes are forbidden for text-range grants. Ranged mutation receipts omit content; request a fresh human reference for another revision. DOCX setTextBody replaces a paragraph using blockId and text; deleteParagraph uses blockId. DOCX insertTable accepts integer rows and columns plus optional afterBlockId, no data or columnCount; inspect new cell paragraph blockIds before filling them with DOCX setTextBody {type,blockId,text}. DOCX replaceAllText accepts find, replacement, expectedMatches and optional blockIds array; it does not accept expectedText or blockId. PPTX replaceText uses text, not replacement; setTextBody uses paragraphs, not text, and does not accept expectedText. PPTX insertTextBox requires slideId and EMU geometry; insertSlide creates a new page. A longer insertSlide bullets list is split across consecutive slides of the same layout. A rejected call names the field path and the expected shape. Correct that call instead of repeating the same arguments.',
        properties: {
          documentId: { type: 'string' },
          attachmentId: { type: 'string' },
          format: {
            type: 'string',
            enum: Object.values(FORMATS)
              .filter((format) => format.available)
              .map((format) => format.name),
            description: OFFICE_CREATE_GUIDANCE
          },
          title: { type: 'string' },
          theme: { type: 'string' },
          template: {
            type: 'object',
            additionalProperties: false,
            required: ['templateId'],
            properties: {
              templateId: { type: 'string' },
              revisionId: { type: 'string' },
              preserveStructure: {
                type: 'boolean',
                default: true,
                description:
                  'Keep the paragraph and table structure of a Word content template. A saved or uploaded template keeps it unless this is false; a built-in template allows adding paragraphs and table rows unless this is true. Set it only when the user asks to lock or restructure the template.'
              }
            },
            description:
              'Template for create or previewtemplate. revisionId pins one revision; omit it to use the live revision.'
          },
          variant: {
            type: 'string',
            minLength: 1,
            maxLength: 40,
            description:
              'Color id from the chosen shipped theme. Changes colors only. Refused on a content template or an unknown id.'
          },
          name: {
            type: 'string',
            description: 'Template or brand name for savetemplate or savebrand.'
          },
          kind: { type: 'string', enum: ['theme', 'template'] },
          key: { type: 'string' },
          tag: { type: 'string' },
          source: { type: 'string', enum: ['personal', 'enterprise', 'builtin'] },
          revisionId: { type: 'string' },
          purposes: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['order', 'purpose'],
              properties: {
                order: { type: 'integer', minimum: 1 },
                purpose: { type: 'string', minLength: 1, maxLength: 40 }
              }
            }
          },
          themeId: { type: 'string' },
          brandId: { type: 'string' },
          colors: { type: 'object' },
          fonts: { type: 'object' },
          generationId: { type: 'string' },
          slideId: { type: 'string' },
          baseDigest: { type: 'string' },
          proposalId: { type: 'string' },
          proposalDigest: { type: 'string' },
          sourceSearch: { type: 'string' },
          textSearch: { type: 'string' },
          baseVersion: { type: 'integer' },
          resumeReview: {
            type: 'boolean',
            description:
              'For export only. Set true to resume an interrupted review of the same saved draft against its original sources when the user asks to continue. Omit when reviewing new materials.'
          },
          targetVersion: {
            type: 'integer',
            minimum: 1,
            description:
              'Exact historical revision for inspect/render/export. Omit to read the current head. Not a write baseline or selection grant.'
          },
          pageIndex: { type: 'integer' },
          offset: { type: 'integer' },
          contentOffset: { type: 'integer' },
          sourceOffset: { type: 'integer' },
          plan: {
            type: 'object',
            description:
              'Composition plan. DOCX: {kind:"docx",title,replaceExisting:false,blocks:[{type:"paragraph",text},{type:"table",rows:[["Header","Value"],["Item","Text"]]}]}. replaceExisting is inside this object. Append sections with false; true replaces the entire body.'
          },
          target: { type: 'object' },
          outline: { type: 'object' },
          preflight: { type: 'boolean' },
          formulaDependencies: { type: 'boolean' },
          commands: {
            type: 'array',
            items: {
              type: 'object',
              required: ['type'],
              properties: {
                type: { type: 'string' },
                slideId: { type: 'string' },
                layout: { type: 'string' },
                theme: { type: 'string' },
                variant: { type: 'string' },
                clientRef: { type: 'string' },
                name: { type: 'string' },
                row: { type: 'integer', minimum: 0 },
                sourceRow: { type: 'integer', minimum: 0 },
                xEmu: { type: 'integer' },
                yEmu: { type: 'integer' },
                cxEmu: { type: 'integer', minimum: 1 },
                cyEmu: { type: 'integer', minimum: 1 },
                afterSlideId: { type: 'string' },
                sourceSlideId: { type: 'string' },
                titleElementId: { type: 'string' },
                bodyElementId: { type: 'string' },
                title: { type: 'string' },
                chartType: { type: 'string' },
                bullets: { type: 'array', items: { type: 'string' } },
                elementId: { type: 'string' },
                blockId: { type: 'string' },
                segmentIndex: { type: 'integer', minimum: 0, maximum: 200 },
                imageId: { type: 'string' },
                imageIndex: { type: 'integer', minimum: 0, maximum: 199 },
                assetId: { type: 'string' },
                widthPt: { type: 'number', minimum: 1, maximum: 1440 },
                heightPt: { type: 'number', minimum: 1, maximum: 1440 },
                alt: { type: 'string', maxLength: 1000 },
                start: { type: 'integer', minimum: 0 },
                count: { type: 'integer', minimum: 0 },
                bold: { type: 'boolean' },
                italic: { type: 'boolean' },
                // DOCX accepts a line style; the PPTX/Excel engines still
                // require a boolean and reject a string at execution.
                underline: {
                  anyOf: [
                    { type: 'boolean' },
                    {
                      type: 'string',
                      enum: [
                        'single',
                        'double',
                        'thick',
                        'dotted',
                        'dashed',
                        'dotDash',
                        'dotDotDash',
                        'wave'
                      ]
                    }
                  ]
                },
                strike: { type: 'boolean' },
                baseline: { type: 'integer', minimum: -100000, maximum: 100000 },
                textColor: { type: 'string' },
                fontSizePt: { type: 'number' },
                text: { type: 'string' },
                paragraphs: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      runs: {
                        type: 'array',
                        items: { type: 'object', properties: { text: { type: 'string' } } }
                      }
                    }
                  }
                }
              }
            }
          },
          acceptedPatchIndexes: { type: 'array' },
          acceptedCommandIndexes: { type: 'array' }
        }
      }
    },
    required: ['operation', 'arguments']
  },
  async run() {
    throw new Error('Session Office must execute with a sealed invocation');
  }
};

/** The application bootstrap supplies the Cordis scope used for each call. */
export function createOfficeUseTarget(options: OfficeUseTargetOptions): ExecutionTarget {
  return {
    id: 'office-use',
    kind: 'local-trusted',
    trusted: true,
    discoverCapabilities: () => [capability],
    canExecute(id) {
      return id === OFFICE_USE_CAPABILITY;
    },
    describeCapability(id) {
      return id === OFFICE_USE_CAPABILITY ? capability : null;
    },
    async execute(
      command: ExecutionCommand,
      runtime?: ExecutionRuntimeContext
    ): Promise<ExecutionReceipt> {
      const base = {
        attemptId: command.attemptId,
        leaseGeneration: command.leaseGeneration
      };
      try {
        if (command.capabilityId !== OFFICE_USE_CAPABILITY)
          throw new Error('office_capability_invalid');
        const invocation = command.input['invocation'];
        if (!validInvocation(invocation)) throw new Error('office_invocation_unsealed');
        if (
          invocation.callId !== command.callId ||
          invocation.attemptId !== command.attemptId ||
          invocation.generation !== command.leaseGeneration ||
          invocation.tool?.capabilityVersion !== command.capabilityVersion
        )
          throw new Error('office_invocation_unsealed');
        let reviews = options.authorize
          ? await options.authorize(invocation)
          : options.engine
            ? await authorizeOfficeUse(options.engine, invocation)
            : null;
        if (reviews === null) throw new Error('office_session_access_denied');
        if (options.committedEdits && reviews.some(wholeDocumentEdit))
          reviews = continueOfficeEdits(
            reviews,
            invocation.runId,
            await options.committedEdits(invocation.runId)
          );
        const requestedOperation = command.input['operation'];
        if (
          invocation.tool.operations.length &&
          (typeof requestedOperation !== 'string' ||
            !invocation.tool.operations.includes(requestedOperation))
        )
          throw new Error('office_operation_not_selected');
        const args = command.input['arguments'];
        if (!isRecord(args)) throw new Error('office_arguments_invalid');
        const matching = reviews.filter((review) => review.documentId === args['documentId']);
        const directEdit =
          matching.length > 0 && matching.every((scope) => scope.intent === 'edit');
        const analysisOnly = matching.some((scope) => scope.intent === 'analyze');
        const wholeDocument = matching.length > 0 && matching.every((scope) => !narrowed(scope));
        const operation =
          reviews.length && requestedOperation === 'transact' && !directEdit
            ? 'propose'
            : requestedOperation;
        if (typeof operation !== 'string' || !isOfficeOperation(operation))
          throw new Error('office_operation_invalid');
        if (!isRecord(args)) throw new Error('office_arguments_invalid');
        // Report malformed controls before checking their review coverage.
        // Missing IDs and oversized batches are argument errors, not denials.
        parseInvocation(operation, JSON.stringify(args));
        if (reviews.length > 0 && operation !== 'capabilities' && matching.length === 0)
          throw new OfficeServiceError(
            'review_scope_denied',
            'document is outside the selected scope'
          );
        if (
          reviews.length &&
          ![
            'capabilities',
            'inspect',
            ...(wholeDocument ? ['export', 'render'] : []),
            ...(!analysisOnly ? ['propose'] : []),
            ...(directEdit ? ['transact'] : [])
          ].includes(operation)
        )
          throw new OfficeServiceError(
            'review_scope_denied',
            'operation exceeds the human-selected intent'
          );
        const selected = matching.length > 0 && matching.every(narrowed);
        const hasScopedRead = selected && operation === 'inspect';
        if (selected && !['capabilities', 'inspect', 'transact', 'propose'].includes(operation))
          throw new OfficeServiceError('review_scope_denied', 'operation has no scoped view');
        if (
          hasScopedRead &&
          !['docx', 'code', 'markdown', 'text', 'pptx', 'xlsx', 'pdf'].includes(
            matching[0]?.format ?? ''
          )
        )
          throw new OfficeServiceError(
            'review_scope_denied',
            'selected format has no scoped reader'
          );
        if (
          selected &&
          operation === 'inspect' &&
          (args['targetVersion'] !== undefined ||
            args['sourceSearch'] !== undefined ||
            args['textSearch'] !== undefined)
        )
          throw new OfficeServiceError('review_scope_denied', 'read is outside the selected scope');
        const invokeArgs = { ...args };
        if (hasScopedRead && ['code', 'markdown', 'text'].includes(matching[0]?.format ?? '')) {
          if (
            matching.length !== 1 ||
            !Number.isInteger(matching[0]?.startCharacter) ||
            !Number.isInteger(matching[0]?.endCharacter)
          )
            throw new OfficeServiceError('review_scope_denied', 'source selection is invalid');
          const start = matching[0]!.startCharacter!;
          const end = matching[0]!.endCharacter!;
          const offset = args['sourceOffset'] === undefined ? start : args['sourceOffset'];
          if (!Number.isInteger(offset) || (offset as number) < start || (offset as number) >= end)
            throw new OfficeServiceError(
              'review_scope_denied',
              'source offset is outside the selected scope'
            );
          invokeArgs['sourceOffset'] = offset;
        }
        if (hasScopedRead && matching[0]?.format === 'xlsx')
          invokeArgs['target'] = xlsxReadTarget(matching, args['target']);
        const actor: DocumentActor = {
          tenantId: invocation.principal.tenantId,
          userId: invocation.principal.subjectId
        };
        const key = isMutation(operation)
          ? `office-${documentDigest(new TextEncoder().encode(`${invocation.runId}\u0000${invocation.callId}`)).slice(0, 40)}`
          : '';
        const officeContext: OfficeInvocationContext = {
          actor,
          installationId: `session:${invocation.runId}`,
          callId: invocation.callId,
          turnId: invocation.attemptId,
          source: 'model',
          ...(reviews.length &&
          (isMutation(operation) ||
            (operation === 'render' && wholeDocument) ||
            operation === 'capabilities' ||
            (operation === 'inspect' &&
              (!selected || ['pdf', 'docx'].includes(matching[0]?.format ?? ''))))
            ? { reviews }
            : {}),
          ...(runtime?.signal ? { signal: runtime.signal } : {})
        };
        // B05: acquire the call lease BEFORE the per-call Office scope mounts;
        // release it after the invocation settles — the office scope's owner
        // confirms release inside the lease boundary, never after it.
        const callLease = options.acquireCallLease
          ? await options.acquireCallLease(officeContext)
          : null;
        // B05/V87: per-call releases are REPORTED by their owners, never
        // thrown into the business result — actual effect and release
        // failure are recorded separately.
        const releases: OfficeResourceRelease[] = [];
        const report: OfficeReleaseReporter = (release) => {
          releases.push(release);
        };
        let result: unknown;
        let invocationFailure: unknown;
        try {
          result = await options.invoke(
            officeContext,
            operation,
            JSON.stringify(invokeArgs),
            key,
            report
          );
        } catch (cause) {
          invocationFailure = cause;
        } finally {
          if (callLease) {
            try {
              await callLease.release();
              report({ resource: 'call-lease', released: true });
            } catch (cause) {
              report({
                resource: 'call-lease',
                released: false,
                // The recorded failure names the cause itself — an
                // `Error:`-prefixed toString would double-wrap it in the
                // resource-failure report.
                failure: cause instanceof Error ? cause.message : String(cause)
              });
            }
          }
        }
        // B05/V87: the per-call Cordis scope must be acknowledged by its
        // owner; a missing report is a contract breach, not a silent pass.
        const scopeRelease = releases.find((release) => release.resource === 'office-cordis-scope');
        if (!scopeRelease)
          report({ resource: 'office-cordis-scope', released: false, failure: 'not reported' });
        const failedReleases = releases.filter((release) => !release.released);
        if (failedReleases.length > 0)
          options.onResourceFailure?.(
            failedReleases
              .map(
                (release) =>
                  `${release.resource} release failed: ${release.failure ?? 'not acknowledged'}`
              )
              .join('; ')
          );
        // The business failure (if any) resumes AFTER resource reporting so
        // the failed receipt and the resource record stay separate facts.
        if (invocationFailure) throw invocationFailure;
        if (!isRecord(result)) throw new Error('office_result_invalid');
        if (
          hasScopedRead &&
          !matching.some(
            (scope) =>
              result['documentId'] === scope.documentId &&
              result['version'] === scope.version &&
              result['digest'] === scope.digest &&
              result['format'] === scope.format
          )
        )
          throw new OfficeServiceError('review_scope_denied', 'selected revision is stale');
        let output = result;
        if (selected) {
          try {
            // A range may have changed length. The old selection cannot be
            // used to crop the new revision or candidate without disclosing
            // its neighbours; the saved/proposed receipt is sufficient.
            output = scopedResult(
              operation !== 'inspect' &&
                matching.some((scope) => hasDocxTextRange(scope) || hasPptxTextRange(scope))
                ? Object.fromEntries(
                    Object.entries(result).filter(
                      ([key]) => !['metadata', 'candidate'].includes(key)
                    )
                  )
                : result,
              matching
            );
          } catch (error) {
            if (operation === 'inspect') throw error;
            // A mutation may have committed already. Never report it as a
            // failed call merely because its optional scoped view is absent.
            output = Object.fromEntries(
              [
                'documentId',
                'version',
                'digest',
                'format',
                'proposalId',
                'proposalDigest',
                'status'
              ]
                .filter((field) => result[field] !== undefined)
                .map((field) => [field, result[field]])
            );
          }
        }
        if (
          !selected &&
          ['docx', 'pptx', 'xlsx'].includes(String(output.format)) &&
          ['compose', 'transact'].includes(operation) &&
          isRecord(output.metadata)
        ) {
          // A write receipt establishes the saved revision. Repeating the full
          // document/style inspection after every paragraph exhausts the model
          // window; explicit inspect remains the authoritative content read.
          const metadata = { ...output.metadata };
          for (const field of [
            'inspect',
            'text',
            'blocks',
            'styles',
            'pageLayout',
            'statistics',
            'styleParts',
            'templateProfile',
            'sheets',
            'slides',
            'tables',
            'paragraphs'
          ])
            delete metadata[field];
          output = { ...output, metadata: { ...metadata, inspectionRequired: true } };
        }
        return {
          ...base,
          outcome: 'succeeded',
          output: {
            ...output,
            // B05/V87: the scope status is the OWNER's actual report, never
            // a hardcoded confirmation — a failed or missing release stays
            // visible beside the settled business result.
            cordisScope: {
              plugin: 'keeco-office',
              loaded: true,
              release: failedReleases.length > 0 ? 'failed' : 'confirmed',
              ...(failedReleases.length > 0
                ? {
                    releaseFailures: failedReleases.map((release) => ({
                      resource: release.resource,
                      failure: release.failure ?? 'not acknowledged'
                    }))
                  }
                : {})
            }
          },
          effectReport: {
            sideEffect: capability.sideEffectForInput!(command.input),
            completed: true
          }
        };
      } catch (cause) {
        const code = safeFailureCode(cause);
        return {
          ...base,
          outcome: 'failed',
          error: { code, message: failureMessage(cause, code) },
          effectReport: {
            sideEffect: capability.sideEffectForInput!(command.input),
            completed: false
          }
        };
      }
    }
  };
}
