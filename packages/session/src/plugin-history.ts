import { sessionPluginHistorySchema, type SessionPluginHistory } from '@keeco/contracts';

export function inputPluginHistory(authorityCeiling: unknown): { plugins?: SessionPluginHistory } {
  if (
    !authorityCeiling ||
    typeof authorityCeiling !== 'object' ||
    !('pluginHistory' in authorityCeiling)
  )
    return {};
  const plugins = sessionPluginHistorySchema.parse(authorityCeiling.pluginHistory);
  return plugins.length ? { plugins } : {};
}
