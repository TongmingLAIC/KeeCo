import { supportsVideoTranslation } from './catalog.js';
import { validateVideoInput, prepareVideoSubmit } from './video.js';
import type { NativeModelRequest, NativeModelResult } from '@keeco/agent-protocol';
import { newEntityId } from '@keeco/ids';
import { claudeToOpenAIRequest } from '../omniroute/translator/request/claude-to-openai.js';
import { geminiToOpenAIRequest } from '../omniroute/translator/request/gemini-to-openai.js';
import { asRecord, callIdFrom } from './parse.js';
import { ProviderHttpError } from './errors.js';
import { iterateSse } from './sse.js';
import {
  supportsEmbeddingTranslation,
  prepareMultimodalEmbeddingRequest,
  normalizeMultimodalEmbeddingResponse
} from './multimodal-embeddings.js';

type Json = Record<string, unknown>;
const record = (value: unknown): Json => asRecord(value) ?? {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const chat = (protocol: string) => protocol === 'openai.chat' || protocol === 'ark.chat';
const supported = [
  'openai.chat',
  'ark.chat',
  'anthropic.messages',
  'gemini.generate_content',
  'openai.responses'
];
let encoder: TextEncoder | undefined;
function encodeEvent(text: string): Uint8Array {
  // The mobile trusted realm installs its UTF-8 facilities during initialization.
  return (encoder ??= new TextEncoder()).encode(text);
}

// The canonical (OpenAI chat) tool message has no error field, so a failed
// receipt is carried as this leading marker (see providers/transcript.ts and
// the claude→openai converter). When translating to a protocol that *does*
// have a native failure field, peel the marker off and set that field instead,
// so the model sees one structured failure rather than a duplicated marker.
const toolErrorMarker = '[tool_error: true]';

function splitToolError(content: unknown): { content: unknown; isError: boolean } {
  if (typeof content === 'string' && content.startsWith(toolErrorMarker))
    return { content: content.slice(toolErrorMarker.length).replace(/^\n/, ''), isError: true };
  return { content, isError: false };
}
const MAX_BYTES = 16 * 1024 * 1024;
// A call id minted here is replayed to the upstream provider, so it takes that
// protocol's shape.
const callIdMinter = (upstream: string) => {
  const prefix = upstream === 'anthropic.messages' ? 'toolu_' : 'call_';
  return () => `${prefix}${newEntityId()}`;
};
function requireNative(): never {
  throw new ProviderHttpError(
    'provider_native_required',
    400,
    'This request needs a native protocol route'
  );
}
function invalid(): never {
  throw new ProviderHttpError(
    'provider_invalid_response',
    502,
    'Invalid translated model response'
  );
}

/** A capability claim, not permission to send. The gateway owns route authorization. */
export function supportsProtocolTranslation(ingress: string, upstream: string): boolean {
  return (
    supportsEmbeddingTranslation(ingress, upstream) ||
    supportsVideoTranslation(ingress, upstream) ||
    (supported.includes(ingress) && supported.includes(upstream))
  );
}

function keys(value: Json, allowed: string): void {
  const names = new Set(allowed.split(' '));
  if (Object.keys(value).some((name) => !names.has(name))) requireNative();
}

function validateParts(value: unknown, protocol: string): void {
  for (const raw of list(value)) {
    const part = record(raw);
    if (protocol === 'gemini.generate_content') {
      keys(part, 'text inlineData fileData functionCall functionResponse');
      if (
        part['inlineData'] &&
        !String(record(part['inlineData'])['mimeType']).startsWith('image/')
      )
        requireNative();
      // Remote Gemini file handles are not portable URLs and must stay native.
      if (part['fileData']) requireNative();
    } else {
      const type = part['type'];
      const allowed =
        protocol === 'anthropic.messages'
          ? ['text', 'image', 'tool_use', 'tool_result']
          : ['text', 'image_url', 'input_text', 'output_text', 'input_image'];
      if (!allowed.includes(String(type)) || part['cache_control'] !== undefined) requireNative();
      if (type === 'tool_result') validateParts(part['content'], protocol);
      if (type === 'image' && !['base64', 'url'].includes(String(record(part['source'])['type'])))
        requireNative();
      if (type === 'input_image' && typeof part['image_url'] !== 'string') requireNative();
    }
  }
}

/** Reject features whose semantics cannot survive conversion; never silently drop them. */
function validateRequest(protocol: string, body: Json): void {
  if (chat(protocol)) {
    keys(
      body,
      'model messages stream stream_options temperature top_p max_tokens max_completion_tokens stop tools tool_choice parallel_tool_calls n'
    );
    if (body['n'] !== undefined && body['n'] !== 1) requireNative();
    for (const raw of list(body['messages'])) {
      const message = record(raw);
      keys(message, 'role content tool_calls tool_call_id name');
      if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(String(message['role'])))
        requireNative();
      validateParts(message['content'], protocol);
    }
    for (const tool of list(body['tools']))
      if (record(tool)['type'] !== 'function') requireNative();
  } else if (protocol === 'anthropic.messages') {
    keys(
      body,
      'model messages system max_tokens stream temperature top_p stop_sequences tools tool_choice'
    );
    validateParts(body['system'], protocol);
    const openCalls = new Set<string>();
    for (const raw of list(body['messages'])) {
      const message = record(raw);
      keys(message, 'role content');
      if (!['user', 'assistant'].includes(String(message['role']))) requireNative();
      validateParts(message['content'], protocol);
      for (const rawPart of list(message['content'])) {
        const part = record(rawPart);
        if (part['type'] === 'tool_use') openCalls.add(String(part['id']));
        if (part['type'] === 'tool_result' && !openCalls.delete(String(part['tool_use_id'])))
          requireNative();
      }
    }
    for (const raw of list(body['tools'])) {
      const tool = record(raw);
      keys(tool, 'name description input_schema strict');
    }
  } else if (protocol === 'gemini.generate_content') {
    keys(body, 'model contents systemInstruction generationConfig tools toolConfig');
    keys(record(body['generationConfig']), 'temperature topP maxOutputTokens');
    // The upstream converter does not map Gemini toolConfig. Keep such requests native.
    if (body['toolConfig']) requireNative();
    validateParts(record(body['systemInstruction'])['parts'], protocol);
    for (const raw of list(body['contents'])) validateParts(record(raw)['parts'], protocol);
    for (const raw of list(body['tools'])) keys(record(raw), 'functionDeclarations');
  } else {
    keys(
      body,
      'model input instructions max_output_tokens temperature top_p tools tool_choice stream parallel_tool_calls store'
    );
    // Stored Responses references are provider-owned; no synthetic cross-provider store.
    if (body['store'] === true) requireNative();
    for (const raw of list(body['input'])) {
      const item = record(raw);
      if (
        !['message', 'function_call', 'function_call_output', undefined].includes(
          item['type'] as string | undefined
        )
      )
        requireNative();
      if (!item['type'] || item['type'] === 'message') validateParts(item['content'], protocol);
    }
    for (const raw of list(body['tools'])) if (record(raw)['type'] !== 'function') requireNative();
  }
}

