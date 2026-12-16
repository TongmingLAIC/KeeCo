import {
  isZeroPdfRegion,
  validGrant,
  validId,
  validPdfRegion,
  type DocumentGrant,
  type DocumentRevision,
  type PdfRegion
} from '@keeco/document/portable';

/**
 * Human review scopes, ported from runtime/review_scope.go. A scope
 * is supplied by the trusted host from its sealed user request — never from a
 * model's tool arguments — and can only narrow normal actor access.
 */

export interface ReviewScope {
  /** Sealed human request intent; never accepted from model arguments. */
  intent?: 'analyze' | 'edit' | 'suggest';
  /** Exact human note revisions that produced this proposal. */
  reviewAnnotations?: { id: string; updatedAt: string }[];
  documentId: string;
  version: number;
  digest: string;
  format: string;
  slideId?: string;
  elementId?: string;
  blockId?: string;
  sheetId?: string;
  cell?: string;
  range?: string;
  startCharacter?: number;
  endCharacter?: number;
  page?: number;
  region?: PdfRegion;
  annotationId?: string;
}

export function reviewScopeValid(scope: ReviewScope): boolean {
  // Same per-format narrowing as the Document grant: a review scope is a
  // DocumentGrant sealed for one exact version.
  const grant: DocumentGrant = {
    documentId: scope.documentId,
    version: scope.version,
    digest: scope.digest,
    format: scope.format,
    slideId: scope.slideId ?? '',
    elementId: scope.elementId ?? '',
    blockId: scope.blockId ?? '',
    sheetId: scope.sheetId ?? '',
    cell: scope.cell ?? '',
    range: scope.range ?? '',
    startCharacter: scope.startCharacter ?? 0,
    endCharacter: scope.endCharacter ?? 0,
    page: scope.page ?? 0,
    region: scope.region ?? {
      coordinateSpace: '',
      xMinPt: 0,
      yMinPt: 0,
      xMaxPt: 0,
      yMaxPt: 0
    },
    annotationId: scope.annotationId ?? ''
  };
  return (
    validGrant(grant) &&
    (scope.format !== 'xlsx' || !scope.cell || xlsxCellPosition(scope.cell) !== null)
  );
}

export function xlsxCellPosition(cell: string): { row: number; column: number } | null {
  const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(cell.trim().toUpperCase());
  if (!match) return null;
  let column = 0;
  for (const letter of match[1]!) column = column * 26 + letter.charCodeAt(0) - 64;
  const row = Number(match[2]);
  return column <= 16_384 && row <= 1_048_576 ? { row, column } : null;
}

export function xlsxRangeBounds(
  range: string
): { top: number; left: number; bottom: number; right: number } | null {
  const [first, last, extra] = range.split(':');
  if (!first || extra !== undefined) return null;
  const start = xlsxCellPosition(first);
  const end = xlsxCellPosition(last ?? first);
  if (!start || !end || start.row > end.row || start.column > end.column) return null;
  return { top: start.row, left: start.column, bottom: end.row, right: end.column };
}

export function xlsxScopeContainsCell(scope: ReviewScope, sheetId: string, cell: string): boolean {
  if (scope.format !== 'xlsx' || (scope.sheetId && scope.sheetId !== sheetId)) return false;
  const position = xlsxCellPosition(cell);
  if (!position) return false;
  if (scope.cell) {
    const allowed = xlsxCellPosition(scope.cell);
    return allowed !== null && allowed.row === position.row && allowed.column === position.column;
  }
  if (!scope.range) return true;
  const bounds = xlsxRangeBounds(scope.range);
  return Boolean(
    bounds &&
    position.row >= bounds.top &&
    position.row <= bounds.bottom &&
    position.column >= bounds.left &&
    position.column <= bounds.right
  );
}

export function scopeMatchesRevision(scope: ReviewScope, document: DocumentRevision): boolean {
  return (
    scope.documentId === document.id &&
    scope.version === document.version &&
    scope.digest === document.digest
  );
}

