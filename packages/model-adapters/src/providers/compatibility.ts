import { ProviderHttpError } from './errors.js';
import { asRecord } from './parse.js';

const SOPHNET_CLAUDE_CHAT = new Set([
  'claude-fable-5',
  'claude-opus-4-6',
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-sonnet-4-6'
]);

const DEEPSEEK_THINKING_MODELS = new Set([
  'deepseek-reasoner',
  'deepseek-flash',
  'deepseek-flash-1017',
  'deepseek-v4-flash',
  'deepseek-v4-flash-0731',
  'deepseek-v4-pro',
  'deepseek-v4-pro-0813'
]);

/** Compatible servers may use the same field for replay-only data. Trust the actual endpoint. */
export function publishesChatReasoning(url: URL, model?: string): boolean {
  if (!model || url.username || url.password) return false;
  const id = model.toLowerCase();
  const endpoint = url.origin + url.pathname;
  if (endpoint === 'https://api.deepseek.com/v1/chat/completions')
    return DEEPSEEK_THINKING_MODELS.has(id);
  return (
    (endpoint === 'https://api.sophnet.com/v1/chat/completions' ||
      endpoint === 'https://www.sophnet.com/api/open-apis/v1/chat/completions') &&
    DEEPSEEK_THINKING_MODELS.has(id.replace(/^sophnet\//, ''))
  );
}

/** Supplier-specific wire encoding, after protocol validation and model resolution.
 * Sophnet's Claude Chat shim accepts tools but drops OpenAI tool history. Its
 * content-block form preserves tool identity and results (live verified 2026-10-13).
 * Responses, parameters, model identity and usage remain supplier-owned.
 */
export function applyProviderRequestCompatibility(
  binding: { baseUrl: string; model: string; protocol: string },
  body: Record<string, unknown>
): Record<string, unknown> {
  if (binding.protocol !== 'openai.chat' || !SOPHNET_CLAUDE_CHAT.has(binding.model)) return body;
  const url = new URL(binding.baseUrl);
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    !(
      (url.hostname === 'www.sophnet.com' &&
        url.pathname.replace(/\/$/, '') === '/api/open-apis/v1') ||
      (url.hostname === 'api.sophnet.com' && url.pathname.replace(/\/$/, '') === '/v1')
    )
  )
    return body;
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