function chatParts(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((raw) => {
    const part = record(raw);
    if (part['type'] === 'input_text' || part['type'] === 'output_text')
      return { type: 'text', text: part['text'] };
    if (part['type'] === 'input_image')
      return {
        type: 'image_url',
        image_url: { url: part['image_url'], ...(part['detail'] ? { detail: part['detail'] } : {}) }
      };
    return part;
  });
}

function fromResponses(body: Json): Json {
  const messages: Json[] = [];
  if (body['instructions']) messages.push({ role: 'system', content: body['instructions'] });
  if (typeof body['input'] === 'string') messages.push({ role: 'user', content: body['input'] });
  else
    for (const raw of list(body['input'])) {
      const item = record(raw);
      if (item['type'] === 'function_call')
        messages.push({
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: item['call_id'],
              type: 'function',
              function: { name: item['name'], arguments: item['arguments'] }
            }
          ]
        });
      else if (item['type'] === 'function_call_output')
        messages.push({ role: 'tool', tool_call_id: item['call_id'], content: item['output'] });
      else messages.push({ role: item['role'], content: chatParts(item['content']) });
    }
  return {
    messages,
    max_tokens: body['max_output_tokens'],
    temperature: body['temperature'],
    top_p: body['top_p'],
    parallel_tool_calls: body['parallel_tool_calls'],
    tools: list(body['tools']).map((raw) => {
      const { type: _type, ...fn } = record(raw);
      return { type: 'function', function: fn };
    }),
    tool_choice:
      typeof body['tool_choice'] === 'object'
        ? { type: 'function', function: { name: record(body['tool_choice'])['name'] } }
        : body['tool_choice']
  };
}

function imageSource(url: unknown): Json {
  if (typeof url !== 'string') requireNative();
  const match = /^data:(image\/[-+.\w]+);base64,([a-zA-Z0-9+/=\s]+)$/.exec(url);
  return match ? { type: 'base64', media_type: match[1], data: match[2] } : { type: 'url', url };
}

