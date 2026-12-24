import type { SessionPluginSelection } from '@keeco/contracts';
import type { AgentInputComposerPluginOption } from './composer';
import type { ExecutionPluginCatalogItemView } from '../api/types';
import type { ReactNode } from 'react';

export interface CatalogSelectionProvider {
  editor?(
    selection: SessionPluginSelection,
    change: (next: SessionPluginSelection) => void
  ): ReactNode;
  useOptions?(context: {
    choices: ExecutionPluginCatalogItemView[];
    selected: SessionPluginSelection[];
    browsing: boolean;
    disabled: boolean;
    add(
      selection: SessionPluginSelection,
      operations: string[],
      config?: Extract<SessionPluginSelection, { cordis: unknown }>['config']
    ): void;
  }): AgentInputComposerPluginOption[];
}
