import type { RunRecord, ModelContentPart } from '@keeco/agent-runtime';
import type { ModelOutputWriter } from '@keeco/model-gateway';
import { utf8ByteLength } from '@keeco/contracts/utf8';

/**
 * One model-facing budget for MCP results, aligned to the skill's ≤1-2K token
 * tier and implemented in UTF-8 bytes. Under budget the exact envelope passes
 * through untouched. Over budget the receipt keeps the FULL envelope in the
 * run ledger, while the model sees honest head+tail plus an explicit
 * truncation marker carrying the agent.result read-back locator — never a
 * silent cut, and never a loss of the authoritative receipt.
 */
const MCP_TEXT_HEAD_BYTES = 4096;
const MCP_TEXT_TAIL_BYTES = 2048;

function serializeMcpValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '(unserializable result)';
  }
}

function headSlice(text: string, budget: number): { text: string; bytes: number } {
  let bytes = 0;
  let end = 0;
  for (const point of text) {
    const size = utf8ByteLength(point);
    if (bytes + size > budget) break;
    bytes += size;
    end += point.length;
  }
  return { text: text.slice(0, end), bytes };
}

function tailSlice(text: string, budget: number): { text: string; bytes: number } {
  const points = Array.from(text);
  let bytes = 0;
  let start = points.length;
  for (let index = points.length - 1; index >= 0; index--) {
    const size = utf8ByteLength(points[index]!);
    if (bytes + size > budget) break;
    bytes += size;
    start = index;
  }
  return { text: points.slice(start).join(''), bytes };
}

/** The bounded model text for one MCP result, or null when it fits verbatim. */
export function boundedMcpModelText(value: unknown, callId: string): string | null {
  const full = serializeMcpValue(value);
  const total = utf8ByteLength(full);
  if (total <= MCP_TEXT_HEAD_BYTES + MCP_TEXT_TAIL_BYTES) return null;
  const head = headSlice(full, MCP_TEXT_HEAD_BYTES);
  const tail = tailSlice(full, MCP_TEXT_TAIL_BYTES);
  const omitted = total - head.bytes - tail.bytes;
  return `${head.text}…[MCP 结果超出上限，已截断中间 ${omitted} 字节。完整结果已留档：用 agent.result 回读本调用（callId=${callId}，part="result"），可按 offset/maxCharacters 分页取回。]…${tail.text}`;
}

/** Model-facing text for one journaled MCP receipt value: the execute-time
 * bounded projection when present, otherwise the exact envelope. */
export function mcpModelText(value: unknown): string {
  const bounded = (value as { modelMcpText?: unknown } | null)?.modelMcpText;
  return typeof bounded === 'string' && bounded.length > 0 ? bounded : serializeMcpValue(value);
}

/** Convert MCP inline media into owned attachments before journaling model history. */
export async function modelMcpResult(
  value: Record<string, unknown>,
  run: RunRecord,
  write?: ModelOutputWriter,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const result = value['result'];
  if (
    !result ||
    typeof result !== 'object' ||
    !('content' in result) ||
    !Array.isArray(result.content)
  )
    return value;
  const media: ModelContentPart[] = [];
  const indices = new Map<string, number>();
  const attachment = (type: 'image' | 'audio', mimeType: string, data: string) => {
    const key = `${mimeType}:${data}`;
    let index = indices.get(key);
    if (index === undefined) {
      media.push({ type, source: { kind: 'inline', data, mediaType: mimeType } });
      index = media.length;
      indices.set(key, index);
    }
    return write
      ? `MCP ${type}: attachment ${index}`
      : `MCP ${type} unavailable: attachment writer is not configured. Use text evidence.`;
  };
  // Some peers duplicate screenshots as data URLs inside their formatted JSON
  // text or structuredContent. Strip those copies too, preserving one attachment.
  const normalize = (part: unknown): unknown => {
    if (typeof part === 'string')
      return part.replace(
        /data:((image|audio)\/[^;,\s"\\]+);base64,([A-Za-z0-9+/=]+)/g,
        (_url, mime: string, type: 'image' | 'audio', data: string) => attachment(type, mime, data)
      );
    if (Array.isArray(part)) return part.map(normalize);
    if (!part || typeof part !== 'object') return part;
    if (
      'type' in part &&
      (part.type === 'image' || part.type === 'audio') &&
      'data' in part &&
      'mimeType' in part
    ) {
      if (typeof part.data !== 'string' || typeof part.mimeType !== 'string')
        throw new Error('mcp_media_invalid');
      return { type: 'text', text: attachment(part.type, part.mimeType, part.data) };
    }
    return Object.fromEntries(Object.entries(part).map(([key, item]) => [key, normalize(item)]));
  };
  const normalized = { ...value, result: normalize(result) };
  if (!media.length) return value;
  if (!write) return normalized;
  const principal = run.binding?.principal ?? run.input.principal;
  if (!principal || principal.subject.kind !== 'user') throw new Error('mcp_media_user_required');
  const stored = await write(
    { tenantId: principal.tenantId, userId: principal.subject.id },
    { content: null, toolCalls: [], contentParts: media },
    signal
  );
  return { ...normalized, modelContentParts: stored.contentParts };
}
