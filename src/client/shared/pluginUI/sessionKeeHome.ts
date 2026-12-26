import { optionalContribution } from './discovery';
import type { KeeHomeSession, SessionKeeHome } from './keePanel';

const keeHome = optionalContribution<SessionKeeHome>(
  'session.keeHome',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.keeHome.ts',
    { eager: true, import: 'default' }
  )
);

export function useKeeHomeSession(enabled = true): KeeHomeSession {
  return keeHome?.useKeeHomeSession(enabled) ?? {};
}