function toClaude(body: Json): Json {
  const system: unknown[] = [];
  const messages: Json[] = [];
  for (const raw of list(body['messages'])) {
    const message = record(raw);
    const parts: unknown[] =
      typeof message['content'] === 'string'
        ? [{ type: 'text', text: message['content'] }]
        : list(message['content']).map((raw) => {
            const part = record(raw);
            return part['type'] === 'image_url'
              ? { type: 'image', source: imageSource(record(part['image_url'])['url']) }
              : part;
          });
    if (message['role'] === 'system' || message['role'] === 'developer') {
      system.push(...parts);
      continue;
    }
    if (message['role'] === 'tool') {
      const { content, isError } = splitToolError(message['content']);
      messages.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: message['tool_call_id'],
            ...(isError ? { is_error: true } : {}),
            content
          }
        ]
      });
    } else {
      for (const rawTool of list(message['tool_calls'])) {
        const tool = record(rawTool),
          fn = record(tool['function']);
        let input: unknown;
        try {
          input = JSON.parse(String(fn['arguments']));
        } catch {
          requireNative();
        }
        parts.push({ type: 'tool_use', id: tool['id'], name: fn['name'], input });
      }
      messages.push({ role: message['role'], content: parts });
    }
  }
  // The gateway applies omitted allowances after choosing the upstream.
  const max = body['max_completion_tokens'] ?? body['max_tokens'];
  if (max !== undefined && (typeof max !== 'number' || !Number.isSafeInteger(max) || max <= 0))
    requireNative();
  const choice = body['tool_choice'];
  return {
    messages,
    system,
    max_tokens: max,
    temperature: body['temperature'],
    top_p: body['top_p'],
    stop_sequences: typeof body['stop'] === 'string' ? [body['stop']] : body['stop'],
    tools: list(body['tools']).map((raw) => {
      const fn = record(record(raw)['function']);
      return {
        name: fn['name'],
        description: fn['description'],
        input_schema: fn['parameters'],
        ...(fn['strict'] === undefined ? {} : { strict: fn['strict'] })
      };
    }),
    ...(choice === undefined
      ? {}
      : {
          tool_choice:
            typeof choice === 'object'
              ? { type: 'tool', name: record(record(choice)['function'])['name'] }
              : { type: choice === 'required' ? 'any' : choice }
        })
  };
}

function toGemini(body: Json): Json {
  if (
    body['stop'] !== undefined ||
    body['tool_choice'] !== undefined ||
    body['parallel_tool_calls'] !== undefined
  )
    requireNative();
  const contents: Json[] = [],
    system: unknown[] = [];
  const calls = new Map<string, string>();
  for (const raw of list(body['messages'])) {
    const message = record(raw);
    const parts: unknown[] =
      typeof message['content'] === 'string'
        ? [{ text: message['content'] }]
        : list(message['content']).map((rawPart) => {
            const part = record(rawPart);
            if (part['type'] === 'text') return { text: part['text'] };
            const source = imageSource(record(part['image_url'])['url']);
            if (source['type'] !== 'base64') requireNative();
            return { inlineData: { mimeType: source['media_type'], data: source['data'] } };
          });
    if (['system', 'developer'].includes(String(message['role']))) {
      system.push(...parts);
      continue;
    }
    if (message['role'] === 'tool') {
      const name = calls.get(String(message['tool_call_id']));
      if (!name) requireNative();
      const { content, isError } = splitToolError(message['content']);
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name,
              // Gemini carries a failed function call under `response.error`,
              // a successful one under `response.result` (matches transcript.ts).
              response: isError ? { error: content } : { result: content }
            }
          }
        ]
      });
      continue;
    }
    for (const rawTool of list(message['tool_calls'])) {
      const tool = record(rawTool),
        fn = record(tool['function']);
      let args: unknown;
      try {
        args = JSON.parse(String(fn['arguments']));
      } catch {
        requireNative();
      }
      calls.set(String(tool['id']), String(fn['name']));
      parts.push({ functionCall: { name: fn['name'], args } });
    }
    contents.push({ role: message['role'] === 'assistant' ? 'model' : 'user', parts });
  }
  const declarations = list(body['tools']).map((raw) => {
    const fn = record(record(raw)['function']);
    if (fn['strict']) requireNative();
    return { name: fn['name'], description: fn['description'], parameters: fn['parameters'] };
  });
  return {
    contents,
    ...(system.length ? { systemInstruction: { parts: system } } : {}),
    generationConfig: {
      maxOutputTokens: body['max_completion_tokens'] ?? body['max_tokens'],
      temperature: body['temperature'],
      topP: body['top_p']
    },
    ...(declarations.length ? { tools: [{ functionDeclarations: declarations }] } : {})
  };
}

function toResponses(body: Json): Json {
  if (body['stop'] !== undefined) requireNative();
  const input: unknown[] = [];
  for (const raw of list(body['messages'])) {
    const message = record(raw);
    if (message['role'] === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: message['tool_call_id'],
        output: message['content']
      });
      continue;
    }
    if (message['content'])
      input.push({
        role: message['role'],
        content:
          typeof message['content'] === 'string'
            ? message['content']
            : list(message['content']).map((rawPart) => {
                const part = record(rawPart);
                return part['type'] === 'image_url'
                  ? { type: 'input_image', image_url: record(part['image_url'])['url'] }
                  : {
                      type: message['role'] === 'assistant' ? 'output_text' : 'input_text',
                      text: part['text']
                    };
              })
      });
    for (const rawTool of list(message['tool_calls'])) {
      const tool = record(rawTool),
        fn = record(tool['function']);
      input.push({
        type: 'function_call',
        call_id: tool['id'],
        name: fn['name'],
        arguments: fn['arguments']
      });
    }
  }
  const choice = body['tool_choice'];
  return {
    input,
    store: false,
    max_output_tokens: body['max_completion_tokens'] ?? body['max_tokens'],
    temperature: body['temperature'],
    top_p: body['top_p'],
    parallel_tool_calls: body['parallel_tool_calls'],
    tools: list(body['tools']).map((raw) => ({
      type: 'function',
      ...record(record(raw)['function'])
    })),
    ...(choice === undefined
      ? {}
      : {
          tool_choice:
            typeof choice === 'object'
              ? { type: 'function', name: record(record(choice)['function'])['name'] }
              : choice
        })
  };
}

