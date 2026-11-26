import { ApiError, incompleteGatewayStreamError } from '@keeco/shared/api/errors';
import { GATEWAY_ERROR_CODES } from '@keeco/shared/api/errorCodes';
import { isAbortError, maasGatewayApi } from '@keeco/shared/api/gateway';
import {
  createThinkTagSplitter,
  splitThinkTaggedContent,
  type ThinkTagSplitResult
} from '@keeco/shared/api/thinkTags';
import type {
  ChatCompletionMessage,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionToolCall,
  ChatCompletionToolCallDelta,
  ChatCompletionUsage,
  ModelProtocol
} from '@keeco/shared/api/types';

export interface NativeInferenceRequest {
  path: string;
  body: unknown;
}

export interface NativeInferenceCallbacks {
  onContent?: (content: string) => void;
  onReasoning?: (content: string) => void;
  onToolCall?: (toolCall: ChatCompletionToolCallDelta) => void;
}

export interface NativeInferenceOptions extends NativeInferenceCallbacks {
  signal?: AbortSignal;
}

interface NativeTool {
  name: string;
  description?: string;
  parameters?: unknown;
}

interface ParseState {
  id?: string;
  model: string;
  content: string;
  reasoning: string;
  finishReason: string | null;
  usage?: ChatCompletionUsage;
  toolCalls: ChatCompletionToolCall[];
  thinkSplitter: ReturnType<typeof createThinkTagSplitter>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function nonEmptyObject(value: unknown): boolean {
  const item = record(value);
  return item !== undefined && Object.keys(item).length > 0;
}

function stringifyArguments(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function requestSystems(request: ChatCompletionRequest): string[] {
  return request.messages
    .filter((message) => message.role === 'system')
    .map((message) => message.content.trim())
    .filter(Boolean);
}

function requestTools(request: ChatCompletionRequest): NativeTool[] {
  return (request.tools ?? []).flatMap((value) => {
    const item = record(value);
    const fn = record(item?.function);
    const name = stringValue(fn?.name ?? item?.name);
    if (!name) return [];
    return [
      {
        name,
        description: stringValue(fn?.description ?? item?.description),
        parameters: fn?.parameters ?? item?.parameters ?? item?.input_schema
      }
    ];
  });
}

function namedToolChoice(value: unknown): string | undefined {
  const choice = record(value);
  if (stringValue(choice?.type) !== 'function') return undefined;
  return stringValue(record(choice?.function)?.name ?? choice?.name)?.trim() || undefined;
}

function responsesToolChoice(value: unknown): unknown {
  const name = namedToolChoice(value);
  if (name) return { type: 'function', name };
  return typeof value === 'string' ? value : undefined;
}

function anthropicToolChoice(value: unknown): unknown {
  const name = namedToolChoice(value);
  if (name) return { type: 'tool', name };
  if (value === 'auto' || value === 'none') return { type: value };
  if (value === 'required') return { type: 'any' };
  return undefined;
}

function geminiToolConfig(value: unknown): unknown {
  const name = namedToolChoice(value);
  if (name) {
    return { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [name] } };
  }
  switch (value) {
    case 'auto':
      return { functionCallingConfig: { mode: 'AUTO' } };
    case 'required':
      return { functionCallingConfig: { mode: 'ANY' } };
    case 'none':
      return { functionCallingConfig: { mode: 'NONE' } };
    default:
      return undefined;
  }
}

function responseInput(request: ChatCompletionRequest): unknown[] {
  const input: unknown[] = [];
  for (const message of request.messages) {
    if (message.role === 'system') continue;
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: message.tool_call_id ?? message.name ?? '',
        output: message.content
      });
      continue;
    }
    if (message.content) {
      input.push({ type: 'message', role: message.role, content: message.content });
    }
    for (const toolCall of message.tool_calls ?? []) {
      input.push({
        type: 'function_call',
        call_id: toolCall.id ?? '',
        name: toolCall.function?.name ?? '',
        arguments: toolCall.function?.arguments ?? ''
      });
    }
  }
  return input;
}

