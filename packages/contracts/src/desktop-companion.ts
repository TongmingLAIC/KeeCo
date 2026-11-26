import { z } from 'zod';

/**
 * Local presentation preferences, never an account, grant or execution state.
 * The desktop companion window is retired; only its legacy notification pause remains.
 */
export const desktopCompanionPreferencesSchema = z.object({
  /** Read only legacy preference, consumed after the account pause is persisted. */
  quiet: z.boolean().default(false)
});
export type DesktopCompanionPreferences = z.infer<typeof desktopCompanionPreferencesSchema>;
