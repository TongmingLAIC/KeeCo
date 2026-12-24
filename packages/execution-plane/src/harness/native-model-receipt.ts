import type { DispatchReceipt } from '@keeco/harness';
import { MAX_OUTPUT_RECOVERIES } from '@keeco/contracts/language-protocol';
import type { FinishReason, Message, StreamChunk, TokenUsage } from '@keeco/harness/runtime/types';

type ReceiptUsage = NonNullable<DispatchReceipt['usage']>;

/** Receipts use aggregate input; runtime streams use disjoint input buckets. */
export function receiptUsageToRuntime(usage: ReceiptUsage): TokenUsage {
  return {
    inputTokens: usage.promptTokens - (usage.cacheReadTokens ?? 0) - (usage.cacheWriteTokens ?? 0),
    outputTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {})
  };
}

export function runtimeUsageToReceipt(usage: TokenUsage): ReceiptUsage {
  const promptTokens =
    usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  return {
    promptTokens,
    completionTokens: usage.outputTokens,
    totalTokens: usage.totalTokens ?? promptTokens + usage.outputTokens,
    ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {})
  };
}

/** Request boundaries of the cut-off replies that lead up to `messageId`, newest first. */
export function outputContinuationSeqs(
  messages: readonly { id?: string; source?: Message['source'] }[],
  messageId: string
): number[] {
  const seqs: number[] = [];
  let anchor: string | undefined = messageId;
  while (anchor && seqs.length < MAX_OUTPUT_RECOVERIES) {
    const at: number = messages.findLastIndex(
      (message) =>
        message.source?.kind === 'runtime-notice' &&
        message.source.outputRecovery?.afterMessageId === anchor
    );
    const source = messages[at]?.source;
    const seq =
      source?.kind === 'runtime-notice' ? source.outputRecovery?.fromBoundarySeq : undefined;
    if (seq === undefined) break;
    seqs.push(seq);
    // The cut-off reply is itself a continuation only when nothing but host notices precedes it.
    let before = messages.findLastIndex((message, i) => i < at && message.id === anchor) - 1;
    while (before >= 0 && messages[before]!.source?.kind === 'runtime-context') before--;
    const previous: Message['source'] | undefined = messages[before]?.source;
    anchor =
      previous?.kind === 'runtime-notice' ? previous.outputRecovery?.afterMessageId : undefined;
  }
  return seqs;
}

/** Assembled final result of one model stream — the replayable payload. */
export interface StreamResult {
  /** The cut-off reply this text continues. */
  continuedFromCallId?: string;
  /** Every reply this text continues, newest first, when there is more than one. */
  continuedFromCallIds?: string[];
  visibleFileReads?: readonly { callId: string; digest: string }[];
  retryRoute?: { provider: string; model: string };
  contextStatistics?: import('@keeco/contracts').ModelContextStatistics;
  text: string;
  media?: Array<
    | import('@keeco/harness/runtime/types').ImageBlock
    | import('@keeco/harness/runtime/types').FileBlock
  >;
  reasoning: string;
  toolCalls: { id: string; name: string; arguments: string }[];
  usage?: ReceiptUsage;
  /** Upstream finish reason verbatim ({ kind, ... }); replayed as-is. */
  finish?: FinishReason;
}

/**
 * F04.4 — lossless reconstruction of the assembled blocks for one replay.
 * A receipt that carries its per-block view replays those blocks exactly
 * (two text blocks replay as two); receipts recorded before that field (and
 * tool receipts) fall back to synthesizing one block per aggregate.
 */
export function replayBlocks(
  receipt: DispatchReceipt,
  result: Partial<StreamResult>
): StreamChunk[] {
  const chunks: StreamChunk[] = [];
  if (receipt.blocks && receipt.blocks.length > 0) {
    receipt.blocks.forEach((block, position) => {
      chunks.push({
        type: 'block-start',
        index: position,
        blockType: block.type
      });
      chunks.push(
        block.type === 'tool-call'
          ? {
              type: 'block-end',
              index: position,
              block: {
                type: 'tool-call',
                id: block.id as never,
                name: block.name,
                arguments: block.arguments
              }
            }
          : { type: 'block-end', index: position, block: { ...block } }
      );
    });
    return chunks;
  }
  let index = 0;
  const at = () => index++;
  if (typeof result.reasoning === 'string' && result.reasoning !== '') {
    const i = at();
    chunks.push({ type: 'block-start', index: i, blockType: 'reasoning' });
    chunks.push({
      type: 'block-end',
      index: i,
      block: { type: 'reasoning', text: result.reasoning }
    });
  }
  if (typeof result.text === 'string' && result.text !== '') {
    const i = at();
    chunks.push({ type: 'block-start', index: i, blockType: 'text' });
    chunks.push({ type: 'block-end', index: i, block: { type: 'text', text: result.text } });
  }
  for (const call of result.toolCalls ?? []) {
    const i = at();
    chunks.push({ type: 'block-start', index: i, blockType: 'tool-call' });
    chunks.push({
      type: 'block-end',
      index: i,
      block: {
        type: 'tool-call',
        id: call.id as never,
        name: call.name,
        arguments: call.arguments
      }
    });
  }
  return chunks;
}