function anthropicMessages(request: ChatCompletionRequest): unknown[] {
  return request.messages.flatMap((message) => {
    if (message.role === 'system') return [];
    if (message.role === 'tool') {
      return [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: message.tool_call_id ?? message.name ?? '',
              content: message.content
            }
          ]
        }
      ];
    }

    const content: unknown[] = [];
    if (message.content) content.push({ type: 'text', text: message.content });
    for (const toolCall of message.tool_calls ?? []) {
      content.push({
        type: 'tool_use',
        id: toolCall.id ?? '',
        name: toolCall.function?.name ?? '',
        input: parseArguments(toolCall.function?.arguments)
      });
    }
    return [
      {
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content:
          content.length === 1 && message.tool_calls?.length !== 1 ? message.content : content
      }
    ];
  });
}

function parseArguments(value?: string): unknown {
  if (!value) return {};
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function geminiRole(role: ChatCompletionMessage['role']): 'model' | 'user' {
  return role === 'assistant' ? 'model' : 'user';
}

function geminiContents(request: ChatCompletionRequest): unknown[] {
  const callNames = new Map<string, string>();
  request.messages.forEach((message) => {
    message.tool_calls?.forEach((toolCall) => {
      const id = toolCall.id?.trim();
      const name = toolCall.function?.name?.trim();
      if (id && name) callNames.set(id, name);
    });
  });
  return request.messages.flatMap((message) => {
    if (message.role === 'system') return [];
    const parts: unknown[] = [];
    if (message.role === 'tool') {
      parts.push({
        functionResponse: {
          name:
            message.name ??
            (message.tool_call_id ? callNames.get(message.tool_call_id) : undefined) ??
            message.tool_call_id ??
            '',
          response: parseArguments(message.content)
        }
      });
    } else {
      if (message.content) parts.push({ text: message.content });
      for (const toolCall of message.tool_calls ?? []) {
        parts.push({
          functionCall: {
            name: toolCall.function?.name ?? '',
            args: parseArguments(toolCall.function?.arguments)
          }
        });
      }
    }
    return parts.length > 0 ? [{ role: geminiRole(message.role), parts }] : [];
  });
}

function buildOpenAIResponses(request: ChatCompletionRequest): NativeInferenceRequest {
  const systems = requestSystems(request);
  const tools = requestTools(request);
  const body: Record<string, unknown> = {
    model: request.model,
    input: responseInput(request),
    stream: request.stream === true
  };
  if (systems.length > 0) body.instructions = systems.join('\n\n');
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.top_p !== undefined) body.top_p = request.top_p;
  if (request.max_tokens !== undefined) body.max_output_tokens = request.max_tokens;
  if (request.reasoning_effort) body.reasoning = { effort: request.reasoning_effort };
  const toolChoice = responsesToolChoice(request.tool_choice);
  if (toolChoice !== undefined) body.tool_choice = toolChoice;
  if (tools.length > 0) {
    body.tools = tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {})
    }));
  }
  return { path: '/api/self/v1/gateway/responses', body };
}

function buildAnthropicMessages(request: ChatCompletionRequest): NativeInferenceRequest {
  const systems = requestSystems(request);
  const tools = requestTools(request);
  const body: Record<string, unknown> = {
    model: request.model,
    messages: anthropicMessages(request),
    stream: request.stream === true
  };
  if (request.max_tokens !== undefined) body.max_tokens = request.max_tokens;
  if (systems.length > 0) body.system = systems.join('\n\n');
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.top_p !== undefined) body.top_p = request.top_p;
  const thinkingType = stringValue(request.thinking?.type);
  const thinkingBudget = numberValue(request.thinking?.budget_tokens);
  if (thinkingType === 'adaptive') {
    body.thinking = { type: 'adaptive' };
  } else if (thinkingType !== 'disabled' && thinkingBudget !== undefined) {
    body.thinking = { type: 'enabled', budget_tokens: thinkingBudget };
  } else if (request.reasoning_effort) {
    body.output_config = { effort: request.reasoning_effort };
  }
  const toolChoice = anthropicToolChoice(request.tool_choice);
  if (toolChoice !== undefined) body.tool_choice = toolChoice;
  if (tools.length > 0) {
    body.tools = tools.map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      input_schema: tool.parameters ?? { type: 'object', properties: {} }
    }));
  }
  return { path: '/api/self/v1/gateway/anthropic/messages', body };
}

