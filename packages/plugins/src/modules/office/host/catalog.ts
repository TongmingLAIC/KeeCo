import { createHash } from 'node:crypto';
import {
  AgentPlatformError,
  pluginDefinitionDigest,
  type AgentPluginView,
  type PackageProviderSelection,
  type PackageProviderSource,
  type PackageProviderSourceResolver,
  type PluginAudience,
  type PluginBinder,
  type PluginBinding,
  type PluginCatalog
} from '@keeco/agent-platform';
import type { PluginPlatformService } from '@keeco/plugin-platform';
import {
  OFFICE_COMPONENT_KEY,
  OFFICE_PACKAGE_DIGEST,
  OFFICE_PACKAGE_KEY,
  OFFICE_PACKAGE_NAMESPACE,
  OFFICE_PACKAGE_VERSION
} from '../package-identity.js';

const digest = (value: unknown): string =>
  `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;

interface OfficeExecutorDescription {
  pluginKey: string;
  version: string;
  inputSchema?: unknown;
  operations: readonly { name: string }[];
}

interface OfficeProjection {
  view: AgentPluginView;
  source: PackageProviderSource;
}

/**
 * Product projection for the installed, process-owned first-party Office
 * release. Registration alone, a durable active row from a prior process, or
 * an unavailable Document executor never creates a selectable capability.
 */
export class FirstPartyOfficeCatalog
  implements PluginCatalog, PackageProviderSourceResolver, PluginBinder
{
  constructor(
    private readonly platform: PluginPlatformService,
    private readonly executor: OfficeExecutorDescription | null,
    private readonly fallback:
      (PluginCatalog & PackageProviderSourceResolver & PluginBinder) | null,
    private readonly isOfficeActive: () => boolean = () => true
  ) {}

  async listPlugins(audience: PluginAudience, limit: number): Promise<readonly AgentPluginView[]> {
    if (!Number.isSafeInteger(limit) || limit < 0)
      throw new AgentPlatformError(
        'plugin_catalog_query_invalid',
        'Plugin catalog query is invalid.'
      );
    const existing = this.fallback ? await this.fallback.listPlugins(audience, 0) : [];
    const office = await this.officeProjection(audience);
    const views = [...existing, ...(office ? [office.view] : [])].sort((left, right) =>
      left.pluginKey.localeCompare(right.pluginKey)
    );
    return limit === 0 ? views : views.slice(0, limit);
  }

  async resolvePackageProviderSource(
    actor: { tenantId: string; userId: string },
    selection: PackageProviderSelection
  ): Promise<PackageProviderSource> {
    const office = await this.officeProjection({
      ...actor,
      workspaceIds: [],
      includeAllScopes: false
    });
    if (office?.view.installationHandle === selection.installationHandle) {
      if (
        office.view.componentKey !== selection.componentKey ||
        office.view.projectionDigest !== selection.projectionDigest ||
        office.view.definitionRevisionDigest !== selection.definitionRevisionDigest
      )
        throw new AgentPlatformError(
          'plugin_provider_conflict',
          'Office package projection changed before it could be bound.'
        );
      return structuredClone(office.source);
    }
    if (this.fallback) return this.fallback.resolvePackageProviderSource(actor, selection);
    throw new AgentPlatformError(
      'plugin_provider_revoked',
      'Plugin package provider is not active.'
    );
  }

  async bindPlugin(
    actor: { tenantId: string; userId: string },
    binding: PluginBinding
  ): Promise<void> {
    const office = await this.officeProjection({
      ...actor,
      workspaceIds: [],
      includeAllScopes: false
    });
    if (office?.view.installationHandle === binding.installationHandle) {
      const { view, source } = office;
      if (
        view.componentKey !== binding.componentKey ||
        view.pluginKey !== binding.pluginKey ||
        view.projectionDigest !== binding.projectionDigest ||
        view.policyReceiptDigest !== binding.policyReceiptDigest ||
        view.interfaceSchemaDigest !== binding.descriptorDigest ||
        source.endpoint !== binding.endpoint ||
        source.protocol !== binding.protocol ||
        !binding.allowedOperations.every((operation) => source.operations.includes(operation))
      )
        throw new AgentPlatformError(
          'plugin_resolution_binding_conflict',
          'Office package binding changed before it could be sealed.'
        );
      return;
    }
    if (this.fallback) return this.fallback.bindPlugin(actor, binding);
    throw new AgentPlatformError(
      'plugin_resolution_binding_conflict',
      'Plugin package binding is not active.'
    );
  }

  private async officeProjection(audience: PluginAudience): Promise<OfficeProjection | null> {
    const executor = this.executor;
    if (
      !this.isOfficeActive() ||
      !executor ||
      executor.pluginKey !== OFFICE_PACKAGE_KEY ||
      executor.version !== OFFICE_PACKAGE_VERSION
    )
      return null;
    const packages = await this.platform.listPackages(audience.tenantId);
    const pkg = packages.find(
      (item) =>
        item.sourceNamespace === OFFICE_PACKAGE_NAMESPACE &&
        item.packageKey === OFFICE_PACKAGE_KEY &&
        item.version === OFFICE_PACKAGE_VERSION &&
        item.digest === OFFICE_PACKAGE_DIGEST &&
        item.trust === 'trusted' &&
        item.status === 'available'
    );
    if (!pkg) return null;
    const installations = await this.platform.listInstallations(audience.tenantId);
    const installation = installations.find(
      (item) =>
        item.packageId === pkg.id &&
        item.desiredState === 'enabled' &&
        item.observedState === 'active' &&
        item.revokedAt === null &&
        this.platform.isReadyForUse(item.id) &&
        (item.scopeKind === 'tenant' ||
          (item.scopeKind === 'user' && item.scopeId === audience.userId) ||
          (item.scopeKind === 'workspace' && audience.workspaceIds.includes(item.scopeId ?? '')))
    );
    if (!installation) return null;
    const operations = executor.operations.map((operation) => operation.name).sort();
    const interfaceSchemaDigest = digest({ inputSchema: executor.inputSchema, operations });
    const definitionRevisionDigest = pluginDefinitionDigest({
      key: OFFICE_PACKAGE_KEY,
      interfaceSchemaDigest,
      operations
    });
    const projectionDigest = digest({
      packageDigest: pkg.digest,
      installationId: installation.id,
      controlVersion: installation.controlVersion,
      interfaceSchemaDigest
    });
    const policyReceiptDigest = digest({
      installationId: installation.id,
      controlVersion: installation.controlVersion,
      scopeKind: installation.scopeKind,
      scopeId: installation.scopeId,
      operations
    });
    const view: AgentPluginView = {
      installationHandle: installation.id,
      packageKey: pkg.packageKey,
      packageVersion: pkg.version,
      pluginKey: OFFICE_PACKAGE_KEY,
      displayName: 'KeeCo-Office',
      description: '在 Document 中创建、检查、修改、导出 Office 文档。',
      projectionDigest,
      policyReceiptDigest,
      componentKey: OFFICE_COMPONENT_KEY,
      componentKind: 'builtin',
      definitionRevisionDigest,
      interfaceSchemaDigest,
      operations,
      protocol: 'builtin'
    };
    return {
      view,
      source: {
        providerKind: 'platform',
        installationHandle: view.installationHandle,
        projectionDigest,
        componentKey: OFFICE_COMPONENT_KEY,
        pluginKey: OFFICE_PACKAGE_KEY,
        definitionRevisionDigest,
        interfaceSchemaDigest,
        operations,
        protocol: 'builtin',
        policyDigest: policyReceiptDigest,
        endpoint: `builtin:${OFFICE_PACKAGE_KEY}`,
        mcp: null
      }
    };
  }
}
