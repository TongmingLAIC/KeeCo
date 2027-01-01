import { lookupProtocol, type ProtocolDescriptor } from './catalog.js';
import { ProviderHttpError } from './errors.js';
import { inspectRequest, type RequestInspection } from './modalities.js';

export type ProtocolExecutionMode = 'native' | 'translated';

export interface ProtocolPlan {
  mode: ProtocolExecutionMode;
  ingress: ProtocolDescriptor;
  upstream: ProtocolDescriptor;
  inspection: RequestInspection;
  /** Always empty: a failed native call must not retry another protocol. */
  fallbackProtocols: readonly string[];
}

function requireDescriptor(protocol: string): ProtocolDescriptor {
  const descriptor = lookupProtocol(protocol);
  if (!descriptor)
    throw new ProviderHttpError('provider_unsupported_protocol', 0, `不支持的模型协议 ${protocol}`);
  return descriptor;
}

/**
 * Decide native passthrough vs lossy language translation. Media, embeddings,
 * images, audio, reasoning and web search never translate. Coding Agent
 * clients (Codex Responses, Claude Code Messages, Cursor Chat with images)
 * stay native even when a Chat↔Responses edge exists in the catalog.
 */
export function planProtocolExecution(input: {
  ingressProtocol: string;
  upstreamProtocol: string;
  body?: unknown;
  client?: string;
}): ProtocolPlan {
  const ingress = requireDescriptor(input.ingressProtocol);
  const upstream = requireDescriptor(input.upstreamProtocol);
  const inspection = inspectRequest(input.body ?? {});
  const client = input.client?.trim().toLowerCase() ?? '';
  const clientRequiresNative = Boolean(client) && ingress.nativeClients.includes(client);
  const same = ingress.id === upstream.id;

  if (ingress.role !== 'language' || upstream.role !== 'language') {
    if (!same)
      throw new ProviderHttpError(
        'provider_native_required',
        0,
        `模型协议 ${ingress.id} 无法转换到 ${upstream.id}`
      );
    if (input.body && typeof input.body === 'object' && !Array.isArray(input.body)) {
      const stream = (input.body as Record<string, unknown>)['stream'];
      if (stream === true)
        throw new ProviderHttpError(
          'provider_unsupported_protocol',
          0,
          `模型协议 ${ingress.id} 不支持流式传输`
        );
    }
    return { mode: 'native', ingress, upstream, inspection, fallbackProtocols: [] };
  }

  if (same) return { mode: 'native', ingress, upstream, inspection, fallbackProtocols: [] };

  if (clientRequiresNative || inspection.nativeRequired)
    throw new ProviderHttpError(
      'provider_native_required',
      0,
      `模型协议 ${ingress.id} 在此请求中必须保持原生`
    );

  return { mode: 'translated', ingress, upstream, inspection, fallbackProtocols: [] };
}
