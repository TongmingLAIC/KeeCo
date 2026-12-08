import { ProviderHttpError } from './errors.js';
import { asRecord } from './parse.js';
import {
  matchModelServiceRoute,
  type ModelRouteWire
} from '@keeco/contracts/omniroute/model-service-setup';

/** Wire behaviour follows the server at the address the connection calls, as its registration declares it. */
export function routeWire(
  binding: { baseUrl?: string; tenantId?: string | undefined },
  protocol: string
): ModelRouteWire | undefined {
  return binding.baseUrl
    ? matchModelServiceRoute(binding.baseUrl, protocol, binding.tenantId)?.wire
    : undefined;
}

function declares(models: readonly string[] | undefined, model: string, wire: ModelRouteWire) {
  const id =
    wire.modelPrefix && model.startsWith(wire.modelPrefix)
      ? model.slice(wire.modelPrefix.length)
      : model;
  return models?.some((declared) => declared.toLowerCase() === id.toLowerCase()) ?? false;
}

/** Compatible servers may use the same field for replay-only data; only a declared model publishes reasoning. */
export function publishesChatReasoning(
  wire: ModelRouteWire | undefined,
  model?: string
): boolean {
  return wire && model ? declares(wire.chatReasoningModels, model, wire) : false;
}

/** Whether the route retries this model once after a structured pre-stream parameter refusal. */
export function retriesParameterRefusal(wire: ModelRouteWire | undefined, model: string) {
  return wire ? declares(wire.retryParameterRefusalModels, model, wire) : false;
}

/** Declared supplier wire encoding, after protocol validation and model resolution.
 * A chat shim that drops OpenAI tool history keeps tool identity and results in content blocks.
 */
export function applyProviderRequestCompatibility(
  binding: { baseUrl: string; model: string; protocol: string; tenantId?: string | undefined },
  body: Record<string, unknown>
): Record<string, unknown> {
  if (binding.protocol !== 'openai.chat') return body;
  const wire = routeWire(binding, binding.protocol);
  if (!wire || !declares(wire.contentBlockToolHistoryModels, binding.model, wire)) return body;
  if (!Array.isArray(body.messages)) return body;
  const messages = body.messages.map((value: unknown) => {
    const message = asRecord(value);
    if (!message) return value;
    if (
      message.role === 'assistant' &&
      Array.isArray(message.tool_calls) &&
      message.tool_calls.length
    ) {
      const content: unknown[] = Array.isArray(message.content)
        ? [...message.content]
        : typeof message.content === 'string' && message.content
          ? [{ type: 'text', text: message.content }]
          : [];
      for (const raw of message.tool_calls) {
        const call = asRecord(raw),
          fn = asRecord(call?.function);
        let input: Record<string, unknown> | undefined;
        try {
          input = asRecord(JSON.parse(String(fn?.arguments)));
        } catch {
          /* reject below */
        }
        if (
          call?.type !== 'function' ||
          typeof call.id !== 'string' ||
          !call.id ||
          typeof fn?.name !== 'string' ||
          !fn.name ||
          !input
        )
          throw new ProviderHttpError(
            'provider_invalid_tool_history',
            400,
            'Invalid function tool history'
          );
        content.push({ type: 'tool_use', id: call.id, name: fn.name, input });
      }
      const { tool_calls: _calls, ...rest } = message;
      return { ...rest, content };
    }
    if (message.role === 'tool') {
      if (
        typeof message.tool_call_id !== 'string' ||
        !message.tool_call_id ||
        !(typeof message.content === 'string' || Array.isArray(message.content))
      )
        throw new ProviderHttpError(
          'provider_invalid_tool_history',
          400,
          'Invalid function tool result'
        );
      const { tool_call_id: _id, ...rest } = message;
      return {
        ...rest,
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content }
        ]
      };
    }
    return value;
  });
  return { ...body, messages };
}
