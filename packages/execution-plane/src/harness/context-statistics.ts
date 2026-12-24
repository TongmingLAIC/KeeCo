import { skillReader } from '../session-tool-roles.js';
import type { ContextCategory, ModelContextStatistics } from '@keeco/contracts';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { measureModelInputSize, type ModelGenerateRequest } from '@keeco/agent-protocol';
import {
  joinContextSections,
  renderContextSections,
  renderPrompt,
  type PromptAssembly
} from '@keeco/harness/runtime/context';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import type { ExecutionBinding } from '@keeco/agent-runtime';
import { SESSION_TRANSCRIPT_SECTION_PREFIX } from './context.js';

const bytes = (value: unknown) => utf8ByteLength(JSON.stringify(value));
const textBytes = (value: string) => bytes(value) - 2;

/** Host assembly evidence. Text is used only to match exact rendered input, never exposed in statistics. */
export interface NativeContextAttribution {
  system: { text: string; skillBytes: number };
  context: { text: string; skillBytes: number };
  tools: Record<string, 'systemTools' | 'mcpTools' | 'other'>;
  skillReaders: string[];
}

export function nativeContextAttribution(
  assembly: PromptAssembly,
  definitionOf: (name: string) => ToolDefinition | undefined,
  binding: ExecutionBinding,
  runId: string
): NativeContextAttribution {
  const contexts = renderContextSections(assembly);
  const tools: NativeContextAttribution['tools'] = {};
  const skillReaders: string[] = [];
  for (const schema of assembly.tools) {
    const definition = definitionOf(schema.name);
    const pin = definition?.executionPin;
    const declared = pin && binding.tools.find((tool) => tool.capability === pin.capability);
    const provider = declared?.plugin?.provider;
    tools[schema.name] =
      provider?.kind === 'package' && provider.protocol === 'mcp'
        ? 'mcpTools'
        : definition?.capabilityProvider?.kind === 'builtin'
          ? 'systemTools'
          : 'other';
    if (skillReader && pin?.capability === skillReader) skillReaders.push(schema.name);
  }
  return {
    system: {
      text: renderPrompt(assembly),
      skillBytes: assembly.sections
        .filter((section) => section.name === `keeco-run-instructions:${runId}`)
        .reduce(
          (sum, section) => sum + textBytes(renderPrompt({ ...assembly, sections: [section] })),
          0
        )
    },
    context: {
      text: joinContextSections(
        contexts.filter((section) => !section.name.startsWith(SESSION_TRANSCRIPT_SECTION_PREFIX))
      ),
      skillBytes: contexts
        .filter(
          (section) =>
            section.name === `keeco-hub-skill-references:${runId}` ||
            section.name === 'available_skills'
        )
        .reduce((sum, section) => sum + textBytes(section.text), 0)
    },
    tools,
    skillReaders
  };
}

/** Partition the final selected request, not the accumulated conversation or installed catalogue. */
export function estimateModelContextStatistics(
  request: Pick<ModelGenerateRequest, 'transcript' | 'instructions' | 'tools' | 'contextBudget'>,
  attribution?: NativeContextAttribution
): ModelContextStatistics {
  const contextWindowTokens = request.contextBudget?.capacity.contextWindowTokens ?? null;
  let unmeasuredMedia = false;
  const transcript = request.transcript.map((entry) => {
    const { contentParts, ...text } = entry;
    if (contentParts?.length) {
      unmeasuredMedia ||= contentParts.some((part) => part.type !== 'text');
      // Content parts are authoritative. Do not count their text preview twice,
      // or let base64/file sizes masquerade as image/audio/video token weights.
      text.content = contentParts
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n');
    }
    return text;
  });
  const measured = measureModelInputSize({ ...request, transcript });
  const c = measured.components;
  const categories: Record<ContextCategory, number> = {
    messages: c.userContent + c.assistantContent + c.toolArguments + c.toolResults,
    systemTools: 0,
    mcpTools: 0,
    skills: 0,
    systemPrompt: c.instructions,
    other: c.serializationAndMetadata + c.toolDefinitions
  };
  for (const tool of request.tools) {
    const category = attribution?.tools[tool.id] ?? 'other';
    if (category === 'other') continue;
    const size = bytes(tool);
    categories[category] += size;
    categories.other -= size;
  }
  for (const instruction of request.instructions ?? []) {
    if (attribution && instruction === attribution.system.text) {
      const size = Math.min(textBytes(instruction), attribution.system.skillBytes);
      categories.skills += size;
      categories.systemPrompt -= size;
    }
  }
  for (const entry of transcript) {
    const size =
      entry.role === 'user' && attribution && entry.content === attribution.context.text
        ? Math.min(textBytes(entry.content), attribution.context.skillBytes)
        : entry.role === 'tool' &&
            entry.toolName &&
            attribution?.skillReaders.includes(entry.toolName)
          ? textBytes(entry.content)
          : 0;
    categories.skills += size;
    categories.messages -= size;
  }
  return {
    version: 1,
    precision: 'estimate',
    method: 'utf8-json-bytes',
    categories,
    unmeasuredMedia,
    ...(contextWindowTokens === null ? {} : { contextWindowTokens })
  };
}
