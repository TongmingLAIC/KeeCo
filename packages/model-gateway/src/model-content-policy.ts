import { ProviderHttpError } from '@keeco/model-adapters';
import type { ModelResponse } from '@keeco/agent-protocol';
import { DEFAULT_GATEWAY_MAX_BODY_BYTES, type GatewaySecurityPolicy } from './security-policy.js';

/** Byte-chunk concatenation without a Node `Buffer` (Uint8Array in/out). */
function concatBytes(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export type ModelSecurityPolicies = {
  getSecurityPolicy(tenantId: string): Promise<GatewaySecurityPolicy>;
};

export async function readModelContentPolicy(
  source: ModelSecurityPolicies,
  tenantId: string,
  usage?: ModelResponse['usage']
): Promise<GatewaySecurityPolicy> {
  try {
    return await source.getSecurityPolicy(tenantId);
  } catch {
    throw new ProviderHttpError(
      'model_dlp_policy_unavailable',
      503,
      '模型内容策略暂不可用。',
      usage
    );
  }
}

/** Content rules follow the resource. HTTP transport rules stay at the HTTP boundary. */
export function checkModelContent(
  policy: GatewaySecurityPolicy,
  content: unknown,
  direction: 'input' | 'output',
  usage?: ModelResponse['usage']
): void {
  if (!policy.dlpEnabled) return;
  const text = typeof content === 'string' ? content : (JSON.stringify(content) ?? '');
  const strings: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') strings.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  };
  collect(content);
  if (
    policy.dlpRules.some((rule) =>
      [text, ...strings].some((value) =>
        rule.kind === 'exact' ? value === rule.pattern : value.includes(rule.pattern)
      )
    )
  )
    throw new ProviderHttpError(
      `model_dlp_${direction}_denied`,
      403,
      `模型内容策略拒绝了本次${direction === 'input' ? '输入' : '输出'}。`,
      usage
    );
}

/** Only content fields concatenate across protocol chunks, never IDs or status metadata. */
export function nativeContentText(value: unknown): string {
  const fragments: string[] = [];
  const collect = (part: unknown, field = ''): void => {
    if (typeof part === 'string') {
      if (
        [
          'text',
          'content',
          'reasoning',
          'reasoning_content',
          'arguments',
          'delta',
          'partial_json'
        ].includes(field)
      )
        fragments.push(part);
    } else if (Array.isArray(part)) part.forEach((entry) => collect(entry, field));
    else if (part && typeof part === 'object')
      for (const [key, entry] of Object.entries(part)) collect(entry, key);
  };
  collect(value);
  return fragments.join('');
}

/** Keep interleaved text, reasoning and tool streams separate. Their frame
 * metadata and other channels must not split a forbidden content sequence. */
export function nativeContentChannels(value: unknown): Map<string, string> {
  const channels = new Map<string, string>();
  const collect = (part: unknown, path: string, field = ''): void => {
    if (typeof part === 'string') {
      if (
        [
          'text',
          'content',
          'reasoning',
          'reasoning_content',
          'thinking',
          'arguments',
          'delta',
          'partial_json'
        ].includes(field)
      )
        channels.set(path, (channels.get(path) ?? '') + part);
    } else if (Array.isArray(part)) {
      part.forEach((entry, index) => {
        const item =
          entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : undefined;
        collect(
          entry,
          `${path}.${String(item?.index ?? item?.output_index ?? item?.content_index ?? index)}`,
          field
        );
      });
    } else if (part && typeof part === 'object') {
      const record = part as Record<string, unknown>;
      const index = record.index ?? record.output_index ?? record.content_index;
      const channel = `${path}${index === undefined ? '' : `:${String(index)}`}`;
      for (const [key, entry] of Object.entries(record))
        collect(
          entry,
          `${channel}.${key}${key === 'delta' && typeof entry === 'string' ? `:${String(record.type ?? 'text')}` : ''}`,
          key
        );
    }
  };
  collect(value, '');
  return channels;
}

/** Known protocol media locators carry bytes outside text-rule inspection. */
export function opaqueModelMedia(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(opaqueModelMedia);
  if (!value || typeof value !== 'object') return false;
  const object = value as Record<string, unknown>;
  if (
    [
      'image',
      'image_url',
      'input_image',
      'input_audio',
      'input_video',
      'input_file',
      'image_file',
      'audio',
      'video',
      'document',
      'file'
    ].includes(String(object.type))
  )
    return true;
  return Object.entries(object).some(([key, part]) => {
    // Schemas describe possible arguments, rather than transmitting media.
    if (['tools', 'parameters', 'input_schema', 'function_declarations'].includes(key))
      return false;
    if (
      [
        'image_url',
        'input_audio',
        'audio_url',
        'video_url',
        'file_data',
        'file_id',
        'file_url',
        'inline_data',
        'inlineData',
        'fileData',
        'b64_json',
        'audio'
      ].includes(key)
    )
      return part !== undefined && part !== null;
    return opaqueModelMedia(part);
  });
}

/** Full-response gating is bounded and settles/cancels the upstream reader. */
export async function readPolicyResponse(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0,
    done = false;
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const part = await reader.read();
      signal?.throwIfAborted();
      if (part.done) {
        done = true;
        break;
      }
      size += part.value.byteLength;
      if (size > DEFAULT_GATEWAY_MAX_BODY_BYTES)
        throw new ProviderHttpError(
          'provider_response_too_large',
          502,
          '模型响应超出内容策略检查上限。'
        );
      chunks.push(part.value);
    }
    return concatBytes(chunks);
  } finally {
    signal?.removeEventListener('abort', abort);
    if (!done) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
