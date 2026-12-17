import { apiBaseUrl, TENANT_CONTEXT_QUERY } from './client';
import { CLIENT_APP_HEADER, getClientApp } from './clientApp';
import { GATEWAY_ERROR_CODES, GATEWAY_ERROR_CODE_HEADER } from './errorCodes';
import { ApiError, incompleteGatewayStreamError } from './errors';
import { getActiveTenantScope } from './tenantScope';
import {
  createThinkTagSplitter,
  splitThinkTaggedContent,
  type ThinkTagSplitResult
} from './thinkTags';
import type {
  ChatCompletionChoice,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionToolCall,
  ChatCompletionToolCallDelta,
  ChatCompletionUsage,
  GatewayModelListResponse
} from './types';

/**
 * True when an error represents a user-initiated AbortController cancellation
 * (unmount, workspace switch, or a new send superseding an in-flight stream).
 * Callers should treat these as silent cancellations rather than gateway
 * failures — no error UI, no failed-turn persistence.
 */
export function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException) return error.name === 'AbortError';
  if (error instanceof Error) return error.name === 'AbortError';
  return false;
}

interface GatewayRequestOptions {
  gatewayToken?: string;
  // Optional AbortSignal propagated to the underlying fetch. Callers use it
  // to cancel in-flight streaming requests on unmount, workspace switch, or
  // a new send — otherwise a slow stream keeps writing into stale UI state.
  signal?: AbortSignal;
}

interface GatewayFetchOptions extends GatewayRequestOptions {
  body?: unknown;
  method?: 'GET' | 'POST';
  sessionAuth?: boolean;
}

interface ChatStreamOptions extends GatewayRequestOptions {
  onContent?: (content: string) => void;
  onReasoning?: (content: string) => void;
  onToolCall?: (toolCall: ChatCompletionToolCallDelta) => void;
}

function gatewayUrl(path: string, tenantScope?: string | null): string {
  if (!tenantScope || !path.startsWith('/api/self/v1/')) return `${apiBaseUrl()}${path}`;
  const separator = path.includes('?') ? '&' : '?';
  return `${apiBaseUrl()}${path}${separator}${TENANT_CONTEXT_QUERY}=${encodeURIComponent(tenantScope)}`;
}

async function parseGatewayBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function gatewayErrorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    if (typeof record.error === 'string' && record.error.length > 0) return record.error;
    if (record.error && typeof record.error === 'object') {
      const nested = record.error as Record<string, unknown>;
      if (typeof nested.message === 'string' && nested.message.length > 0) return nested.message;
    }
  }
  if (typeof body === 'string' && body.length > 0) return body;
  return fallback;
}

function gatewayRequestId(res: Response): string | undefined {
  return res.headers.get('X-Request-Id') ?? res.headers.get('X-Request-ID') ?? undefined;
}

function gatewayErrorCode(res: Response): string | undefined {
  const code = res.headers.get(GATEWAY_ERROR_CODE_HEADER)?.trim();
  return code && /^E[0-9]{6}$/.test(code) ? code : undefined;
}

async function gatewayFetch(path: string, options: GatewayFetchOptions = {}): Promise<Response> {
  const logicalMethod = options.method ?? 'GET';
  const headers: Record<string, string> = {
    Accept: options.body ? 'application/json, text/event-stream' : 'application/json'
  };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  const token = options.gatewayToken?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  let tenantScope: string | null = null;
  if (!token && options.sessionAuth) {
    // Session auth: the HttpOnly cookie is attached via credentials:'include'
    // below; no bearer header needed. Declare the SPA so the API reads the
    // matching cookie. The tenant scope query still applies for self-scoped
    // gateway routes.
    headers[CLIENT_APP_HEADER] = getClientApp();
    tenantScope = getActiveTenantScope();
  }

  let res: Response;
  try {
    res = await fetch(gatewayUrl(path, tenantScope), {
      method: logicalMethod,
      credentials: 'include',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal
    });
  } catch (err) {
    // A user-initiated abort is not a gateway failure — rethrow so callers can
    // skip error UI and stale-state writes instead of showing "网关请求失败".
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(0, '网关请求失败，请检查 MaaS 网关服务是否可用', undefined);
  }

  if (!res.ok) {
    const body = await parseGatewayBody(res);
    throw new ApiError(
      res.status,
      gatewayErrorMessage(body, res.statusText || `网关请求失败 (${res.status})`),
      body,
      {
        requestId: gatewayRequestId(res),
        gatewayCode: gatewayErrorCode(res)
      }
    );
  }

  return res;
}