function buildGemini(request: ChatCompletionRequest): NativeInferenceRequest {
  const systems = requestSystems(request);
  const tools = requestTools(request);
  const generationConfig: Record<string, unknown> = {};
  if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
  if (request.top_p !== undefined) generationConfig.topP = request.top_p;
  if (request.max_tokens !== undefined) generationConfig.maxOutputTokens = request.max_tokens;
  const thinkingBudget = numberValue(request.thinking?.budget_tokens);
  if (thinkingBudget !== undefined) {
    generationConfig.thinkingConfig = { thinkingBudget };
  } else if (request.reasoning_effort) {
    generationConfig.thinkingConfig = { thinkingLevel: request.reasoning_effort };
  }

  const body: Record<string, unknown> = {
    contents: geminiContents(request)
  };
  if (systems.length > 0) {
    body.systemInstruction = {
      parts: systems.map((text) => ({ text }))
    };
  }
  if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;
  if (tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: tools.map((tool) => ({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
          ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {})
        }))
      }
    ];
  }
  const toolConfig = geminiToolConfig(request.tool_choice);
  if (toolConfig !== undefined) body.toolConfig = toolConfig;
  const operation = request.stream ? 'streamGenerateContent' : 'generateContent';
  return {
    path: `/api/self/v1/gateway/models/${encodeURIComponent(request.model)}:${operation}`,
    body
  };
}

export function buildNativeInferenceRequest(
  protocol: ModelProtocol,
  request: ChatCompletionRequest
): NativeInferenceRequest {
  switch (protocol) {
    case 'openai.chat':
      return { path: '/api/self/v1/gateway/chat/completions', body: request };
    case 'openai.responses':
      return buildOpenAIResponses(request);
    case 'anthropic.messages':
      return buildAnthropicMessages(request);
    case 'gemini.generate_content':
      return buildGemini(request);
    case 'openai.embeddings':
      throw new ApiError(409, '当前 Agent 不支持使用嵌入模型进行对话', {
        code: 'agent_native_protocol_unsupported',
        nativeProtocol: protocol
      });
    case 'ark.chat':
      throw new ApiError(409, 'Ark Chat 是上游翻译通路，调用方请使用 OpenAI Chat 兼容入口', {
        code: 'agent_native_protocol_unsupported',
        nativeProtocol: protocol
      });
    default:
      throw new ApiError(409, '此模型接口不支持对话，请使用对应的推理 API', {
        code: 'agent_native_protocol_unsupported',
        nativeProtocol: protocol
      });
  }
}

function newState(request: ChatCompletionRequest): ParseState {
  return {
    model: request.model,
    content: '',
    reasoning: '',
    finishReason: null,
    toolCalls: [],
    thinkSplitter: createThinkTagSplitter()
  };
}

function appendSplit(
  state: ParseState,
  split: ThinkTagSplitResult,
  callbacks: NativeInferenceCallbacks
) {
  state.content += split.content;
  state.reasoning += split.reasoning;
  if (split.content) callbacks.onContent?.(split.content);
  if (split.reasoning) callbacks.onReasoning?.(split.reasoning);
}

function appendContent(state: ParseState, value: unknown, callbacks: NativeInferenceCallbacks) {
  const text = stringValue(value);
  if (!text) return;
  appendSplit(state, state.thinkSplitter.push(text), callbacks);
}

function appendReasoning(state: ParseState, value: unknown, callbacks: NativeInferenceCallbacks) {
  const text = stringValue(value);
  if (!text) return;
  state.reasoning += text;
  callbacks.onReasoning?.(text);
}