/** @omniroute Pure upstream ingress converters; credentials/state/transport remain host-owned. */
export function translateProtocolRequest(
  request: NativeModelRequest,
  upstream: string,
  model: string
): NativeModelRequest {
  if (supportsVideoTranslation(request.protocol, upstream)) {
    if (request.body instanceof FormData) return requireNative();
    prepareVideoSubmit(upstream, model, validateVideoInput(request.body));
    return { ...request, protocol: upstream };
  }
  if (supportsEmbeddingTranslation(request.protocol, upstream))
    return prepareMultimodalEmbeddingRequest(request, upstream, model);
  if (request.protocol === upstream || (chat(request.protocol) && chat(upstream))) return request;
  if (
    !supportsProtocolTranslation(request.protocol, upstream) ||
    request.body instanceof FormData ||
    !['inference', 'stream'].includes(request.operation ?? 'inference')
  )
    requireNative();
  validateRequest(request.protocol, request.body);
  const stream = request.operation === 'stream' || request.body['stream'] === true;
  let canonical: Json;
  if (request.protocol === 'anthropic.messages')
    canonical = claudeToOpenAIRequest(model, structuredClone(request.body), stream);
  else if (request.protocol === 'gemini.generate_content')
    canonical = geminiToOpenAIRequest(model, structuredClone(request.body), stream);
  else if (request.protocol === 'openai.responses') canonical = fromResponses(request.body);
  else canonical = structuredClone(request.body);
  let body = chat(upstream)
    ? canonical
    : upstream === 'anthropic.messages'
      ? toClaude(canonical)
      : upstream === 'gemini.generate_content'
        ? toGemini(canonical)
        : toResponses(canonical);
  if (upstream !== 'gemini.generate_content')
    body = {
      ...body,
      model,
      stream,
      ...(chat(upstream) && stream ? { stream_options: { include_usage: true } } : {})
    };
  return {
    ...request,
    protocol: upstream,
    operation: upstream === 'gemini.generate_content' && stream ? 'stream' : 'inference',
    body,
    headers: {}
  };
}

