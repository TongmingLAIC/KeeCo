import { utf8ByteLength } from '@keeco/contracts/utf8';
import { newEntityId } from '@keeco/ids';
import type { ContextModelCapacity } from '@keeco/agent-protocol';
import { contextInputCapacity } from './harness/context.js';
import type { GovernedAdHocModelCall } from './model-governance.js';

const size = (value: unknown) => utf8ByteLength(JSON.stringify(value));

/** What differs between summarizers of different histories: who speaks and what to retain. */
export interface SummaryVoice {
  instructions(characters: number): readonly string[];
  closing?: string;
}

/** Cost bounds of one summarizer. Serialized bytes conservatively bound text tokens. */
export interface SummaryShape {
  summaryBytes: number;
  windowShare: number;
  outputTokens: number;
  requestBytes: number;
  maxParts: number;
}

type CallInput = Parameters<GovernedAdHocModelCall>[0];
type CallBudget = NonNullable<CallInput['generate']['callBudget']>;

export function summaryRequest(
  voice: SummaryVoice,
  summaryLimit: number,
  summary: string,
  part: number,
  total: number,
  history: string
) {
  return {
    instructions: [...voice.instructions(Math.floor(summaryLimit / 4))],
    transcript: [
      { role: 'user' as const, content: JSON.stringify({ part, total }) },
      { role: 'user' as const, content: summary || '（无旧摘要）' },
      { role: 'user' as const, content: history },
      ...(voice.closing ? [{ role: 'user' as const, content: voice.closing }] : [])
    ],
    tools: []
  };
}

/** Reserves the output, the largest accepted previous summary, the request
 * envelope and provider framing before any history is admitted. */
export function planSummary(
  capacity: ContextModelCapacity | null,
  voice: SummaryVoice,
  shape: SummaryShape
): { summaryLimit: number; requestLimit: number; historyLimit: number; callBudget?: CallBudget } {
  const limits = contextInputCapacity(capacity);
  const contextWindowTokens = capacity?.contextWindowTokens || null;
  const maxOutputTokens = capacity?.maxOutputTokens || null;
  const summaryLimit = Math.min(
    shape.summaryBytes,
    Math.floor(limits.windowTokens * shape.windowShare)
  );
  const requestLimit = Math.min(shape.requestBytes, limits.availableInputTokens - 1_024);
  return {
    summaryLimit,
    requestLimit,
    historyLimit:
      requestLimit -
      summaryLimit -
      size(summaryRequest(voice, summaryLimit, '', shape.maxParts, shape.maxParts, '')),
    // Capacity reservations require the provider's published model window.
    ...(contextWindowTokens
      ? {
          callBudget: {
            maxInputTokens: contextWindowTokens,
            inputAccounting: 'capacity-reservation',
            maxOutputTokens: Math.min(
              shape.outputTokens,
              Math.floor(summaryLimit / 4),
              maxOutputTokens ?? shape.outputTokens
            ),
            outputReservationTokens: maxOutputTokens ?? contextWindowTokens
          }
        }
      : {})
  };
}

/** Splits by Unicode code points, never inside a character, and drops nothing.
 * Each point is charged its single JSON transport encoding. */
export function splitSummarySource(source: string, limit: number, rawLimit = Infinity): string[] {
  const parts: string[] = [];
  let part = '';
  let length = 0;
  let rawLength = 0;
  for (const point of source) {
    const bytes = size(point) - 2;
    const rawBytes = utf8ByteLength(point);
    if (length + bytes > limit || rawLength + rawBytes > rawLimit) {
      parts.push(part);
      part = '';
      length = 0;
      rawLength = 0;
    }
    part += point;
    length += bytes;
    rawLength += rawBytes;
  }
  if (part) parts.push(part);
  return parts;
}

export class ContextSummaryError extends Error {
  constructor(
    readonly code: 'input_too_large' | 'empty_summary' | 'unexpected_tools' | 'oversized_summary',
    readonly summaryBytes = 0
  ) {
    super(`context_summary_${code}`);
  }
}

async function abortable<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      })
    ]);
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
  }
}

/** Folds the parts into one summary, each request carrying the summary so far.
 * `validate` runs before every part and again immediately before its dispatch,
 * so a revoked or changed source never reaches the model. */
export async function summarizeParts(options: {
  call: GovernedAdHocModelCall;
  sessionId?: string;
  voice: SummaryVoice;
  parts: readonly string[];
  summaryLimit: number;
  requestLimit: number;
  callBudget?: CallBudget | undefined;
  /** Without a sealed fingerprint the first response pins the model for the rest. */
  fingerprint?: string | undefined;
  target(auditRequestId: string, fingerprint: string | undefined): Omit<CallInput, 'generate'>;
  signal: AbortSignal;
  validate(): Promise<void>;
  onPart?(progress: { completedParts: number; summaryBytes: number }): void;
}): Promise<string> {
  const { signal } = options;
  let summary = '';
  let fingerprint = options.fingerprint;
  for (const [index, part] of options.parts.entries()) {
    signal.throwIfAborted();
    await abortable(signal, options.validate);
    const request = summaryRequest(
      options.voice,
      options.summaryLimit,
      summary,
      index + 1,
      options.parts.length,
      part
    );
    if (size(request) > options.requestLimit) throw new ContextSummaryError('input_too_large');
    const auditRequestId = newEntityId();
    const response = await abortable(signal, () =>
      options.call({
        ...options.target(auditRequestId, fingerprint),
        generate: {
          ...request,
          stream: true,
          signal,
          auditRequestId,
          ...(options.sessionId
            ? {
                diagnosticPurpose: 'session-summary' as const,
                diagnosticSessionId: options.sessionId
              }
            : { diagnosticPurpose: 'compaction' as const }),
          ...(options.callBudget ? { callBudget: options.callBudget } : {}),
          beforeDispatch: async () => {
            signal.throwIfAborted();
            await options.validate();
            signal.throwIfAborted();
          }
        }
      })
    );
    signal.throwIfAborted();
    const summaryBytes = size(response.content ?? '');
    if (!response.content?.trim()) throw new ContextSummaryError('empty_summary', summaryBytes);
    if (response.toolCalls?.length) throw new ContextSummaryError('unexpected_tools', summaryBytes);
    if (summaryBytes > options.summaryLimit)
      throw new ContextSummaryError('oversized_summary', summaryBytes);
    fingerprint ??= response.modelFingerprint;
    summary = response.content.trim();
    options.onPart?.({ completedParts: index + 1, summaryBytes });
  }
  return summary;
}
