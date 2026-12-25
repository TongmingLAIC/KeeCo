import { imageGuidance } from './image-guidance.generated.js';
import { nativeToolReceiptLocator } from '@keeco/contracts';
export { nativeToolReceiptLocator };
import type { DriverTranscriptEntry } from '@keeco/agent-protocol';

/** Exact ledger material from one successful tool call. The locator confers no authority. */
export interface RunToolEvidence {
  readonly failureInfo?: { readonly name: string; readonly code: string };
  /** The call ran, but its effect was not verified or is not what was asked. */
  readonly unproven?: true;
  readonly callId: string;
  readonly tool: string;
  readonly arguments: {
    readonly content: string;
    readonly encoding: 'recorded-json' | 'stored-json';
  } | null;
  readonly result: { readonly content: string; readonly encoding: 'text' | 'stored-json' };
}

/** The transcript content of `toolCallId` without the readback locator the native bridge appends to the ledger value. */
export function withoutNativeToolReceipt(
  evidence: RunToolEvidence,
  toolCallId: string,
  content: string
): string {
  const locator = nativeToolReceiptLocator(toolCallId);
  return evidence.result.encoding === 'stored-json' &&
    evidence.callId === 'tool:' + toolCallId &&
    content.endsWith(locator)
    ? content.slice(0, -locator.length)
    : content;
}

export function nativeFailureInfo(info: unknown): Pick<RunToolEvidence, 'failureInfo'> {
  if (
    !info ||
    typeof info !== 'object' ||
    !('name' in info) ||
    typeof info.name !== 'string' ||
    !('code' in info) ||
    typeof info.code !== 'string'
  )
    return {};
  return { failureInfo: { name: info.name, code: info.code } };
}

/** The cursor and source coverage are part of the read, even when the window has a text field. */
export function isAttachmentTextResult(value: Record<string, unknown>): boolean {
  return (
    typeof value.text === 'string' &&
    typeof value.attachmentId === 'string' &&
    typeof value.contentDigest === 'string' &&
    (value.coverage === 'partial' ||
      value.coverage === 'complete' ||
      value.coverage === 'no-extractable-text')
  );
}

export function legacyToolEvidence(call: {
  id: string;
  capabilityId: string;
  input: Record<string, unknown>;
  result: Record<string, unknown> | null;
}): RunToolEvidence {
  return {
    callId: call.id,
    tool: call.capabilityId,
    arguments:
      typeof call.input['rawArguments'] === 'string'
        ? { content: call.input['rawArguments'], encoding: 'recorded-json' }
        : null,
    result:
      typeof call.result?.['text'] === 'string' && !isAttachmentTextResult(call.result)
        ? { content: call.result['text'], encoding: 'text' }
        : { content: JSON.stringify(call.result ?? {}), encoding: 'stored-json' }
  };
}

export function nativeToolEvidence(call: {
  callId: string;
  tool: string;
  arguments?: Record<string, unknown> | undefined;
  value: unknown;
  verification?: unknown;
}): RunToolEvidence {
  const outcome = (call.verification as { outcome?: unknown } | undefined)?.outcome;
  return {
    callId: call.callId,
    tool: call.tool,
    ...(outcome && outcome !== 'verified' ? { unproven: true as const } : {}),
    // Native intents retain parsed JSON, not the provider's original JSON string.
    arguments:
      call.arguments === undefined
        ? null
        : { content: JSON.stringify(call.arguments), encoding: 'stored-json' },
    result: { content: JSON.stringify(call.value ?? {}), encoding: 'stored-json' }
  };
}

