import { materializeModelInput } from './content.js';
import { outputContent } from './output-content.js';
import type { ModelClient, ModelContentPart } from '@keeco/agent-protocol';
import { decodeBase64Text, encodeBase64Text } from '@keeco/contracts/base64';
import { newEntityId } from '@keeco/ids';
import { completeProviderTurn } from './complete.js';
import { ProviderHttpError } from './errors.js';
import { versionedBase } from './http.js';
import {
  asArray,
  asRecord,
  classifyFinishReason,
  damagedFrame,
  settleTurn,
  streamErrorReported,
  toolCallIds,
  usageFromUnknown
} from './parse.js';
import type { JsonSseFrame } from './sse.js';
import {
  joinedInstructions,
  openAiToolNameRestorer,
  openAiTools,
  toOpenAiMessages
} from './transcript.js';
import type {
  AdapterGenerateRequest,
  ProviderModelOptions,
  ProviderTurn,
  ResolvedProviderOptions
} from './types.js';
import { resolveProviderOptions } from './types.js';

// OpenAI-compatible servers may send no call id, or the same one on every
// response: the run ledger keys a tool dispatch by it for the whole run, and the
// next request replays it.
const newCallId = () => `call_${newEntityId()}`;

/** OpenAI-compatible providers emit reasoning under `reasoning_content` or `reasoning`. */
function reasoningField(record: Record<string, unknown>): string | undefined {
  if (typeof record['reasoning_content'] === 'string' && record['reasoning_content'])
    return record['reasoning_content'];
  if (typeof record['reasoning'] === 'string' && record['reasoning']) return record['reasoning'];
  return undefined;
}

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

function parseOpenAiResponse(
  body: Record<string, unknown>,
  callId: (wireId: unknown) => string,
  restoreToolName: (wireName: string) => string = (name) => name,
  wireBody?: Record<string, unknown>
): ProviderTurn {
  const choices = asArray(body['choices']);
  const choice = asRecord(choices?.[0]);
  const message = asRecord(choice?.['message']);
  if (!message)
    throw new ProviderHttpError(
      'provider_invalid_response',
      200,
      'model provider response carried no message'
    );
  const content = message['content'];
  const reasoning = reasoningField(message);
  const parts = Array.isArray(content) ? outputContent(content, 'openai.chat') : [];
  const audio = asRecord(message['audio']);
  if (typeof audio?.data === 'string')
    parts.push({
      type: 'audio',
      source: { kind: 'inline', data: audio.data, mediaType: audioMediaType(audio, wireBody) }
    });
  const rawCalls = asArray(message['tool_calls']) ?? [];
  const toolCalls = rawCalls.map((raw) => {
    const call = asRecord(raw);
    const fn = asRecord(call?.['function']);
    return {
      id: callId(call?.id),
      name: typeof fn?.name === 'string' ? restoreToolName(fn.name) : '',
      arguments: typeof fn?.arguments === 'string' ? fn.arguments : '{}'
    };
  });
  const finishRaw =
    typeof choice?.['finish_reason'] === 'string' ? choice['finish_reason'] : undefined;
  const usage = usageFromUnknown(body['usage'], 'openai');
  return settleTurn(
    {
      content:
        typeof content === 'string'
          ? content
          : parts
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('') || null,
      ...(parts.length
        ? {
            contentParts: [
              ...(typeof content === 'string' && content
                ? [{ type: 'text' as const, text: content }]
                : []),
              ...parts
            ]
          }
        : {}),
      ...(reasoning ? { reasoning } : {}),
      toolCalls,
      finishReason: classifyFinishReason(finishRaw, toolCalls.length > 0),
      ...(usage ? { usage } : {})
    },
    undefined,
    true,
    finishRaw
  );
}

