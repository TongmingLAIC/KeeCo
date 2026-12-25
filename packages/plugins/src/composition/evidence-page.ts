import {
  historyContentDigest,
  SESSION_TOOL_RESULT_BYTES,
  type RunToolEvidence
} from '@keeco/agent-runtime/portable';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { z } from 'zod';
import { toolReadback } from './tool-readback.js';

export const defaultEvidenceCharacters = 4096;
/** Pages up to this size keep the smaller character default they were recorded with. */
const smallPageBytes = 8 * 1024;

const evidencePageFields = {
  maxBytes: z.number().int().positive().max(SESSION_TOOL_RESULT_BYTES).optional(),
  fieldPath: z
    .string()
    .max(1024)
    .regex(/^(?:\/(?:[^~/]|~[01])*)*$/)
    .optional(),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional()
};
const selectionSchema = z.object(evidencePageFields);
const extraProperties = z.toJSONSchema(selectionSchema, { io: 'input' }).properties;
const supportsPaging = (id: string) => id === 'agent.result' || id === 'session.evidence.read';
const selectionKeys = Object.keys(evidencePageFields);
const hasSelection = (input: Record<string, unknown>) =>
  selectionKeys.some((key) => input[key] !== undefined);

const pagingSchemas = new WeakMap<z.ZodObject, z.ZodObject>();

export function evidenceInputSchema(id: string, schema: z.ZodObject) {
  if (!supportsPaging(id)) return schema;
  const existing = pagingSchemas.get(schema);
  if (existing) return existing;
  const extended = schema
    .safeExtend(evidencePageFields)
    .refine(
      (input) => input.part !== 'index' || !hasSelection(input),
      'Paging by content is unavailable for the index.'
    );
  pagingSchemas.set(schema, extended);
  return extended;
}

export function extendEvidencePageSchema(id: string, schema: Record<string, unknown>) {
  if (!supportsPaging(id)) return schema;
  return {
    ...schema,
    properties: { ...(schema.properties as Record<string, unknown>), ...extraProperties }
  };
}

export function evidencePageDescription(id: string, description: string) {
  if (!supportsPaging(id)) return description;
  return (
    description +
    ' Content pages use maxBytes (default ' +
    SESSION_TOOL_RESULT_BYTES +
    ' including metadata). fieldPath is a JSON Pointer. startLine/endLine are inclusive from 1. Reuse selectors with relative nextOffset. Digest covers the full part.'
  );
}

export function boundedEvidenceParameters(
  input: Record<string, unknown>,
  enabled: boolean
): Record<string, unknown> {
  if (enabled)
    return input.maxBytes === undefined ? { ...input, maxBytes: SESSION_TOOL_RESULT_BYTES } : input;
  if (hasSelection(input)) throw new Error('tool_result_range_invalid');
  return input;
}

function selectContent(
  original: string,
  selection: z.infer<typeof selectionSchema>,
  invalid: string
) {
  let text = original;
  if (selection.fieldPath !== undefined) {
    let value: unknown;
    try {
      value = JSON.parse(original);
    } catch {
      throw new Error(invalid);
    }
    for (const segment of selection.fieldPath.split('/').slice(1)) {
      const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
      if (
        !value ||
        typeof value !== 'object' ||
        !Object.hasOwn(value, key) ||
        (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key))
      )
        throw new Error(invalid);
      value = (value as Record<string, unknown>)[key];
    }
    text = typeof value === 'string' ? value : JSON.stringify(value);
  }
  const { startLine = 1, endLine } = selection;
  if (endLine !== undefined && endLine < startLine) throw new Error(invalid);
  let start = 0;
  for (let line = 1; line < startLine; line++) {
    start = text.indexOf('\n', start) + 1;
    if (start === 0) throw new Error(invalid);
  }
  if (endLine === undefined) return text.slice(start);
  let end = start;
  for (let line = startLine; line <= endLine; line++) {
    end = text.indexOf('\n', end) + 1;
    if (end === 0) return text.slice(start);
  }
  return text.slice(start, end);
}

function splitsPair(text: string, offset: number) {
  return (
    text.charCodeAt(offset - 1) >= 0xd800 &&
    text.charCodeAt(offset - 1) <= 0xdbff &&
    text.charCodeAt(offset) >= 0xdc00 &&
    text.charCodeAt(offset) <= 0xdfff
  );
}

