import { geminiBase } from './endpoint-base.js';
export { geminiBase } from './endpoint-base.js';
import { materializeModelInput } from './content.js';
import { outputContent } from './output-content.js';
import type { ModelClient, ModelContentPart } from '@keeco/agent-protocol';
import { newEntityId } from '@keeco/ids';
import { completeProviderTurn } from './complete.js';
import { ProviderHttpError } from './errors.js';
import {
  asArray,
  asRecord,
  classifyGeminiFinish,
  damagedFrame,
  mergeUsage,
  settleTurn,
  streamErrorReported,
  toolCallIds,
  usageFromUnknown
} from './parse.js';
import type { JsonSseFrame } from './sse.js';
import { geminiTools, joinedInstructions, toGeminiContents } from './transcript.js';
import type {
  AdapterGenerateRequest,
  ProviderModelOptions,
  ProviderTurn,
  ProviderUsage,
  ResolvedProviderOptions
} from './types.js';
import { resolveProviderOptions } from './types.js';

interface ParsedGeminiPayload {
  readonly content: string | null;
  readonly reasoning: string | undefined;
  readonly contentParts: ModelContentPart[];
  readonly toolCalls: ProviderTurn['toolCalls'];
  readonly finishRaw: string | undefined;
  readonly usage: ProviderUsage | undefined;
}

function parseGeminiPayload(
  body: Record<string, unknown>,
  callId: (wireId: unknown) => string
): ParsedGeminiPayload {
  const candidate = asRecord(asArray(body['candidates'])?.[0]);
  const content = asRecord(candidate?.['content']);
  const parts = asArray(content?.['parts']) ?? [];
  const usage = usageFromUnknown(body['usageMetadata'], 'gemini');
  let text = '';
  let reasoning = '';
  const visible: Record<string, unknown>[] = [];
  const toolCalls: { id: string; name: string; arguments: string }[] = [];

  for (const raw of parts) {
    const part = asRecord(raw);
    if (!part) continue;
    if (part.thought) {
      if (typeof part.text === 'string') reasoning += part.text;
      continue;
    }
    visible.push(part);
    if (typeof part.text === 'string') text += part.text;
    const fn = asRecord(part['functionCall']);
    if (fn) {
      if (
        fn.willContinue ||
        fn.partialArgs !== undefined ||
        (fn.args !== undefined && !asRecord(fn.args))
      )
        throw new ProviderHttpError(
          'provider_invalid_response',
          200,
          'model provider returned incomplete tool arguments',
          usage
        );
      toolCalls.push({
        id: callId(fn.id),
        name: typeof fn.name === 'string' ? fn.name : '',
        arguments: JSON.stringify(fn['args'] ?? {})
      });
    }
  }
  if (!candidate)
    throw new ProviderHttpError(
      'provider_invalid_response',
      200,
      'model provider response carried no message'
    );
  const finishRaw =
    typeof candidate['finishReason'] === 'string'
      ? (candidate['finishReason'] as string)
      : undefined;
  return {
    content: text || null,
    reasoning: reasoning || undefined,
    contentParts: outputContent(visible, 'gemini.generate_content'),
    toolCalls,
    finishRaw,
    usage
  };
}

function parseGeminiBody(
  body: Record<string, unknown>,
  callId: (wireId: unknown) => string
): ProviderTurn {
  const parsed = parseGeminiPayload(body, callId);
  const finishReason = classifyGeminiFinish(parsed.finishRaw, parsed.toolCalls.length > 0);
  return settleTurn(
    {
      content: parsed.content,
      ...(parsed.reasoning ? { reasoning: parsed.reasoning } : {}),
      contentParts: parsed.contentParts,
      toolCalls: finishReason === 'tool_calls' ? parsed.toolCalls : [],
      finishReason,
      ...(parsed.usage ? { usage: parsed.usage } : {})
    },
    undefined,
    !parsed.toolCalls.length || !!parsed.finishRaw?.trim(),
    parsed.finishRaw
  );
}