export function scopeCoversRevision(scope: ReviewScope, document: DocumentRevision): boolean {
  // A sealed scope authorizes the exact reviewed version only; historical
  // content never becomes readable through a review grant.
  return scopeMatchesRevision(scope, document);
}

// Commands on a selected element must not create a sibling outside that selection.
const PPTX_ELEMENT_COMMANDS = new Set([
  'setTextBody',
  'replaceText',
  'replaceTextRange',
  'setSoftBreak',
  'setTextRangeStyle',
  'setElementStyle',
  'setParagraphProps',
  'setTransform',
  'setPictureLum',
  'deleteElement',
  'insertTableRow',
  'deleteTableRow',
  'setTableCell',
  'setChartData'
]);

export interface ScopedCommand {
  type: string;
  slideId?: string;
  elementId?: string;
  blockId?: string;
  blockIds?: string[];
  sheetId?: string;
  cell?: string;
  range?: string | { startScalar: number; endScalar: number };
  paragraphId?: string;
  expectedText?: string;
  startCharacter?: number;
  endCharacter?: number;
  /** Native DOCX commands use sequential Unicode scalar offsets. */
  start?: number;
  count?: number;
  text?: string;
  page?: number;
  annotationId?: string;
}

export interface PdfInspectTarget {
  page: number;
  region?: PdfRegion;
  annotationId?: string;
  /** Unicode scalars in nonempty PDF.js text items joined with one ASCII space. */
  startCharacter?: number;
  endCharacter?: number;
}

/** undefined means malformed, null means an intentionally unscoped read. */
export function parsePdfInspectTarget(raw: unknown): PdfInspectTarget | null | undefined {
  if (raw === undefined) return null;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (
    Object.keys(value).some(
      (key) => !['page', 'region', 'annotationId', 'startCharacter', 'endCharacter'].includes(key)
    ) ||
    !Number.isSafeInteger(value['page']) ||
    (value['page'] as number) < 1
  )
    return undefined;
  const annotationId = value['annotationId'];
  if (annotationId !== undefined && (typeof annotationId !== 'string' || !validId(annotationId)))
    return undefined;
  const region = value['region'];
  if (
    region !== undefined &&
    (typeof region !== 'object' ||
      region === null ||
      Array.isArray(region) ||
      Object.keys(region).some(
        (key) => !['coordinateSpace', 'xMinPt', 'yMinPt', 'xMaxPt', 'yMaxPt'].includes(key)
      ) ||
      !validPdfRegion(region as PdfRegion))
  )
    return undefined;
  if (annotationId !== undefined && region !== undefined) return undefined;
  const start = value['startCharacter'],
    end = value['endCharacter'];
  const textRange = start !== undefined || end !== undefined;
  if (
    textRange &&
    (typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end <= start ||
      region !== undefined ||
      annotationId !== undefined)
  )
    return undefined;
  return {
    page: value['page'] as number,
    ...(region !== undefined ? { region: region as PdfRegion } : {}),
    ...(annotationId !== undefined ? { annotationId } : {}),
    ...(textRange ? { startCharacter: start as number, endCharacter: end as number } : {})
  };
}

