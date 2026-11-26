import { assetLocalization } from '@keeco/contracts';
import {
  AgentPlatformError,
  normalizePluginOperations,
  pluginDefinitionDigest,
  type AgentPluginView,
  type PackageProviderSelection,
  type PackageProviderSource,
  type PackageProviderSourceResolver,
  type PluginAudience,
  type PluginBinder,
  type PluginBinding,
  type PluginCatalog
} from '@keeco/plugins/agents';
import { readStandardState, type StandardPluginStore } from '@keeco/plugin-platform';
import type {
  BoundTool,
  ExecutionPrincipal,
  PluginAuthority,
  PluginInstallationView,
  PluginPackageView
} from '@keeco/agent-runtime';
import { digest, standardMcpPluginKey, type InstalledMcpStore } from '@keeco/protocol-mcp';

export { standardMcpPluginKey } from '@keeco/protocol-mcp';

export interface StandardMcpCatalogOptions {
  standard: StandardPluginStore;
  installed: InstalledMcpStore;
  /** Process ownership is required: a durable `ready` row alone may belong to a crashed process. */
  isOwnedReady(bindingId: string): boolean;
}

const sha256 = (value: unknown): string => `sha256:${digest(value)}`;

interface ActiveMcpProjection {
  view: AgentPluginView;
  source: PackageProviderSource;
  installation: PluginInstallationView;
  workspaceId: string;
}

/**
 * Agent-facing projection of the production standard-package + installed-MCP chain.
 *
 * Every returned row is backed by an active StandardPluginService installation,
 * an unreleased acquisition, a current-process ready binding and the exact live
 * approval revision. This adapter never treats imported or merely persisted
 * package metadata as executable.
 */
