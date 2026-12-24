import { Children } from 'react';
import { discoverContributions, composeContributionHooks } from '@keeco/shared/pluginUI/discovery';
import type { SessionHomeBinding } from '@keeco/shared/pluginUI/sessionWorkspace';
const useProviders = composeContributionHooks<void, SessionHomeBinding>(
  discoverContributions<() => SessionHomeBinding>(
    'session.home',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/session.home.ts',
      { eager: true, import: 'default' }
    )
  )
);
export function useSessionHome() {
  const providers = useProviders();
  const current = providers.find((provider) => provider.prefill);
  return {
    commands: providers.flatMap((provider) => provider.commands ?? []),
    overlay: Children.toArray(providers.map((provider) => provider.overlay)),
    error: providers.find((provider) => provider.error)?.error ?? '',
    prefill: current?.prefill,
    clear: () => current?.clear?.()
  };
}
