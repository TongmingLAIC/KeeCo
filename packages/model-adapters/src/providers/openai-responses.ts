import { materializeModelInput } from './content.js';
import { outputContent } from './output-content.js';
import type { ModelClient } from '@keeco/agent-protocol';
import { newEntityId } from '@keeco/ids';
import { completeProviderTurn } from './complete.js';
import { providerError } from './errors.js';
import { versionedBase } from './http.js';
import {
  asArray,
  asRecord,
  classifyFinishReason,
  hasObjectArguments,
  settleTurn,
  toolCallIds,
  usageFromUnknown
} from './parse.js';
import { parseJsonData } from './sse.js';
import { openAiToolNameRestorer } from './transcript.js';
import { responsesInput } from './request-input.js';
import type {
  AdapterGenerateRequest,
  ProviderModelOptions,
  ProviderTurn,
  ResolvedProviderOptions
} from './types.js';
import { resolveProviderOptions } from './types.js';

// Responses-compatible servers may send no call id, or the same one on every
// response: the run ledger keys a tool dispatch by it for the whole run, and the
// next request replays it.
const newCallId = () => `call_${newEntityId()}`;

/** `call_id` names the call; the item `id` stands in when a server sends only that. */
function wireCallId(item: Record<string, unknown>): string {
  return (
    (typeof item['call_id'] === 'string' && item['call_id'].trim() && item['call_id']) ||
    (typeof item['id'] === 'string' && item['id'].trim() && item['id']) ||
    ''
  );
}

function extractResponsesBody(
  body: Record<string, unknown>,
  callId: (wireId: unknown) => string,
  restoreName: (name: string) => string
): ProviderTurn {
  const output = asArray(body['output']) ?? [];
  let content = '';
  let reasoningSummary = '';
  const parts: import('@keeco/agent-protocol').ModelContentPart[] = [];
  const toolCalls: { id: string; name: string; arguments: string }[] = [];
  for (const [index, raw] of output.entries()) {
    const item = asRecord(raw);
    if (!item) continue;
    const type = typeof item['type'] === 'string' ? (item['type'] as string) : '';
    if (type === 'reasoning') {
      summary.item(index, item);
      continue;
    }
    parts.push(
      ...outputContent(
        type === 'message' ? (asArray(item.content) ?? []) : [item],
        'openai.responses'
      )
    );
    if (type === 'reasoning') {
      for (const rawSummary of asArray(item['summary']) ?? []) {
        const part = asRecord(rawSummary);
        if (!part) continue;
        const partType = typeof part['type'] === 'string' ? part['type'] : 'summary_text';
        if (
          (partType === 'summary_text' || partType === 'text') &&
          typeof part['text'] === 'string'
        )
          reasoningSummary += reasoningSummary ? `\n\n${part['text']}` : part['text'];
      }
      continue;
    }
    if (type === 'function_call') {
      if (typeof item['name'] === 'string')
        toolCalls.push({
          id: callId(wireCallId(item)),
          name: restoreName(item['name']),
          arguments: typeof item['arguments'] === 'string' ? (item['arguments'] as string) : '{}'
        });
      continue;
    }
    if (type === 'message' || type === '') {
      for (const rawPart of asArray(item['content']) ?? []) {
        const part = asRecord(rawPart);
        if (!part) continue;
        const partType =
          typeof part['type'] === 'string' ? (part['type'] as string) : 'output_text';
        if ((partType === 'output_text' || partType === 'text') && typeof part['text'] === 'string')
          content += part['text'];
      }
      if (!asArray(item['content']) && typeof item['content'] === 'string')
        content += item['content'];
    }
  }
  const incomplete = asRecord(body['incomplete_details']);
  const status = typeof body['status'] === 'string' ? (body['status'] as string) : '';
  const rawFinish =
    (typeof incomplete?.['reason'] === 'string' && (incomplete['reason'] as string)) || status;
  const usage = usageFromUnknown(body['usage'], 'openai');
  const finishReason = classifyFinishReason(rawFinish, toolCalls.length > 0);
  if (
    (status === 'incomplete' && finishReason !== 'length' && finishReason !== 'refused') ||
    status === 'failed'
  )
    throw providerError(
      'provider_stream_interrupted',
      200,
      'model provider did not complete the response',
      usage
    );
  return {
    content: content || null,
    ...(reasoningSummary ? { reasoningSummary } : {}),
    ...(parts.some((part) => part.type !== 'text') ? { contentParts: parts } : {}),
    ...(reasoningSummary ? { reasoningSummary } : {}),
    toolCalls,
    finishReason,
    ...(usage ? { usage } : {})
  };
}