function resolveToolPosition(
  toolCalls: ChatCompletionToolCall[],
  delta: ChatCompletionToolCallDelta
): number {
  if (delta.id) {
    const matched = toolCalls.findIndex((toolCall) => toolCall.id === delta.id);
    if (matched >= 0) return matched;
  }
  if (delta.index !== undefined) {
    const matched = toolCalls.findIndex((toolCall) => toolCall.index === delta.index);
    if (matched >= 0) return matched;
  }
  return toolCalls.length;
}

function findToolCall(
  toolCalls: ChatCompletionToolCall[],
  index: number,
  id?: string
): ChatCompletionToolCall | undefined {
  return toolCalls.find(
    (toolCall) => (id !== undefined && toolCall.id === id) || toolCall.index === index
  );
}

function appendToolCall(
  state: ParseState,
  delta: ChatCompletionToolCallDelta,
  callbacks: NativeInferenceCallbacks
) {
  const position = resolveToolPosition(state.toolCalls, delta);
  const current = state.toolCalls[position] ?? {
    index: delta.index ?? position,
    type: 'function',
    function: {}
  };
  const protocolIndex = delta.index ?? current.index ?? position;
  state.toolCalls[position] = {
    ...current,
    id: delta.id ?? current.id,
    index: protocolIndex,
    type: delta.type ?? current.type ?? 'function',
    function: {
      name: delta.name ?? current.function?.name,
      arguments: `${current.function?.arguments ?? ''}${delta.arguments ?? ''}`
    }
  };
  callbacks.onToolCall?.({
    id: delta.id ?? current.id,
    index: protocolIndex,
    type: delta.type ?? current.type ?? 'function',
    name: delta.name ?? current.function?.name,
    arguments: delta.arguments
  });
}

function usage(
  promptTokens?: number,
  completionTokens?: number,
  totalTokens?: number,
  cachedTokens?: number
): ChatCompletionUsage | undefined {
  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    totalTokens === undefined &&
    cachedTokens === undefined
  ) {
    return undefined;
  }
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens:
      totalTokens ??
      (promptTokens !== undefined && completionTokens !== undefined
        ? promptTokens + completionTokens
        : undefined),
    prompt_tokens_details: cachedTokens === undefined ? undefined : { cached_tokens: cachedTokens }
  };
}

function responsesUsage(value: unknown): ChatCompletionUsage | undefined {
  const item = record(value);
  const inputDetails = record(item?.input_tokens_details);
  return usage(
    numberValue(item?.input_tokens),
    numberValue(item?.output_tokens),
    numberValue(item?.total_tokens),
    numberValue(inputDetails?.cached_tokens)
  );
}

function anthropicUsage(
  current: ChatCompletionUsage | undefined,
  value: unknown
): ChatCompletionUsage | undefined {
  const item = record(value);
  return usage(
    numberValue(item?.input_tokens) ?? current?.prompt_tokens,
    numberValue(item?.output_tokens) ?? current?.completion_tokens,
    undefined,
    numberValue(item?.cache_read_input_tokens) ??
      numberValue(item?.cache_creation_input_tokens) ??
      current?.prompt_tokens_details?.cached_tokens
  );
}

function geminiUsage(value: unknown): ChatCompletionUsage | undefined {
  const item = record(value);
  return usage(
    numberValue(item?.promptTokenCount),
    numberValue(item?.candidatesTokenCount),
    numberValue(item?.totalTokenCount),
    numberValue(item?.cachedContentTokenCount)
  );
}

function responseErrorMessage(value: unknown, fallback: string): string {
  const item = record(value);
  const nested = record(item?.error);
  return (
    stringValue(value) ??
    stringValue(nested?.message) ??
    stringValue(item?.message) ??
    stringValue(item?.error) ??
    fallback
  );
}

function streamError(value: unknown, requestId?: string): ApiError {
  return new ApiError(502, responseErrorMessage(value, '模型流式响应失败'), value, {
    gatewayCode: GATEWAY_ERROR_CODES.upstreamError,
    requestId
  });
}

function parseJSON(text: string, requestId?: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(502, '模型返回了无法解析的原生协议响应', text, {
      gatewayCode: GATEWAY_ERROR_CODES.upstreamError,
      requestId
    });
  }
}