/** Return the exact selected PDF read, never a whole-document fallback. */
export function resolvePdfReviewTarget(
  scopes: readonly ReviewScope[],
  documentId: string,
  raw: unknown
): PdfInspectTarget | null | undefined {
  const requested = parsePdfInspectTarget(raw);
  if (requested === undefined) return undefined;
  const matching = scopes.filter(
    (scope) => scope.documentId === documentId && scope.format === 'pdf'
  );
  if (requested === null) {
    const scope = matching[0];
    if (!scope) return undefined;
    if (!scope.page) return null;
    return {
      page: scope.page,
      ...(scope.region && !isZeroPdfRegion(scope.region) ? { region: scope.region } : {}),
      ...(scope.annotationId ? { annotationId: scope.annotationId } : {}),
      ...((scope.endCharacter ?? 0) > 0
        ? { startCharacter: scope.startCharacter ?? 0, endCharacter: scope.endCharacter }
        : {})
    };
  }
  return matching.some((scope) => {
    if (scope.page && scope.page !== requested.page) return false;
    if (scope.annotationId && scope.annotationId !== requested.annotationId) return false;
    if (
      (scope.endCharacter ?? 0) > 0 &&
      (requested.startCharacter === undefined ||
        requested.endCharacter === undefined ||
        requested.startCharacter < (scope.startCharacter ?? 0) ||
        requested.endCharacter > scope.endCharacter!)
    )
      return false;
    if (scope.region && !isZeroPdfRegion(scope.region)) {
      if (!requested.region) return false;
      if (
        scope.region.coordinateSpace !== requested.region.coordinateSpace ||
        scope.region.xMinPt !== requested.region.xMinPt ||
        scope.region.yMinPt !== requested.region.yMinPt ||
        scope.region.xMaxPt !== requested.region.xMaxPt ||
        scope.region.yMaxPt !== requested.region.yMaxPt
      )
        return false;
    }
    return true;
  })
    ? requested
    : undefined;
}

/** Legacy ReviewScope.authorize for one command (pptx narrowing shown; other
 *  formats refine when their engines land in P14-5c). */
export function scopeAuthorizeCommand(
  scope: ReviewScope,
  operation: string,
  command: ScopedCommand
): boolean {
  if (operation === 'capabilities') return true;
  switch (operation) {
    case 'inspect':
    case 'render':
    case 'listproposals':
    case 'listtemplates':
    case 'listthemes':
    case 'previewtemplate':
    case 'savetemplate':
    case 'confirmtemplate':
    case 'revoketemplate':
    case 'listbrands':
    case 'savebrand':
    case 'confirmbrand':
    case 'revokebrand':
    case 'getdefaults':
    case 'setdefaults':
      return true;
    case 'applybrand':
      return scope.format === 'pptx' && !(scope.slideId ?? '') && !(scope.elementId ?? '');
    case 'propose':
    case 'transact':
      break;
    default:
      return false;
  }
  // Normalize to the legacy Go zero-value ('') semantics: optional scope
  // fields arrive as undefined when unset.
  const scopeSlideId = scope.slideId ?? '';
  const scopeElementId = scope.elementId ?? '';
  if (scope.format === 'pptx') {
    if ((scope.endCharacter ?? 0) > 0)
      return (
        command.elementId === scopeElementId &&
        command.type === 'replaceTextRange' &&
        typeof command.paragraphId === 'string' &&
        typeof command.range === 'object'
      );
    if (command.type === 'replaceAllText') {
      if (scopeSlideId !== '' && command.slideId !== scopeSlideId) return false;
      if (scopeElementId !== '' && command.elementId !== scopeElementId) return false;
      return true;
    }
    if (scopeSlideId !== '' && (command.elementId ?? '') === '' && command.slideId !== scopeSlideId)
      return false;
    if (scopeElementId !== '') {
      return command.elementId === scopeElementId && PPTX_ELEMENT_COMMANDS.has(command.type);
    }
    return true;
  }
  if (scope.format === 'docx') {
    const blockId = scope.blockId ?? '';
    if (blockId === '') return true;
    if (hasDocxTextRange(scope)) return docxRangeAuthorizes(scope, command);
    if (command.type === 'replaceAllText')
      return (
        Array.isArray(command.blockIds) &&
        command.blockIds.length === 1 &&
        command.blockIds[0] === blockId
      );
    return (
      command.blockId === blockId &&
      [
        'setTextBody',
        'setTextSegment',
        'insertImage',
        'replaceImage',
        'setImageProperties',
        'deleteImage',
        'replaceTextRange',
        'setParagraphStyle',
        'setRunStyle',
        'setHyperlink',
        'setBookmark',
        'splitParagraph',
        'deleteParagraph'
      ].includes(command.type)
    );
  }
  if (scope.format === 'code' || scope.format === 'markdown' || scope.format === 'text') {
    return (
      command.type === 'patchSourceRange' &&
      Number.isInteger(command.startCharacter) &&
      Number.isInteger(command.endCharacter) &&
      command.startCharacter! >= (scope.startCharacter ?? 0) &&
      command.endCharacter! <= (scope.endCharacter ?? 0) &&
      command.endCharacter! >= command.startCharacter!
    );
  }
  if (scope.format === 'xlsx') {
    if (!scope.sheetId) return true;
    if (command.sheetId !== scope.sheetId) return false;
    if (!scope.cell && !scope.range) return true;
    if (
      command.type === 'setTableCell' ||
      command.type === 'setCellFormula' ||
      command.type === 'setCellStyle'
    )
      return Boolean(command.cell && xlsxScopeContainsCell(scope, command.sheetId, command.cell));
    if (
      !['setRangeValues', 'reorderRangeRows', 'setRangeStyle', 'setTable', 'insertChart'].includes(
        command.type
      ) ||
      !command.range
    )
      return false;
    const target = xlsxRangeBounds(typeof command.range === 'string' ? command.range : '');
    const selected = xlsxRangeBounds(scope.range ?? scope.cell ?? '');
    return Boolean(
      target &&
      selected &&
      target.top >= selected.top &&
      target.left >= selected.left &&
      target.bottom <= selected.bottom &&
      target.right <= selected.right
    );
  }
  if (scope.format === 'pdf') {
    if (
      scope.region ||
      (scope.endCharacter ?? 0) > 0 ||
      !Number.isSafeInteger(command.page) ||
      command.page! < 1 ||
      (scope.page && command.page !== scope.page)
    )
      return false;
    if (scope.annotationId)
      return (
        ['setPdfNote', 'removePdfNote'].includes(command.type) &&
        command.annotationId === scope.annotationId
      );
    return [
      'addPdfNote',
      'setPdfNote',
      'removePdfNote',
      'rotatePdfPage',
      'deletePdfPage',
      'insertPdfPage'
    ].includes(command.type);
  }
  // Unknown formats fail closed.
  return false;
}