function parseResponsesBody(
  body: Record<string, unknown>,
  callId: (wireId: unknown) => string,
  restoreName: (name: string) => string
): ProviderTurn {
  return settleTurn(extractResponsesBody(body, callId, restoreName));
}

async function consumeResponsesSse(
  frames: AsyncIterable<JsonSseFrame>,
  onDelta: AdapterGenerateRequest['onDelta'],
  callId: (wireId: unknown) => string,
  restoreName: (name: string) => string
): Promise<ProviderTurn> {
  let content = '';
  let reasoningSummary = '';
  let discardStreamedText = false;
  const calls = new Map<number, { wire: string; id: string; name: string; arguments: string }>();
  const itemIds = new Map<number, string>();
  let nextIndex = 0;
  let ordered = true;
  let canUseStreamedText = true;
  const streamedCallIds = new Set<string>();
  let finishRaw: string | undefined;
  let usage = usageFromUnknown(undefined, 'openai');
  const settledStreamedCalls = () =>
    [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, call]) => call.name)
      .map(([, call]) => ({
        id: call.id || callId(''),
        name: restoreName(call.name),
        arguments: call.arguments || '{}'
      }));
  for await (const frame of frames) {
    const { payload } = frame;
    if (!payload) {
      // A dropped frame may contain arguments or an earlier tool item.
      ordered = false;
      continue;
    }
    const type = frame.event && frame.event !== 'message' ? frame.event : payload['type'];
    if (
      type === 'response.reasoning_summary_text.delta' &&
      typeof payload['delta'] === 'string' &&
      payload['delta']
    ) {
      reasoningSummary += payload['delta'];
      onDelta?.({ reasoningSummary: payload['delta'] });
      continue;
    }
    if (type === 'response.refusal.delta') {
      discardStreamedText = true;
      continue;
    }
    if (type === 'response.reasoning_text.delta') continue;
    if (type === 'response.output_text.delta' && typeof payload['delta'] === 'string') {
      content += payload['delta'];
      onDelta?.({ text: payload['delta'] as string });
      continue;
    }
    if (type === 'response.output_item.added') {
      const item = asRecord(payload['item']);
      const index =
        typeof payload['output_index'] === 'number'
          ? (payload['output_index'] as number)
          : calls.size;
      // Missing items leave the position of potential tool barriers unknown.
      ordered &&= payload.output_index === nextIndex && typeof item?.type === 'string';
      nextIndex++;
      if (item && item['type'] === 'function_call') {
        const wire = wireCallId(item);
        const call = {
          wire,
          id: wire ? callId(wire) : '',
          name: typeof item['name'] === 'string' ? (item['name'] as string) : '',
          arguments: typeof item['arguments'] === 'string' ? (item['arguments'] as string) : ''
        };
        if (!call.id || streamedCallIds.has(call.id)) ordered = false;
        if (call.id) streamedCallIds.add(call.id);
        calls.set(index, call);
        if (typeof item.id === 'string' && item.id && item.call_id === wire)
          itemIds.set(index, item.id);
        if (call.id && call.name)
          onDelta?.({
            toolCall: {
              index,
              id: call.id,
              name: restoreName(call.name),
              arguments: call.arguments
            }
          });
        else ordered = false;
      }
      continue;
    }
    if (type === 'response.output_item.done') {
      const index = payload.output_index;
      const item = asRecord(payload.item);
      if (item?.type === 'reasoning') {
        const summary = (asArray(item.summary) ?? [])
          .map(asRecord)
          .filter(
            (part): part is Record<string, unknown> =>
              !!part &&
              (part.type === undefined || part.type === 'summary_text' || part.type === 'text') &&
              typeof part.text === 'string'
          )
          .map((part) => part.text as string)
          .join('\n\n');
        if (summary.startsWith(reasoningSummary)) {
          const delta = summary.slice(reasoningSummary.length);
          if (delta) onDelta?.({ reasoningSummary: delta });
          reasoningSummary = summary;
        }
        continue;
      }
      if (item?.type === 'function_call' && (typeof index !== 'number' || !calls.has(index)))
        discardStreamedText = true;
      if (typeof index !== 'number' || item?.type !== 'function_call') continue;
      const call = calls.get(index);
      if (
        ordered &&
        call &&
        call.id &&
        call.name &&
        item.status === 'completed' &&
        itemIds.has(index) &&
        item.id === itemIds.get(index) &&
        item.call_id === call.wire &&
        item.name === call.name &&
        typeof item.arguments === 'string' &&
        (!call.arguments || call.arguments === item.arguments) &&
        hasObjectArguments(item.arguments)
      ) {
        call.arguments = item.arguments;
        onDelta?.({
          toolCallComplete: {
            index,
            id: call.id,
            name: restoreName(call.name),
            arguments: call.arguments
          }
        });
      }
      itemIds.delete(index);
      continue;
    }
    if (type === 'response.function_call_arguments.delta' && typeof payload['delta'] === 'string') {
      const index =
        typeof payload['output_index'] === 'number' ? (payload['output_index'] as number) : 0;
      const current = calls.get(index) ?? { wire: '', id: '', name: '', arguments: '' };
      if (payload.output_index !== index || payload.item_id !== itemIds.get(index))
        itemIds.delete(index);
      current.arguments += payload['delta'] as string;
      calls.set(index, current);
      onDelta?.({ toolCall: { index, arguments: payload['delta'] as string } });
      continue;
    }
    const response = asRecord(payload['response']) ?? payload;
    usage = usageFromUnknown(response['usage'], 'openai') ?? usage;
    const incomplete = asRecord(response['incomplete_details']);
    if (typeof incomplete?.['reason'] === 'string') finishRaw = incomplete['reason'] as string;
    else if (typeof response['status'] === 'string') finishRaw = response['status'] as string;
    if (type === 'error' || type === 'response.failed')
      throw providerError(
        'provider_stream_interrupted',
        200,
        'model provider did not complete the response',
        usage
      );
    if (type === 'response.completed' || type === 'response.incomplete') {
      const nested = extractResponsesBody(
        type === 'response.incomplete' ? { ...response, status: 'incomplete' } : response,
        callId,
        restoreName
      );
      const settledUsage = nested.usage ?? usage;
      const settledReasoningSummary = nested.reasoningSummary || reasoningSummary || undefined;
      const toolCalls = nested.toolCalls.length ? nested.toolCalls : settledStreamedCalls();
      const finishReason =
        nested.finishReason === 'stop' && toolCalls.length > 0 ? 'tool_calls' : nested.finishReason;
      return settleTurn({
        content: nested.content || (discardStreamedText ? null : content) || null,
        ...(nested.contentParts ? { contentParts: nested.contentParts } : {}),
        ...(settledReasoningSummary ? { reasoningSummary: settledReasoningSummary } : {}),
        toolCalls,
        finishReason,
        ...(settledUsage ? { usage: settledUsage } : {})
      });
    }
  }
  const toolCalls = settledStreamedCalls();
  return settleTurn(
    {
      content: content || null,
      ...(reasoningSummary ? { reasoningSummary } : {}),
      toolCalls,
      finishReason: classifyFinishReason(finishRaw, toolCalls.length > 0),
      ...(usage ? { usage } : {})
    },
    undefined,
    false
  );
}

/** OpenAI Responses adapter: Bearer auth, {base}/v1/responses. */
export class OpenAIResponsesModelAdapter implements ModelClient {
  readonly id: string;
  private readonly options: ResolvedProviderOptions;

  constructor(options: ProviderModelOptions) {
    this.id = options.id ?? `openai-responses:${options.model}`;
    this.options = resolveProviderOptions(options);
  }

  async generate(request: AdapterGenerateRequest): Promise<ProviderTurn> {
    const rendered = await materializeModelInput(request);
    const restoreName = openAiToolNameRestorer(rendered.tools, rendered.transcript);
    const callId = toolCallIds(rendered.transcript, newCallId);
    const body: Record<string, unknown> = {
      ...responsesInput(rendered, this.options.model),
      stream: request.stream === true
    };
    return completeProviderTurn({
      protocol: 'openai.responses',
      url: `${versionedBase(this.options.baseUrl)}/responses`,
      headers: { authorization: `Bearer ${this.options.apiKey}` },
      body,
      options: this.options,
      request,
      parseJson: (response) => parseResponsesBody(response, callId, restoreName),
      consumeSse: (frames, onDelta) => consumeResponsesSse(frames, onDelta, callId, restoreName)
    });
  }
}