function requestID(response: Response): string | undefined {
  return (
    response.headers.get('x-request-id') ??
    response.headers.get('request-id') ??
    response.headers.get('x-goog-request-id') ??
    undefined
  );
}

async function consumeSSE(response: Response, consume: (event: string, payload: unknown) => void) {
  if (!response.body) {
    throw new ApiError(0, '当前浏览器不支持读取流式网关响应');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const consumeBlock = (block: string) => {
    let event = 'message';
    const data: string[] = [];
    for (const rawLine of block.split(/\r?\n/)) {
      if (!rawLine || rawLine.startsWith(':')) continue;
      const separator = rawLine.indexOf(':');
      const field = separator < 0 ? rawLine : rawLine.slice(0, separator);
      let value = separator < 0 ? '' : rawLine.slice(separator + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      if (field === 'data') data.push(value);
    }
    const payloadText = data.join('\n');
    if (!payloadText || payloadText === '[DONE]') return;
    consume(event, parseJSON(payloadText, requestID(response)));
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: !done });
    let boundary = buffer.search(/\r?\n\r?\n/);
    while (boundary >= 0) {
      const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)?.[0] ?? '\n\n';
      consumeBlock(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + separator.length);
      boundary = buffer.search(/\r?\n\r?\n/);
    }
    if (done) break;
  }
  if (buffer.trim()) consumeBlock(buffer);
}

async function consumeNativeSSE(
  response: Response,
  protocol: ModelProtocol,
  consume: (event: string, payload: unknown) => void
) {
  try {
    await consumeSSE(response, consume);
  } catch (error) {
    if (isAbortError(error) || error instanceof ApiError) throw error;
    throw incompleteGatewayStreamError(protocol, requestID(response));
  }
}

function responsesMetadata(state: ParseState, value: unknown) {
  const response = record(value);
  if (!response) return;
  state.id = stringValue(response.id) ?? state.id;
  state.model = stringValue(response.model) ?? state.model;
  state.usage = responsesUsage(response.usage) ?? state.usage;
  const status = stringValue(response.status);
  if (status === 'completed') state.finishReason = 'stop';
  if (status === 'incomplete') {
    const details = record(response.incomplete_details);
    state.finishReason = stringValue(details?.reason) ?? 'incomplete';
  }
}

function responseOutputItem(
  state: ParseState,
  value: unknown,
  callbacks: NativeInferenceCallbacks,
  onlyIfMissing = false,
  fallbackIndex = 0
) {
  const item = record(value);
  if (!item) return;
  const kind = stringValue(item.type);
  if (kind === 'message') {
    for (const content of arrayValue(item.content)) {
      const part = record(content);
      const partType = stringValue(part?.type);
      if (partType === 'output_text' || partType === 'text' || partType === 'refusal') {
        if (!onlyIfMissing || !state.content)
          appendContent(state, part?.text ?? part?.refusal, callbacks);
      }
    }
    return;
  }
  if (kind === 'reasoning') {
    const summary = arrayValue(item.summary);
    for (const partValue of summary.length > 0 ? summary : arrayValue(item.content)) {
      const part = record(partValue);
      if (!onlyIfMissing || !state.reasoning) {
        appendReasoning(state, part?.text ?? part?.summary_text, callbacks);
      }
    }
    return;
  }
  if (kind === 'function_call') {
    const id = stringValue(item.call_id) ?? stringValue(item.id);
    const existing = findToolCall(state.toolCalls, fallbackIndex, id);
    const argumentsValue = stringValue(item.arguments);
    appendToolCall(
      state,
      {
        id,
        index: fallbackIndex,
        type: 'function',
        name: stringValue(item.name),
        arguments: onlyIfMissing && existing?.function?.arguments ? undefined : argumentsValue
      },
      callbacks
    );
  }
}

function completeResponses(
  state: ParseState,
  value: unknown,
  callbacks: NativeInferenceCallbacks,
  onlyIfMissing = false
) {
  responsesMetadata(state, value);
  const response = record(value);
  arrayValue(response?.output).forEach((item, index) =>
    responseOutputItem(state, item, callbacks, onlyIfMissing, index)
  );
}

