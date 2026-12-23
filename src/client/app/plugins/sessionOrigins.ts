import { discoverContributions } from '@keeco/shared/pluginUI/discovery';
import type { SessionOrigin, SessionOriginProvider } from '@keeco/shared/pluginUI/sessionLifecycle';

const providers = discoverContributions<SessionOriginProvider>(
  'session.origin',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.origin.ts',
    { eager: true, import: 'default' }
  )
);
export function pluginOrigin(path?: string, purpose?: unknown): SessionOrigin | undefined {
  if (!path) return;
  for (const provider of providers) {
    const origin = provider.match?.(path, purpose);
    if (origin) return origin;
  }
}
export function pluginLaunchPrompt(purpose: unknown) {
  for (const provider of providers) {
    const prompt = provider.launchPrompt?.(purpose);
    if (prompt !== undefined) return prompt;
  }
}
export function retainSessionOrigin(sessionReturnTo: string | undefined, requested: unknown) {
  const purpose = pluginOrigin(sessionReturnTo, requested)?.purpose;
  return purpose ? { sessionReturnTo, purpose } : {};
}
