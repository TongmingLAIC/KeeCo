import type { AssetLocalization } from '@keeco/contracts';
/**
 * Agent-facing plugin catalog ports (P12c batch 6 b-4a), ported from the
 * legacy Go `agent/service/plugins.go` (PluginCatalog /
 * PackageProviderSourceResolver / PluginBinder).
 *
 * The legacy adapter (`agent/integration/plugin/plugin_bridge.go`) projects
 * the plugin-runtime catalog into agent views. The new plugin-platform
 * package does not yet expose a projection/component plane, so no
 * adapter exists in this profile: every consumer must treat an absent port as
 * a bounded 503 plugin_catalog_unavailable — the exact legacy behavior when
 * handler.pluginCatalog was nil. Selections and bindings are used by the
 * candidate configuration plane (b-4b/b-4c).
 */

import { AgentPlatformError } from './types.js';
import type { McpProviderSnapshot, ProviderProtocol } from './plugin-resolution.js';

export type { McpProviderSnapshot } from './plugin-resolution.js';

/** Legacy service.PluginAudience. Workspace scoping awaits the identity workspace model. */
export interface PluginAudience {
  readonly tenantId: string;
  readonly userId: string;
  readonly workspaceIds: readonly string[];
  /** /api/v1/plugins = true (all scopes); /api/self/v1/plugins = false. */
  readonly includeAllScopes: boolean;
}

/** Legacy service.PluginView — the AgentPluginView wire shape. */
export interface AgentPluginView extends AssetLocalization {
  installationScope?: 'tenant' | 'workspace' | 'user';
  readonly installationHandle: string;
  readonly packageKey: string;
  readonly packageVersion: string;
  readonly pluginKey: string;
  readonly displayName: string;
  readonly description: string;
  readonly projectionDigest: string;
  readonly policyReceiptDigest: string;
  readonly componentKey: string;
  readonly componentKind: string;
  readonly definitionRevisionDigest: string;
  readonly interfaceSchemaDigest: string;
  readonly operations: readonly string[];
  readonly protocol: 'builtin' | 'mcp' | 'http';
}

/** Legacy service.PluginCatalog. */
export interface PluginCatalog {
  listPlugins(audience: PluginAudience, limit: number): Promise<readonly AgentPluginView[]>;
}

/** Legacy service.PackageProviderSelection (the `package` selection variant). */
export interface PackageProviderSelection {
  readonly installationHandle: string;
  readonly projectionDigest: string;
  readonly componentKey: string;
  readonly definitionRevisionDigest: string;
}

/** Legacy service.PackageProviderSource (materialized exact component). */
export interface PackageProviderSource {
  /** First-party app-owned providers use platform/builtin; external packages stay package. */
  readonly providerKind?: 'platform' | 'package';
  readonly installationHandle: string;
  readonly projectionDigest: string;
  readonly componentKey: string;
  readonly pluginKey: string;
  readonly definitionRevisionDigest: string;
  readonly interfaceSchemaDigest: string;
  readonly operations: readonly string[];
  readonly protocol: ProviderProtocol;
  readonly policyDigest: string;
  readonly endpoint: string;
  readonly mcp: McpProviderSnapshot | null;
}

/** Legacy service.PackageProviderSourceResolver. */
export interface PackageProviderSourceResolver {
  resolvePackageProviderSource(
    actor: { tenantId: string; userId: string },
    selection: PackageProviderSelection
  ): Promise<PackageProviderSource>;
}

/**
 * Legacy service.PluginBinding — the exact immutable lifecycle pin sealed by
 * the plugin runtime before an Agent or Workflow may invoke the component.
 * Contains no credential material.
 */
export interface PluginBinding {
  readonly subjectHandle: string;
  readonly subjectDigest: string;
  readonly bindingSlot: string;
  readonly installationHandle: string;
  readonly projectionDigest: string;
  readonly policyReceiptDigest: string;
  readonly componentKey: string;
  readonly descriptorDigest: string;
  readonly endpoint: string;
  readonly pluginKey: string;
  readonly providerRevisionHandle: string;
  readonly providerRevisionDigest: string;
  readonly allowedOperations: readonly string[];
  readonly protocol: ProviderProtocol;
}

/** Exact installation attestation. Implementations must be read-only and idempotent. */
export interface PluginBinder {
  bindPlugin(actor: { tenantId: string; userId: string }, binding: PluginBinding): Promise<void>;
}

/** Legacy handler.pluginCatalog == nil branch. */
export function pluginCatalogUnavailable(): never {
  throw new AgentPlatformError('plugin_catalog_unavailable', 'Plugin catalog is unavailable.');
}
