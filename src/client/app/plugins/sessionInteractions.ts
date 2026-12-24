import { discoverContributions } from '@keeco/shared/pluginUI/discovery';
import {
  composeSessionInteractions,
  type SessionInteraction
} from '@keeco/shared/pluginUI/sessionInteractions';

export const sessionInteractions = composeSessionInteractions(
  discoverContributions<SessionInteraction>(
    'session.interaction',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/session.interaction.ts',
      { eager: true, import: 'default' }
    )
  )
);
