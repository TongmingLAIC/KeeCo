import { wireContent } from './content.js';
import type { DriverTranscriptEntry } from '@keeco/agent-protocol';
import type { ModelToolSpec } from '@keeco/agent-protocol';

export interface ReplayToolCall {
  id: string;
  name: string;
  arguments: string;
}

function toolRunAfter(transcript: DriverTranscriptEntry[], index: number): DriverTranscriptEntry[] {
  const run: DriverTranscriptEntry[] = [];
  for (let i = index + 1; i < transcript.length && transcript[i]!.role === 'tool'; i += 1)
    run.push(transcript[i]!);
  return run;
}

/**
 * P02 transcript v2: replay `toolCalls[]` verbatim. v1 rows only have
 * `toolName` plus following tool entries, so arguments stay `{}`.
 */
export function replayToolCalls(
  transcript: DriverTranscriptEntry[],
  index: number,
  entry: DriverTranscriptEntry
): ReplayToolCall[] {
  if (entry.toolCalls?.length)
    return entry.toolCalls.map((call) => ({
      id: call.id,
      name: call.name,
      arguments: call.arguments
    }));
  if (!entry.toolName) return [];
  return toolRunAfter(transcript, index).map((tool) => ({
    id: tool.toolCallId ?? '',
    name: tool.toolName ?? 'tool',
    arguments: '{}'
  }));
}

export function parseToolArguments(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
}

/**
 * OpenAI-compatible function-name contract: wire names must match
 * ^[a-zA-Z0-9_-]+$ — enforced by OpenAI and by strict compatible vendors
 * (slice G live probe 2026-09-22: deepseek direct answers HTTP 400
 * invalid_request_error for `test.echo`). Capability ids are dotted by
 * design, so the adapter boundary sanitizes on the way out and restores the
 * original id on the way in.
 */
export function sanitizeOpenAiToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Per-request wire-name → capability-id map for restoring sanitized tool
 * names in vendor responses. Built from the request's tool specs AND every
 * transcript tool call (replayed names are sanitized too). A collision — two
 * capability ids sanitizing to the same wire name — throws: misrouting a
 * tool call is worse than failing the turn.
 */
export function openAiToolNameRestorer(
  tools: readonly ModelToolSpec[],
  transcript: DriverTranscriptEntry[]
): (wireName: string) => string {
  const wire = new Map<string, string>();
  const register = (name: string) => {
    const sanitized = sanitizeOpenAiToolName(name);
    const existing = wire.get(sanitized);
    if (existing !== undefined && existing !== name) {
      throw new Error(`工具名称 '${existing}' 与 '${name}' 在 OpenAI 线路上冲突（'${sanitized}'）`);
    }
    wire.set(sanitized, name);
  };
  for (const tool of tools) register(tool.id);
  for (const [index, entry] of transcript.entries()) {
    if (!entry.toolCalls?.length) continue;
    const failed = new Set(
      toolRunAfter(transcript, index)
        .filter((result) => result.isError === true)
        .map((result) => result.toolCallId)
    );
    for (const call of entry.toolCalls) {
      // Rejected calls before discovery can contain literal wire names. Let the identity
      // fallback handle them so they cannot shadow a later, successfully resolved call.
      if (failed.has(call.id) && sanitizeOpenAiToolName(call.name) === call.name) continue;
      register(call.name);
    }
  }
  return (wireName) => wire.get(wireName) ?? wireName;
}

/**
 * Verified skill instructions joined into one system document —
 * null when the call pinned no skills. Adapters place this in their
 * provider's system channel; the documents themselves are digest-verified
 * upstream and must not be reworded here.
 */
export function joinedInstructions(instructions: readonly string[] | undefined): string | null {
  if (!instructions || instructions.length === 0) return null;
  return instructions.join('\n\n');
}

const toolErrorMarker = '[tool_error: true]';

function toolResultText(entry: DriverTranscriptEntry, content: string): string {
  return entry.isError === true ? [toolErrorMarker, content].filter(Boolean).join('\n') : content;
}