async function parseResponses(
  response: Response,
  request: ChatCompletionRequest,
  callbacks: NativeInferenceCallbacks
): Promise<ChatCompletionResponse> {
  const state = newState(request);
  const contentType = response.headers.get('content-type') ?? '';
  let terminalSeen = false;
  if (contentType.includes('text/event-stream')) {
    await consumeNativeSSE(response, 'openai.responses', (event, value) => {
      const payload = record(value);
      const type = stringValue(payload?.type) ?? event;
      switch (type) {
        case 'response.created':
        case 'response.in_progress':
          responsesMetadata(state, payload?.response);
          break;
        case 'response.output_text.delta':
          appendContent(state, payload?.delta, callbacks);
          break;
        case 'response.reasoning_summary_text.delta':
        case 'response.reasoning_text.delta':
          appendReasoning(state, payload?.delta, callbacks);
          break;
        case 'response.output_item.added':
          responseOutputItem(
            state,
            payload?.item,
            callbacks,
            false,
            numberValue(payload?.output_index) ?? 0
          );
          break;
        case 'response.output_item.done':
          responseOutputItem(
            state,
            payload?.item,
            callbacks,
            true,
            numberValue(payload?.output_index) ?? 0
          );
          break;
        case 'response.function_call_arguments.delta': {
          const index = numberValue(payload?.output_index) ?? 0;
          const existing = findToolCall(state.toolCalls, index, stringValue(payload?.item_id));
          appendToolCall(
            state,
            {
              id: existing?.id ?? stringValue(payload?.item_id),
              index,
              type: 'function',
              name: existing?.function?.name,
              arguments: stringValue(payload?.delta)
            },
            callbacks
          );
          break;
        }
        case 'response.completed':
          completeResponses(state, payload?.response, callbacks, true);
          terminalSeen = true;
          break;
        case 'error':
        case 'response.failed':
          throw streamError(value, requestID(response));
      }
    });
  } else {
    completeResponses(state, parseJSON(await response.text(), requestID(response)), callbacks);
  }
  const result = finishResponse(state, requestID(response), callbacks);
  if (contentType.includes('text/event-stream') && !terminalSeen) {
    throw incompleteGatewayStreamError('openai.responses', requestID(response));
  }
  return result;
}

function anthropicContentBlock(
  state: ParseState,
  value: unknown,
  index: number,
  callbacks: NativeInferenceCallbacks,
  onlyIfMissing = false
) {
  const block = record(value);
  const type = stringValue(block?.type);
  if (type === 'text') {
    if (!onlyIfMissing || !state.content) appendContent(state, block?.text, callbacks);
  } else if (type === 'thinking') {
    if (!onlyIfMissing || !state.reasoning) appendReasoning(state, block?.thinking, callbacks);
  } else if (type === 'tool_use') {
    const existing = findToolCall(state.toolCalls, index, stringValue(block?.id));
    const initialInput = nonEmptyObject(block?.input)
      ? stringifyArguments(block?.input)
      : undefined;
    appendToolCall(
      state,
      {
        id: stringValue(block?.id),
        index,
        type: 'function',
        name: stringValue(block?.name),
        arguments: onlyIfMissing && existing?.function?.arguments ? undefined : initialInput
      },
      callbacks
    );
  }
}

function anthropicMetadata(state: ParseState, value: unknown) {
  const message = record(value);
  if (!message) return;
  state.id = stringValue(message.id) ?? state.id;
  state.model = stringValue(message.model) ?? state.model;
  state.finishReason = stringValue(message.stop_reason) ?? state.finishReason;
  state.usage = anthropicUsage(state.usage, message.usage);
}

