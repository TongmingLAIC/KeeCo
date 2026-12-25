import {
  modelApiKeyHeaders,
  modelProtocolAuthentication
} from '@keeco/contracts/model-service-interfaces';
import { routeWire } from './compatibility.js';
import { materializeModelInput } from './content.js';
import { DEFAULT_MAX_TOKENS } from '@keeco/contracts/language-protocol';
import { validateModelDispatch, type ModelClient } from '@keeco/agent-protocol';
import { newEntityId } from '@keeco/ids';
import { completeProviderTurn } from './complete.js';
import { ProviderHttpError, classifyAbort } from './errors.js';
import { classifyHttpFailure, versionedBase } from './http.js';
import {
  asArray,
  asRecord,
  classifyFinishReason,
  hasObjectArguments,
  mergeUsage,
  settleTurn,
  toolCallIds,
  usageFromUnknown
} from './parse.js';
import type { JsonSseFrame } from './sse.js';
import { anthropicInput } from './request-input.js';
import type {
  AdapterGenerateRequest,
  ProviderModelOptions,
  ProviderTurn,
  ResolvedProviderOptions
} from './types.js';
import { resolveProviderOptions } from './types.js';

// Messages-compatible servers may send no tool_use id, or the same one on every
// response: the run ledger keys a tool dispatch by it for the whole run, and
// tool_result replays it.
const newToolUseId = () => `toolu_${newEntityId()}`;

function anthropicAuthorization(binding: {
  baseUrl: string;
  tenantId?: string | undefined;
  apiKey: string;
}) {
  return modelApiKeyHeaders(
    modelProtocolAuthentication(
      'anthropic.messages',
      routeWire(binding, 'anthropic.messages')?.authentication
    ),
    binding.apiKey
  );
}
function parseAnthropicBody(
  body: Record<string, unknown>,
  callId: (wireId: unknown) => string
): ProviderTurn {
  const content = asArray(body['content']);
  if (!content)
    throw new ProviderHttpError(
      'provider_invalid_response',
      200,
      'model provider response carried no content blocks'
    );
  const text = content
    .map((raw) => asRecord(raw))
    .filter((block) => block?.['type'] === 'text' && typeof block['text'] === 'string')
    .map((block) => block!['text'] as string)
    .join('');
  const reasoningSummary = content
    .flatMap((raw) => {
      const block = asRecord(raw);
      return block?.['type'] === 'thinking' && typeof block['thinking'] === 'string'
        ? [block['thinking']]
        : [];
    })
    .join('');
  const toolCalls = content.flatMap((raw) => {
    const block = asRecord(raw);
    if (block?.type !== 'tool_use') return [];
    return [
      {
        id: callId(block.id),
        name: typeof block.name === 'string' ? block.name : '',
        arguments: JSON.stringify(block['input'] ?? {})
      }
    ];
  });
  const stop =
    typeof body['stop_reason'] === 'string' ? (body['stop_reason'] as string) : undefined;
  const usage = usageFromUnknown(body['usage'], 'anthropic');
  return settleTurn({
    content: text || null,
    ...(reasoningSummary ? { reasoningSummary } : {}),
    toolCalls,
    finishReason: classifyFinishReason(stop, toolCalls.length > 0),
    ...(usage ? { usage } : {})
  });
}

