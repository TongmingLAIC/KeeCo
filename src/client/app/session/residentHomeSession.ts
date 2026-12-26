import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import type { KeeHomeSession, SessionKeeHome } from '@keeco/shared/pluginUI/keePanel';

export type { KeeHomeSession };

const keeHome = optionalContribution<SessionKeeHome>(
  'session.keeHome',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.keeHome.ts',
    { eager: true, import: 'default' }
  )
);

/**
 * The resident KeeBot agent's home session: the one protected conversation
 * that carries every KeeBot exchange. Consumers route to it (dedicated window,
 * sidebar filtering, @-handoff) instead of ever creating a second one.
 */
export function useKeeHomeSession(enabled = true): KeeHomeSession {
  return keeHome?.useKeeHomeSession(enabled) ?? {};
}
