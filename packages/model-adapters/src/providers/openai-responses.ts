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
import type { JsonSseFrame } from './sse.js';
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

/** Summary text can arrive again on part, item and response completion. Only the
 * dedicated summary fields are public, never reasoning.content or encrypted_content. */
class ResponseSummary {
  private readonly parts = new Map<string, string>();
  text = '';
  constructor(private readonly onDelta?: AdapterGenerateRequest['onDelta']) {}

  append(output: unknown, index: unknown, text: unknown, delta: boolean) {
    if (typeof text !== 'string' || !text) return;
    const key = `${typeof output === 'number' ? output : 0}:${typeof index === 'number' ? index : 0}`;
    const previous = this.parts.get(key) ?? '';
    if (!delta && !text.startsWith(previous)) return;
    const tail = delta ? text : text.slice(previous.length);
    if (!tail) return;
    const addition = !previous && this.parts.size ? '\n\n' + tail : tail;
    this.parts.set(key, previous + tail);
    this.text += addition;
    this.onDelta?.({ reasoningSummary: addition });
  }

  part(output: unknown, index: unknown, raw: unknown) {
    const part = asRecord(raw);
    if (part?.type === 'summary_text') this.append(output, index, part.text, false);
  }

  item(output: unknown, item: Record<string, unknown>) {
    asArray(item.summary)?.forEach((part, index) => this.part(output, index, part));
  }
}

function parseResponsesBody(
  body: Record<string, unknown>,
  callId: (wireId: unknown) => string,
  restoreName: (wireName: string) => string,
  summary = new ResponseSummary(),
  streamedText = ''
): ProviderTurn {
  const output = asArray(body['output']) ?? [];
  const sparse = body.output === undefined || (Array.isArray(body.output) && !body.output.length);
  let content = body.status === 'completed' && sparse ? streamedText : '';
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
  const reasoningSummary = summary.text;
  return settleTurn({
    content: content || null,
    ...(reasoningSummary ? { reasoningSummary } : {}),
    ...(parts.some((part) => part.type !== 'text') ? { contentParts: parts } : {}),
    toolCalls,
    finishReason,
    ...(usage ? { usage } : {})
  });
}

async function consumeResponsesSse(
  frames: AsyncIterable<JsonSseFrame>,
  onDelta: AdapterGenerateRequest['onDelta'],
  callId: (wireId: unknown) => string,
  restoreName: (wireName: string) => string
): Promise<ProviderTurn> {
  let content = '';
  const summary = new ResponseSummary(onDelta);
  const calls = new Map<number, { wire: string; id: string; name: string; arguments: string }>();
  const itemIds = new Map<number, string>();
  let nextIndex = 0;
  let ordered = true;
  let canUseStreamedText = true;
  const streamedCallIds = new Set<string>();
  let finishRaw: string | undefined;
  let usage = usageFromUnknown(undefined, 'openai');
  for await (const frame of frames) {
    const { payload } = frame;
    if (!payload) {
      // A dropped frame may contain arguments or an earlier tool item.
      ordered = false;
      continue;
    }
    const type = frame.event && frame.event !== 'message' ? frame.event : payload['type'];
    if (type === 'response.refusal.delta' || type === 'response.refusal.done')
      canUseStreamedText = false;
    if (type === 'response.reasoning_summary_text.delta') {
      summary.append(payload.output_index, payload.summary_index, payload.delta, true);
      continue;
    }
    if (type === 'response.reasoning_summary_text.done') {
      summary.append(payload.output_index, payload.summary_index, payload.text, false);
      continue;
    }
    if (type === 'response.reasoning_summary_part.done') {
      summary.part(payload.output_index, payload.summary_index, payload.part);
      continue;
    }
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
      if (item?.type === 'reasoning') summary.item(index, item);
      if (
        item?.type === 'function_call' ||
        (item?.type === 'message' &&
          asArray(item.content)?.some((part) => asRecord(part)?.type === 'refusal'))
      )
        canUseStreamedText = false;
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
      const nested = parseResponsesBody(
        type === 'response.incomplete' ? { ...response, status: 'incomplete' } : response,
        callId,
        restoreName,
        summary,
        canUseStreamedText && ordered && !calls.size ? content : ''
      );
      const settledUsage = nested.usage ?? usage;
      return settleTurn({
        ...nested,
        content: nested.content || content || null,
        ...(settledUsage ? { usage: settledUsage } : {})
      });
    }
  }
  const toolCalls = [...calls.values()]
    .filter((call) => call.id && call.name)
    .map(({ id, name, arguments: args }) => ({ id, name: restoreName(name), arguments: args }));
  return settleTurn(
    {
      content: content || null,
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
    const callId = toolCallIds(rendered.transcript, newCallId, request.reservedToolCallIds);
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