async function consumeAnthropicSse(
  frames: AsyncIterable<JsonSseFrame>,
  onDelta: AdapterGenerateRequest['onDelta'],
  callId: (wireId: unknown) => string
): Promise<ProviderTurn> {
  let text = '';
  let reasoningSummary = '';
  const appendThinking = (value: unknown) => {
    if (typeof value !== 'string' || !value) return;
    reasoningSummary += value;
    onDelta?.({ reasoningSummary: value });
  };
  const blocks = new Map<
    number,
    {
      type: string;
      id: string;
      name: string;
      arguments: string;
      text: string;
      hasInput: boolean;
      receivedFragment: boolean;
      closed: boolean;
    }
  >();
  let ordered = true;
  const streamedCallIds = new Set<string>();
  let stop: string | undefined;
  let stopped = false;
  let usage = usageFromUnknown(undefined, 'anthropic');
  // Anthropic splits usage across frames: message_start carries input_tokens,
  // message_delta carries only cumulative output_tokens. Merge field-wise so
  // prompt tokens are not lost when the later frame replaces the usage object.
  const resolveBlockIndex = (raw: unknown): number | undefined => {
    if (raw === undefined) return 0;
    return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : undefined;
  };
  const mergeAnthropicUsage = (raw: unknown): void => {
    const next = usageFromUnknown(raw, 'anthropic');
    if (!next) return;
    const promptTokens = Math.max(next.promptTokens, usage?.promptTokens ?? 0);
    const completionTokens = Math.max(next.completionTokens, usage?.completionTokens ?? 0);
    usage = {
      ...mergeUsage(usage, next),
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens
    };
  };
  for await (const frame of frames) {
    const { payload } = frame;
    if (!payload) {
      // A dropped frame may contain arguments or an earlier tool item.
      ordered = false;
      continue;
    }
    const type = frame.event && frame.event !== 'message' ? frame.event : payload['type'];
    if (type === 'error' || (payload['error'] !== undefined && payload['error'] !== null))
      throw new ProviderHttpError(
        'provider_stream_interrupted',
        200,
        'model provider did not complete the message',
        usage
      );
    if (type === 'message_start') {
      const message = asRecord(payload['message']);
      mergeAnthropicUsage(message?.['usage']);
      continue;
    }
    if (type === 'content_block_start') {
      const index = resolveBlockIndex(payload['index']);
      if (index === undefined || blocks.has(index)) {
        ordered = false;
        continue;
      }
      const block = asRecord(payload['content_block']);
      // An unseen earlier item may have been a mutating tool. Keep ambiguous
      // streams on the final-response path, where all call identities are known.
      ordered &&= payload.index === blocks.size && typeof block?.type === 'string';
      const started = {
        type: typeof block?.['type'] === 'string' ? (block['type'] as string) : 'text',
        id: typeof block?.id === 'string' && block.id.trim() ? callId(block.id) : '',
        name: typeof block?.['name'] === 'string' ? (block['name'] as string) : '',
        arguments: JSON.stringify(block?.['input'] ?? {}),
        hasInput: !!asRecord(block?.['input']),
        receivedFragment: false,
        closed: false,
        text: typeof block?.['text'] === 'string' ? (block['text'] as string) : ''
      };
      blocks.set(index, started);
      if (started.type === 'thinking') appendThinking(block?.['thinking']);
      if (started.type === 'tool_use') {
        // Only a provider-issued identity can confirm a read before settlement.
        if (!started.id || !started.name || streamedCallIds.has(started.id)) ordered = false;
        if (started.id) streamedCallIds.add(started.id);
        onDelta?.({
          toolCall: { index, ...(started.id ? { id: started.id } : {}), name: started.name }
        });
      }
      if (started.type === 'text' && started.text) {
        text += started.text;
        onDelta?.({ text: started.text });
      }
      continue;
    }
    if (type === 'content_block_delta') {
      const index = resolveBlockIndex(payload['index']);
      if (index === undefined) {
        ordered = false;
        continue;
      }
      ordered &&= payload.index === index && blocks.has(index);
      const delta = asRecord(payload['delta']);
      const current = blocks.get(index) ?? {
        type: 'text',
        id: '',
        name: '',
        arguments: '',
        text: '',
        hasInput: false,
        receivedFragment: false,
        closed: false
      };
      if (current.type === 'thinking' && delta?.['type'] === 'thinking_delta')
        appendThinking(delta['thinking']);
      if (
        current.type === 'text' &&
        delta?.['type'] === 'text_delta' &&
        typeof delta['text'] === 'string'
      ) {
        current.text += delta['text'];
        text += delta['text'];
        onDelta?.({ text: delta['text'] as string });
      }
      if (
        current.type === 'tool_use' &&
        delta?.['type'] === 'input_json_delta' &&
        typeof delta['partial_json'] === 'string' &&
        delta['partial_json'].length > 0
      ) {
        if (!current.receivedFragment && current.arguments === '{}') current.arguments = '';
        current.receivedFragment = true;
        current.arguments += delta['partial_json'];
        onDelta?.({
          toolCall: {
            index,
            ...(current.id ? { id: current.id } : {}),
            arguments: delta['partial_json'] as string
          }
        });
      }
      blocks.set(index, current);
      continue;
    }
    if (type === 'content_block_stop') {
      const rawIndex = payload['index'];
      const index =
        typeof rawIndex === 'number' && Number.isInteger(rawIndex) && rawIndex >= 0
          ? rawIndex
          : undefined;
      const block = index !== undefined ? blocks.get(index) : undefined;
      ordered &&= !!block && !block.closed;
      if (
        index !== undefined &&
        ordered &&
        block?.type === 'tool_use' &&
        !block.closed &&
        block.name &&
        (block.hasInput || block.receivedFragment) &&
        hasObjectArguments(block.arguments)
      ) {
        onDelta?.({
          toolCallComplete: { index, id: block.id, name: block.name, arguments: block.arguments }
        });
      }
      if (block) block.closed = true;
      continue;
    }
    if (type === 'message_delta') {
      const delta = asRecord(payload['delta']);
      if (typeof delta?.['stop_reason'] === 'string') stop = delta['stop_reason'] as string;
      mergeAnthropicUsage(payload['usage']);
    }
    if (type === 'message_stop') {
      stopped = true;
      break;
    }
  }
  const toolCalls = [...blocks.entries()]
    .sort(([left], [right]) => left - right)
    .filter(([, block]) => block.type === 'tool_use')
    .map(([, block]) => ({
      id: block.id || callId(undefined),
      name: block.name,
      arguments: block.arguments || '{}'
    }));
  return settleTurn(
    {
      content: text || null,
      ...(reasoningSummary ? { reasoningSummary } : {}),
      toolCalls,
      finishReason: classifyFinishReason(stop, toolCalls.length > 0),
      ...(usage ? { usage } : {})
    },
    undefined,
    stopped || stop !== undefined,
    stop
  );
}

