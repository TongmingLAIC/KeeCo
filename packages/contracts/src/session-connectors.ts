import { z } from 'zod';

/**
 * Connection selection — one user-chosen connected account of
 * an external service, plus the operations this run may perform through it.
 *
 * Pure references by contract: the server checks the connection live
 * (owner or organization visibility, active, granted operations) and seals
 * ONLY these facts into the binding. Credential material never appears here
 * and never enters the agent spec — the strict shape leaves no field a token
 * could ride in.
 */
export const sessionConnectorSelectionSchema = z.strictObject({
  connectorId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9-]*$/, 'connectorId 必须是包含小写字母、数字和连字符的标识符。'),
  /** A concrete connected account selected for this task. */
  connectionId: z
    .string()
    .min(1)
    .max(128)
    .regex(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      'connectionId 必须是 UUID v7。'
    ),
  /** Optional explicit store installation; omission preserves the existing selection contract. */
  storeInstallationId: z
    .string()
    .regex(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      'storeInstallationId 必须是 UUID v7。'
    )
    .optional(),
  operations: z.array(z.string().min(1).max(128)).min(1).max(64)
});
export type SessionConnectorSelection = z.infer<typeof sessionConnectorSelectionSchema>;
