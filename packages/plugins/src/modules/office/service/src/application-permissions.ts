import type { Operation, OfficeArguments } from './arguments.js';

/** Original operation identities remain intact; application settings group their actual effects. */
export const DOCUMENT_APPLICATION_OPERATIONS = {
  capabilities: 'documents.read',
  inspect: 'documents.read',
  render: 'documents.read',
  listproposals: 'documents.read',
  listtemplates: 'documents.read',
  listthemes: 'documents.read',
  listbrands: 'documents.read',
  getdefaults: 'documents.read',
  previewtemplate: 'documents.read',
  create: 'documents.create',
  open: 'documents.create',
  compose: 'documents.edit',
  transact: 'documents.edit',
  undo: 'documents.edit',
  redo: 'documents.edit',
  startgeneration: 'documents.edit',
  generatepage: 'documents.edit',
  updateoutline: 'documents.edit',
  applybrand: 'documents.edit',
  propose: 'documents.review',
  confirm: 'documents.review',
  reject: 'documents.review',
  export: 'documents.export',
  savetemplate: 'documents.templates',
  confirmtemplate: 'documents.templates',
  revoketemplate: 'documents.templates',
  savebrand: 'documents.templates',
  revokebrand: 'documents.templates',
  confirmbrand: 'documents.templates',
  setdefaults: 'documents.defaults'
} as const satisfies Record<Operation, string>;
export type DocumentApplicationPermission = (typeof DOCUMENT_APPLICATION_OPERATIONS)[Operation];
export function documentApplicationPermission(
  operation: string
): DocumentApplicationPermission | undefined {
  return Object.hasOwn(DOCUMENT_APPLICATION_OPERATIONS, operation)
    ? DOCUMENT_APPLICATION_OPERATIONS[operation as Operation]
    : undefined;
}
export function documentApplicationPermissions(
  operation: Operation,
  args: OfficeArguments
): readonly string[] {
  // Original responses and saved defaults/templates can contain existing content.
  const permissions = new Set<string>([
    'documents.read',
    DOCUMENT_APPLICATION_OPERATIONS[operation]
  ]);
  const assets = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(assets);
    if (!value || typeof value !== 'object') return false;
    const record = value as Record<string, unknown>;
    return typeof record.assetId === 'string' || Object.values(record).some(assets);
  };
  if (typeof args.attachmentId === 'string' || assets(args.commands) || assets(args.plan))
    permissions.add('files.read');
  return [...permissions];
}
