import { isRecordedOfficeUseTool, OFFICE_USE_CAPABILITY } from '@keeco/office/task-policy';
import type { RecordedResultOwner } from '@keeco/kernel-api';
import {
  committedOfficeReceipt,
  isOfficeHistoryTool,
  isOfficePreviewTool
} from '../host/history-tools.js';

const retired = (tool: string) => tool === 'plugin.keeco-office';
const saving = [
  'create',
  'transact',
  'compose',
  'confirm',
  'undo',
  'redo',
  'export',
  'startgeneration',
  'generatepage',
  'updateoutline'
];
const reading = new Set(['inspect', 'export', 'render']);
const text = (value: unknown, length: number) =>
  typeof value === 'string' && value.length <= length ? value : undefined;

export default {
  order: 1,
  value: {
    kind: 'office',
    owns: isOfficeHistoryTool,
    retired,
    shortens: isOfficePreviewTool,
    products: {
      tools: {
        [OFFICE_USE_CAPABILITY]: null,
        'plugin.keeco-office': null,
        ...Object.fromEntries(saving.map((operation) => [`office.${operation}`, operation]))
      },
      operations: saving,
      read(value) {
        const { documentId, version, digest } = (value ?? {}) as Record<string, unknown>;
        if (
          typeof documentId !== 'string' ||
          !documentId ||
          typeof version !== 'number' ||
          !Number.isSafeInteger(version) ||
          version < 1 ||
          typeof digest !== 'string' ||
          !/^(?:sha256:)?[a-f0-9]{64}$/.test(digest)
        )
          return null;
        return {
          resourceId: `document:${documentId}`,
          versionRef: `v${version}`,
          digest: digest.replace(/^sha256:/, '')
        };
      }
    },
    uses(tool, args, result) {
      const receipt = committedOfficeReceipt(tool, args, { outcome: 'succeeded', result });
      if (!receipt) return [];
      const operation = String(receipt.invocation.operation);
      const { documentId, version, digest } = receipt.result;
      return [
        {
          ref: {
            kind: 'document',
            id: String(documentId),
            version: String(version),
            digest: String(digest)
          },
          role: reading.has(operation) ? 'read' : 'changed',
          operation
        }
      ];
    },
    reference(tool, result) {
      if (!isRecordedOfficeUseTool(tool) && !retired(tool)) return;
      const documentId = text(result.documentId, 256);
      const sourceName = text(result.sourceName, 255);
      if (documentId === undefined || sourceName === undefined) return;
      const format = text(result.format, 16);
      const digest = text(result.digest, 128);
      return {
        documentReference: {
          documentId,
          sourceName,
          ...(format !== undefined ? { format } : {}),
          ...(typeof result.version === 'number' && Number.isFinite(result.version)
            ? { version: result.version }
            : {}),
          ...(digest !== undefined ? { digest } : {})
        }
      };
    }
  } satisfies RecordedResultOwner
};
