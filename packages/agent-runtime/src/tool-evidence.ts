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
      typeof call.result?.['text'] === 'string'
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
