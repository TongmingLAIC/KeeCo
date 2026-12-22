import { candidateActivity } from '../session/activity';
import { keecoCreationPlugin } from '@keeco/contracts';
import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import type { Plugin } from '@keeco/cordis';

export const creationCatalogDetail: CatalogDetailProvider = ({ pkg }) =>
  pkg.packageKey === keecoCreationPlugin.packageName && pkg.platformState === 'active'
    ? { hideActiveBadges: true }
    : undefined;

export function createKeeCoCreationUIPlugin(): Plugin.Object {
  return {
    name: 'keeco-creation-ui',
    inject: ['slots'],
    apply(ctx) {
      ctx.slots.register(
        {
          name: 'session.extensions',
          id: 'keeco-creation',
          matches: (owner) => Boolean(candidateActivity(owner))
        },
        async () => (await import('./CreationSession')).CreationSession
      );
    }
  };
}
