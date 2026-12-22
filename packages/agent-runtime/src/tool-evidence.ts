import type { DriverTranscriptEntry } from '@keeco/agent-protocol';

/** Exact ledger material from one successful tool call. The locator confers no authority. */
export interface RunToolEvidence {
  readonly failureInfo?: { readonly name: string; readonly code: string };
  readonly callId: string;
  readonly tool: string;
  readonly arguments: {
    readonly content: string;
    readonly encoding: 'recorded-json' | 'stored-json';
  } | null;
  readonly result: { readonly content: string; readonly encoding: 'text' | 'stored-json' };
}

export function nativeToolReceiptLocator(callId: string): string {
  return 'Receipt callId: ' + JSON.stringify(callId);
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
}): RunToolEvidence {
  return {
    callId: call.callId,
    tool: call.tool,
    // Native intents retain parsed JSON, not the provider's original JSON string.
    arguments:
      call.arguments === undefined
        ? null
        : { content: JSON.stringify(call.arguments), encoding: 'stored-json' },
    result: { content: JSON.stringify(call.value ?? {}), encoding: 'stored-json' }
  };
}

/** Read progress is a hint for the next step. Goal verification uses the original receipts. */
export function attachmentReadGuidance(entries: readonly DriverTranscriptEntry[]): string[] {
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
