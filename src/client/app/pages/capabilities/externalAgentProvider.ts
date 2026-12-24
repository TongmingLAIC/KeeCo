import type { ComponentType } from 'react';
import type { ExternalAgentAvailability, ExternalAgentCatalog } from '@keeco/contracts';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
type Provider = {
  useExternalAgents(
    enabled: boolean,
    view?: 'installation'
  ): {
    data: ExternalAgentCatalog | undefined;
    loading: boolean;
    settled: boolean;
    error: string | undefined;
    refresh(): Promise<void>;
  };
  NativeAgentLibrary: ComponentType<{
    provider: ExternalAgentAvailability['provider'];
    name: string;
    onBack(): void;
  }>;
  externalAgentDisplay(agent: ExternalAgentAvailability): {
    name: string;
    description?: string | undefined;
  };
  externalAgentStatusLabel(agent: ExternalAgentAvailability): string;
  agentStateLabels: Record<ExternalAgentAvailability['state'], string>;
};
export const externalAgentProvider = optionalContribution<Provider>(
  'catalog.externalAgents',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/catalog.externalAgents.ts',
    { eager: true, import: 'default' }
  )
);
