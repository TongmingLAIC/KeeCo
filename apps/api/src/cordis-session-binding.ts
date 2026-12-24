import type { CordisPluginDocument } from './cordis-plugin-catalog.js';
import type { BundleSession } from './bundle-session.js';
import type { SessionPluginSelection } from '@keeco/contracts';
import {
  executorSealFacts,
  type BoundTool,
  type ExecutionPrincipal,
  type ExecutionTarget
} from '@keeco/agent-runtime';
import type { NativeTextOptions } from './cordis-native-text.js';
import { nativeCapability, nativePluginKey, ownedNativePlugin } from './cordis-native-executor.js';
import { sessionModuleTools, type CordisCatalogReader } from './cordis-plugin-views.js';
import {
  assertLiteralCompositionConfig,
  type Composition,
  type PluginRegistration
} from '@keeco/plugins';
import { offeredInSession } from '@keeco/execution-plane';
import { Inject } from '@keeco/cordis';
import type { Plugin } from '@keeco/plugin-metadata';
import { localizedAssetField, sessionPluginSelectionKey } from '@keeco/contracts';
import type { BoundSessionPlugin } from '@keeco/agent-runtime';
import type { StandardMcpSession } from './standard-mcp-session.js';

/** Import only through the installation's existing digest-locked resolver. */
export async function nativeSessionModule(
  generation: NonNullable<ReturnType<NativeTextOptions['bootstrap']['installationGeneration']>>,
  id: string,
  metadataOnly = false
) {
  const entry = generation.mountedEntries().find((row) => row.id === id && !row.disabled);
  if (!entry) throw new Error('Cordis installation entry unavailable');
  const loaded = metadataOnly
    ? generation.preparedModule(entry.name)
    : await generation.spec.moduleResolver.import(entry.name);
  if (!loaded) throw new Error('Prepared Cordis entry unavailable');
  const module = (
    loaded && typeof loaded === 'object' && 'default' in loaded ? loaded.default : loaded
  ) as Plugin;
  const plugin = module.session?.plugin ?? module;
  const config = module.session?.config ?? entry.config;
  assertLiteralCompositionConfig(config);
  return {
    name: entry.name,
    plugin,
    sessionFacet: !!module.session,
    ...(config !== undefined ? { config } : {})
  };
}

export async function resolveSealedSessionModule(
  entry: BoundSessionPlugin,
  application: Composition,
  options: Pick<NativeTextOptions, 'bootstrap'> | null
): Promise<PluginRegistration> {
  if (entry.native) {
    const generation = options?.bootstrap.host.generation(entry.native.generationId);
    if (!generation || generation.publicationId !== entry.version || generation.state !== 'active')
      throw new Error('Sealed Cordis installation generation unavailable');
    return { ...(await nativeSessionModule(generation, entry.native.entryId)), id: entry.entry.id };
  }
  const registration = application.sessionRegistration(entry.entry.id);
  if (!registration) throw new Error('Sealed Cordis plugin unavailable');
  return registration;
}

type SessionComposition = { tools: BoundTool[]; composition: BoundSessionPlugin[] };

/** Capture the same public identity as the selector once per selected plugin. */
export function withSessionPluginProducts(
  resolved: SessionComposition,
  products: ReadonlyMap<string, CordisPluginDocument['product']>
): SessionComposition {
  if (!products.size) return resolved;
  const remaining = new Map(products);
  function takeProduct(selection?: SessionPluginSelection) {
    if (!selection) return {};
    const key = sessionPluginSelectionKey(selection);
    const product = remaining.get(key);
    if (!product) return {};
    remaining.delete(key);
    const language = product.i18n?.defaultLocale;
    return {
      sessionPluginProduct: {
        sourceNamespace: product.sourceNamespace,
        packageKey: product.packageKey,
        name: localizedAssetField(product, 'name', language),
        summary: localizedAssetField(product, 'summary', language).slice(0, 2048),
        publisher: product.publisher,
        ...(product.icon && product.icon.length <= 48 * 1024 ? { icon: product.icon } : {})
      }
    };
  }
  return {
    composition: resolved.composition.map((row) => ({ ...row, ...takeProduct(row.selection) })),
    tools: resolved.tools.map((tool) => ({ ...tool, ...takeProduct(tool.sessionPlugin) }))
  };
}