async function consumeOpenAiSse(
  frames: AsyncIterable<JsonSseFrame>,
  onDelta: AdapterGenerateRequest['onDelta'],
  callId: (wireId: unknown) => string,
  restoreToolName: (wireName: string) => string = (name) => name,
  wireBody?: Record<string, unknown>,
  onMediaProgress?: () => void
): Promise<ProviderTurn> {
  let content = '';
  let reasoning = '';
  const parts: ModelContentPart[] = [];
  const audioChunks: Uint8Array[] = [];
  let audioPart:
    Extract<ModelContentPart, { type: 'image' | 'audio' | 'video' | 'file' }> | undefined;
  const calls = new Map<number, { id: string; name: string; arguments: string }>();
  let finishRaw: string | undefined;
  let damaged = false;
  let done = false;
  let usage = usageFromUnknown(undefined, 'openai');
  for await (const frame of frames) {
    if (frame.event === 'error')
      throw new ProviderHttpError(
        'provider_stream_interrupted',
        200,
        'model provider did not complete the stream',
        usage
      );
    if (frame.data === '[DONE]') {
      done = true;
      break;
    }
    const { payload } = frame;
    if (!payload) {
      damaged ||= damagedFrame(frame.data);
      continue;
    }
    if (streamErrorReported(payload))
      throw new ProviderHttpError(
        'provider_stream_interrupted',
        200,
        'model provider did not complete the message',
        usage
      );
    usage = usageFromUnknown(payload['usage'], 'openai') ?? usage;
    if (payload['error'])
      throw new ProviderHttpError(
        'provider_stream_interrupted',
        200,
        'model provider did not complete the stream',
        usage
      );
    const choices = asArray(payload['choices']) ?? [];
    for (const rawChoice of choices) {
      const choice = asRecord(rawChoice);
      if (!choice) continue;
      if (typeof choice['finish_reason'] === 'string' && choice['finish_reason'])
        finishRaw = choice['finish_reason'] as string;
      const delta = asRecord(choice['delta']);
      if (!delta) continue;
      const reasoningChunk = reasoningField(delta);
      if (reasoningChunk) {
        reasoning += reasoningChunk;
        onDelta?.({ reasoning: reasoningChunk });
      }
      if (typeof delta['content'] === 'string' && delta['content']) {
        content += delta['content'];
        parts.push({ type: 'text', text: delta['content'] });
        onDelta?.({ text: delta['content'] });
      }
      if (Array.isArray(delta['content'])) {
        const emitted = outputContent(delta['content'], 'openai.chat');
        parts.push(...emitted);
        if (emitted.some((part) => part.type !== 'text')) onMediaProgress?.();
        for (const part of emitted)
          if (part.type === 'text') {
            content += part.text;
            onDelta?.({ text: part.text });
          }
      }
      const audio = asRecord(delta['audio']);
      if (typeof audio?.data === 'string' && audio.data.length > 0) {
        if (!audioPart) {
          audioPart = {
            type: 'audio',
            source: {
              kind: 'inline',
              data: '',
              mediaType: audioMediaType(audio, wireBody)
            }
          };
          parts.push(audioPart);
        }
        const bytes = decodeBase64Text(audio.data);
        audioChunks.push(bytes);
        if (bytes.length) onMediaProgress?.();
      }
      for (const rawCall of asArray(delta['tool_calls']) ?? []) {
        const call = asRecord(rawCall);
        const fn = asRecord(call?.['function']);
        const index = typeof call?.['index'] === 'number' ? (call['index'] as number) : 0;
        const current = calls.get(index) ?? { id: '', name: '', arguments: '' };
        // Some compatible providers send empty identity fields on argument-only
        // continuation chunks. They do not revoke the identity from the first
        // chunk: clearing it here silently discards a complete tool call below.
        if (typeof call?.['id'] === 'string' && call['id'].trim()) current.id = call['id'];
        if (typeof fn?.['name'] === 'string' && fn['name'])
          current.name = restoreToolName(fn['name']);
        if (typeof fn?.['arguments'] === 'string') current.arguments += fn['arguments'];
        calls.set(index, current);
        onDelta?.({
          toolCall: {
            index,
            ...(current.id ? { id: callId(current.id) } : {}),
            ...(current.name ? { name: current.name } : {}),
            ...(fn && typeof fn['arguments'] === 'string' ? { arguments: fn['arguments'] } : {})
          }
        });
      }
    }
  }
  const toolCalls = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, call]) => ({
      ...call,
      id: callId(call.id),
      arguments: call.arguments || '{}'
    }));
  if (audioPart?.source.kind === 'inline')
    audioPart.source.data = encodeBase64Text(concatBytes(audioChunks));
  return settleTurn(
    {
      content: content || null,
      ...(parts.some((part) => part.type !== 'text') ? { contentParts: parts } : {}),
      ...(reasoning ? { reasoning } : {}),
      toolCalls,
      finishReason: classifyFinishReason(finishRaw, toolCalls.length > 0),
      ...(usage ? { usage } : {})
    },
    undefined,
    !damaged && (done || finishRaw !== undefined),
    finishRaw
  );
}

