import { discoverContributions, uniqueEntries } from './discovery';
import type { CatalogDetailProvider } from './catalogDetail';
import type { ComponentType, ReactNode } from 'react';

export interface CatalogWorkspace {
  detail: CatalogDetailProvider;
  path: string;
  Page: ComponentType<{
    Header: ComponentType<{
      title: string;
      back?: { label: string; onBack: () => void };
      actions?: ReactNode;
      primaryAction?: ReactNode;
    }>;
  }>;
}

const workspaces = discoverContributions<CatalogWorkspace>(
  'catalog.workspace',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/catalog.workspace.ts',
    {
      eager: true,
      import: 'default'
    }
  )
);

export const bundledCatalogWorkspaces = [
  ...uniqueEntries(
    'catalog.workspace',
    workspaces.map((workspace) => [workspace.path, workspace])
  ).values()
];