async function consumeGeminiSse(
  frames: AsyncIterable<JsonSseFrame>,
  onDelta: AdapterGenerateRequest['onDelta'],
  callId: (wireId: unknown) => string,
  _wireBody?: Record<string, unknown>,
  onMediaProgress?: () => void
): Promise<ProviderTurn> {
  let text = '';
  let reasoning = '';
  const media: ModelContentPart[] = [];
  const callsById = new Map<string, ProviderTurn['toolCalls'][number]>();
  let finishRaw: string | undefined;
  let damaged = false;
  let usage = usageFromUnknown(undefined, 'gemini');
  for await (const frame of frames) {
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
    usage = mergeUsage(usage, usageFromUnknown(payload['usageMetadata'], 'gemini'));
    if (!asRecord(asArray(payload.candidates)?.[0])) continue;
    if (finishRaw !== undefined) damaged = true;
    const parsed = parseGeminiPayload(payload, callId);
    const emitted = parsed.contentParts.filter((part) => part.type !== 'text');
    media.push(...emitted);
    if (emitted.length) onMediaProgress?.();
    if (parsed.reasoning) {
      reasoning += parsed.reasoning;
      onDelta?.({ reasoning: parsed.reasoning });
    }
    if (parsed.content) {
      // Chunks are deltas. One may start with the text received so far when a
      // token repeats, so appending is the only reading that never drops text.
      text += parsed.content;
      onDelta?.({ text: parsed.content });
    }
    for (const call of parsed.toolCalls) {
      const previous = callsById.get(call.id);
      if (previous) {
        if (previous.name !== call.name || previous.arguments !== call.arguments)
          throw new ProviderHttpError(
            'provider_invalid_response',
            200,
            'model provider changed a tool call identity',
            usage
          );
        continue;
      }
      callsById.set(call.id, call);
      onDelta?.({
        toolCall: {
          index: callsById.size - 1,
          id: call.id,
          name: call.name,
          arguments: call.arguments
        }
      });
    }
    finishRaw = parsed.finishRaw ?? finishRaw;
  }
  const finishReason = classifyGeminiFinish(finishRaw, callsById.size > 0);
  return settleTurn(
    {
      content: text || null,
      ...(reasoning ? { reasoning } : {}),
      ...(media.length
        ? { contentParts: [...(text ? [{ type: 'text' as const, text }] : []), ...media] }
        : {}),
      toolCalls: finishReason === 'tool_calls' ? [...callsById.values()] : [],
      finishReason,
      ...(usage ? { usage } : {})
    },
    undefined,
    !damaged && !!finishRaw?.trim(),
    finishRaw
  );
}

/** Gemini generateContent adapter: x-goog-api-key, {base}/v1beta/models/{id}:generateContent. */
export class GeminiGenerateContentModelAdapter implements ModelClient {
  readonly id: string;
  private readonly options: ResolvedProviderOptions;

  constructor(options: ProviderModelOptions) {
    this.id = options.id ?? `gemini-generate-content:${options.model}`;
    this.options = resolveProviderOptions(options);
  }

  async generate(request: AdapterGenerateRequest): Promise<ProviderTurn> {
    const rendered = await materializeModelInput(request);
    const stream = request.stream === true;
    const operation = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
    const system = joinedInstructions(request.instructions);
    const callId = toolCallIds(rendered.transcript, newEntityId);
    const body: Record<string, unknown> = {
      contents: toGeminiContents(rendered.transcript)
    };
    // Skill instructions ride Gemini's systemInstruction channel.
    if (system) body['systemInstruction'] = { parts: [{ text: system }] };
    if (request.tools.length) body['tools'] = geminiTools(request.tools);
    return completeProviderTurn({
      protocol: 'gemini.generate_content',
      url: `${geminiBase(this.options.baseUrl)}/models/${encodeURIComponent(this.options.model)}:${operation}`,
      headers: { 'x-goog-api-key': this.options.apiKey },
      body,
      options: this.options,
      request,
      parseJson: (response) => parseGeminiBody(response, callId),
      consumeSse: (frames, onDelta, wireBody, onMediaProgress) =>
        consumeGeminiSse(frames, onDelta, callId, wireBody, onMediaProgress)
    });
  }
}