export function toOpenAiMessages(
  transcript: DriverTranscriptEntry[],
  assistantReasoning: 'replay' | 'omit' = 'replay'
): unknown[] {
  const messages: unknown[] = [];
  const media: unknown[] = [];
  for (let i = 0; i < transcript.length; i += 1) {
    const entry = transcript[i]!;
    if (entry.role !== 'tool' && media.length)
      messages.push({ role: 'user', content: media.splice(0) });
    if (entry.role === 'user') {
      messages.push({
        role: 'user',
        content: entry.contentParts ? wireContent(entry, 'openai.chat') : entry.content
      });
      continue;
    }
    if (entry.role === 'assistant') {
      const toolCalls = replayToolCalls(transcript, i, entry);
      if (toolCalls.length) {
        messages.push({
          role: 'assistant',
          content: entry.contentParts ? wireContent(entry, 'openai.chat') : entry.content || null,
          ...(assistantReasoning === 'replay' && entry.reasoning !== undefined
            ? { reasoning_content: entry.reasoning }
            : {}),
          tool_calls: toolCalls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: sanitizeOpenAiToolName(call.name), arguments: call.arguments }
          }))
        });
      } else {
        messages.push({
          role: 'assistant',
          content: entry.contentParts ? wireContent(entry, 'openai.chat') : entry.content,
          ...(assistantReasoning === 'replay' && entry.reasoning !== undefined
            ? { reasoning_content: entry.reasoning }
            : {})
        });
      }
      continue;
    }
    messages.push({
      role: 'tool',
      tool_call_id: entry.toolCallId ?? '',
      content: toolResultText(
        entry,
        entry.contentParts
          ? entry.contentParts
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('')
          : entry.content
      )
    });
    if (entry.contentParts?.some((part) => part.type !== 'text')) {
      media.push({ type: 'text', text: 'Media from tool result ' + (entry.toolCallId ?? '') });
      media.push(
        ...wireContent(
          { ...entry, contentParts: entry.contentParts.filter((part) => part.type !== 'text') },
          'openai.chat'
        )
      );
    }
  }
  if (media.length) messages.push({ role: 'user', content: media });
  return messages;
}

export function toAnthropicMessages(transcript: DriverTranscriptEntry[]): unknown[] {
  const messages: unknown[] = [];
  for (let i = 0; i < transcript.length; i += 1) {
    const entry = transcript[i]!;
    if (entry.role === 'user') {
      messages.push({
        role: 'user',
        content: entry.contentParts ? wireContent(entry, 'anthropic.messages') : entry.content
      });
      continue;
    }
    if (entry.role === 'assistant') {
      const toolCalls = replayToolCalls(transcript, i, entry);
      const content: unknown[] = entry.contentParts ? wireContent(entry, 'anthropic.messages') : [];
      if (!entry.contentParts && entry.content) content.push({ type: 'text', text: entry.content });
      for (const call of toolCalls)
        content.push({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: parseToolArguments(call.arguments)
        });
      // We cannot replay unsigned thinking as a Messages content block.
      if (!content.length && !entry.content && entry.reasoning) continue;
      messages.push({ role: 'assistant', content: content.length ? content : entry.content });
      continue;
    }
    messages.push({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: entry.toolCallId ?? '',
          ...(entry.isError === true ? { is_error: true } : {}),
          content: entry.contentParts ? wireContent(entry, 'anthropic.messages') : entry.content
        }
      ]
    });
  }
  return messages;
}

