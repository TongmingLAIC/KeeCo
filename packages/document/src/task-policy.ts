import { FORMATS, type OfficeFormat } from './format-capabilities.js';

export const OFFICE_USE_CAPABILITY = 'office.use';

/** Durable receipts retain the tool ID that was recorded at execution. */
export function isRecordedOfficeUseTool(id: unknown): boolean {
  return id === OFFICE_USE_CAPABILITY || id === 'session.office';
}

export function officeToolOperation(id: string, args: Readonly<Record<string, unknown>> = {}) {
  if (id === OFFICE_USE_CAPABILITY)
    return typeof args.operation === 'string' ? args.operation : undefined;
  return id.startsWith('office.') ? id.slice('office.'.length) : undefined;
}

/** Only private document authoring operations. Publishing templates, sharing,
 * filesystem writes and accepting a human review are separate decisions. */
export const DOCUMENT_TASK_OPERATIONS = [
  'create',
  'open',
  'inspect',
  'render',
  'export',
  'transact',
  'compose',
  'undo',
  'redo',
  'listproposals',
  'propose',
  'reject',
  'startgeneration',
  'updateoutline',
  'generatepage'
] as const;
export type DocumentTaskOperation = (typeof DOCUMENT_TASK_OPERATIONS)[number];

export function documentTaskOperations(format: OfficeFormat): readonly DocumentTaskOperation[] {
  const descriptor = FORMATS[format];
  if (!descriptor.available) return [];
  return DOCUMENT_TASK_OPERATIONS.filter((operation) => {
    if (operation === 'create') return descriptor.creatable;
    if (operation === 'compose') return descriptor.composable;
    if (['transact', 'undo', 'redo', 'propose', 'reject'].includes(operation))
      return descriptor.editable;
    if (['startgeneration', 'updateoutline', 'generatepage'].includes(operation))
      return descriptor.generation === true;
    return true;
  });
}

export {
  FORMATS,
  formatForDocumentName,
  isOfficeFormat,
  type OfficeFormat
} from './format-capabilities.js';

export const officeWriteOperations = [
  'create',
  'compose',
  'transact',
  'confirm',
  'undo',
  'redo',
  'applybrand',
  'startgeneration',
  'generatepage',
  'updateoutline'
] as const;
