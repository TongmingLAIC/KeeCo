import { SESSION_TOOL_RESULT_BYTES } from '@keeco/agent-runtime/portable';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { pptxInspectionWindow, wordInspectionWindow } from '@keeco/office/portable';
import { OFFICE_USE_CAPABILITY } from '@keeco/office/task-policy';
import { isResultRecord as record, type ToolResultProvider } from '../../../tool-results.js';
import {
  canPreviewOfficeResult,
  isOfficeHistoryTool,
  isOfficePreviewTool
} from '../host/history-tools.js';

import { catalog, defaultCharacters } from './tool.readback.js';

const nextTools: Readonly<Record<string, readonly string[]>> = {
  'office.open': ['office.inspect', 'office.transact', 'office.export'],
  'office.inspect': ['office.transact', 'office.export'],
  'office.transact': ['office.inspect', 'office.export', 'office.render'],
  'office.render': ['office.export', 'office.transact']
};

const provider: ToolResultProvider = (tool) => {
  if (!isOfficeHistoryTool(tool)) return;
  const multiplexed = tool === OFFICE_USE_CAPABILITY;
  const isCatalog = catalog(tool, undefined);
  return {
    ...(nextTools[tool] ? { nextTools: nextTools[tool] } : {}),
    canPreview: (value, invocation) =>
      !invocation || canPreviewOfficeResult(tool, invocation.args, value),
    preview({ value, read, totalCharacters, bytes, run, failed }) {
      if (
        !run ||
        run.legacy === true ||
        !isOfficePreviewTool(tool) ||
        failed ||
        bytes <= SESSION_TOOL_RESULT_BYTES
      )
        return;
      try {
        return (
          (run.legacy ? null : commandIndex(value, read, totalCharacters)) ??
          officeReadPreview(value, read, totalCharacters, !run.legacy) ??
          undefined
        );
      } catch {
        // An unfamiliar block must not invalidate the original receipt.
        return;
      }
    },
    details(payload) {
      if (
        !isOfficePreviewTool(tool) ||
        !record(payload) ||
        payload.format !== 'xlsx' ||
        !record(payload.metadata)
      )
        return;
      const issues = payload.metadata.issues;
      if (issues) return { fields: { issues } };
    },
    ...(isCatalog || multiplexed
      ? {
          compact(args: unknown, value: unknown, callId: string, continuity: boolean) {
            // Continuous multiplexed calls must replay the exact view checked by the input guard.
            if (
              (multiplexed && continuity) ||
              !catalog(tool, args) ||
              !record(value) ||
              !Array.isArray(value.templates)
            )
              return;
            const templates = [];
            let rowCharacters = 0;
            for (const row of value.templates.slice(0, 20)) {
              if (!record(row)) continue;
              const { templateId, revisionId, key, name, format, kind, origin } = row;
              const entry = { templateId, revisionId, key, name, format, kind, origin };
              rowCharacters += JSON.stringify(entry).length + 1;
              if (rowCharacters > 3200) break;
              templates.push(entry);
            }
            return JSON.stringify({
              templates,
              totalTemplates: value.templates.length,
              readback: {
                tool: 'agent.result',
                arguments: { callId, part: 'result', maxCharacters: defaultCharacters }
              },
              detail:
                'Full authorized rows, manifests and remaining entries are available from this receipt. Use nextOffset to continue.'
            });
          }
        }
      : {})
  };
};

function commandIndex(value: unknown, read: Record<string, string>, totalCharacters: number) {
  if (!record(value) || !Array.isArray(value.formatCapabilities)) return;
  const formats = value.formatCapabilities.map((row, index) => {
    if (!record(row)) return;
    const { format, editable, composable, creatable, commands } = row;
    const fields = record(row.commandSchemas)
      ? Object.fromEntries(
          Object.entries(row.commandSchemas).flatMap(([key, schema]) =>
            record(schema) &&
            Array.isArray(schema.fields) &&
            schema.fields.every((field) => typeof field === 'string')
              ? [[key, schema.fields]]
              : []
          )
        )
      : {};
    return {
      format,
      editable,
      composable,
      creatable,
      ...(Object.keys(fields).length ? { fields } : { commands }),
      schemaPath: '/formatCapabilities/' + index + '/commandSchemas'
    };
  });
  const view = JSON.stringify({
    historicalEvidence: {
      version: 'tool-result-preview-v1',
      totalCharacters,
      read,
      note: 'Operation index. fields lists accepted argument names per command. For details read fieldPath = schemaPath + "/" + command name. Do not load the full catalog.'
    },
    formats
  });
  return utf8ByteLength(view) <= SESSION_TOOL_RESULT_BYTES ? view : undefined;
}

function officeReadPreview(
  value: unknown,
  read: Record<string, string>,
  totalCharacters: number,
  withReferences: boolean
) {
  if (!record(value)) return null;
  const doc = record(value.value) ? value.value : value;
  const data = doc.metadata;
  if (!record(data) || data.partial || data.coverage || data.textSearch) return null;
  const { documentId, version, digest, sourceName, format } = doc;
  if (
    format !== 'pptx' &&
    (format !== 'docx' ||
      data.kind !== 'docx' ||
      !record(data.statistics) ||
      !Array.isArray(data.blocks) ||
      !data.blocks.every(record) ||
      !Array.isArray(data.styles))
  )
    return null;
  const { metadata, next } =
    format === 'pptx'
      ? pptxInspectionWindow(data, 0, 0, withReferences)
      : wordInspectionWindow(data);
  const content = JSON.stringify({
    historicalEvidence: {
      version: 'tool-result-preview-v1',
      totalCharacters,
      read,
      note:
        format === 'pptx'
          ? 'Slide text in deck order. For missing text inspect with next.input as arguments. Read the original result only for details such as formatting, edit IDs or notes.'
          : 'Word body text and outline only. For formatting inspect target:{blockId} or read the original result. Follow next.input only for more text.'
    },
    retained: {
      documentId,
      version,
      digest,
      sourceName,
      format,
      ...(doc.attachmentCopy === 'new' || doc.attachmentCopy === 'existing'
        ? { attachmentCopy: doc.attachmentCopy }
        : {}),
      metadata
    },
    ...(next
      ? { next: { operation: 'inspect', input: { documentId, targetVersion: version, ...next } } }
      : {})
  });
  return utf8ByteLength(content) <= SESSION_TOOL_RESULT_BYTES ? content : null;
}

export default { order: 0, value: { module: 'office', aliases: ['session.office'], provider } };
