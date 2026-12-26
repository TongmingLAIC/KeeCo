import { isOfficeFormat, isRecordedOfficeUseTool } from '@keeco/office/task-policy';

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Both public tool surfaces enter the same Office source-authority boundary.
 * This is routing only: an unknown Office operation still requires an owner proof. */
export const isOfficeHistoryTool = (tool: string): boolean =>
  isRecordedOfficeUseTool(tool) || tool.startsWith('office.');

export const OFFICE_COMMITTED_RECEIPT_OPERATIONS = [
  'create',
  'open',
  'inspect',
  'transact',
  'compose',
  'export',
  'undo',
  'redo',
  'render',
  'startgeneration',
  'generatepage',
  'updateoutline',
  'applybrand'
] as const;
export type OfficeCommittedReceiptOperation = (typeof OFFICE_COMMITTED_RECEIPT_OPERATIONS)[number];
export const isOfficeCommittedReceiptOperation = (
  value: unknown
): value is OfficeCommittedReceiptOperation =>
  typeof value === 'string' &&
  (OFFICE_COMMITTED_RECEIPT_OPERATIONS as readonly string[]).includes(value);

export const isOfficeCommittedTool = (tool: string): boolean =>
  isRecordedOfficeUseTool(tool) ||
  (tool.startsWith('office.') && isOfficeCommittedReceiptOperation(tool.slice(7)));

export function committedOfficeReceipt(tool: string, recordedInvocation: unknown, body: unknown) {
  if (!isOfficeCommittedTool(tool)) return null;
  if (!record(recordedInvocation)) return null;
  if (
    !isRecordedOfficeUseTool(tool) &&
    Object.keys(recordedInvocation).some((key) => key !== 'arguments')
  )
    return null;
  const invocation = isRecordedOfficeUseTool(tool)
    ? recordedInvocation
    : { operation: tool.slice(7), arguments: recordedInvocation.arguments };
  if (
    !record(body) ||
    body.outcome !== 'succeeded' ||
    !record(body.result) ||
    !record(invocation) ||
    !record(invocation.arguments)
  )
    return null;
  if ('isError' in body.result && body.result.isError !== false) return null;
  // Native Session traces persist the ledger result envelope. Retain that
  // envelope in projections; only the domain receipt inside value is interpreted.
  const resultWrapper =
    !('documentId' in body.result) && 'value' in body.result ? body.result : null;
  const result = resultWrapper ? resultWrapper.value : body.result;
  if (!record(result)) return null;
  if (
    typeof result.documentId !== 'string' ||
    !isOfficeCommittedReceiptOperation(invocation.operation) ||
    (!['create', 'open'].includes(String(invocation.operation)) &&
      result.documentId !== invocation.arguments.documentId) ||
    !Number.isSafeInteger(result.version) ||
    Number(result.version) < 1 ||
    typeof result.digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(result.digest) ||
    'proposalId' in result ||
    'candidate' in result ||
    'reviewScopes' in result ||
    'status' in result
  )
    return null;
  if (invocation.operation === 'undo') {
    const args = invocation.arguments;
    const baseVersion = Number(result.version) - 1;
    const hasBase = 'baseDigest' in args || 'baseVersion' in args;
    if (
      typeof result.format !== 'string' ||
      !isOfficeFormat(result.format) ||
      !Number.isSafeInteger(result.restoredVersion) ||
      Number(result.restoredVersion) < 1 ||
      Number(result.restoredVersion) >= baseVersion ||
      result.restoredVersion !==
        (args.targetVersion === undefined ? baseVersion - 1 : args.targetVersion) ||
      ((hasBase || ['docx', 'xlsx', 'pptx', 'pdf'].includes(result.format)) &&
        (args.baseVersion !== baseVersion ||
          typeof args.baseDigest !== 'string' ||
          !/^[a-f0-9]{64}$/.test(args.baseDigest)))
    )
      return null;
  }
  if (
    invocation.operation === 'open' &&
    (typeof invocation.arguments.attachmentId !== 'string' ||
      !invocation.arguments.attachmentId ||
      (invocation.arguments.documentId !== undefined && invocation.arguments.documentId !== ''))
  )
    return null;
  if (
    invocation.operation === 'export' &&
    (typeof result.attachmentId !== 'string' ||
      !result.attachmentId ||
      typeof result.name !== 'string' ||
      !result.name ||
      typeof result.mediaType !== 'string' ||
      !result.mediaType ||
      !Number.isSafeInteger(result.sizeBytes) ||
      Number(result.sizeBytes) < 1 ||
      typeof result.contentDigest !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(result.contentDigest))
  )
    return null;
  return { body, result, invocation, resultWrapper };
}

export const OFFICE_PREFERENCE_OPERATIONS: readonly string[] = Object.freeze([
  'capabilities',
  'getdefaults',
  'listthemes',
  'listtemplates',
  'listbrands',
  'render'
]);

export const isOfficePreviewTool = (tool: unknown): boolean =>
  tool === 'office.open' ||
  tool === 'office.inspect' ||
  tool === 'office.capabilities' ||
  isRecordedOfficeUseTool(tool);

/** Selection only. Readback and model dispatch still require the live revision or catalog owner. */
export function canPreviewOfficeResult(tool: string, args: unknown, result: unknown): boolean {
  if (!isOfficePreviewTool(tool) || !record(args) || !record(result)) return false;
  const committed = committedOfficeReceipt(tool, args, { outcome: 'succeeded', result });
  if (tool === 'office.capabilities')
    return (
      Object.keys(args).length === 1 &&
      record(args.arguments) &&
      (!('isError' in result) || result.isError === false) &&
      Array.isArray(result.formatCapabilities)
    );
  if (tool === 'office.inspect') {
    const doc = committed?.result;
    return (
      !!doc &&
      record(doc.metadata) &&
      !doc.metadata.partial &&
      !doc.metadata.coverage &&
      !doc.metadata.textSearch &&
      (doc.format === 'pptx' ||
        doc.format === 'docx' ||
        (doc.format === 'xlsx' && Array.isArray(doc.metadata.issues)))
    );
  }
  if (committed) return true;
  if (
    typeof args.operation !== 'string' ||
    !OFFICE_PREFERENCE_OPERATIONS.includes(args.operation) ||
    !record(args.arguments) ||
    ('isError' in result && result.isError !== false)
  )
    return false;
  const value = 'value' in result ? result.value : result;
  if (!record(value)) return false;
  if (args.operation === 'capabilities') return true;
  if (args.operation === 'getdefaults')
    return (
      Object.keys(value).every((key) => ['themeId', 'brandId', 'cordisScope'].includes(key)) &&
      ['themeId', 'brandId'].every((key) => value[key] === null || typeof value[key] === 'string')
    );
  if (args.operation === 'render')
    return (
      typeof args.arguments.theme === 'string' &&
      args.arguments.documentId === undefined &&
      value.format === 'pptx' &&
      value.title === args.arguments.title &&
      record(value.preview)
    );
  const key = args.operation === 'listbrands' ? 'brands' : 'templates';
  const rows = value[key];
  return (
    Object.keys(value).every((field) => field === key || field === 'cordisScope') &&
    Array.isArray(rows) &&
    (key === 'brands' ||
      rows.every(
        (row) =>
          record(row) && typeof row.templateId === 'string' && typeof row.revisionId === 'string'
      ))
  );
}
