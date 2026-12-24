import type { ResearchTools } from '@keeco/plugins/composition/bindings/research.provider';
import researchProviderEntries, {
  type ResearchProvider
} from '@keeco/plugins/composition/bindings/research.provider';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import { researchCapabilities, type AgentResearch } from '@keeco/contracts';
import type { AuthoringExecutionPort } from './authoring-execution.js';
const researchProvider = optionalProvider<ResearchProvider>(
  researchProviderEntries,
  'research.provider'
);
const researchToolDefinitions = researchProvider?.definitions ?? [];

/** Preserve explicit research scopes when a candidate also uses core tools. */
export function createAuthoringResearchExecution(options: {
  research: ResearchTools;
  policy: AgentResearch;
  operationId: string;
  authorize: AuthoringExecutionPort['validate'];
}): AuthoringExecutionPort {
  const tools = researchToolDefinitions
    .filter((tool) => researchCapabilities(options.policy).includes(tool.id))
    .map((tool) => ({
      id: tool.id,
      description: tool.description,
      inputSchema: z.toJSONSchema(tool.schema)
    }));
  const validate: AuthoringExecutionPort['validate'] = async (actor, policy) => {
    await options.authorize(actor, policy);
    const available = options.research.availability();
    if (
      policy.tools.some((id) => !tools.some((tool) => tool.id === id)) ||
      (options.policy.sources.length && !available.webFetch) ||
      (options.policy.htmlReports && !available.htmlReports)
    )
      throw new Error('creator_research_unavailable');
  };
  return {
    catalog: async (actor) => {
      await options.authorize(actor, { tools: tools.map((tool) => tool.id), maxToolCalls: 24 });
      return { tools, limitations: [] };
    },
    validate,
    async open(input) {
      await validate(input.actor, input.policy);
      const observedUrls: string[] = [];
      let closed = false;
      return {
        id: newEntityId(),
        tools: tools.filter((tool) => input.policy.tools.includes(tool.id)),
        async invoke(tool, args, callId, signal) {
          signal.throwIfAborted();
          if (closed) throw new Error('authoring_environment_closed');
          await validate(input.actor, input.policy);
          if (!input.policy.tools.includes(tool)) throw new Error('authoring_tool_not_authorized');
          const result = await options.research.invoke(
            options.policy,
            input.actor,
            tool,
            args,
            `${options.operationId}:${callId}`,
            signal,
            observedUrls
          );
          if (tool === 'research.fetch' && 'ok' in result && result.ok === true) {
            for (const key of ['url', 'finalUrl']) {
              const url = (result as Record<string, unknown>)[key];
              if (typeof url === 'string') observedUrls.push(url);
            }
          }
          return result;
        },
        async close() {
          closed = true;
        }
      };
    }
  };
}