interface Tool {
  id: string;
  name: string;
  arguments: string;
}
interface Completion {
  text: string;
  tools: Tool[];
  finish: string;
  usage?: Json;
}
function textParts(value: unknown): string {
  return list(value)
    .map((part) => String(record(part)['text'] ?? ''))
    .join('');
}
function openaiUsage(raw: Json, kind: 'anthropic' | 'gemini' | 'responses'): Json {
  const prompt =
    Number(raw[kind === 'gemini' ? 'promptTokenCount' : 'input_tokens'] ?? 0) +
    (kind === 'anthropic'
      ? Number(raw['cache_read_input_tokens'] ?? 0) +
        Number(raw['cache_creation_input_tokens'] ?? 0)
      : 0);
  const completion = Number(raw[kind === 'gemini' ? 'candidatesTokenCount' : 'output_tokens'] ?? 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion
  };
}
function mergeAnthropicUsage(base: Json, patch: Json): Json {
  const next: Json = { ...base };
  for (const key of [
    'input_tokens',
    'output_tokens',
    'cache_read_input_tokens',
    'cache_creation_input_tokens'
  ]) {
    const value = patch[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      const prior = next[key];
      next[key] =
        typeof prior === 'number' && Number.isFinite(prior) ? Math.max(prior, value) : value;
    }
  }
  return next;
}
function canonicalResponse(protocol: string, body: Json): Completion {
  const mint = callIdMinter(protocol);
  if (chat(protocol)) {
    const choice = record(list(body['choices'])[0]),
      message = record(choice['message']);
    if (message['refusal'])
      throw new ProviderHttpError('provider_refused', 502, 'Model provider refused the request');
    if (!choice['finish_reason']) invalid();
    if (!['stop', 'length', 'tool_calls'].includes(String(choice['finish_reason'])))
      throw new ProviderHttpError('provider_refused', 502, 'Model provider refused the request');
    if (
      message['audio'] ||
      message['reasoning_content'] ||
      list(message['content']).some((part) => record(part)['type'] !== 'text')
    )
      invalid();
    return {
      text:
        typeof message['content'] === 'string' ? message['content'] : textParts(message['content']),
      tools: list(message['tool_calls']).map((raw) => {
        const tool = record(raw),
          fn = record(tool['function']);
        return {
          id: callIdFrom(tool['id'], mint),
          name: String(fn['name']),
          arguments: String(fn['arguments'])
        };
      }),
      finish: String(choice['finish_reason']),
      ...(body['usage'] ? { usage: record(body['usage']) } : {})
    };
  }
  if (protocol === 'anthropic.messages') {
    if (!body['stop_reason']) invalid();
    if (body['stop_reason'] === 'refusal')
      throw new ProviderHttpError('provider_refused', 502, 'Model provider refused the request');
    if (
      list(body['content']).some(
        (part) => !['text', 'tool_use'].includes(String(record(part)['type']))
      )
    )
      invalid();
    const usage = record(body['usage']);
    return {
      text: textParts(body['content']),
      tools: list(body['content'])
        .filter((p) => record(p)['type'] === 'tool_use')
        .map((p) => {
          const t = record(p);
          return {
            id: callIdFrom(t['id'], mint),
            name: String(t['name']),
            arguments: JSON.stringify(t['input'] ?? {})
          };
        }),
      finish:
        body['stop_reason'] === 'tool_use'
          ? 'tool_calls'
          : body['stop_reason'] === 'max_tokens'
            ? 'length'
            : 'stop',
      ...(body['usage'] ? { usage: openaiUsage(usage, 'anthropic') } : {})
    };
  }
  if (protocol === 'gemini.generate_content') {
    const candidate = record(list(body['candidates'])[0]),
      parts = list(record(candidate['content'])['parts']),
      usage = record(body['usageMetadata']);
    if (!candidate['finishReason']) invalid();
    if (
      parts.some((part) => {
        const value = record(part);
        return (
          value['thought'] ||
          value['thoughtSignature'] ||
          (!('text' in value) && !('functionCall' in value))
        );
      })
    )
      invalid();
    if (!['STOP', 'MAX_TOKENS'].includes(String(candidate['finishReason'])))
      throw new ProviderHttpError('provider_refused', 502, 'Model provider refused the request');
    return {
      text: textParts(parts.filter((p) => !record(p)['thought'])),
      tools: parts
        .filter((p) => record(p)['functionCall'])
        .map((p) => {
          const fn = record(record(p)['functionCall']);
          return {
            id: newEntityId(),
            name: String(fn['name']),
            arguments: JSON.stringify(fn['args'] ?? {})
          };
        }),
      finish: candidate['finishReason'] === 'MAX_TOKENS' ? 'length' : 'stop',
      ...(body['usageMetadata']
        ? {
            usage: {
              prompt_tokens: usage['promptTokenCount'],
              completion_tokens: usage['candidatesTokenCount']
            }
          }
        : {})
    };
  }
  if (body['status'] !== 'completed')
    throw new ProviderHttpError(
      'provider_truncated',
      502,
      'Model provider response did not complete'
    );
  const output = list(body['output']),
    usage = record(body['usage']);
  if (output.some((part) => !['message', 'function_call'].includes(String(record(part)['type']))))
    invalid();
  return {
    text: output
      .filter((p) => record(p)['type'] === 'message')
      .map((p) => textParts(record(p)['content']))
      .join(''),
    tools: output
      .filter((p) => record(p)['type'] === 'function_call')
      .map((p) => {
        const t = record(p);
        return {
          id: callIdFrom(t['call_id'], mint),
          name: String(t['name']),
          arguments: String(t['arguments'])
        };
      }),
    finish: 'stop',
    ...(body['usage']
      ? {
          usage: { prompt_tokens: usage['input_tokens'], completion_tokens: usage['output_tokens'] }
        }
      : {})
  };
}

function outputResponse(protocol: string, completion: Completion, id: string, model: string): Json {
  const { text, tools, finish, usage } = completion;
  const prompt = usage?.['prompt_tokens'],
    output = usage?.['completion_tokens'];
  const stop = finish === 'length' ? 'max_tokens' : tools.length ? 'tool_use' : 'end_turn';
  if (chat(protocol))
    return {
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: text || null,
            ...(tools.length
              ? {
                  tool_calls: tools.map((tool) => ({
                    id: tool.id,
                    type: 'function',
                    function: { name: tool.name, arguments: tool.arguments }
                  }))
                }
              : {})
          },
          finish_reason: tools.length ? 'tool_calls' : finish
        }
      ],
      ...(usage ? { usage } : {})
    };
  if (protocol === 'anthropic.messages')
    return {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: [
        ...(text ? [{ type: 'text', text }] : []),
        ...tools.map((tool) => ({
          type: 'tool_use',
          id: tool.id,
          name: tool.name,
          input: JSON.parse(tool.arguments)
        }))
      ],
      stop_reason: stop,
      stop_sequence: null,
      ...(usage ? { usage: { input_tokens: prompt, output_tokens: output } } : {})
    };
  if (protocol === 'gemini.generate_content')
    return {
      responseId: id,
      modelVersion: model,
      candidates: [
        {
          index: 0,
          content: {
            role: 'model',
            parts: [
              ...(text ? [{ text }] : []),
              ...tools.map((tool) => ({
                functionCall: { name: tool.name, args: JSON.parse(tool.arguments) }
              }))
            ]
          },
          finishReason: finish === 'length' ? 'MAX_TOKENS' : 'STOP'
        }
      ],
      ...(usage
        ? {
            usageMetadata: {
              promptTokenCount: prompt,
              candidatesTokenCount: output,
              totalTokenCount: Number(prompt) + Number(output)
            }
          }
        : {})
    };
  return {
    id,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: finish === 'length' ? 'incomplete' : 'completed',
    model,
    output: [
      ...(text
        ? [
            {
              id: newEntityId(),
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text, annotations: [] }]
            }
          ]
        : []),
      ...tools.map((tool) => ({
        id: newEntityId(),
        type: 'function_call',
        call_id: tool.id,
        name: tool.name,
        arguments: tool.arguments,
        status: 'completed'
      }))
    ],
    ...(usage
      ? {
          usage: {
            input_tokens: prompt,
            output_tokens: output,
            total_tokens: Number(prompt) + Number(output)
          }
        }
      : {})
  };
}