function choiceContent(choice?: ChatCompletionChoice): string {
  return choice?.message?.content ?? choice?.delta?.content ?? '';
}

function choiceReasoningContent(choice?: ChatCompletionChoice): string {
  return choice?.message?.reasoning_content ?? choice?.delta?.reasoning_content ?? '';
}

function combineReasoning(...parts: Array<string | undefined>) {
  return parts.filter((part) => part && part.length > 0).join('');
}

function normalizeChoiceThinkTags(choice?: ChatCompletionChoice): ThinkTagSplitResult {
  const content = choiceContent(choice);
  const existingReasoning = choiceReasoningContent(choice);
  const split = splitThinkTaggedContent(content);
  const reasoning = combineReasoning(existingReasoning, split.reasoning);

  if (choice?.message) {
    choice.message.content = split.content;
    choice.message.reasoning_content = reasoning || undefined;
  } else if (choice?.delta) {
    choice.delta.content = split.content;
    choice.delta.reasoning_content = reasoning || undefined;
  }

  return {
    content: split.content,
    reasoning
  };
}

function recordFromValue(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function stringFromValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function numberFromValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function toolCallDeltaFromValue(
  value: unknown,
  fallbackIndex: number
): ChatCompletionToolCallDelta | undefined {
  const record = recordFromValue(value);
  if (!record) return undefined;
  const fn = recordFromValue(record.function);
  const name = stringFromValue(fn?.name ?? record.name);
  const args = stringFromValue(fn?.arguments ?? record.arguments);
  const index = numberFromValue(record.index);
  if (!record.id && index === undefined && !record.type && !name && !args) return undefined;
  const delta: ChatCompletionToolCallDelta = {
    id: stringFromValue(record.id),
    index: index ?? fallbackIndex,
    type: stringFromValue(record.type),
    name,
    arguments: args
  };
  return delta;
}

function choiceToolCallDeltas(choice?: ChatCompletionChoice): ChatCompletionToolCallDelta[] {
  const deltas: ChatCompletionToolCallDelta[] = [];
  const collect = (value: unknown) => {
    const record = recordFromValue(value);
    if (!record) return;
    const toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
    toolCalls.forEach((item, index) => {
      const delta = toolCallDeltaFromValue(item, index);
      if (delta) deltas.push(delta);
    });

    const fn = recordFromValue(record.function_call);
    if (fn) {
      const delta: ChatCompletionToolCallDelta = {
        index: 0,
        type: 'function',
        name: stringFromValue(fn.name),
        arguments: stringFromValue(fn.arguments)
      };
      if (delta.name || delta.arguments) deltas.push(delta);
    }
  };

  collect(choice?.message);
  collect(choice?.delta);
  return deltas;
}

function mergeToolCallDeltas(
  current: ChatCompletionToolCall[],
  deltas: ChatCompletionToolCallDelta[]
): ChatCompletionToolCall[] {
  if (deltas.length === 0) return current;
  const next = [...current];
  for (const delta of deltas) {
    let index = delta.index;
    if (index === undefined && delta.id) {
      const matched = next.findIndex((item) => item.id === delta.id);
      if (matched >= 0) index = matched;
    }
    if (index === undefined) index = next.length;

    const currentItem = next[index] ?? { index, type: delta.type ?? 'function', function: {} };
    const currentFn = currentItem.function ?? {};
    next[index] = {
      ...currentItem,
      id: delta.id ?? currentItem.id,
      index,
      type: delta.type ?? currentItem.type ?? 'function',
      function: {
        name: delta.name ?? currentFn.name,
        arguments: `${currentFn.arguments ?? ''}${delta.arguments ?? ''}`
      }
    };
  }
  return next;
}

async function readGatewayStream(
  res: Response,
  request: ChatCompletionRequest,
  requestId?: string,
  onContent?: (content: string) => void,
  onReasoning?: (content: string) => void,
  onToolCall?: (toolCall: ChatCompletionToolCallDelta) => void
): Promise<ChatCompletionResponse> {
  if (!res.body) {
    throw new ApiError(0, '当前浏览器不支持读取流式网关响应', undefined);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  let toolCalls: ChatCompletionToolCall[] = [];
  let responseId = '';
  let responseModel = request.model;
  let finishReason: string | null = null;
  let usage: ChatCompletionUsage | undefined;
  let terminalSeen = false;
  const thinkSplitter = createThinkTagSplitter();

  const appendSplit = (split: ThinkTagSplitResult) => {
    content += split.content;
    reasoning += split.reasoning;
    if (split.content) onContent?.(split.content);
    if (split.reasoning) onReasoning?.(split.reasoning);
  };

  const consumeEvent = (event: string) => {
    const lines = event.split('\n').map((line) => line.trim());
    const eventType =
      lines
        .find((line) => line.startsWith('event:'))
        ?.slice(6)
        .trim() || 'message';
    const dataLines = lines
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim());

    if (eventType === 'error') {
      const payload = dataLines.join('\n');
      let parsed: unknown = payload;
      try {
        parsed = JSON.parse(payload);
      } catch {
        // Keep the textual payload when an upstream emits a non-JSON error event.
      }
      throw new ApiError(502, gatewayErrorMessage(parsed, '网关请求失败'), parsed, {
        requestId,
        gatewayCode: GATEWAY_ERROR_CODES.upstreamError
      });
    }

    for (const payload of dataLines) {
      if (!payload) continue;
      if (payload === '[DONE]') {
        terminalSeen = true;
        continue;
      }
      let chunk: ChatCompletionResponse;
      try {
        chunk = JSON.parse(payload) as ChatCompletionResponse;
      } catch {
        throw incompleteGatewayStreamError('openai.chat', requestId);
      }
      responseId = chunk.id ?? responseId;
      responseModel = chunk.model ?? responseModel;
      usage = chunk.usage ?? usage;
      const choice = chunk.choices?.[0];
      const delta = thinkSplitter.push(choiceContent(choice));
      const reasoningDelta = choiceReasoningContent(choice);
      const toolCallDeltas = choiceToolCallDeltas(choice);
      appendSplit(delta);
      reasoning += reasoningDelta;
      toolCalls = mergeToolCallDeltas(toolCalls, toolCallDeltas);
      if (reasoningDelta) onReasoning?.(reasoningDelta);
      toolCallDeltas.forEach((toolCall) => onToolCall?.(toolCall));
      if (choice?.finish_reason !== null && choice?.finish_reason !== undefined) {
        finishReason = choice.finish_reason;
        terminalSeen = true;
      }
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: !done });
        let boundary = buffer.search(/\r?\n\r?\n/);
        while (boundary >= 0) {
          const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)?.[0] ?? '\n\n';
          consumeEvent(buffer.slice(0, boundary));
          buffer = buffer.slice(boundary + separator.length);
          boundary = buffer.search(/\r?\n\r?\n/);
        }
      }
      if (done) break;
    }
    if (buffer.trim()) consumeEvent(buffer);
  } catch (error) {
    if (isAbortError(error) || error instanceof ApiError) throw error;
    throw incompleteGatewayStreamError('openai.chat', requestId);
  }

  appendSplit(thinkSplitter.flush());
  if (!terminalSeen) {
    throw incompleteGatewayStreamError('openai.chat', requestId);
  }

  return {
    id: responseId || undefined,
    request_id: requestId,
    object: 'chat.completion',
    model: responseModel,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content,
          reasoning_content: reasoning || undefined,
          tool_calls: toolCalls.length > 0 ? toolCalls : undefined
        },
        finish_reason: finishReason
      }
    ],
    usage
  };
}

