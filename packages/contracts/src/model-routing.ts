import { z } from 'zod';
const decisionModelId = z.string().trim().min(1).max(256).optional();
export const modelRoutingSettingsSchema = z.strictObject({
  readSourceModel: decisionModelId,
  strategyModels: z
    .strictObject({
      capabilities: decisionModelId,
      context: decisionModelId,
      workflow: decisionModelId,
      delegation: decisionModelId
    })
    .optional(),
  mode: z.enum(['off', 'observe', 'auto']).default('off'),
  strategy: z.enum(['priority', 'cost']).optional(),
  candidates: z
    .array(z.string().min(1).max(2048))
    .max(32)
    .transform((keys) => [...new Set(keys)])
    .default([]),
  minimumSavingsRatio: z.number().min(0).max(1).default(0.1),
  revision: z.number().int().nonnegative().default(0)
});
export type ModelRoutingSettings = z.infer<typeof modelRoutingSettingsSchema>;

/** Public, historical selection facts for one Session task. Model authority stays in the binding. */
export const sessionModelRouteSchema = z.strictObject({
  defaultModel: z.string().trim().min(1),
  selectedModel: z.string().trim().min(1),
  reason: z.string().min(1)
});
export type SessionModelRoute = z.infer<typeof sessionModelRouteSchema>;

/** Facts captured when a route is first selected; never rebuilt from today's catalog. */
export interface ModelRoutingDecisionSnapshot {
  settingsRevision: number;
  defaultKey: string;
  modelNames: Record<string, string>;
  role: string;
  minimumSavingsRatio: number;
  inputTokens: number;
  outputTokens: number;
  inputEstimateMethod?: 'utf8-bytes';
  currency?: string;
  defaultEstimatedCostMicros: number | null;
  orderedKeys: string[];
  requiredCapabilities: string[];
  candidates: {
    key: string;
    capabilities: string[];
    contextWindowTokens: number | null;
    maxOutputTokens: number | null;
  }[];
}

export interface ModelRoutingRecord {
  mode: string;
  selected: ModelRoutingRecordedSelection;
  applied: ModelRoutingRecordedSelection;
  modelRoute?: SessionModelRoute;
  snapshot?: ModelRoutingDecisionSnapshot;
  createdAt: string;
}
export interface ModelRoutingRecordedSelection {
  key: string;
  reason: string;
  estimatedCostMicros?: number | null;
  receipt?: { id: string; version: string; elapsedMs?: number };
}