/** Resolve a session composition independently from its optional tool projection. */
export async function resolveSessionPluginComposition(
  options: NativeTextOptions | null,
  targets: readonly ExecutionTarget[],
  principal: ExecutionPrincipal,
  selections: readonly SessionPluginSelection[],
  catalog: CordisCatalogReader,
  application: Composition,
  standardMcp?: Pick<StandardMcpSession, 'handles' | 'compose'> | null,
  bundles?: Pick<BundleSession, 'handles' | 'compose'> | null,
  resolveConfig?: (
    selection: Extract<SessionPluginSelection, { cordis: unknown }>,
    config: unknown
  ) => Promise<unknown>,
  metadataOnly = false
): Promise<SessionComposition> {
  if (principal.subject.kind !== 'user') throw new Error('Session composition requires a user');
  if (!selections.length) return { tools: [], composition: [] };
  if (new Set(selections.map(sessionPluginSelectionKey)).size !== selections.length)
    throw new Error('Duplicate Cordis composition entries');
  let documents: readonly CordisPluginDocument[] | undefined;
  const selectedProducts = new Map<string, CordisPluginDocument['product']>();
  const composition: BoundSessionPlugin[] = [];
  const plugins = new Map<BoundSessionPlugin, Plugin>();
  const add = (row: BoundSessionPlugin, plugin: Plugin) => {
    composition.push(row);
    plugins.set(row, plugin);
  };
  const mcpTools: BoundTool[] = [];
  const moduleSelections: SessionPluginSelection[] = [];
  for (const selection of selections) {
    if (
      bundles &&
      (await bundles.handles(
        {
          tenantId: principal.tenantId,
          subjectId: principal.subject.id,
          subjectKind: principal.subject.kind
        },
        selection
      ))
    ) {
      const projected = await bundles.compose(principal, selection);
      if (projected.product)
        selectedProducts.set(sessionPluginSelectionKey(selection), projected.product);
      mcpTools.push(...projected.tools);
      composition.push(...projected.composition);
      continue;
    }

    // An installed Bundle was resolved by its owner above. Only the remaining
    // selections need the discovery catalog and its public product identities.
    documents ??= await catalog({ tenantId: principal.tenantId, userId: principal.subject.id });
    if (
      standardMcp &&
      (await standardMcp.handles(
        { tenantId: principal.tenantId, userId: principal.subject.id },
        selection
      ))
    ) {
      mcpTools.push(...(await standardMcp.compose(principal, selection)));
      continue;
    }
    moduleSelections.push(selection);
    if (!('cordis' in selection)) {
      if (!options) throw new Error('Installed Cordis plugins are unavailable on this host');
      const owned = await ownedNativePlugin(options, principal.tenantId, selection.installationId);
      if (
        !owned ||
        !documents.some(
          (row) => row.native?.installationId === selection.installationId && row.sessionExecution
        )
      )
        throw new Error('Cordis installation unavailable');
      for (const entry of owned.generation.mountedEntries().filter((row) => !row.disabled)) {
        const registration = await nativeSessionModule(owned.generation, entry.id);
        // An installation's tools and events already execute in its pinned generation.
        // Only an explicit session export should mount another Fiber in the conversation.
        if (!registration.sessionFacet) continue;
        add(
          {
            selection: structuredClone(selection),
            version: owned.generation.publicationId,
            native: {
              installationId: selection.installationId,
              generationId: owned.generation.id,
              entryId: entry.id
            },
            // This is a local Loader instance key, not a stored entity identity.
            entry: {
              id: `installed-${selection.installationId}-${entry.id}`,
              name: registration.name
            },
            inject: Object.keys(Inject.resolve(registration.plugin.inject)),
            provide:
              typeof registration.plugin.provide === 'string'
                ? [registration.plugin.provide]
                : [...(registration.plugin.provide ?? [])]
          },
          registration.plugin
        );
      }
      continue;
    }
    const document = documents.find(
      (row) =>
        row.product.sourceNamespace === selection.cordis.sourceNamespace &&
        row.product.packageKey === selection.cordis.packageKey
    );
    const description = document?.sessionModule;
    const version = document?.sessionExecution?.version;
    const registration = description && application.sessionRegistration(description.entryId);
    if (!description || !version || !registration)
      throw new Error('Cordis session module unavailable');
    const requested = selection.config ?? registration.config ?? {};
    const config = resolveConfig ? await resolveConfig(selection, requested) : requested;
    assertLiteralCompositionConfig(config);
    if (!metadataOnly && registration.plugin.Config) {
      const result = await registration.plugin.Config['~standard'].validate(config);
      if (result.issues) throw new Error('Cordis plugin configuration invalid');
    } else if (
      !metadataOnly &&
      !registration.plugin.Config &&
      Object.keys(config as object).length
    ) {
      throw new Error('Cordis plugin does not declare session configuration');
    }
    add(
      {
        selection: structuredClone(selection),
        version,
        entry: { id: description.entryId, name: description.name, config: structuredClone(config) },
        provide: [...description.provide],
        inject: [...description.inject]
      },
      registration.plugin
    );
  }
  const providers = new Map<string, string>();
  if (new Set(mcpTools.map((tool) => tool.capability)).size !== mcpTools.length)
    throw new Error('同一个 MCP 插件的多个安装不能同时加入当前会话。');
  for (const row of composition)
    for (const service of row.provide) {
      if (providers.has(service))
        throw new Error(`Cordis service ${service} has multiple providers`);
      providers.set(service, row.entry.id);
    }
  for (const row of composition)
    for (const service of row.inject) {
      if (!providers.has(service) && !offeredInSession(plugins.get(row)).includes(service))
        throw new Error(`Cordis plugin ${row.entry.name} requires ${service}`);
    }
  const active = new Set<string>();
  const resolved = new Set<string>();
  const visit = (row: BoundSessionPlugin) => {
    if (resolved.has(row.entry.id)) return;
    if (active.has(row.entry.id)) throw new Error('Cordis plugin dependency cycle');
    active.add(row.entry.id);
    for (const service of row.inject) {
      const provider = composition.find(
        (candidate) => candidate.entry.id === providers.get(service)
      );
      if (provider) visit(provider);
    }
    active.delete(row.entry.id);
    resolved.add(row.entry.id);
  };
  composition.forEach(visit);
  const tools = await resolveSessionPlugins(
    options,
    targets,
    principal,
    moduleSelections,
    async () => documents ?? []
  );
  for (const { sessionExecution, product } of documents ?? []) {
    if (sessionExecution)
      selectedProducts.set(sessionPluginSelectionKey(sessionExecution.selection), product);
  }
  return withSessionPluginProducts(
    { composition, tools: [...tools, ...mcpTools] },
    selectedProducts
  );
}

