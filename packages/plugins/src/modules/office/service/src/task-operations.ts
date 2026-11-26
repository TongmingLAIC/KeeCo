import { FORMATS, type OfficeFormat } from './format-capabilities.js';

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

export * from './application-permissions.js';
