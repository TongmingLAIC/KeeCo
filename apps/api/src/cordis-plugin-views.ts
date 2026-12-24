import type { ToolCapability } from '@keeco/agent-runtime';
import { assetLocalization, projectAssetLocalization } from '@keeco/contracts';
import type { AgentPluginView } from '@keeco/agent-platform';
import { sealedComponent } from './standard-plugin-catalog-entry.js';
import { createHash } from 'node:crypto';
import { cordisDisplayDocument, type CordisPluginDocument } from './cordis-plugin-catalog.js';
import { bundledPluginUsageDocumentation } from './bundled-plugin-documentation.js';
import { onlinePluginConfigurationKey } from './plugin-online-configuration.js';

export type CordisCatalogReader = (actor: {
  tenantId: string;
  userId: string;
}) => Promise<readonly CordisPluginDocument[]>;
export const cordisIdentity = (document: CordisPluginDocument) =>
  `cordis:${document.product.sourceNamespace}:${document.product.packageKey}${document.native ? `:${document.native.installationId}` : ''}`;

/** Same plugin-owned declaration drives discovery, sealing and scope loading. */
export function sessionModuleTools(
  document: CordisPluginDocument,
  capabilities: readonly ToolCapability[]
) {
  return (document.sessionModule?.capabilities ?? []).flatMap((id) => {
    const capability = capabilities.find((item) => item.id === id);
    if (!capability) return [];
    const properties = capability.inputSchema?.['properties'] as
      Record<string, unknown> | undefined;
    const operation = properties?.['operation'] as { enum?: unknown } | undefined;
    const operations = Array.isArray(operation?.enum)
      ? operation.enum.filter((value): value is string => typeof value === 'string')
      : [];
    return [
      {
        capability,
        operations,
        selections: operations.length ? operations.map((op) => `${id}#${op}`) : [id]
      }
    ];
  });
}

function operationDisplay({ operation, summary, i18n }: NonNullable<ToolCapability['display']>) {
  if (!i18n) return { operation, summary };
  const translations = Object.fromEntries(
    Object.entries(i18n.translations).map(([locale, messages]) => [
      locale,
      Object.fromEntries(
        Object.entries(messages).filter(([field]) => field === 'operation' || field === 'summary')
      )
    ])
  );
  return { operation, summary, i18n: { defaultLocale: i18n.defaultLocale, translations } };
}

/** One admission projection shared by shop, chooser and submission. A loaded
 * service is not by itself a callable tool or an installation grant. */
export function withSessionExecutions(
  documents: readonly CordisPluginDocument[],
  views: readonly AgentPluginView[],
  capabilities: readonly ToolCapability[] = []
): CordisPluginDocument[] {
  return documents.map((document) => {
    let sessionExecution: CordisPluginDocument['sessionExecution'];
    if (document.context.health === 'available' && document.context.configuration !== 'required') {
      if (document.sessionModule) {
        const tools = sessionModuleTools(document, capabilities);
        if (tools.length === document.sessionModule.capabilities.length)
          sessionExecution = {
            selection: {
              cordis: {
                sourceNamespace: document.product.sourceNamespace,
                packageKey: document.product.packageKey
              },
              operations: tools.flatMap((tool) => tool.selections)
            },
            operationDisplays: new Map(
              tools.flatMap(({ capability, operations }) =>
                !operations.length && capability.display
                  ? [[capability.id, operationDisplay(capability.display)] as const]
                  : []
              )
            ),
            version: createHash('sha256')
              .update(
                JSON.stringify({
                  release: document.release?.releaseDigest,
                  // Form help is presentation metadata, not an executable binding.
                  module: Object.fromEntries(
                    Object.entries(document.sessionModule).filter(([key]) => key !== 'configSchema')
                  ),
                  tools: tools.map(({ capability }) => ({
                    id: capability.id,
                    version: capability.version,
                    schema: capability.inputSchema
                  }))
                })
              )
              .digest('hex')
          };
      } else if (document.native) {
        const execution = cordisExecutionView(document, views);
        if (document.native)
          sessionExecution = {
            selection: {
              installationId: document.native.installationId,
              controlVersion: document.native.effectiveVersion ?? document.native.controlVersion,
              operations: [...(execution?.operations ?? [])]
            }
          };
      }
    }
    return {
      ...document,
      sessionExecution,
      context: {
        ...document.context,
        admission: sessionExecution
          ? 'session_available'
          : document.native || document.sessionModule
            ? 'session_unavailable'
            : 'platform_service'
      }
    };
  });
}