/** Legacy reviewScopeSet.authorize for the whole invocation. PPTX narrowing
 *  shown; other formats refine when their engines land in P14-5c. */
export function scopesAuthorize(
  scopes: readonly ReviewScope[],
  documentId: string,
  operation: string,
  commands: Array<ScopedCommand>,
  target?: Record<string, unknown>,
  slideId?: string
): boolean {
  const matching = scopes.filter((scope) => scope.documentId === documentId);
  if (matching.length === 0)
    return [
      'capabilities',
      'listtemplates',
      'listthemes',
      'savetemplate',
      'confirmtemplate',
      'revoketemplate',
      'listbrands',
      'savebrand',
      'confirmbrand',
      'revokebrand',
      'getdefaults',
      'setdefaults'
    ].includes(operation);
  switch (operation) {
    case 'capabilities':
      return true;
    case 'export':
      return matching.every(
        (scope) =>
          !(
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
          )
      );
    case 'inspect': {
      if (matching.some((scope) => scope.format === 'pdf'))
        return resolvePdfReviewTarget(matching, documentId, target) !== undefined;
      if (matching.some((scope) => scope.format === 'xlsx')) {
        if (!target) return true;
        const sheetId = target['sheetId'];
        return (
          typeof sheetId === 'string' &&
          matching.some(
            (scope) => scope.format === 'xlsx' && (!scope.sheetId || scope.sheetId === sheetId)
          )
        );
      }
      // Legacy readTarget: a whole-deck scope sees any target; a narrowed
      // scope must exactly own the requested slide/element.
      if (!target) return true; // DOCX reads are narrowed inside the service.
      const targetSlide = typeof target.slideId === 'string' ? target.slideId : '';
      const targetElement = typeof target.elementId === 'string' ? target.elementId : '';
      return matching.some(
        (scope) =>
          (scope.format === 'pptx' &&
            ((scope.slideId ?? '') === '' || (scope.slideId ?? '') === targetSlide) &&
            ((scope.elementId ?? '') === '' || (scope.elementId ?? '') === targetElement)) ||
          (scope.format === 'docx' &&
            typeof target['blockId'] === 'string' &&
            ((scope.blockId ?? '') === '' || scope.blockId === target['blockId']))
      );
    }
    case 'render':
      return matching.some(
        (scope) =>
          (scope.format === 'pptx' &&
            !(scope.endCharacter ?? 0) &&
            ((scope.slideId ?? '') === '' || (slideId !== '' && scope.slideId === slideId))) ||
          (scope.format === 'docx' && !scope.blockId) ||
          (scope.format === 'xlsx' && !scope.sheetId && !scope.cell && !scope.range)
      );
    case 'listproposals':
    case 'listtemplates':
    case 'listthemes':
    case 'previewtemplate':
    case 'savetemplate':
    case 'confirmtemplate':
    case 'revoketemplate':
    case 'listbrands':
    case 'savebrand':
    case 'confirmbrand':
    case 'revokebrand':
    case 'getdefaults':
    case 'setdefaults':
      return true;
    case 'applybrand':
      return matching.some(
        (scope) => scope.format === 'pptx' && !(scope.slideId ?? '') && !(scope.elementId ?? '')
      );
    case 'propose':
    case 'transact':
      break;
    default:
      return false;
  }
  if (commands.length === 0) return false;
  if (matching.some(hasDocxTextRange)) return docxBatchCoverage(matching, commands) !== undefined;
  return commands.every((command) =>
    matching.some((scope) => scopeAuthorizeCommand(scope, operation, command))
  );
}

