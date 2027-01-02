import type { ModelGenerateRequest } from '@keeco/agent-protocol';
import {
  anthropicTools,
  joinedInstructions,
  openAiResponseTools,
  toAnthropicMessages,
  toOpenAiResponseItems
} from './transcript.js';
import { compileGenerationParameters } from './generation-parameters.js';
import { compileModelParameters } from './parameters.js';
import type { ResolvedProviderOptions } from './types.js';

/** Generation and preflight must render the same instructions, exchanges and tool schemas. */
export function responsesInput(
  request: ModelGenerateRequest,
  model: string
): Record<string, unknown> {
  const system = joinedInstructions(request.instructions);
  const input = toOpenAiResponseItems(request.transcript);
  if (system) input.unshift({ type: 'message', role: 'system', content: system });
  return {
    model,
    input,
    ...(request.tools.length ? { tools: openAiResponseTools(request.tools) } : {})
  };
}

/** Messages caches nothing unless the request marks where a repeated beginning ends. */
const cached = { cache_control: { type: 'ephemeral' } };

function markCached(message: { content?: unknown } | undefined): void {
  if (!message) return;
  const blocks = message.content as { type?: string; text?: string }[] | undefined;
  const last = blocks?.at(-1);
  if (last && !(last.type === 'text' && !last.text))
    blocks![blocks!.length - 1] = { ...last, ...cached };
}

export function anthropicInput(
  request: ModelGenerateRequest,
  model: string
): Record<string, unknown> {
  const system = joinedInstructions(request.instructions);
  const messages = toAnthropicMessages(request.transcript) as {
    role: string;
    content?: unknown;
  }[];
  const tools = anthropicTools(request.tools);
  const { stableEntries } = request;
  // A resumed turn may change the entire transcript and keep the same tool prefix.
  if (stableEntries !== undefined) {
    if (tools.length) Object.assign(tools.at(-1)!, cached);
    // Moving a cache breakpoint must not change an earlier block back to a string.
    for (const message of messages) {
      if (typeof message.content === 'string' && message.content)
        message.content = [{ type: 'text', text: message.content }];
    }
  }
  if (stableEntries) {
    const stable =
      stableEntries === request.transcript.length
        ? messages.length
        : toAnthropicMessages(request.transcript.slice(0, stableEntries)).length;
    // A lookup reaches back only a few blocks, so the end of the previous request is marked too.
    const reply = messages.slice(0, stable).findLastIndex(({ role }) => role === 'assistant');
    markCached(messages[stable - 1]);
    if (reply > 0 && reply < stable - 1) markCached(messages[reply - 1]);
  }
  return {
    model,
    messages,
    ...(system
      ? {
          system: stableEntries !== undefined ? [{ type: 'text', text: system, ...cached }] : system
        }
      : {}),
    ...(tools.length ? { tools } : {})
  };
}

export function compileProviderRequest(input: {
  protocol: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  options: ResolvedProviderOptions;
}): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const body = input.options.generationParameters
    ? compileGenerationParameters(input.protocol, input.options.generationParameters, input.body)
    : input.body;
  return input.options.parameters
    ? compileModelParameters({
        ...input.options.parameters,
        body,
        headers: input.headers,
        url: input.url
      })
    : { url: input.url, headers: input.headers, body };
}
