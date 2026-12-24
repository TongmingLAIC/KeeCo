import type {
  ModelProtocol,
  ModelProtocolCapability,
  SessionModelParameters
} from '@keeco/shared/api/types';
import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

/** Trusted session-local UI contributions; presence never grants execution permission. */
export interface SessionComposerContribution {
  key: string;
  /** Original contribution key, preserved when the host scopes the render key. */
  contributionKey?: string;
  action?: {
    label: string;
    menuLabel?: string;
    icon?: LucideIcon;
    disabledReason?: string;
    /** The shared host creates the session and carries its full draft before navigating. */
    newSession: { title: string; query: Readonly<Record<string, string>> };
    onOpen?: () => void;
  };
  controls?: ReactNode;
  slotDisabledReason?: string;
  navigationDisabledReason?: string;
  onModelChange?: (modelId: string | undefined) => void;
  /** The models the composer currently offers, for a contribution that lets the person pick one. */
  onModelsChange?: (models: readonly { id: string; label: string }[]) => void;
  /** Hands over a way to add text to the unsent draft. Sending stays with the person. */
  onDraft?: (add: (text: string) => void) => void;
  /** Non-blocking persistence. The contribution owns failure display and recovery. */
  onSubmitBackground?: () => void | Promise<void>;
}

export interface AgentInputComposerModelSource extends SessionModelParameters {
  catalogProviderId?: string;
  modelTypes?: readonly string[];
  modelFeatures?: readonly string[];
  contextLength?: number | null;
  modelOrigin?: import('@keeco/contracts').ModelOrigin;
  enterpriseProvided?: boolean;
  personalDirect?: boolean;
  unavailableReason?: string;
  nativeProtocols?: readonly ModelProtocol[];
  modelCatalogId?: string;
  modelId: string;
  displayName?: string;
  upstreamModelId?: string;
  modelVendor?: string;
  providerName?: string;
  providerId?: string;
  providerKey?: string;
  providerKind?: string;
  baseUrl?: string;
  protocolCapabilities?: Partial<Record<ModelProtocol, ModelProtocolCapability>>;
}

export interface AgentInputComposerCommand {
  id: string;
  command?: string;
  searchText?: string;
  name: string;
  description: string;
  disabled?: boolean;
  pending?: boolean;
  pendingName?: string;
  selected?: boolean;
  icon?: LucideIcon;
  packageIcon?: string;
  /** Local UI action: execute without admitting a human message. */
  onExecute?: () => void;
  /** Session commands are admitted only at the start of a human message. */
  placement?: 'leading';
}

export interface AgentInputComposerPluginOption {
  id: string;
  name: string;
  description: string;
  searchText?: string;
  selected?: boolean;
  disabled?: boolean;
  onSelect(): void;
}
