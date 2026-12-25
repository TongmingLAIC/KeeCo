import type { ComponentType } from 'react';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import type { PublishTarget } from '@keeco/shared/pluginUI/creatorPublication';
export type { PublishTarget };
export const CreatorPublish = optionalContribution<
  ComponentType<{ target: PublishTarget | null; onClose(): void }>
>(
  'creator.publication',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/creator.publication.ts',
    { eager: true, import: 'default' }
  )
);
