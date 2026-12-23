import {
  FORMATS,
  isMutation,
  isSourceFormat,
  OfficeArgumentError,
  OfficeServiceError,
  parseInvocation
} from '@keeco/office/portable';
import { OFFICE_USE_CAPABILITY, officeToolOperation } from '@keeco/office/task-policy';
import type { SessionPolicy } from '../../../composition/session-policy.js';
import { isOfficeOperation } from '../executor.js';
import { authorizeOfficeUse } from '../session-tool.js';

const aliases = ['collaboration.office', 'plugin.keeco-office'];
const confirmation = new Set([
  'confirm',
  'confirmtemplate',
  'revoketemplate',
  'confirmbrand',
  'revokebrand'
]);

const policy: SessionPolicy = {
  module: 'office',
  nativeFailure(error) {
    if (!(error instanceof OfficeServiceError)) return;
    const reason = (error instanceof OfficeArgumentError && error.reason) || error.code;
    return { code: 'office.' + reason, message: error.message, harness: true };
  },
  attachments: {
    mediaTypes: Object.values(FORMATS)
      .filter((format) => format.available && format.editable && !isSourceFormat(format.name))
      .map((format) => format.mediaType),
    tools: ['office.open']
  },
  references: {
    tools: ['office.inspect', 'office.transact'],
    matches: ({ hasDocument }) => hasDocument
  },
  lookup: { report: ['office.inspect'] },
  internal: ['office.capabilities'],
  aliases,
  selections: authorizeOfficeUse,
  validate(id, args) {
    if (!id.startsWith('office.')) return;
    const operation = officeToolOperation(id, args);
    if (typeof operation !== 'string') throw new Error('office: operation is required');
    parseInvocation(operation, JSON.stringify(args.arguments));
  },
  classify(id, args) {
    const alias = aliases.includes(id);
    const operation = alias ? args.operation : officeToolOperation(id, args);
    if (typeof operation !== 'string' || !isOfficeOperation(operation)) return;
    if (confirmation.has(operation)) return 'confirmation';
    if (operation === 'capabilities') return alias ? 'internal' : 'metadata';
    if (operation === 'inspect' && id === OFFICE_USE_CAPABILITY) return 'selection-read';
    if (operation === 'create' || operation === 'open') return 'new-resource';
    if (!isMutation(operation)) return 'read';
    // Single-operation tools do not carry the sealed selection.
    if (operation !== 'transact' || (!alias && id !== OFFICE_USE_CAPABILITY)) return;
    const inner = args.arguments;
    if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return;
    const { documentId, baseVersion, baseDigest } = inner as Record<string, unknown>;
    if (typeof documentId === 'string' && documentId)
      return { documentId, baseVersion, baseDigest };
  }
};

export default { order: 60, value: policy };
