import { isDeepStrictEqual } from 'node:util';
import { toolMediaParts, type CallRecord } from '@keeco/agent-runtime';
import { GRAPH_DRIVER_VERSION } from '@keeco/agent-runtime/graph';

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const invalid = () => new Error('data_model_evidence_invalid');

/** Adapt only an original model Call.input transcript and original Run calls.
 * The returned locators remain the ledger's IDs; this does not grant access. */
export function legacyDataMessages(
  runId: string,
  messages: readonly unknown[],
  calls: readonly CallRecord[]
): unknown[] {
  const declarations = new Map<string, { name: string; arguments: string }>();
  for (const message of messages) {
    if (!record(message) || message.role !== 'assistant' || message.toolCalls === undefined)
      continue;
    if (!Array.isArray(message.toolCalls)) throw invalid();
    for (const tool of message.toolCalls) {
      if (
        !record(tool) ||
        typeof tool.id !== 'string' ||
        !tool.id ||
        typeof tool.name !== 'string' ||
        typeof tool.arguments !== 'string' ||
        declarations.has(tool.id)
      )
        throw invalid();
      declarations.set(tool.id, { name: tool.name, arguments: tool.arguments });
    }
  }
  const projected: unknown[] = [];
  for (const message of messages) {
    if (!record(message) || message.role !== 'tool') continue;
    const id = message.toolCallId;
    if (typeof id !== 'string' || !id || typeof message.content !== 'string') throw invalid();
    // Same exact-ID precedence as RunStore.readToolEvidence. Ambiguous aliases
    // across rounds or graph branches cannot select a convenient receipt.
    const exact = calls.filter((call) => call.id === id);
    const matches = exact.length ? exact : calls.filter((call) => call.input.toolCallId === id);
    const call = matches[0];
    if (
      matches.length !== 1 ||
      !call ||
      call.runId !== runId ||
      call.kind !== 'tool' ||
      !['succeeded', 'failed'].includes(call.status) ||
      (message.toolName !== undefined && message.toolName !== call.capabilityId)
    )
      throw invalid();
    const graph = call.input.graphRequest;
    if (graph !== undefined && (!record(graph) || graph.version !== GRAPH_DRIVER_VERSION))
      throw invalid();
    const result =
      typeof call.result?.text === 'string' ? call.result.text : JSON.stringify(call.result ?? {});
    // Byte-exact match against the transcript the runtime wrote (`tool failed:` in
    // @keeco/agent-runtime), not user-facing copy: localizing it rejects stored receipts.
    const expected = graph
      ? JSON.stringify(call.status === 'succeeded' ? call.result : call.error)
      : call.status === 'succeeded'
        ? result
        : `tool failed: ${call.error?.code ?? call.status}${call.error?.message && call.error.message !== call.error.code ? `\n${call.error.message}` : ''}`;
    if (message.content !== expected) throw invalid();
    let media: ReturnType<typeof toolMediaParts> = [];
    if (call.status === 'succeeded') {
      let value: unknown;
      try {
        value = JSON.parse(expected);
      } catch {
        /* Plain tool text has no structured media. */
      }
      media = toolMediaParts(value);
    }
    const parts = media.length ? [{ type: 'text', text: expected }, ...media] : undefined;
    if (!isDeepStrictEqual(message.contentParts, parts)) throw invalid();
    // Failed receipts contain only the verified failure representation above.
    // They cannot stand in for a successful result or its source evidence.
    if (call.status === 'failed') continue;
    const declaration = declarations.get(id);
    if (declaration) {
      if (declaration.name !== call.capabilityId) throw invalid();
      projected.push({
        role: 'assistant',
        source: { kind: 'model' },
        content: [
          {
            type: 'tool-call',
            id: call.id,
            name: declaration.name,
            arguments: declaration.arguments
          }
        ]
      });
    }
    projected.push({
      role: 'tool',
      source: { kind: 'tool', callId: call.id },
      toolCallId: call.id,
      content: [{ type: 'text', text: result }]
    });
  }
  return projected;
}
