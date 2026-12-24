import { Fragment, useRef, useCallback, useLayoutEffect } from 'react';
import { discoverContributions, composeContributionHooks } from '@keeco/shared/pluginUI/discovery';
import type { SessionPanelHost, SessionPanelBinding } from '@keeco/shared/pluginUI/sessionPanels';

const useProviders = composeContributionHooks(
  discoverContributions<(host: SessionPanelHost) => SessionPanelBinding>(
    'session.panels',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/session.panels.ts',
      { eager: true, import: 'default' }
    )
  )
);
export function useSessionPanels(
  host: SessionPanelHost,
  contributions: readonly Pick<SessionPanelBinding, 'id' | 'header' | 'footer' | 'changes'>[]
) {
  const providers: SessionPanelBinding[] = [
    ...useProviders(host),
    ...(host.enabled ? contributions : [])
  ];
  const current = useRef(providers);
  useLayoutEffect(() => {
    current.current = providers;
    return () => {
      current.current = [];
    };
  });
  const slot = (kind: 'header' | 'footer' | 'changes') => {
    const entries = providers.filter((p) => p[kind]);
    return entries.length ? entries.map((p) => <Fragment key={p.id}>{p[kind]}</Fragment>) : null;
  };
  return {
    composerPolicy: providers.find((entry) => entry.composerPolicy)?.composerPolicy,
    handback: providers.find((entry) => entry.handback)?.handback,
    header: slot('header'),
    footer: slot('footer'),
    changes: slot('changes'),
    progress: providers.flatMap((entry) => entry.progress ?? []),
    commands: providers.flatMap((entry) => entry.commands ?? []),
    requestCommands: useCallback(
      () => current.current.forEach((entry) => entry.requestCommands?.()),
      []
    ),
    humanInput: useCallback(async (text: string) => {
      for (const entry of current.current) if (await entry.humanInput?.(text)) return true;
      return false;
    }, [])
  };
}