/** Installed Cordis packages project their registered execution contracts. */
export function cordisExecutionView(
  document: CordisPluginDocument,
  views: readonly AgentPluginView[]
) {
  const installationId = document.sessionInstallation?.id ?? document.native?.installationId;
  return document.context.health === 'available' && installationId
    ? views.find(
        (view) => view.installationHandle === installationId && view.protocol === 'builtin'
      )
    : undefined;
}

export function cordisSessionItems(
  documents: readonly CordisPluginDocument[],
  views: readonly AgentPluginView[] = []
) {
  return documents.map((document) => {
    const execution = cordisExecutionView(document, views);
    const selection =
      document.sessionExecution?.selection ??
      (document.context.admission === undefined && execution && document.native
        ? {
            installationId: document.native.installationId,
            controlVersion: document.native.effectiveVersion ?? document.native.controlVersion,
            operations: execution.operations
          }
        : undefined);
    const selectable = !!selection;
    const ready = document.context.health === 'available';
    const required = document.context.configuration === 'required';
    const documentationFiles =
      document.product.publisherOrigin === 'first-party'
        ? bundledPluginUsageDocumentation(document.product.packageKey)
        : document.documentationFiles;
    return {
      id: document.sessionInstallation?.id ?? execution?.pluginKey ?? cordisIdentity(document),
      cordisIdentity: cordisIdentity(document),
      cordisDocument: cordisDisplayDocument(document),
      ...(document.lifecycle ? { lifecycle: document.lifecycle } : {}),
      ...(documentationFiles?.length ? { documentationFiles } : {}),
      selection,
      at: document.at === true,
      ...(document.sessionExecution?.browserStartUrl
        ? { browserStartUrl: document.sessionExecution.browserStartUrl }
        : {}),
      ...(document.sessionExecution?.defaultForSession ? { defaultForSession: true } : {}),
      composition: document.sessionModule
        ? {
            entryId: document.sessionModule.entryId,
            name: document.sessionModule.name,
            inject: document.sessionModule.inject,
            provide: document.sessionModule.provide,
            configurable: document.sessionModule.configurable,
            ...(document.sessionModule.configSchema
              ? { configSchema: document.sessionModule.configSchema }
              : {}),
            config: document.sessionModule.config
          }
        : undefined,
      installationHandle:
        document.sessionInstallation?.id ??
        document.native?.installationId ??
        execution?.installationHandle,
      ...(document.sessionInstallation
        ? {
            installationControlVersion: document.sessionInstallation.controlVersion,
            configurationScope: document.sessionInstallation.scopeKind
          }
        : {}),
      ...(document.native
        ? {
            installationControlVersion:
              document.native.effectiveVersion ?? document.native.controlVersion
          }
        : {}),
      ...(document.native ? { configurationScope: 'tenant' as const } : {}),
      enterpriseProvided: document.product.distributionSource === 'enterprise',
      packageKey: document.product.packageKey,
      pluginKey: execution?.pluginKey ?? document.product.packageKey,
      contract: 'cordis.plugin',
      category: 'plugin',
      ...(document.product.icon ? { icon: document.product.icon } : {}),
      ...projectAssetLocalization(document.product, { description: 'summary' }),
      name:
        assetLocalization(document.product).name ??
        assetLocalization({ name: document.product.name }).name ??
        '',
      summary:
        assetLocalization(document.product).summary ??
        assetLocalization({ summary: document.product.summary }).summary ??
        {},
      providerName: document.product.publisher,
      availability: selectable ? ('ready' as const) : ('unavailable' as const),
      configurationRequired: required,
      configurationStatus: document.native
        ? document.native.desiredState === 'enabled'
          ? ('active' as const)
          : ('disabled' as const)
        : required
          ? ('unconfigured' as const)
          : ('not_required' as const),
      configurationSource: document.native ? ('tenant' as const) : ('none' as const),
      configurationRevision: execution?.projectionDigest ?? document.release?.releaseDigest ?? '',
      selectable,
      removable: false,
      statusDetail:
        selectable && document.sessionExecution?.defaultForSession
          ? '已内置于普通会话，无需加入组合。'
          : selectable
            ? '可加入会话组合；新任务使用当前版本和配置，进行中的任务保留原组合。'
            : document.lifecycle?.action === 'install'
              ? '尚未安装；安装并启用后可加入当前会话。'
              : document.lifecycle?.action === 'enable'
                ? '插件已停用；启用后可继续使用原有会话组合。'
                : required
                  ? '需要完成配置后才能使用。'
                  : document.context.admissionReason === 'enterprise_grant_required'
                    ? '当前企业未授权此账号在会话中使用该插件，请联系管理员。'
                    : document.context.admission === 'session_unavailable'
                      ? '会话执行能力尚未就绪。'
                      : ready
                        ? '此插件无需加入会话。'
                        : '插件暂无法使用。',
      abilities:
        selection?.operations.map((id) => {
          const display = document.sessionExecution?.operationDisplays?.get(id);
          return {
            id,
            kind: 'tool' as const,
            effect: 'execute' as const,
            ...(display && { display })
          };
        }) ?? [],
      surfaces: []
    };
  });
}