export class StandardMcpPluginCatalog
  implements PluginCatalog, PackageProviderSourceResolver, PluginBinder, PluginAuthority
{
  constructor(private readonly options: StandardMcpCatalogOptions) {}

  listInstallations(tenantId: string): Promise<PluginInstallationView[]> {
    return readStandardState(this.options.standard, tenantId, (state) =>
      state.installations.map(
        ({ id, packageId, controlVersion, desiredState, observedState, revokedAt }) => ({
          id,
          packageId,
          controlVersion,
          desiredState,
          observedState,
          revokedAt
        })
      )
    );
  }

  listPackages(tenantId: string): Promise<PluginPackageView[]> {
    return readStandardState(this.options.standard, tenantId, (state) =>
      state.packages.map(({ id, packageKey, version, digest, status }) => ({
        id,
        packageKey,
        version,
        digest,
        status
      }))
    );
  }

  /** Re-read exact live approval and acquisition at admission and before dispatch. */
  async validateTool(principal: ExecutionPrincipal, tool: BoundTool): Promise<boolean> {
    const pin = tool.plugin;
    const provider = pin?.provider;
    if (
      principal.subject.kind !== 'user' ||
      !pin ||
      provider?.kind !== 'package' ||
      provider.protocol !== 'mcp'
    )
      return false;
    const projections = await this.activeProjections({
      tenantId: principal.tenantId,
      userId: principal.subject.id,
      workspaceIds: [principal.workspaceId],
      includeAllScopes: false
    });
    return projections.some(
      ({ view, source, installation, workspaceId }) =>
        workspaceId === principal.workspaceId &&
        installation.id === pin.installationId &&
        installation.controlVersion === pin.installationControlVersion &&
        tool.capability === `plugin.${view.pluginKey}` &&
        provider.sourceId === installation.id &&
        provider.sourceRevisionId === view.componentKey &&
        provider.sourceRevisionDigest === view.projectionDigest &&
        provider.definitionRevisionDigest === view.definitionRevisionDigest &&
        provider.interfaceSchemaDigest === view.interfaceSchemaDigest &&
        provider.policyDigest === source.policyDigest &&
        tool.operations.every((operation) => source.operations.includes(operation))
    );
  }

  async listPlugins(audience: PluginAudience, limit: number): Promise<readonly AgentPluginView[]> {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new AgentPlatformError(
        'plugin_catalog_query_invalid',
        'Plugin catalog query is invalid.'
      );
    }

    const projections = await this.activeProjections(audience);
    const views = projections.map(({ view }) => view);
    return limit === 0 ? views : views.slice(0, limit);
  }

  async resolvePackageProviderSource(
    actor: { tenantId: string; userId: string },
    selection: PackageProviderSelection
  ): Promise<PackageProviderSource> {
    const projections = await this.activeProjections({
      tenantId: actor.tenantId,
      userId: actor.userId,
      workspaceIds: [],
      includeAllScopes: false
    });
    const installation = projections.filter(
      ({ view }) =>
        view.installationHandle === selection.installationHandle &&
        view.componentKey === selection.componentKey
    );
    if (installation.length === 0)
      throw new AgentPlatformError(
        'plugin_provider_revoked',
        'Plugin package provider is no longer active.'
      );
    const definition = installation.find(
      ({ view }) => view.definitionRevisionDigest === selection.definitionRevisionDigest
    );
    if (!definition)
      throw new AgentPlatformError(
        'plugin_definition_mismatch',
        'Plugin definition no longer matches the selected package component.'
      );
    if (definition.view.projectionDigest !== selection.projectionDigest)
      throw new AgentPlatformError(
        'plugin_provider_conflict',
        'Plugin package projection changed before it could be bound.'
      );
    return structuredClone(definition.source);
  }

  async bindPlugin(
    actor: { tenantId: string; userId: string },
    binding: PluginBinding
  ): Promise<void> {
    const projections = await this.activeProjections({
      tenantId: actor.tenantId,
      userId: actor.userId,
      workspaceIds: [],
      includeAllScopes: false
    });
    const projection = projections.find(
      ({ view, source }) =>
        view.installationHandle === binding.installationHandle &&
        view.componentKey === binding.componentKey &&
        view.pluginKey === binding.pluginKey &&
        view.projectionDigest === binding.projectionDigest &&
        view.policyReceiptDigest === binding.policyReceiptDigest &&
        view.interfaceSchemaDigest === binding.descriptorDigest &&
        source.endpoint === binding.endpoint &&
        source.protocol === binding.protocol &&
        binding.allowedOperations.every((operation) => source.operations.includes(operation))
    );
    if (!projection)
      throw new AgentPlatformError(
        'plugin_resolution_binding_conflict',
        'Plugin package binding changed before it could be sealed.'
      );
  }

  private async activeProjections(audience: PluginAudience): Promise<ActiveMcpProjection[]> {
    const snapshots = await readStandardState(this.options.standard, audience.tenantId, (state) =>
      state.installations
        .filter(
          (installation) =>
            installation.desiredState === 'enabled' &&
            ['active', 'partially_active'].includes(installation.observedState) &&
            installation.revokedAt === null
        )
        .map((installation) => ({
          installation,
          revision: state.revisions.find(
            (revision) => revision.packageId === installation.packageId
          ),
          control: state.controls.find((control) => control.installationId === installation.id),
          package: state.packages.find((pkg) => pkg.id === installation.packageId)
        }))
    );
    const installed = await this.options.installed.transact(audience.tenantId, (state) => ({
      approvals: state.approvals,
      bindings: state.bindings
    }));

    const projections: ActiveMcpProjection[] = [];
    for (const snapshot of snapshots) {
      const { installation, revision, control } = snapshot;
      if (
        !revision ||
        !control ||
        control.phase !== 'idle' ||
        !snapshot.package ||
        snapshot.package.status === 'withdrawn'
      )
        continue;
      if (!this.visibleTo(audience, installation.scopeKind, installation.scopeId)) continue;

      for (const component of revision.components) {
        if (component.kind !== 'mcp-server') continue;
        const acquisition = control.acquisitions.find(
          (item) => item.componentId === component.id && !item.released && item.resourceId
        );
        if (!acquisition?.resourceId) continue;
        const binding = installed.bindings.find(
          (item) =>
            item.id === acquisition.resourceId &&
            item.state === 'ready' &&
            item.acquisitionKey === acquisition.key &&
            item.packageKey === revision.packageKey &&
            item.context.installationId === installation.id &&
            item.context.packageId === revision.packageId &&
            item.context.revisionDigest === revision.digest &&
            item.context.controlVersion === installation.controlVersion &&
            item.context.component.id === component.id
        );
        if (!binding || !this.options.isOwnedReady(binding.id)) continue;
        const approval = installed.approvals.find(
          (item) =>
            item.id === binding.approvalId &&
            item.revision === binding.approvalRevision &&
            item.status === 'approved' &&
            item.installationId === installation.id &&
            item.componentId === component.id &&
            item.packageDigest === revision.digest
        );
        if (!approval || (approval.transport?.kind !== 'stdio' && !approval.url)) continue;
        if (
          !audience.includeAllScopes &&
          (approval.principal.subjectKind !== 'user' ||
            approval.principal.subjectId !== audience.userId)
        )
          continue;

        const tools = [...binding.tools].sort((left, right) => left.name.localeCompare(right.name));
        if (tools.length === 0) continue;
        const operations = normalizePluginOperations(tools.map((tool) => tool.name));
        if (!operations || operations.length !== tools.length) continue;
        const pluginKey = standardMcpPluginKey(revision.packageKey, component.id);
        const description =
          typeof revision.originalManifest['description'] === 'string'
            ? revision.originalManifest['description']
            : '';
        const interfaceSchemaDigest = sha256(
          tools.map((tool) => ({
            name: tool.name,
            inputSchema: tool.inputSchema,
            ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {})
          }))
        );
        const definitionRevisionDigest = pluginDefinitionDigest({
          key: pluginKey,
          interfaceSchemaDigest,
          operations
        });
        const projectionDigest = sha256({
          installationId: installation.id,
          controlVersion: installation.controlVersion,
          revisionDigest: revision.digest,
          component,
          acquisitionKey: acquisition.key,
          bindingFingerprint: binding.fingerprint,
          tools
        });
        const policyReceiptDigest = sha256({
          approvalId: approval.id,
          approvalRevision: approval.revision,
          approvedTools: approval.tools
        });
        const view: AgentPluginView = {
          installationScope: installation.scopeKind,
          installationHandle: installation.id,
          packageKey: revision.packageKey,
          packageVersion:
            revision.originalVersion ??
            `content-${revision.digest.replace(/^sha256:/, '').slice(0, 12)}`,
          pluginKey,
          ...assetLocalization(component.descriptor.display),
          displayName: component.name,
          description,
          projectionDigest,
          policyReceiptDigest,
          componentKey: component.id,
          componentKind: 'mcp_server',
          definitionRevisionDigest,
          interfaceSchemaDigest,
          operations,
          protocol: 'mcp'
        };
        projections.push({
          view,
          installation,
          workspaceId: approval.principal.workspaceId,
          source: {
            installationHandle: installation.id,
            projectionDigest,
            componentKey: component.id,
            pluginKey,
            definitionRevisionDigest,
            interfaceSchemaDigest,
            operations,
            protocol: 'mcp',
            policyDigest: policyReceiptDigest,
            endpoint: approval.url,
            mcp: {
              serverIdentity: `mcp-${digest([revision.packageKey, component.id]).slice(0, 40)}`,
              ...(approval.transport?.kind === 'stdio'
                ? {
                    transport: 'stdio' as const,
                    executableId: approval.transport.executableId,
                    isolationProfile: approval.transport.isolationProfile
                  }
                : { transport: 'streamable-http' as const, endpoint: approval.url }),
              authorizationPolicyRef: `${approval.id}:${approval.revision}`,
              discoverySchemaDigest: interfaceSchemaDigest,
              allowedMethods: operations
            }
          }
        });
      }
    }

    projections.sort(
      (left, right) =>
        left.view.packageKey.localeCompare(right.view.packageKey) ||
        left.view.componentKey.localeCompare(right.view.componentKey) ||
        left.view.installationHandle.localeCompare(right.view.installationHandle)
    );
    return projections;
  }

  private visibleTo(
    audience: PluginAudience,
    scopeKind: 'tenant' | 'workspace' | 'user',
    scopeId: string | null
  ): boolean {
    if (audience.includeAllScopes || scopeKind === 'tenant') return true;
    if (scopeKind === 'user') return scopeId === audience.userId;
    return scopeId !== null && audience.workspaceIds.includes(scopeId);
  }
}