export function attachmentReadGuidance(entries: readonly DriverTranscriptEntry[]): string[] {
  const guidance = unreadRangeGuidance(entries);
  // A prior turn can retain the receipt without replaying its media parts.
  let attachment = false;
  const matched = new Set<string>();
  const callNames = new Map<string, string>();
  for (const entry of entries) {
    if (entry.isError) continue;
    if (entry.role === 'assistant')
      for (const call of entry.toolCalls ?? []) callNames.set(call.id, call.name);
    if (
      entry.contentParts?.some((part) => part.type === 'image' && part.source.kind === 'attachment')
    )
      attachment = true;
    if (entry.role !== 'tool') continue;
    const { content, toolCallId } = entry;
    const toolName = entry.toolName ?? (toolCallId && callNames.get(toolCallId));
    if (toolName)
      for (const rule of imageGuidance) {
        if (
          !rule.tools.includes(toolName) ||
          (rule.all && !rule.all.every((token) => content.includes(token))) ||
          (rule.any && !rule.any.some((token) => content.includes(token))) ||
          (rule.imagePath && !/\.(png|jpe?g|gif|webp|heic|heif)"/iu.test(content))
        )
          continue;
        if (rule.attachment) attachment = true;
        if (rule.hint) matched.add(rule.hint);
      }
    if (
      content.includes('"attachmentIds"') ||
      (content.includes('"attachmentId"') && content.includes('"image/'))
    )
      attachment = true;
  }
  if (attachment || matched.size)
    guidance.push(
      '用户要看图片时，在回复里直接展示已授权的图片，每张单独一段，多张连续排列。仅用输入或成功回执中的引用，不加域名、代码围栏或编造 ID。预览无需另存、导出或重复导入，只有明确要求保存时才写入。'
    );
  if (attachment)
    guidance.push(
      '已有图片用 ![简短说明](/api/v1/agent-attachments/download?attachmentId=UUID)，UUID 用图片的 attachmentId（包括 attachmentIds 中的图片或 preview.attachmentId）。相册 ref、路径、文档 ID 不能当附件 ID。'
    );
  for (const rule of imageGuidance)
    if (rule.hint && matched.delete(rule.hint)) guidance.push(rule.hint);
  return guidance;
}

/** Read progress is a hint for the next step. Goal verification uses the original receipts. */
function unreadRangeGuidance(entries: readonly DriverTranscriptEntry[]): string[] {
  const latest = entries.findLast((entry) => entry.role !== 'user');
  if (latest?.role !== 'tool' || latest.isError || !latest.content.includes('"totalCharacters"'))
    return [];
  const parse = (text: string) => {
    try {
      const value = JSON.parse(text);
      if (
        value &&
        isAttachmentTextResult(value) &&
        value.sourceCoverage === 'complete' &&
        /^sha256:[a-f0-9]{64}$/.test(value.contentDigest) &&
        Number.isSafeInteger(value.offset) &&
        value.offset >= 0 &&
        Number.isSafeInteger(value.totalCharacters) &&
        value.offset + value.text.length <= value.totalCharacters
      )
        return value as {
          attachmentId: string;
          contentDigest: string;
          totalCharacters: number;
          text: string;
          offset: number;
          verifiedPreviewEnd?: number;
        };
    } catch {
      // Other tools and projected excerpts can also contain text.
    }
    return undefined;
  };
  const read = (entry: DriverTranscriptEntry) => {
    const locator = entry.toolCallId && nativeToolReceiptLocator(entry.toolCallId);
    return parse(
      locator && entry.content.endsWith(locator)
        ? entry.content.slice(0, -locator.length)
        : entry.content
    );
  };
  const last = read(latest);
  if (!last) return [];
  const spans: [number, number][] = [];
  const include = (part: ReturnType<typeof parse>) => {
    if (
      part &&
      part.attachmentId === last.attachmentId &&
      part.contentDigest === last.contentDigest &&
      part.totalCharacters === last.totalCharacters
    )
      spans.push([
        part.verifiedPreviewEnd === part.offset ? 0 : part.offset,
        part.offset + part.text.length
      ]);
  };
  for (const entry of entries) {
    if (entry.role === 'tool' && !entry.isError && entry.content.includes(last.contentDigest))
      include(read(entry));
    if (entry.role === 'user')
      for (const part of entry.contentParts ?? [])
        if (
          part.type === 'text' &&
          part.source?.kind === 'attachment' &&
          part.source.attachmentId === last.attachmentId &&
          part.source.digest === last.contentDigest
        )
          include(parse(part.text));
  }
  let offset = 0;
  let until = last.totalCharacters;
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    if (start > offset) {
      until = start;
      break;
    }
    offset = Math.max(offset, end);
  }
  if (offset >= until) return [];
  return [
    `The last attachment has an unread text range [${offset}, ${until}) out of ${last.totalCharacters} characters. For a targeted question stop once the requested range is covered. Only for a full review, read the same attachment next with target.offset=${offset} and target.maxCharacters=${Math.min(until - offset, 24000)}. Fill all gaps before answering, even if you have already found the requested items. Report any required coverage you cannot obtain.`
  ];
}