/** Legacy reviewScopeSet.canListProposal. */
export function scopeCanListProposal(
  scopes: readonly ReviewScope[],
  documentId: string,
  proposalScopes: readonly ReviewScope[]
): boolean {
  const matching = scopes.filter((scope) => scope.documentId === documentId);
  const unscoped = (scope: ReviewScope): boolean =>
    !scope.slideId &&
    !scope.elementId &&
    !scope.blockId &&
    !scope.sheetId &&
    !scope.cell &&
    !scope.range &&
    !scope.startCharacter &&
    !scope.endCharacter &&
    !scope.page &&
    !scope.annotationId;
  if (matching.some(unscoped)) return true;
  if (proposalScopes.length === 0) return false;
  return proposalScopes.every((proposal) =>
    matching.some((scope) => JSON.stringify(scope) === JSON.stringify(proposal))
  );
}

/** The ordered subset of scopes that actually covered at least one command of
 *  an approved batch (legacy authorizeDocumentCoverage covered map). */
export function coveredScopes(
  scopes: readonly ReviewScope[],
  documentId: string,
  commands: Array<ScopedCommand>
): ReviewScope[] {
  const matching = scopes.filter((scope) => scope.documentId === documentId);
  if (matching.some(hasDocxTextRange)) return docxBatchCoverage(matching, commands) ?? [];
  const covered: ReviewScope[] = [];
  for (const scope of scopes) {
    if (scope.documentId !== documentId) continue;
    if (commands.some((command) => scopeAuthorizeCommand(scope, 'transact', command)))
      covered.push(scope);
  }
  return covered;
}

export function hasDocxTextRange(scope: ReviewScope): boolean {
  return scope.format === 'docx' && (scope.endCharacter ?? 0) > 0;
}

function docxRangeAuthorizes(scope: ReviewScope, command: ScopedCommand): boolean {
  return (
    command.blockId === scope.blockId &&
    ['replaceTextRange', 'setRunStyle', 'setHyperlink', 'setBookmark'].includes(command.type) &&
    Number.isSafeInteger(command.start) &&
    Number.isSafeInteger(command.count) &&
    command.start! >= (scope.startCharacter ?? 0) &&
    // A bookmark may be a caret point (count 0); the other ranged edits need text.
    command.count! >=
      (command.type === 'replaceTextRange' || command.type === 'setBookmark' ? 0 : 1) &&
    command.start! + command.count! <= scope.endCharacter! &&
    (command.type !== 'replaceTextRange' || typeof command.text === 'string')
  );
}