async function parseChatResponse(
  res: Response,
  request: ChatCompletionRequest,
  onContent?: (content: string) => void,
  onReasoning?: (content: string) => void,
  onToolCall?: (toolCall: ChatCompletionToolCallDelta) => void
): Promise<ChatCompletionResponse> {
  const requestId = gatewayRequestId(res);
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    return readGatewayStream(res, request, requestId, onContent, onReasoning, onToolCall);
  }
  const parsed = await parseGatewayBody(res);
  const response = (parsed ?? {}) as ChatCompletionResponse;
  response.request_id = response.request_id ?? requestId;
  const choice = response.choices?.[0];
  const { content, reasoning } = normalizeChoiceThinkTags(choice);
  if (content) onContent?.(content);
  if (reasoning) onReasoning?.(reasoning);
  choiceToolCallDeltas(choice).forEach((toolCall) => onToolCall?.(toolCall));
  return response;
}

export const maasGatewayApi = {
  listModels: async (options?: GatewayRequestOptions) => {
    const res = await gatewayFetch('/api/llm/v1/models', options);
    return (await parseGatewayBody(res)) as GatewayModelListResponse;
  },
  listSelfModels: async () => {
    const res = await gatewayFetch('/api/self/v1/gateway/models', { sessionAuth: true });
    return (await parseGatewayBody(res)) as GatewayModelListResponse;
  },
  chatCompletions: async (body: ChatCompletionRequest, options?: GatewayRequestOptions) => {
    const res = await gatewayFetch('/api/llm/v1/chat/completions', {
      ...options,
      method: 'POST',
      body
    });
    return parseChatResponse(res, body);
  },
  selfChatCompletions: async (body: ChatCompletionRequest) => {
    const res = await gatewayFetch('/api/self/v1/gateway/chat/completions', {
      method: 'POST',
      body,
      sessionAuth: true
    });
    return parseChatResponse(res, body);
  },
  chatCompletionsStream: async (body: ChatCompletionRequest, options?: ChatStreamOptions) => {
    const res = await gatewayFetch('/api/llm/v1/chat/completions', {
      gatewayToken: options?.gatewayToken,
      signal: options?.signal,
      method: 'POST',
      body
    });
    return parseChatResponse(
      res,
      body,
      options?.onContent,
      options?.onReasoning,
      options?.onToolCall
    );
  },
  selfChatCompletionsStream: async (
    body: ChatCompletionRequest,
    options?: Pick<ChatStreamOptions, 'onContent' | 'onReasoning' | 'onToolCall' | 'signal'>
  ) => {
    const res = await gatewayFetch('/api/self/v1/gateway/chat/completions', {
      signal: options?.signal,
      method: 'POST',
      body,
      sessionAuth: true
    });
    return parseChatResponse(
      res,
      body,
      options?.onContent,
      options?.onReasoning,
      options?.onToolCall
    );
  },
  selfInferenceRequest: async (path: string, body: unknown, signal?: AbortSignal) => {
    if (!path.startsWith('/api/self/v1/gateway/')) {
      throw new ApiError(400, 'Agent 推理请求必须使用会话级 MaaS 网关路径', {
        code: 'invalid_self_gateway_path',
        path
      });
    }
    return gatewayFetch(path, {
      signal,
      method: 'POST',
      body,
      sessionAuth: true
    });
  }
};
