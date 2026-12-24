import type { CollaborationEventView } from '../api/types';
import { optionalContribution } from './discovery';

export const subscribeCollaborationEvents = optionalContribution<
  (id: string, onEvent: (event: CollaborationEventView) => void, onSync?: () => void) => () => void
>(
  'session.collaborationEvents',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.collaborationEvents.ts',
    { eager: true, import: 'default' }
  )
);