/** Each command addresses the document produced by its predecessors, just as
 * the native engine does. Track the sealed intervals through those changes so
 * shortening a selection cannot authorize editing its former neighbours. */
function docxBatchCoverage(
  scopes: readonly ReviewScope[],
  commands: readonly ScopedCommand[]
): ReviewScope[] | undefined {
  const moving = scopes.map((scope) => ({ ...scope }));
  const covered = new Set<number>();
  for (const command of commands) {
    const owners = moving.flatMap((scope, index) => {
      // A completely deleted range still owns its insertion point.
      const allowed = hasDocxTextRange(scopes[index]!)
        ? docxRangeAuthorizes(scope, command)
        : scopeAuthorizeCommand(scope, 'transact', command);
      return allowed ? [index] : [];
    });
    if (!owners.length) return undefined;
    for (const index of owners) covered.add(index);
    if (command.type !== 'replaceTextRange') continue;
    const start = command.start;
    const count = command.count;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(count) ||
      typeof command.text !== 'string'
    )
      return undefined;
    const end = start! + count!;
    const length = [...command.text].length;
    const delta = length - count!;
    for (const [index, scope] of moving.entries()) {
      if (!hasDocxTextRange(scopes[index]!) || scope.blockId !== command.blockId) continue;
      const left = scope.startCharacter ?? 0;
      const right = scope.endCharacter!;
      if (count === 0 && start! >= left && start! <= right) {
        scope.endCharacter = right + length;
      } else if (end <= left) {
        scope.startCharacter = left + delta;
        scope.endCharacter = right + delta;
      } else if (start! < right) {
        scope.startCharacter = Math.min(left, start!);
        scope.endCharacter = Math.max(start! + length, right + delta);
      }
    }
  }
  return scopes.filter((_, index) => covered.has(index));
}

/** Only text explicitly selected by the human is disclosed for a ranged Word
 * reference. Never retain full runs, image alt text or paragraph siblings. */
export function selectedDocxMetadata(
  metadata: unknown,
  scopes: readonly ReviewScope[]
): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  const view = metadata as Record<string, unknown>;
  if (!Array.isArray(view['blocks'])) return undefined;
  if (scopes.some((scope) => !scope.blockId)) return view;
  const blocks: Record<string, unknown>[] = [];
  for (const scope of scopes) {
    const matches = view['blocks'].filter((value): value is Record<string, unknown> =>
      Boolean(value && typeof value === 'object' && value['blockId'] === scope.blockId)
    );
    if (!hasDocxTextRange(scope)) {
      if (!matches.length) return undefined;
      blocks.push(...matches);
      continue;
    }
    const start = scope.startCharacter ?? 0;
    const end = scope.endCharacter!;
    const block = matches.find((value) => {
      const offset = typeof value['startCharacter'] === 'number' ? value['startCharacter'] : 0;
      return (
        typeof value['text'] === 'string' &&
        value['truncated'] !== true &&
        start >= offset &&
        end <= offset + [...value['text']].length
      );
    });
    if (!block) return undefined;
    const offset = typeof block['startCharacter'] === 'number' ? block['startCharacter'] : 0;
    const boundaries = Array.isArray(block['imageBoundaries'])
      ? block['imageBoundaries']
      : Array.isArray(block['images'])
        ? block['images'].map((value: { textOffset?: number }) => value.textOffset)
        : [];
    blocks.push({
      blockId: scope.blockId,
      type: block['type'],
      editable: block['editable'],
      startCharacter: start,
      endCharacter: end,
      text: [...(block['text'] as string)].slice(start - offset, end - offset).join(''),
      imageBoundaries: boundaries.filter(
        (value) => Number.isSafeInteger(value) && value >= start && value <= end
      )
    });
  }
  return { kind: 'docx', partial: true, coverage: 'human-selection-only', blocks };
}