function frame(value: Json, event?: string): Uint8Array {
  return encodeEvent(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(value)}\n\n`);
}

/** Stream conversion is implemented separately so JSON conversion never buffers an SSE stream. */
export async function translateProtocolResult(
  result: NativeModelResult,
  upstream: string,
  request: NativeModelRequest,
  model: string
): Promise<NativeModelResult> {
  if (request.protocol === upstream || (chat(request.protocol) && chat(upstream))) return result;
  if (result.headers['content-type']?.includes('text/event-stream'))
    return translateStream(result, upstream, request, model);
  const reader = result.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.length;
      if (total > MAX_BYTES)
        throw new ProviderHttpError(
          'provider_response_too_large',
          502,
          'Model response exceeded size limit'
        );
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const decoded: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const body =
      supportsEmbeddingTranslation(request.protocol, upstream) &&
      !(request.body instanceof FormData)
        ? normalizeMultimodalEmbeddingResponse(decoded, upstream, request.body, model)
        : outputResponse(
            request.protocol,
            canonicalResponse(upstream, record(decoded)),
            newEntityId(),
            model
          );
    return {
      ...result,
      headers: { ...result.headers, 'content-type': 'application/json' },
      body: new Response(JSON.stringify(body)).body!
    };
  } catch (error) {
    if (error instanceof ProviderHttpError) throw error;
    return invalid();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Defined below: a per-request stream state; no global signatures, tool IDs or caches.
function translateStream(
  result: NativeModelResult,
  upstream: string,
  request: NativeModelRequest,
  model: string
): NativeModelResult {
  const id = newEntityId();
  const iterator = translatedFrames(result, upstream, request, model, id);
  return {
    ...result,
    headers: { ...result.headers, 'content-type': 'text/event-stream' },
    body: new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await iterator.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch (error) {
          controller.error(
            error instanceof ProviderHttpError
              ? error
              : new ProviderHttpError('provider_invalid_response', 502, 'Invalid model stream')
          );
        }
      },
      async cancel() {
        await iterator.return(undefined);
      }
    })
  };
}

async function* translatedFrames(
  result: NativeModelResult,
  upstream: string,
  request: NativeModelRequest,
  model: string,
  id: string
): AsyncGenerator<Uint8Array> {
  const target = request.protocol;
  const mint = callIdMinter(upstream);
  const tools = new Map<number, Tool>();
  let text = '',
    finish = '',
    usage: Json | undefined,
    sequence = 0,
    started = false;
  const blocks = new Map<string, number>();
  const event = (type: string, body: Json) =>
    frame(
      { type, ...body, ...(target === 'openai.responses' ? { sequence_number: sequence++ } : {}) },
      type
    );
  for await (const body of canonicalFrames(result.body, upstream, request.signal)) {
    if (body['error']) invalid();
    if (body['usage']) usage = record(body['usage']);
    const choice = record(list(body['choices'])[0]),
      delta = record(choice['delta']);
    if (chat(target)) {
      if (choice['finish_reason']) finish = String(choice['finish_reason']);
      yield frame({
        ...body,
        id,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model
      });
      continue;
    }
    if (!started) {
      started = true;
      if (target === 'anthropic.messages')
        yield event('message_start', {
          message: {
            id,
            type: 'message',
            role: 'assistant',
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 }
          }
        });
      if (target === 'openai.responses')
        yield event('response.created', {
          response: { id, object: 'response', model, status: 'in_progress', output: [] }
        });
    }
    if (delta['refusal'])
      throw new ProviderHttpError('provider_refused', 502, 'Model provider refused the request');
    if (delta['reasoning_content'] || delta['audio']) requireNative();
    if (typeof delta['content'] === 'string' && delta['content']) {
      const fragment = delta['content'];
      text += fragment;
      if (!blocks.has('text')) {
        const index = blocks.size;
        blocks.set('text', index);
        if (target === 'anthropic.messages')
          yield event('content_block_start', { index, content_block: { type: 'text', text: '' } });
        if (target === 'openai.responses') {
          yield event('response.output_item.added', {
            output_index: index,
            item: {
              id: `${id}_message`,
              type: 'message',
              role: 'assistant',
              status: 'in_progress',
              content: []
            }
          });
          yield event('response.content_part.added', {
            item_id: `${id}_message`,
            output_index: index,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] }
          });
        }
      }
      if (target === 'anthropic.messages')
        yield event('content_block_delta', {
          index: blocks.get('text'),
          delta: { type: 'text_delta', text: fragment }
        });
      else if (target === 'gemini.generate_content')
        yield frame({
          responseId: id,
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: fragment }] } }]
        });
      else
        yield event('response.output_text.delta', {
          item_id: `${id}_message`,
          output_index: blocks.get('text'),
          content_index: 0,
          delta: fragment
        });
    }
    for (const raw of list(delta['tool_calls'])) {
      const call = record(raw),
        fn = record(call['function']),
        index = call['index'];
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index > 127)
        invalid();
      let tool = tools.get(index);
      if (!tool) {
        if (typeof fn['name'] !== 'string') invalid();
        tool = { id: callIdFrom(call['id'], mint), name: fn['name'], arguments: '' };
        tools.set(index, tool);
        const block = blocks.size;
        blocks.set(`tool:${index}`, block);
        if (target === 'anthropic.messages')
          yield event('content_block_start', {
            index: block,
            content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} }
          });
        if (target === 'openai.responses')
          yield event('response.output_item.added', {
            output_index: block,
            item: {
              id: tool.id,
              type: 'function_call',
              call_id: tool.id,
              name: tool.name,
              arguments: '',
              status: 'in_progress'
            }
          });
      }
      const fragment = typeof fn['arguments'] === 'string' ? fn['arguments'] : '';
      tool.arguments += fragment;
      if (target === 'anthropic.messages' && fragment)
        yield event('content_block_delta', {
          index: blocks.get(`tool:${index}`),
          delta: { type: 'input_json_delta', partial_json: fragment }
        });
      if (target === 'openai.responses' && fragment)
        yield event('response.function_call_arguments.delta', {
          item_id: tool.id,
          output_index: blocks.get(`tool:${index}`),
          delta: fragment
        });
    }
    if (choice['finish_reason']) finish = String(choice['finish_reason']);
  }
  if (!finish)
    throw new ProviderHttpError(
      'provider_stream_interrupted',
      502,
      'Model stream ended before completion'
    );
  const completed: Completion = {
    text,
    tools: [...tools.values()],
    finish,
    ...(usage ? { usage } : {})
  };
  // Validate tool JSON before emitting completion; partial arguments are never replaced with {}.
  for (const tool of tools.values()) {
    try {
      JSON.parse(tool.arguments);
    } catch {
      invalid();
    }
  }
  if (chat(target)) {
    yield encodeEvent('data: [DONE]\n\n');
  } else if (target === 'anthropic.messages') {
    for (const index of blocks.values()) yield event('content_block_stop', { index });
    yield event('message_delta', {
      delta: {
        stop_reason: finish === 'length' ? 'max_tokens' : tools.size ? 'tool_use' : 'end_turn',
        stop_sequence: null
      },
      ...(usage
        ? {
            usage: {
              input_tokens: usage['prompt_tokens'],
              output_tokens: usage['completion_tokens']
            }
          }
        : {})
    });
    yield event('message_stop', {});
  } else if (target === 'gemini.generate_content')
    yield frame(outputResponse(target, { ...completed, text: '' }, id, model));
  else {
    if (blocks.has('text')) {
      const item = {
        id: `${id}_message`,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }]
      };
      yield event('response.output_text.done', {
        item_id: item.id,
        output_index: blocks.get('text'),
        content_index: 0,
        text
      });
      yield event('response.content_part.done', {
        item_id: item.id,
        output_index: blocks.get('text'),
        content_index: 0,
        part: item.content[0]
      });
      yield event('response.output_item.done', { output_index: blocks.get('text'), item });
    }
    for (const [index, tool] of tools) {
      yield event('response.function_call_arguments.done', {
        item_id: tool.id,
        output_index: blocks.get(`tool:${index}`),
        arguments: tool.arguments
      });
      yield event('response.output_item.done', {
        output_index: blocks.get(`tool:${index}`),
        item: {
          id: tool.id,
          type: 'function_call',
          call_id: tool.id,
          name: tool.name,
          arguments: tool.arguments,
          status: 'completed'
        }
      });
    }
    const response = outputResponse(target, completed, id, model);
    response['output'] = [...blocks]
      .sort((a, b) => a[1] - b[1])
      .map(([key]) => {
        if (key === 'text')
          return {
            id: `${id}_message`,
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text, annotations: [] }]
          };
        const tool = tools.get(Number(key.slice(5)))!;
        return {
          id: tool.id,
          type: 'function_call',
          call_id: tool.id,
          name: tool.name,
          arguments: tool.arguments,
          status: 'completed'
        };
      });
    yield event(finish === 'length' ? 'response.incomplete' : 'response.completed', { response });
  }
}

/** Convert event envelopes, without sharing reasoning or tool state between requests. */
async function* canonicalFrames(
  body: ReadableStream<Uint8Array>,
  protocol: string,
  signal?: AbortSignal
): AsyncGenerator<Json> {
  let anthropicUsage: Json = {},
    toolIndex = 0;
  const anthropicTools = new Map<number, boolean>();
  const chunk = (delta: Json, finish: string | null = null, usage?: Json): Json => ({
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {})
  });
  for await (const item of iterateSse(new Response(body), MAX_BYTES, 120_000, signal)) {
    if (item.data === '[DONE]') continue;
    let event: Json;
    try {
      event = record(JSON.parse(item.data));
    } catch {
      invalid();
    }
    if (event['error'] || event['type'] === 'error') invalid();
    if (chat(protocol)) {
      yield event;
      continue;
    }
    if (protocol === 'anthropic.messages') {
      const delta = record(event['delta']),
        block = record(event['content_block']);
      if (event['type'] === 'message_start')
        anthropicUsage = record(record(event['message'])['usage']);
      if (event['type'] === 'content_block_start') {
        if (block['type'] === 'tool_use') {
          const hasInitialInput = Object.keys(record(block['input'])).length > 0;
          if (typeof event['index'] === 'number')
            anthropicTools.set(event['index'], hasInitialInput);
          yield chunk({
            tool_calls: [
              {
                index: event['index'],
                id: block['id'],
                type: 'function',
                function: {
                  name: block['name'],
                  arguments: hasInitialInput ? JSON.stringify(block['input']) : ''
                }
              }
            ]
          });
        } else if (block['type'] === 'text') {
          if (block['text']) yield chunk({ content: block['text'] });
        } else requireNative();
      }
      if (event['type'] === 'content_block_delta') {
        if (delta['type'] === 'text_delta') yield chunk({ content: delta['text'] });
        else if (delta['type'] === 'input_json_delta') {
          const partial = typeof delta['partial_json'] === 'string' ? delta['partial_json'] : '';
          if (
            partial.length > 0 &&
            typeof event['index'] === 'number' &&
            anthropicTools.has(event['index'])
          )
            anthropicTools.set(event['index'], true);
          yield chunk({
            tool_calls: [{ index: event['index'], function: { arguments: delta['partial_json'] } }]
          });
        } else requireNative();
      }
      if (event['type'] === 'content_block_stop') {
        if (typeof event['index'] === 'number' && anthropicTools.has(event['index'])) {
          const hasArgs = anthropicTools.get(event['index']) === true;
          anthropicTools.delete(event['index']);
          if (!hasArgs)
            yield chunk({
              tool_calls: [{ index: event['index'], function: { arguments: '{}' } }]
            });
        }
      }
      if (event['type'] === 'message_delta') {
        anthropicUsage = mergeAnthropicUsage(anthropicUsage, record(event['usage']));
        const reason = delta['stop_reason'];
        if (reason === 'refusal')
          throw new ProviderHttpError(
            'provider_refused',
            502,
            'Model provider refused the request'
          );
        if (reason)
          yield chunk(
            {},
            reason === 'max_tokens' ? 'length' : reason === 'tool_use' ? 'tool_calls' : 'stop',
            openaiUsage(anthropicUsage, 'anthropic')
          );
      }
    } else if (protocol === 'gemini.generate_content') {
      const candidate = record(list(event['candidates'])[0]);
      for (const raw of list(record(candidate['content'])['parts'])) {
        const part = record(raw);
        if (part['thought'] || part['thoughtSignature'] || part['inlineData']) requireNative();
        if (part['text']) yield chunk({ content: part['text'] });
        if (part['functionCall']) {
          const fn = record(part['functionCall']);
          yield chunk({
            tool_calls: [
              {
                index: toolIndex++,
                id: newEntityId(),
                type: 'function',
                function: { name: fn['name'], arguments: JSON.stringify(fn['args'] ?? {}) }
              }
            ]
          });
        }
      }
      const finish = candidate['finishReason'];
      if (finish && !['STOP', 'MAX_TOKENS'].includes(String(finish)))
        throw new ProviderHttpError('provider_refused', 502, 'Model provider refused the request');
      if (finish || event['usageMetadata'])
        yield chunk(
          {},
          finish ? (finish === 'MAX_TOKENS' ? 'length' : toolIndex ? 'tool_calls' : 'stop') : null,
          event['usageMetadata'] ? openaiUsage(record(event['usageMetadata']), 'gemini') : undefined
        );
    } else {
      const value = record(event['item']);
      switch (event['type']) {
        case 'response.output_text.delta':
          yield chunk({ content: event['delta'] });
          break;
        case 'response.output_item.added':
          if (value['type'] === 'function_call') {
            toolIndex++;
            yield chunk({
              tool_calls: [
                {
                  index: event['output_index'],
                  id: value['call_id'],
                  type: 'function',
                  function: { name: value['name'], arguments: value['arguments'] ?? '' }
                }
              ]
            });
          } else if (value['type'] !== 'message') requireNative();
          break;
        case 'response.function_call_arguments.delta':
          yield chunk({
            tool_calls: [{ index: event['output_index'], function: { arguments: event['delta'] } }]
          });
          break;
        case 'response.refusal.delta':
          throw new ProviderHttpError(
            'provider_refused',
            502,
            'Model provider refused the request'
          );
        case 'response.failed':
          invalid();
          break;
        case 'response.incomplete':
        case 'response.completed': {
          const response = record(event['response']);
          yield chunk(
            {},
            event['type'] === 'response.incomplete' ? 'length' : toolIndex ? 'tool_calls' : 'stop',
            response['usage'] ? openaiUsage(record(response['usage']), 'responses') : undefined
          );
        }
      }
    }
  }
}