async function parseAnthropic(
  response: Response,
  request: ChatCompletionRequest,
  callbacks: NativeInferenceCallbacks
): Promise<ChatCompletionResponse> {
  const state = newState(request);
  const contentType = response.headers.get('content-type') ?? '';
  let terminalSeen = false;
  if (contentType.includes('text/event-stream')) {
    await consumeNativeSSE(response, 'anthropic.messages', (event, value) => {
      const payload = record(value);
      const type = stringValue(payload?.type) ?? event;
      switch (type) {
        case 'message_start':
          anthropicMetadata(state, payload?.message);
          break;
        case 'content_block_start':
          anthropicContentBlock(
            state,
            payload?.content_block,
            numberValue(payload?.index) ?? 0,
            callbacks
          );
          break;
        case 'content_block_delta': {
          const delta = record(payload?.delta);
          const index = numberValue(payload?.index) ?? 0;
          switch (stringValue(delta?.type)) {
            case 'text_delta':
              appendContent(state, delta?.text, callbacks);
              break;
            case 'thinking_delta':
              appendReasoning(state, delta?.thinking, callbacks);
              break;
            case 'input_json_delta': {
              const existing = findToolCall(state.toolCalls, index);
              appendToolCall(
                state,
                {
                  id: existing?.id,
                  index,
                  type: 'function',
                  name: existing?.function?.name,
                  arguments: stringValue(delta?.partial_json)
                },
                callbacks
              );
              break;
            }
          }
          break;
        }
        case 'message_delta': {
          const delta = record(payload?.delta);
          state.finishReason = stringValue(delta?.stop_reason) ?? state.finishReason;
          state.usage = anthropicUsage(state.usage, payload?.usage);
          break;
        }
        case 'message_stop':
          terminalSeen = true;
          break;
        case 'error':
          throw streamError(value, requestID(response));
      }
    });
  } else {
    const payload = record(parseJSON(await response.text(), requestID(response)));
    anthropicMetadata(state, payload);
    arrayValue(payload?.content).forEach((block, index) =>
      anthropicContentBlock(state, block, index, callbacks)
    );
  }
  const result = finishResponse(state, requestID(response), callbacks);
  if (contentType.includes('text/event-stream') && !terminalSeen) {
    throw incompleteGatewayStreamError('anthropic.messages', requestID(response));
  }
  return result;
}

function consumeGemini(
  state: ParseState,
  value: unknown,
  callbacks: NativeInferenceCallbacks,
  requestId?: string
): boolean {
  const payload = record(value);
  let terminalSeen = false;
  state.id = stringValue(payload?.responseId) ?? state.id;
  state.model = stringValue(payload?.modelVersion) ?? state.model;
  state.usage = geminiUsage(payload?.usageMetadata) ?? state.usage;
  for (const candidateValue of arrayValue(payload?.candidates)) {
    const candidate = record(candidateValue);
    const finishReason = stringValue(candidate?.finishReason);
    if (finishReason) {
      state.finishReason = finishReason;
      terminalSeen = true;
    }
    const content = record(candidate?.content);
    for (const [index, partValue] of arrayValue(content?.parts).entries()) {
      const part = record(partValue);
      if (part?.thought === true) {
        appendReasoning(state, part?.text, callbacks);
      } else {
        appendContent(state, part?.text, callbacks);
      }
      const functionCall = record(part?.functionCall);
      if (functionCall) {
        appendToolCall(
          state,
          {
            index,
            type: 'function',
            name: stringValue(functionCall.name),
            arguments: stringifyArguments(functionCall.args)
          },
          callbacks
        );
      }
    }
  }
  const error = payload?.error;
  if (error) throw streamError(value, requestId);
  return terminalSeen;
}

async function parseGemini(
  response: Response,
  request: ChatCompletionRequest,
  callbacks: NativeInferenceCallbacks
): Promise<ChatCompletionResponse> {
  const state = newState(request);
  const contentType = response.headers.get('content-type') ?? '';
  let terminalSeen = false;
  if (contentType.includes('text/event-stream')) {
    await consumeNativeSSE(response, 'gemini.generate_content', (_event, value) => {
      terminalSeen = consumeGemini(state, value, callbacks, requestID(response)) || terminalSeen;
    });
  } else {
    consumeGemini(
      state,
      parseJSON(await response.text(), requestID(response)),
      callbacks,
      requestID(response)
    );
  }
  const result = finishResponse(state, requestID(response), callbacks);
  if (contentType.includes('text/event-stream') && !terminalSeen) {
    throw incompleteGatewayStreamError('gemini.generate_content', requestID(response));
  }
  return result;
}