function audioMediaType(
  audio: Record<string, unknown>,
  wireBody?: Record<string, unknown>
): string {
  const format = audio.format ?? asRecord(wireBody?.audio)?.format;
  const mediaType =
    typeof format === 'string'
      ? (
          {
            wav: 'audio/wav',
            mp3: 'audio/mpeg',
            flac: 'audio/flac',
            opus: 'audio/ogg;codecs=opus',
            pcm16: 'audio/pcm;rate=24000',
            aac: 'audio/aac'
          } as Record<string, string>
        )[format]
      : undefined;
  if (!mediaType)
    throw new ProviderHttpError(
      'provider_invalid_response',
      200,
      'Audio output requires its provider format'
    );
  return mediaType;
}

/** OpenAI Chat Completions adapter: Bearer auth, {base}/v1/chat/completions. */
export class OpenAIChatModelAdapter implements ModelClient {
  readonly id: string;
  private readonly options: ResolvedProviderOptions;

  constructor(options: ProviderModelOptions) {
    this.id = options.id ?? `openai-chat:${options.model}`;
    this.options = resolveProviderOptions(options);
  }

  async generate(request: AdapterGenerateRequest): Promise<ProviderTurn> {
    const rendered = await materializeModelInput(request);
    const system = joinedInstructions(request.instructions);
    const messages = toOpenAiMessages(
      rendered.transcript,
      this.options.parameters?.profile.assistantReasoning
    );
    if (system) messages.unshift({ role: 'system', content: system });
    // Slice G: strict OpenAI-compatible vendors (deepseek direct, live-probed)
    // enforce ^[a-zA-Z0-9_-]+$ on function names; capability ids are dotted.
    // Serializers sanitize on the way out; this map restores the original ids
    // in the vendor's tool_calls so dispatch routes them correctly.
    const restoreToolName = openAiToolNameRestorer(request.tools, request.transcript);
    const callId = toolCallIds(rendered.transcript, newCallId);
    const body: Record<string, unknown> = {
      model: this.options.model,
      messages,
      stream: request.stream === true
    };
    if (request.stream === true) body['stream_options'] = { include_usage: true };
    if (request.tools.length) body['tools'] = openAiTools(request.tools);
    return completeProviderTurn({
      protocol: 'openai.chat',
      url: `${versionedBase(this.options.baseUrl)}/chat/completions`,
      headers: { authorization: `Bearer ${this.options.apiKey}` },
      body,
      options: this.options,
      request,
      parseJson: (response, wireBody) =>
        parseOpenAiResponse(response, callId, restoreToolName, wireBody),
      consumeSse: (frames, onDelta, wireBody, onMediaProgress) =>
        consumeOpenAiSse(frames, onDelta, callId, restoreToolName, wireBody, onMediaProgress)
    });
  }
}
