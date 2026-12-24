import type { AssetI18n, AssetText, PluginCatalogDisplay } from '@keeco/contracts';
import type { AssetDisplayMetadata } from '../../assetLocalization';

export interface PluginLifecycleActivityView {
  usageId: string;
  action: 'attach' | 'detach' | 'revoke' | 'dispose';
  phase:
    | 'requested'
    | 'preparing'
    | 'waiting_boundary'
    | 'active'
    | 'quiescing'
    | 'draining'
    | 'released'
    | 'revoked'
    | 'stopping'
    | 'disposed'
    | 'rejected';
  settlement: 'pending' | 'attention_required' | 'confirmed';
  reason: 'user_request' | 'execution_end' | 'policy' | 'security';
  attentionCode?:
    | 'cancel_unconfirmed'
    | 'cleanup_timeout'
    | 'authority_unavailable'
    | 'confirmation_invalid'
    | '';
  transitions: Array<{
    revision: number;
    phase: PluginLifecycleActivityView['phase'];
    settlement: PluginLifecycleActivityView['settlement'];
    occurredAt: string;
  }>;
}

export type ExecutionPluginAbilityType = 'tool' | 'context' | 'event' | 'surface';

export type ExecutionPluginEffect = 'read' | 'write' | 'delete' | 'execute' | 'external';

export type ExecutionPluginConfigurationStatus =
  'not_required' | 'configured' | 'unconfigured' | 'checking' | 'active' | 'invalid' | 'disabled';

export type ExecutionPluginConfigurationSource = 'none' | 'tenant' | 'user' | 'mixed';

export interface ExecutionPluginAbilityView {
  id: string;
  kind: ExecutionPluginAbilityType;
  effect?: ExecutionPluginEffect;
  display?: { operation: AssetText; summary?: AssetText; i18n?: AssetI18n };
  pendingTitle?: string;
  succeededTitle?: string;
}

export interface ExecutionPluginCatalogItemView extends Omit<
  AssetDisplayMetadata,
  'name' | 'summary'
> {
  lifecycle?: {
    packageKey: string;
    action: 'install' | 'enable' | 'disable';
    controlVersion: number | null;
  };
  enterpriseProvided?: boolean;
  documentationFiles?: import('@keeco/contracts').PluginDocumentationFile[];
  cordisDocument?: PluginDisplayDocument;
  composition?: {
    entryId: string;
    name: string;
    inject: readonly string[];
    provide: readonly string[];
    configurable: boolean;
    configSchema?: Readonly<Record<string, unknown>>;
    config?: unknown;
  };
  /** Host includes this plugin in ordinary conversations without an explicit selection. */
  defaultForSession?: boolean;
  /** An explicit spec.at enables mentions. Saved selections and dependencies use selectable. */
  at?: boolean;
  browserStartUrl?: string;
  selection?: import('@keeco/contracts').SessionPluginSelection;
  installationControlVersion?: number;
  configurationScope?: 'tenant';
  cordisIdentity?: string;
  id: string;
  /** Exact installed configuration target; absent for deployment-level packages. */
  installationHandle?: string;
  packageKey?: string;
  pluginKey?: string;
  /** Harness contract used for compatibility and replacement decisions. */
  contract: string;
  /** Product-facing catalog category; it is not an execution protocol. */
  category: string;
  name: string;
  summary: string;
  providerName: string;
  icon?: string;
  availability: 'ready' | 'unavailable';
  configurationRequired: boolean;
  configurationStatus: ExecutionPluginConfigurationStatus;
  configurationSource?: ExecutionPluginConfigurationSource;
  configurationRevision?: string;
  /** Server-owned selection gate; false Plugins remain visible but cannot be attached. */
  selectable: boolean;
  statusDetail?: string;
  /** Server-owned policy; true only for Plugins attached during this execution. */
  removable: boolean;
  abilities: ExecutionPluginAbilityView[];
  surfaces: Array<'card' | 'form' | 'table' | 'link' | 'artifact'>;
}

/** Product-safe Plugin view for one exact execution plan revision. */
export interface ExecutionPluginCatalogView {
  revision: number;
  /** Opaque compare-and-swap token; UI code must not parse it. */
  revisionToken: string;
  items: ExecutionPluginCatalogItemView[];
  /** Published Plugins that can be attached without exposing runtime routing. */
  availableItems: ExecutionPluginCatalogItemView[];
}

export interface ReviseExecutionPluginsRequest {
  executionId: string;
  expectedRevision: number;
  /** Opaque compare-and-swap token returned by the current catalog. */
  revisionToken: string;
  attachPluginIds: string[];
  detachPluginIds: string[];
}

export interface CollaborationExecutionPluginCatalogView extends ExecutionPluginCatalogView {
  revisionPolicy?: 'sealed';
  /** True only while the private child execution is at a durable revision boundary. */
  canRevise: boolean;
}

export interface CollaborationPluginGroupView {
  /** Public orchestration step identity. Private AgentExecution IDs are never returned. */
  stepId: string;
  agentName: string;
  catalog: CollaborationExecutionPluginCatalogView;
}

export interface CollaborationRuntimePluginsView {
  /** Current Cordis inventory; not a claim about the historical Run closure. */
  currentPlugins?: ExecutionPluginCatalogItemView[];
  collaborationId: string;
  runId: string;
  /** True before the private orchestration Run has been durably published. */
  preparing: boolean;
  /** Immutable Plugin identities sealed with the public Collaboration Run. */
  selectedPluginIds: string[];
  groups: CollaborationPluginGroupView[];
}

export interface ReviseCollaborationPluginsRequest {
  collaborationId: string;
  runId: string;
  stepId: string;
  expectedRevision: number;
  /** Opaque compare-and-swap token returned by this step's current catalog. */
  revisionToken: string;
  attachPluginIds: string[];
  detachPluginIds: string[];
}

export interface ReviseCollaborationPluginsResult {
  collaborationId: string;
  runId: string;
  group: CollaborationPluginGroupView;
}

export type PluginDisplayDocument = PluginCatalogDisplay & {
  lifecycle?: ExecutionPluginCatalogItemView['lifecycle'];
};
