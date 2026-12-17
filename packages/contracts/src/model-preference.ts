import { z } from 'zod';

const modelScope = z.enum(['tenant', 'personal']);

export const modelDefaultSaveSchema = z.object({ defaultModelId: z.string().min(1).max(256) });
export const mobileModelDefaultSaveSchema = modelDefaultSaveSchema.strict();
export const modelPreferenceUpdateSchema = modelDefaultSaveSchema.extend({
  modelScope,
  defaultModelName: z.string().max(256).nullish()
});
export const mobileModelSettingsSaveSchema = modelPreferenceUpdateSchema
  .omit({ modelScope: true })
  .strict();
export const modelPreferenceQuerySchema = z.object({ modelScope: modelScope.default('personal') });

export type UpdateRuntimeModelPreferenceRequest = z.infer<typeof modelPreferenceUpdateSchema>;

export interface RuntimeModelPreferenceView {
  tenantId: string;
  userId: string;
  modelScope: z.infer<typeof modelScope>;
  defaultModelId: string;
  defaultModelName: string | null;
  updatedAt: string;
}
