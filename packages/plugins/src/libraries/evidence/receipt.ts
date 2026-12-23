import { jsonDomainDeepEqual as isDeepStrictEqual } from '@keeco/contracts/json-domain';
import { NO_RESULT_EVIDENCE } from '@keeco/contracts/operation-result';
import type { RunToolEvidence, SessionToolEvidence } from '@keeco/agent-runtime/portable';
import type { ToolExecutionSuccess } from '@keeco/harness/runtime/tools';

// New execution fields must be classified before they can enter read history.
const nativeReadFields = {
  isError: true,
  value: true,
  content: true,
  observation: true,
  error: false,
  meta: false,
  additionalContexts: false,
  concludesTurn: false,
  verification: false
} satisfies Record<keyof ToolExecutionSuccess, boolean>;

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('memory_lineage_json_invalid');
  }
};

/** Interpret only verified success envelopes. Native rendered text cannot carry extra material. */
export function memoryHistoryValue(content: string): Record<string, unknown> {
  const body = parse(content);
  if (
    !record(body) ||
    body.outcome !== 'succeeded' ||
    !record(body.result) ||
    Object.keys(body).some((key) => !['outcome', 'result'].includes(key))
  )
    throw new Error('memory_history_envelope_unsupported');
  const result = body.result;
  if (!('value' in result)) return result;
  const block =
    Array.isArray(result.content) && result.content.length === 1 ? result.content[0] : null;
  const rendered: unknown =
    record(block) && typeof block.text === 'string' ? parse(block.text) : null;
  if (
    result.isError !== false ||
    !record(result.value) ||
    Object.keys(result).some(
      (key) =>
        !Object.hasOwn(nativeReadFields, key) ||
        !nativeReadFields[key as keyof ToolExecutionSuccess]
    ) ||
    ('observation' in result &&
      result.observation !== NO_RESULT_EVIDENCE &&
      (typeof result.observation !== 'string' || !/^[a-f0-9]{64}$/.test(result.observation))) ||
    !record(block) ||
    block.type !== 'text' ||
    Object.keys(block).some((key) => !['type', 'text'].includes(key)) ||
    JSON.stringify(rendered) !== block.text ||
    !isDeepStrictEqual(rendered, result.value)
  )
    throw new Error('memory_history_envelope_unsupported');
  return result.value;
}

function matchesLedger(
  entry: Pick<SessionToolEvidence, 'callId' | 'tool' | 'arguments' | 'content'>,
  evidence: RunToolEvidence
): boolean {
  if (evidence.callId !== entry.callId || evidence.tool !== entry.tool || !evidence.arguments)
    return false;
  if (
    !(evidence.arguments.encoding === 'recorded-json'
      ? evidence.arguments.content === entry.arguments
      : isDeepStrictEqual(parse(evidence.arguments.content), parse(entry.arguments)))
  )
    return false;
  const value = memoryHistoryValue(entry.content);
  return evidence.result.encoding === 'text'
    ? Object.keys(value).length === 1 && value.text === evidence.result.content
    : isDeepStrictEqual(value, parse(evidence.result.content));
}

export {
  memoryHistoryValue as sessionEvidenceReceiptValue,
  matchesLedger as sessionEvidenceMatchesReceipt
};