export function evidencePage(
  original: string,
  parameters: Record<string, unknown>,
  invalidRange = 'tool_result_range_invalid',
  header: Record<string, unknown> = {}
) {
  const { offset = 0, maxBytes } = parameters;
  const {
    maxCharacters = typeof maxBytes === 'number' && maxBytes > smallPageBytes
      ? maxBytes
      : defaultEvidenceCharacters
  } = parameters;
  if (
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    typeof maxCharacters !== 'number' ||
    !Number.isSafeInteger(maxCharacters) ||
    maxCharacters < 1
  )
    throw new Error(invalidRange);
  if (hasSelection(parameters)) {
    const selection = selectionSchema.safeParse(boundedEvidenceParameters(parameters, true));
    if (!selection.success || !selection.data.maxBytes) throw new Error(invalidRange);
    const text = selectContent(original, selection.data, invalidRange);
    if (offset > text.length || splitsPair(text, offset)) throw new Error(invalidRange);
    const page = (end: number) => ({
      ...header,
      pageVersion: 1,
      ...selection.data,
      offset,
      content: text.slice(offset, end),
      totalCharacters: text.length,
      nextOffset: end < text.length ? end : null
    });
    const maxBytes = selection.data.maxBytes;
    const fits = (end: number) => utf8ByteLength(JSON.stringify(page(end))) <= maxBytes;
    let high = Math.min(text.length, offset + Math.min(maxCharacters, maxBytes));
    if (splitsPair(text, high)) high--;
    // A final page encodes nextOffset as null, so test it before numeric cursors.
    if (fits(high) && (high > offset || offset === text.length)) return page(high);
    let low = offset;
    while (low < high) {
      let middle = Math.ceil((low + high) / 2);
      if (splitsPair(text, middle)) middle++;
      if (fits(middle)) low = middle;
      else {
        high = middle - 1;
        if (splitsPair(text, high)) high--;
      }
    }
    if (low <= offset) throw new Error(invalidRange);
    return page(low);
  }
  const content = original.slice(offset, offset + maxCharacters);
  const end = offset + content.length;
  return {
    ...header,
    offset,
    content,
    totalCharacters: original.length,
    nextOffset: end < original.length ? end : null
  };
}

/** Format already authorized material identically at dispatch and on replay. */
export function runEvidencePage(
  evidence: RunToolEvidence,
  parameters: Record<string, unknown>,
  options: {
    sourceRunId?: string;
    invalidPart?: string;
    invalidRange?: string;
    digestMismatch?: string;
  } = {}
) {
  const part = parameters.part ?? 'result';
  const material =
    part === 'result' || part === 'failure'
      ? evidence.result
      : part === 'arguments'
        ? evidence.arguments
        : null;
  if (!material) throw new Error(options.invalidPart ?? 'tool_arguments_unavailable');
  const contentDigest = historyContentDigest(material.content);
  if (parameters.expectedDigest !== undefined && parameters.expectedDigest !== contentDigest)
    throw new Error(options.digestMismatch ?? 'tool_evidence_digest_mismatch');
  return evidencePage(material.content, parameters, options.invalidRange, {
    callId: evidence.callId,
    tool: evidence.tool,
    part,
    ...(part === 'failure' ? { outcome: 'failed' } : {}),
    ...(options.sourceRunId !== undefined
      ? { sourceRunId: options.sourceRunId, historical: true }
      : {}),
    contentDigest,
    encoding: material.encoding,
    rangeUnit: 'utf16-code-units'
  });
}

/** Before the 4096-unit default, an omitted limit returned the entire remainder.
 * Only replay that shape for a recorded final page. Callers still compare the
 * reconstructed page and digest against the original authorized material. */
export function recordedEvidenceParameters(parameters: Record<string, unknown>, receipt: unknown) {
  if (
    typeof receipt === 'object' &&
    receipt &&
    'pageVersion' in receipt &&
    receipt.pageVersion === 1
  )
    return boundedEvidenceParameters(
      'maxBytes' in receipt
        ? { ...parameters, maxBytes: parameters.maxBytes ?? receipt.maxBytes }
        : parameters,
      true
    );
  if (
    typeof receipt === 'object' &&
    receipt &&
    'part' in receipt &&
    receipt.part === 'result' &&
    'tool' in receipt &&
    typeof receipt.tool === 'string' &&
    'offset' in receipt &&
    typeof receipt.offset === 'number' &&
    'nextOffset' in receipt &&
    typeof receipt.nextOffset === 'number'
  ) {
    const readback = toolReadback(receipt.tool);
    const length = receipt.nextOffset - receipt.offset;
    const requested = parameters.maxCharacters;
    if (
      readback &&
      ((requested === undefined && length === readback.defaultCharacters) ||
        (typeof requested === 'number' &&
          requested > readback.maxCharacters &&
          length === readback.maxCharacters))
    )
      return { ...parameters, maxCharacters: length };
  }
  if (
    parameters.maxCharacters === undefined &&
    typeof receipt === 'object' &&
    receipt !== null &&
    'nextOffset' in receipt &&
    receipt.nextOffset === null &&
    'content' in receipt &&
    typeof receipt.content === 'string' &&
    receipt.content.length > defaultEvidenceCharacters
  )
    return { ...parameters, maxCharacters: Number.MAX_SAFE_INTEGER };
  return parameters;
}