function finishResponse(
  state: ParseState,
  requestId: string | undefined,
  callbacks: NativeInferenceCallbacks
): ChatCompletionResponse {
  appendSplit(state, state.thinkSplitter.flush(), callbacks);
  return {
    id: state.id,
    request_id: requestId,
    object: 'chat.completion',
    model: state.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: state.content,
          reasoning_content: state.reasoning || undefined,
          tool_calls: state.toolCalls.length > 0 ? state.toolCalls : undefined
        },
        finish_reason: state.finishReason
      }
    ],
    usage: state.usage
  };
}

async function parseOpenAIChatJSON(
  response: Response,
  callbacks: NativeInferenceCallbacks
): Promise<ChatCompletionResponse> {
  const parsed = record(parseJSON(await response.text(), requestID(response)));
  const result = (parsed ?? {}) as ChatCompletionResponse;
  result.request_id = result.request_id ?? requestID(response);
  const choice = result.choices?.[0];
  const content = choice?.message?.content ?? choice?.delta?.content ?? '';
  const split = splitThinkTaggedContent(content);
  if (choice?.message) {
    choice.message.content = split.content;
    choice.message.reasoning_content =
      `${choice.message.reasoning_content ?? ''}${split.reasoning}` || undefined;
  }
  if (split.content) callbacks.onContent?.(split.content);
  if (choice?.message?.reasoning_content) {
    callbacks.onReasoning?.(choice.message.reasoning_content);
  }
  for (const [index, toolCall] of (choice?.message?.tool_calls ?? []).entries()) {
    callbacks.onToolCall?.({
      id: toolCall.id,
      index: toolCall.index ?? index,
      type: toolCall.type,
      name: toolCall.function?.name,
      arguments: toolCall.function?.arguments
    });
  }
  return result;
}

export async function parseNativeInferenceResponse(
  protocol: ModelProtocol,
  response: Response,
  request: ChatCompletionRequest,
  callbacks: NativeInferenceCallbacks = {}
): Promise<ChatCompletionResponse> {
  switch (protocol) {
    case 'openai.responses':
      return parseResponses(response, request, callbacks);
    case 'anthropic.messages':
      return parseAnthropic(response, request, callbacks);
    case 'gemini.generate_content':
      return parseGemini(response, request, callbacks);
    case 'openai.chat':
      if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
        throw new ApiError(500, 'OpenAI Chat 流应由现有 Chat 解析器处理');
      }
      return parseOpenAIChatJSON(response, callbacks);
    case 'openai.embeddings':
      throw new ApiError(409, '当前 Agent 不支持使用嵌入模型进行对话', {
        code: 'agent_native_protocol_unsupported',
        nativeProtocol: protocol
      });
    case 'ark.chat':
      throw new ApiError(409, 'Ark Chat 是上游翻译通路，调用方请使用 OpenAI Chat 兼容入口', {
        code: 'agent_native_protocol_unsupported',
        nativeProtocol: protocol
      });
    default:
      throw new ApiError(409, '此模型接口不支持对话，请使用对应的推理 API', {
        code: 'agent_native_protocol_unsupported',
        nativeProtocol: protocol
      });
  }
}

export async function invokeNativeInference(
  nativeProtocol: ModelProtocol | undefined,
  request: ChatCompletionRequest,
  options: NativeInferenceOptions = {}
): Promise<ChatCompletionResponse> {
  if (!nativeProtocol) {
    throw new ApiError(409, '所选模型未配置原生协议，无法发起 Agent 调用', {
      code: 'model_native_protocol_missing',
      model: request.model
    });
  }
  if (nativeProtocol === 'openai.chat') {
    return maasGatewayApi.selfChatCompletionsStream(request, options);
  }
  const nativeRequest = buildNativeInferenceRequest(nativeProtocol, request);
  const response = await maasGatewayApi.selfInferenceRequest(
    nativeRequest.path,
    nativeRequest.body,
    options.signal
  );
  return parseNativeInferenceResponse(nativeProtocol, response, request, options);
}