export function toOpenAiResponseItems(transcript: DriverTranscriptEntry[]): unknown[] {
  const items: unknown[] = [];
  for (let i = 0; i < transcript.length; i += 1) {
    const entry = transcript[i]!;
    if (entry.role === 'user') {
      items.push({
        type: 'message',
        role: 'user',
        content: entry.contentParts ? wireContent(entry, 'openai.responses') : entry.content
      });
      continue;
    }
    if (entry.role === 'assistant') {
      if (entry.content || entry.contentParts?.length)
        items.push({
          type: 'message',
          role: 'assistant',
          content: entry.contentParts ? wireContent(entry, 'openai.responses') : entry.content
        });
      for (const call of replayToolCalls(transcript, i, entry))
        items.push({
          type: 'function_call',
          call_id: call.id,
          name: sanitizeOpenAiToolName(call.name),
          arguments: call.arguments
        });
      continue;
    }
    items.push({
      type: 'function_call_output',
      call_id: entry.toolCallId ?? '',
      output: entry.contentParts
        ? wireContent(
            entry.isError === true
              ? {
                  ...entry,
                  contentParts: [{ type: 'text', text: toolErrorMarker }, ...entry.contentParts]
                }
              : entry,
            'openai.responses'
          )
        : toolResultText(entry, entry.content)
    });
  }
  return items;
}

export function toGeminiContents(transcript: DriverTranscriptEntry[]): unknown[] {
  const contents: unknown[] = [];
  const names = new Map<string, string>();
  for (const entry of transcript) {
    for (const call of entry.toolCalls ?? []) names.set(call.id, call.name);
  }
  for (let i = 0; i < transcript.length; i += 1) {
    const entry = transcript[i]!;
    if (entry.role === 'user') {
      contents.push({
        role: 'user',
        parts: entry.contentParts
          ? wireContent(entry, 'gemini.generate_content')
          : [{ text: entry.content }]
      });
      continue;
    }
    if (entry.role === 'assistant') {
      const parts: unknown[] = entry.contentParts
        ? wireContent(entry, 'gemini.generate_content')
        : [];
      if (!entry.contentParts && entry.content) parts.push({ text: entry.content });
      for (const call of replayToolCalls(transcript, i, entry)) {
        names.set(call.id, call.name);
        parts.push({
          functionCall: { id: call.id, name: call.name, args: parseToolArguments(call.arguments) }
        });
      }
      contents.push({ role: 'model', parts: parts.length ? parts : [{ text: entry.content }] });
      continue;
    }
    const name = entry.toolName || names.get(entry.toolCallId ?? '') || entry.toolCallId || 'tool';
    contents.push({
      role: 'user',
      parts: [
        {
          functionResponse: {
            ...(entry.toolCallId ? { id: entry.toolCallId } : {}),
            name,
            response: entry.isError === true ? { error: entry.content } : { content: entry.content }
          }
        },
        ...(entry.contentParts
          ? wireContent(
              { ...entry, contentParts: entry.contentParts.filter((part) => part.type !== 'text') },
              'gemini.generate_content'
            )
          : [])
      ]
    });
  }
  return contents;
}

export function openAiTools(tools: ModelToolSpec[]): unknown[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: sanitizeOpenAiToolName(tool.id),
      ...(tool.description ? { description: tool.description } : {}),
      parameters: tool.inputSchema ?? { type: 'object', properties: {} }
    }
  }));
}

// History readback pins the complete input schema until provider serialization.
function messagesToolInput({ inputSchema }: ModelToolSpec) {
  if (!inputSchema) return { type: 'object', properties: {} };
  if (inputSchema['$schema'] !== 'https://json-schema.org/draft/2020-12/schema') return inputSchema;
  const { $schema: _dialect, ...shape } = inputSchema;
  return shape;
}

export function anthropicTools(tools: ModelToolSpec[]) {
  return tools.map((tool) => ({
    name: tool.id,
    ...(tool.description ? { description: tool.description } : {}),
    input_schema: messagesToolInput(tool)
  }));
}

export function openAiResponseTools(tools: ModelToolSpec[]): unknown[] {
  return tools.map((tool) => ({
    type: 'function',
    name: sanitizeOpenAiToolName(tool.id),
    ...(tool.description ? { description: tool.description } : {}),
    parameters: tool.inputSchema ?? { type: 'object', properties: {} }
  }));
}

export function geminiTools(tools: ModelToolSpec[]): unknown[] {
  return [
    {
      functionDeclarations: tools.map((tool) => ({
        name: tool.id,
        ...(tool.description ? { description: tool.description } : {}),
        parameters: tool.inputSchema ?? { type: 'object', properties: {} }
      }))
    }
  ];
}