export async function resolveSessionPlugins(
  options: NativeTextOptions | null,
  targets: readonly ExecutionTarget[],
  principal: ExecutionPrincipal,
  selections: readonly SessionPluginSelection[],
  catalog?: CordisCatalogReader
): Promise<BoundTool[]> {
  if (principal.subject.kind !== 'user')
    throw new Error('Interactive plugin selection requires a user');
  const result: BoundTool[] = [];
  const documents = catalog
    ? await catalog({ tenantId: principal.tenantId, userId: principal.subject.id })
    : [];
  for (const selection of selections) {
    if ('cordis' in selection) {
      const document = documents.find(
        (entry) =>
          entry.product.sourceNamespace === selection.cordis.sourceNamespace &&
          entry.product.packageKey === selection.cordis.packageKey &&
          entry.sessionModule
      );
      const live = document?.sessionExecution;
      if (
        !document ||
        !live?.version ||
        new Set(selection.operations).size !== selection.operations.length ||
        selection.operations.some((operation) => !live.selection.operations.includes(operation))
      )
        throw new Error('Cordis session adapter unavailable');
      const capabilities = document.sessionModule!.capabilities.flatMap((id) => {
        const capability = targets.map((target) => target.describeCapability?.(id)).find(Boolean);
        return capability ? [capability] : [];
      });
      for (const { capability, operations, selections: available } of sessionModuleTools(
        document,
        capabilities
      )) {
        const selected = available.filter((operation) => selection.operations.includes(operation));
        if (!selected.length) continue;
        result.push({
          sessionPlugin: selection,
          capability: capability.id,
          capabilityVersion: capability.version,
          operations: operations.filter((operation) =>
            selected.includes(`${capability.id}#${operation}`)
          ),
          ...executorSealFacts(targets, capability),
          plugin: null,
          cordis: {
            ...selection.cordis,
            version: live.version,
            selectionOperations: [...selection.operations]
          }
        });
      }
      continue;
    }
    if (
      catalog &&
      !documents.some((document) => {
        const live = document.sessionExecution?.selection;
        return (
          live &&
          'installationId' in live &&
          live.installationId === selection.installationId &&
          selection.operations.every((operation) => live.operations.includes(operation))
        );
      })
    )
      throw new Error('Selected installation unavailable in catalog');
    if (!options) throw new Error('Installed Cordis plugins are unavailable on this host');
    const owned = await ownedNativePlugin(options, principal.tenantId, selection.installationId);
    const native = nativeCapability(options, selection.installationId);
    if (owned && !selection.operations.length) continue;
    if (
      !owned ||
      !native ||
      native.generation.id !== owned.generation.id ||
      new Set(selection.operations).size !== selection.operations.length ||
      selection.operations.some((op) => !native.operations.some((v) => v.name === op))
    )
      throw new Error('Native plugin or selected operation unavailable');
    // New runs follow the installation's effective version. The browser's
    // observed controlVersion may predate an update; it is not a version pin.
    // The resulting binding seals this generation for the lifetime of the run.
    const capabilityId = `plugin.${nativePluginKey(selection.installationId)}`;
    const capability = targets.map((t) => t.describeCapability?.(capabilityId)).find(Boolean);
    if (!capability) throw new Error('Native plugin executor unavailable');
    result.push({
      sessionPlugin: selection,
      capability: capabilityId,
      capabilityVersion: capability.version,
      operations: [...selection.operations],
      publicationId: owned.generation.publicationId,
      ...executorSealFacts(targets, capability),
      plugin: {
        installationId: owned.installation.id,
        installationControlVersion:
          owned.installation.effectiveVersion ?? owned.installation.controlVersion,
        packageKey: owned.pkg.packageKey,
        packageVersion: owned.pkg.version,
        packageDigest: owned.pkg.digest
      }
    });
  }
  return result;
}
