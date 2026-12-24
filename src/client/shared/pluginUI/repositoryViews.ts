import type { ComponentType } from 'react';
import { optionalContribution } from './discovery';
import { UnavailableSurface } from './optionalSurface';

import type { Authorization } from './workspaceConnections';
import type { AccountPresentation } from './accountPresentation';
export interface RepositoryViews {
  RepositoryAuthorization: ComponentType<Authorization>;
  RepositoryBrowserDialog: NonNullable<AccountPresentation['ResourceDialog']>;
}
const views = optionalContribution<RepositoryViews>(
  'repository.views',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/repository.views.ts',
    { eager: true, import: 'default' }
  )
);
export const RepositoryAuthorization = views?.RepositoryAuthorization ?? UnavailableSurface;
export const RepositoryBrowserDialog = views?.RepositoryBrowserDialog;
