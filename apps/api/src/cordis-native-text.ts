import { executeAdmittedNativeTool } from './cordis-native-services.js';
import { createHash } from 'node:crypto';
import {
  AgentPlatformError,
  pluginDefinitionDigest,
  type AgentPluginView,
  type PluginCatalog,
  type PluginAudience,
  type PluginBinder,
  type PluginBinding,
  type PackageProviderSelection,
  type PackageProviderSourceResolver,
  type PackageProviderSource
} from '@keeco/plugins/agents';
import type { PluginAuthority, PluginOperationExecutor } from '@keeco/agent-runtime';
import type { HarnessBootstrap, InstallationLifecycleSurface } from '@keeco/execution-plane';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';
import { ToolCallId } from '@keeco/harness/runtime/types';
import type { Pool } from 'pg';
import {
  TEXT_CONTENT_DIGEST,
  TEXT_PACKAGE_DIGEST,
  TEXT_PACKAGE_VERSION,
  TEXT_TOOL_NAME
} from './first-party-text-package.js';

import { nativeCapability, nativePluginKey, ownedNativePlugin } from './cordis-native-executor.js';
import type { BundleSession } from './bundle-session.js';
import type { CatalogInstallations } from './session-catalog/installations.js';

const hash = (value: unknown) =>
  `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
export interface NativeTextOptions {
  lifecycle: InstallationLifecycleSurface;
  bootstrap: HarnessBootstrap;
  pool: Pool;
}

/** Read the current process owner, not a previous process's active DB row. */
export async function ownedNativeText(options: NativeTextOptions, tenantId: string, id: string) {
  const installation = await options.lifecycle.store.findInstallation(tenantId, id);
  if (
    !installation ||
    installation.revokedAt ||
    installation.scopeKind !== 'tenant' ||
    installation.desiredState !== 'enabled'
  )
    return null;
  const pkg = await options.lifecycle.store.findPackage(tenantId, installation.packageId);
  if (
    !pkg ||
    pkg.sourceNamespace !== 'keeco' ||
    pkg.packageKey !== 'text-tools' ||
    pkg.version !== TEXT_PACKAGE_VERSION ||
    pkg.digest !== TEXT_PACKAGE_DIGEST ||
    pkg.contentDigest !== TEXT_CONTENT_DIGEST ||
    pkg.trust !== 'trusted' ||
    pkg.status !== 'available'
  )
    return null;
  const generation = options.bootstrap.installationGeneration(id);
  const snapshot = generation?.snapshot(false);
  if (
    !generation ||
    snapshot?.state !== 'active' ||
    snapshot.admissionClosed ||
    !snapshot.entries.some(
      (e) => e.id === 'keeco-text-tools' && e.name === '@keeco/text-tools' && e.active
    )
  )
    return null;
  const association = await options.pool.query(
    `SELECT 1 FROM plugin_instance_associations a
     JOIN plugin_installations i ON i.id=a.installation_id
     WHERE i.id=$1 AND i.tenant_id=$2 AND i.effective_version=$3 AND a.effective_version=i.effective_version AND i.desired_state='enabled'
       AND a.owner_id=$4 AND a.generation_id=$5 AND a.publication_id=$6 AND a.state='active'
       AND EXISTS (SELECT 1 FROM plugin_management_operations op WHERE op.installation_id=i.id
         AND op.result_kind='applied' AND op.settled_at IS NOT NULL AND op.outcome->>'effectivePublicationId'=$6)`,
    [
      id,
      tenantId,
      installation.effectiveVersion ?? installation.controlVersion,
      options.bootstrap.ownerId,
      generation.id,
      generation.publicationId
    ]
  );
  if (!association.rowCount) return null;
  return { installation, pkg, generation };
}
const inputSchema = {
  type: 'object',
  properties: { text: { type: 'string', maxLength: 100000 } },
  required: ['text'],
  additionalProperties: false
};

/** A narrow first-party bridge into the existing governed Run/Call target.
 * Executes the real Cordis ToolRuntime under the sealed publication's lease. */
export function nativeTextExecutor(options: NativeTextOptions): PluginOperationExecutor {
  return {
    pluginKey: 'text-tools',
    version: TEXT_PACKAGE_VERSION,
    description: '通过已授权的 Cordis 文本插件规范化 Unicode、空白和大小写。',
    inputSchema,
    operations: [
      {
        name: TEXT_TOOL_NAME,
        sideEffect: 'none',
        async handler(context) {
          const pin = context.installation;
          const owned = pin
            ? await ownedNativeText(
                options,
                context.invocation.principal.tenantId,
                pin.installationId
              )
            : null;
          if (
            !owned ||
            !pin ||
            pin.installationControlVersion !==
              (owned.installation.effectiveVersion ?? owned.installation.controlVersion) ||
            pin.packageDigest !== owned.pkg.digest ||
            pin.packageVersion !== owned.pkg.version ||
            pin.packageKey !== owned.pkg.packageKey ||
            context.invocation.tool?.publicationId !== owned.generation.publicationId
          )
            throw new Error('native_plugin_binding_changed');
          if (
            Object.keys(context.input).some((key) => key !== 'text' && key !== 'operation') ||
            typeof context.input['text'] !== 'string' ||
            context.input['text'].length > 100000
          )
            throw new Error('native_plugin_input_invalid');
          const lease = await options.bootstrap.acquire({
            generationId: owned.generation.id,
            publicationId: owned.generation.publicationId,
            bindingId: context.invocation.bindingDigest!,
            kind: 'tool'
          });
          try {
            const signals = [
              lease.cancellation.signal,
              ...(context.signal ? [context.signal] : [])
            ];
            const signal = AbortSignal.any(signals);
            signal.throwIfAborted();
            const tools = owned.generation.internalContext().get('tools') as ToolRuntime;
            const result = await executeAdmittedNativeTool(
              tools,
              {
                tenantId: context.invocation.principal.tenantId,
                installationId: pin.installationId,
                publicationId: owned.generation.publicationId
              },
              {
                callId: ToolCallId(context.invocation.callId),
                name: TEXT_TOOL_NAME,
                arguments: { text: context.input['text'] },
                signal
              }
            );
            if (
              result.isError ||
              !result.value ||
              typeof result.value !== 'object' ||
              Array.isArray(result.value)
            )
              throw new Error('native_plugin_execution_failed');
            return result.value as Record<string, unknown>;
          } finally {
            await lease.release();
          }
        }
      }
    ]
  };
}

/** Exact provider projection for selectable native Cordis entries. Office
 * stays behind its real Cordis owner; protocol records are not plugin rows. */
export class CordisNativeCatalog
  implements PluginCatalog, PackageProviderSourceResolver, PluginBinder
{
  constructor(
    private readonly options: NativeTextOptions,
    private readonly fallback:
      (PluginCatalog & PackageProviderSourceResolver & PluginBinder) | null,
    private readonly bundles?: BundleSession | null
  ) {}
  private async projections(
    audience: Pick<PluginAudience, 'tenantId' | 'userId'>,
    read?: CatalogInstallations
  ) {
    const result: { view: AgentPluginView; source: PackageProviderSource }[] = [];
    const sources: {
      owned: NonNullable<Awaited<ReturnType<typeof ownedNativePlugin>>>;
      legacy: boolean;
    }[] = [];
    for (const installation of await this.options.lifecycle.store.listInstallations(
      audience.tenantId
    )) {
      const owned = await ownedNativePlugin(this.options, audience.tenantId, installation.id);
      if (owned)
        sources.push({
          owned,
          legacy: !!(await ownedNativeText(this.options, audience.tenantId, installation.id))
        });
    }
    if (this.bundles) {
      const actor = {
        tenantId: audience.tenantId,
        subjectId: audience.userId,
        subjectKind: 'user' as const
      };
      const service = this.bundles.options.service;
      const bundles = read
        ? await read.read(service, actor, false, 'bundle-host')
        : await service.listInstallations(actor, 'bundle-host');
      for (const row of bundles) {
        const owned = await this.bundles.owned(actor, row.installation.id);
        if (owned) sources.push({ owned, legacy: false });
      }
    }
    for (const { owned, legacy } of sources) {
      const { installation } = owned;
      const capability = nativeCapability(this.options, installation.id);
      if (!capability) continue;
      const pluginKey = legacy ? 'text-tools' : nativePluginKey(installation.id);
      const operations = legacy ? [TEXT_TOOL_NAME] : capability.operations.map((op) => op.name);
      const interfaceSchemaDigest = legacy
        ? hash({ inputSchema, operations })
        : capability.schemaDigest;
      const definitionRevisionDigest = pluginDefinitionDigest({
        key: pluginKey,
        interfaceSchemaDigest,
        operations
      });
      const projectionDigest = hash({
        installationId: installation.id,
        controlVersion: installation.effectiveVersion ?? installation.controlVersion,
        packageDigest: owned.pkg.digest,
        publicationId: owned.generation.publicationId,
        interfaceSchemaDigest
      });
      const policyReceiptDigest = hash({
        installationId: installation.id,
        controlVersion: installation.effectiveVersion ?? installation.controlVersion,
        scopeKind: installation.scopeKind,
        operations
      });
      const view: AgentPluginView = {
        installationHandle: installation.id,
        packageKey: owned.pkg.packageKey,
        packageVersion: owned.pkg.version,
        pluginKey,
        displayName: legacy ? '文本规范化' : owned.pkg.packageKey,
        description: legacy
          ? '原生 Cordis 插件，按安装配置规范化 Unicode、空白和大小写。'
          : capability.operations.map((op) => op.description).join('；'),
        projectionDigest,
        policyReceiptDigest,
        componentKey: legacy ? 'keeco-text-tools' : 'cordis-tools',
        componentKind: 'builtin',
        definitionRevisionDigest,
        interfaceSchemaDigest,
        operations,
        protocol: 'builtin'
      };
      result.push({
        view,
        source: {
          providerKind: 'package',
          installationHandle: installation.id,
          projectionDigest,
          componentKey: view.componentKey,
          pluginKey: view.pluginKey,
          definitionRevisionDigest,
          interfaceSchemaDigest,
          operations,
          protocol: 'builtin',
          policyDigest: policyReceiptDigest,
          endpoint: `builtin:${pluginKey}`,
          mcp: null
        }
      });
    }
    return result;
  }
  async listPlugins(audience: PluginAudience, limit: number, read?: CatalogInstallations) {
    if (!Number.isSafeInteger(limit) || limit < 0)
      throw new AgentPlatformError(
        'plugin_catalog_query_invalid',
        'Plugin catalog query is invalid.'
      );
    const views = [
      ...(this.fallback ? await this.fallback.listPlugins(audience, 0) : []),
      ...(await this.projections(audience, read)).map((p) => p.view)
    ].sort(
      (a, b) =>
        a.pluginKey.localeCompare(b.pluginKey) ||
        a.installationHandle.localeCompare(b.installationHandle)
    );
    return limit ? views.slice(0, limit) : views;
  }
  async resolvePackageProviderSource(
    actor: { tenantId: string; userId: string },
    selection: PackageProviderSelection
  ) {
    const projection = (await this.projections(actor)).find(
      (p) => p.view.installationHandle === selection.installationHandle
    );
    if (!projection) {
      if (this.fallback) return this.fallback.resolvePackageProviderSource(actor, selection);
      throw new AgentPlatformError('plugin_provider_revoked', 'Cordis plugin is not active.');
    }
    if (
      projection.view.componentKey !== selection.componentKey ||
      projection.view.projectionDigest !== selection.projectionDigest ||
      projection.view.definitionRevisionDigest !== selection.definitionRevisionDigest
    )
      throw new AgentPlatformError(
        'plugin_provider_conflict',
        'Cordis plugin publication changed before binding.'
      );
    return structuredClone(projection.source);
  }
  async bindPlugin(actor: { tenantId: string; userId: string }, binding: PluginBinding) {
    const projection = (await this.projections(actor)).find(
      (p) => p.view.installationHandle === binding.installationHandle
    );
    if (!projection) {
      if (this.fallback) return this.fallback.bindPlugin(actor, binding);
      throw new AgentPlatformError(
        'plugin_resolution_binding_conflict',
        'Cordis plugin is not active.'
      );
    }
    const { view, source } = projection;
    if (
      view.componentKey !== binding.componentKey ||
      view.pluginKey !== binding.pluginKey ||
      view.projectionDigest !== binding.projectionDigest ||
      view.policyReceiptDigest !== binding.policyReceiptDigest ||
      view.interfaceSchemaDigest !== binding.descriptorDigest ||
      source.endpoint !== binding.endpoint ||
      source.protocol !== binding.protocol ||
      !binding.allowedOperations.every((op) => view.operations.includes(op))
    )
      throw new AgentPlatformError(
        'plugin_resolution_binding_conflict',
        'Cordis plugin binding changed before sealing.'
      );
  }
}

/** Admission/dispatch read adapter. Legacy observed_state is not written or
 * trusted for native entries: liveness is proven by the actual Cordis owner. */
export function cordisPluginAuthority(
  base: PluginAuthority,
  options: NativeTextOptions
): PluginAuthority {
  return {
    listPackages: (tenant) => base.listPackages(tenant),
    async listInstallations(tenant) {
      const packages = await options.lifecycle.store.listPackages(tenant);
      const nativeIds = new Set(
        packages
          .filter((pkg) => Array.isArray(pkg.manifest?.['entries']) && pkg.contentDigest)
          .map((pkg) => pkg.id)
      );
      const rows = await base.listInstallations(tenant);
      return Promise.all(
        rows.map(async (row) =>
          nativeIds.has(row.packageId)
            ? {
                ...row,
                observedState: (await ownedNativePlugin(options, tenant, row.id))
                  ? 'active'
                  : 'installed'
              }
            : row
        )
      );
    }
  };
}