/** Anthropic Messages adapter: X-Api-Key + version header, {base}/v1/messages. */
export class AnthropicMessagesModelAdapter implements ModelClient {
  readonly id: string;
  private readonly options: ResolvedProviderOptions;
  private defaultOutputCapacity: number | undefined;

  constructor(options: ProviderModelOptions) {
    this.id = options.id ?? `anthropic-messages:${options.model}`;
    this.options = resolveProviderOptions(options);
  }

  async generate(request: AdapterGenerateRequest): Promise<ProviderTurn> {
    const rendered = await materializeModelInput(request);
    const callId = toolCallIds(rendered.transcript, newToolUseId, request.reservedToolCallIds);
    const body: Record<string, unknown> = {
      ...anthropicInput(rendered, this.options.model),
      stream: request.stream === true
    };
    let options = this.options;
    if (
      !options.dispatch &&
      options.modelOutputCapacity === undefined &&
      request.callBudget?.maxOutputTokens === undefined &&
      options.requestedOutputTokens === undefined &&
      options.generationParameters?.maxOutputTokens === undefined
    ) {
      if (this.defaultOutputCapacity === undefined) {
        await validateModelDispatch(request);
        this.defaultOutputCapacity = await resolveAnthropicRequestLimit(options, request.signal);
      }
      options = { ...options, modelOutputCapacity: this.defaultOutputCapacity };
    }
    return completeProviderTurn({
      protocol: 'anthropic.messages',
      url: `${versionedBase(this.options.baseUrl)}/messages`,
      headers: {
        ...anthropicAuthorization(this.options),
        'anthropic-version': '2023-06-01'
      },
      body,
      options,
      request,
      parseJson: (response) => parseAnthropicBody(response, callId),
      consumeSse: (frames, onDelta) => consumeAnthropicSse(frames, onDelta, callId)
    });
  }
}

/** Messages requires a per-request limit even when a compatible provider omits model capacity. */
export async function resolveAnthropicRequestLimit(
  ...args: Parameters<typeof fetchAnthropicOutputCapacity>
): Promise<number> {
  try {
    return await fetchAnthropicOutputCapacity(...args);
  } catch (error) {
    if (error instanceof ProviderHttpError && error.code === 'provider_output_capacity_unknown')
      return DEFAULT_MAX_TOKENS;
    throw error;
  }
}

/** Read the selected Messages endpoint's own metadata using its authorized transport. */
export async function fetchAnthropicOutputCapacity(
  binding: { baseUrl: string; model: string; apiKey: string; timeoutMs: number },
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<number> {
  const timeout = AbortSignal.timeout(binding.timeoutMs);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const url = `${versionedBase(binding.baseUrl)}/models/${encodeURIComponent(binding.model)}`;
    const response = await fetchImpl(url, {
      headers: { ...anthropicAuthorization(binding), 'anthropic-version': '2023-06-01' },
      signal: active,
      redirect: 'error'
    });
    if (!response.ok) {
      if (response.status === 404 || response.status === 405) {
        await response.body?.cancel();
        throw new ProviderHttpError(
          'provider_output_capacity_unknown',
          0,
          'Configure the model maximum output tokens for this Messages route.'
        );
      }
      throw await classifyHttpFailure(response, url);
    }
    const body = asRecord(await response.json());
    const capacity = body?.['max_tokens'];
    if (typeof capacity !== 'number' || !Number.isSafeInteger(capacity) || capacity <= 0)
      throw new ProviderHttpError(
        'provider_output_capacity_unknown',
        0,
        'Provider did not advertise a model output capacity.'
      );
    return capacity;
  } catch (error) {
    if (error instanceof ProviderHttpError) throw error;
    if (active.aborted) throw classifyAbort(active, binding.timeoutMs);
    throw new ProviderHttpError(
      'provider_unreachable',
      0,
      'Cannot retrieve model output capacity.'
    );
  }
}
