import { z } from 'zod';
import { localizedTextSchema } from './asset-localization.js';

/**
 * Agent authoring assist contract: the model proposes form values, the host
 * validates them and the user confirms every write. Suggestions never touch a
 * persisted resource directly — the only consumer is the create-studio form
 * backfill, and every field passes the same strict schema again on the client.
 */

/** Tools the model may propose. High-side-effect or credentialed tools stay out by instruction. */
export const agentAuthoringAssistToolSuggestionSchema = z.strictObject({
  kind: z.enum(['plugin', 'mcp']),
  /** Catalog identity: plugin dependency id / MCP tool id the picker can resolve. */
  id: z.string().min(1).max(200),
  label: z.string().min(1).max(200),
  /** Where the tool comes from, rendered verbatim as a source badge (内置/插件/MCP). */
  sourceBadge: z.string().min(1).max(40),
  /** Advisory only: the model flags tools that need extra review before joining. */
  caution: z.boolean().optional()
});
export type AgentAuthoringAssistToolSuggestion = z.infer<
  typeof agentAuthoringAssistToolSuggestionSchema
>;

/**
 * Either a `use-default` marker (the host keeps the current/default model) or
 * an exact model-catalog id. Fabricated model ids fail strict validation and
 * are dropped on the client — an unrecognized id is never pinned.
 */
export const agentAuthoringAssistModelHintSchema = z.strictObject({
  useDefault: z.boolean().optional(),
  modelCatalogId: z.string().min(1).max(200).optional()
});
export type AgentAuthoringAssistModelHint = z.infer<typeof agentAuthoringAssistModelHintSchema>;

/** All fields optional: the model decides what a brief description can support. */
export const agentAuthoringAssistSuggestionSchema = z.strictObject({
  name: localizedTextSchema(200).optional(),
  description: localizedTextSchema(2000).optional(),
  instruction: z.string().min(1).max(30000).optional(),
  greeting: localizedTextSchema(4000).optional(),
  suggestedQuestions: z.array(localizedTextSchema(200)).min(1).max(8).optional(),
  modelHint: agentAuthoringAssistModelHintSchema.optional(),
  toolSuggestions: z.array(agentAuthoringAssistToolSuggestionSchema).max(12).optional()
});
export type AgentAuthoringAssistSuggestion = z.infer<typeof agentAuthoringAssistSuggestionSchema>;

export const agentAuthoringAssistRequestSchema = z.strictObject({
  description: z.string().trim().min(1).max(2000)
});
export type AgentAuthoringAssistRequest = z.infer<typeof agentAuthoringAssistRequestSchema>;

export interface AgentAuthoringAssistUsage {
  modelId?: string;
  promptTokens?: number;
  completionTokens?: number;
  usageComplete: boolean;
}

/** Host receipt: transparency about the calls behind one suggestion set. */
export interface AgentAuthoringAssistReceipt {
  modelCalls: number;
  repairCount: number;
  usage?: AgentAuthoringAssistUsage;
  failures?: { stage: 'json' | 'shape' | 'validation'; message: string }[];
}

export const agentAuthoringAssistResponseSchema = z.strictObject({
  suggestions: agentAuthoringAssistSuggestionSchema,
  receipt: z.strictObject({
    modelCalls: z.number().int().min(1).max(4),
    repairCount: z.number().int().min(0).max(3),
    usage: z
      .strictObject({
        modelId: z.string().max(200).optional(),
        promptTokens: z.number().int().min(0).optional(),
        completionTokens: z.number().int().min(0).optional(),
        usageComplete: z.boolean()
      })
      .optional(),
    failures: z
      .array(
        z.strictObject({
          stage: z.enum(['json', 'shape', 'validation']),
          message: z.string().max(2000)
        })
      )
      .optional()
  })
});
export type AgentAuthoringAssistResponse = z.infer<typeof agentAuthoringAssistResponseSchema>;
