import type { ComponentType } from 'react';
import type { SelfMaasProviderView } from './api';

export interface ModelServiceAuthorizationProps {
  presetId: string;
  providerKey: string;
  disabled: boolean;
  onImported(provider: SelfMaasProviderView): void;
}

/** Controls a shipped Model service adds to its connection dialog; declared content is data. */
export interface ModelServiceConnectionUi {
  Authorization?: ComponentType<ModelServiceAuthorizationProps>;
  Directory?: ComponentType<{ provider: SelfMaasProviderView; disabled: boolean }>;
}