/** Browse rows deliberately have no provider digests/operations. The existing
 * authoring contract must never confuse an informational Fiber with a grant. */
export function cordisAgentItems(
  documents: readonly CordisPluginDocument[],
  views: readonly AgentPluginView[]
) {
  return documents.map((document) => {
    const execution = cordisExecutionView(document, views);
    return execution
      ? { ...execution, cordisIdentity: cordisIdentity(document), selectable: true }
      : {
          installationHandle: '',
          packageKey: document.product.packageKey,
          packageVersion: document.release?.version ?? '',
          pluginKey: cordisIdentity(document),
          ...projectAssetLocalization(document.product, { description: 'summary' }),
          displayName: document.product.name,
          description:
            assetLocalization(document.product).description ??
            assetLocalization({ description: document.product.summary }).description ??
            '',
          projectionDigest: '',
          policyReceiptDigest: '',
          componentKey: document.product.packageKey,
          componentKind: 'builtin',
          definitionRevisionDigest: '',
          interfaceSchemaDigest: '',
          operations: [],
          protocol: 'builtin',
          cordisIdentity: cordisIdentity(document),
          selectable: false
        };
  });
}

/** Run snapshots retain their exact sealed pins. Current metadata never
 * claims infrastructure was part of a historical execution closure. */
export function cordisSealedItems<
  T extends { installationHandle?: string; packageKey?: string; pluginKey?: string }
>(sealed: readonly T[], current: ReturnType<typeof cordisSessionItems>) {
  return sealed.flatMap((pin) => {
    const component = sealedComponent(pin.packageKey);
    const live = current.find(
      (item) =>
        (!!pin.installationHandle && item.installationHandle === pin.installationHandle) ||
        item.pluginKey === pin.pluginKey ||
        item.packageKey === pin.packageKey ||
        (component !== undefined && item.packageKey === component)
    );
    if (!live) return [];
    return [
      {
        ...live,
        ...pin,
        name: live.name,
        summary: live.summary,
        providerName: live.providerName,
        cordisIdentity: live.cordisIdentity,
        contract: live.contract,
        availability: 'unavailable' as const,
        selectable: false,
        removable: false,
        statusDetail: '本轮使用的插件。'
      }
    ];
  });
}

/** Compatibility installed-package view. Handles beginning with `cordis:`
 * identify composition-owned Fibers, not mutable DB installations. */
export function cordisInstalledPackage(document: CordisPluginDocument, tenantId: string) {
  const handle = cordisIdentity(document);
  return {
    ...(onlinePluginConfigurationKey(document)
      ? { onlineConfigurationKey: onlinePluginConfigurationKey(document) }
      : {}),
    installationHandle: document.native?.installationId ?? handle,
    operationHandle: '',
    managedBy: document.native ? 'cordis-native' : 'composition',
    ...(document.native ? { native: document.native } : {}),
    cordisDocument: cordisDisplayDocument(document),
    ...(document.documentationFiles ? { documentationFiles: document.documentationFiles } : {}),
    scope: { kind: 'tenant', tenantHandle: tenantId },
    installationState: document.context.installation,
    pluginKey: document.product.packageKey,
    pluginVersion: document.release?.version ?? '',
    ...projectAssetLocalization(document.product, { description: 'summary' }),
    name:
      assetLocalization(document.product).name ??
      assetLocalization({ name: document.product.name }).name ??
      '',
    displayName: document.product.name,
    description:
      assetLocalization(document.product).description ??
      assetLocalization({ description: document.product.summary }).description ??
      '',
    category: 'Cordis',
    developer: { name: document.product.publisher },
    pluginCount: 1,
    manifest: { entries: [{ name: document.product.packageKey }], cordis: true },
    manifestDigest: document.release?.releaseDigest ?? '',
    evidence: {
      releaseHandle: handle,
      managementReason:
        'Cordis 装配由运行组合或原生安装治理接口管理；此兼容视图不授予旧协议生命周期操作。'
    },
    activation: {
      status: document.context.health === 'available' ? 'active' : 'unavailable',
      plugins: [
        {
          key: document.product.packageKey,
          contract: 'cordis.service',
          operations: [],
          implementation: 'resource',
          policy: { defaultApproval: 'deny', operations: [] }
        }
      ]
    },
    createdBy: '',
    createdAt: document.release?.publishedAt ?? '1970-01-01T00:00:00.000Z'
  };
}
