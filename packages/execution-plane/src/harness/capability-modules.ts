import searchProviderEntries, {
  type SearchProvider
} from '@keeco/plugins/composition/bindings/search.provider';
import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
import { createDocumentContentStore } from '@keeco/document';
/**
 * Owner-mountable worker capability rows (handoff B01 consume-refactor).
 *
 * The published owner composition mounts each capability row ONCE from the
 * worker module table; `composeExecutionWorker` then consumes those single
 * instances (`providedCapabilities`) instead of constructing and mounting a
 * second copy. Construction happens here, before owner preparation, so every
 * dependency that only exists after mounting (the budget service's quota and
 * meter ports, the worker's memory/binding references) enters through
 * deferred holders the CLI binds the moment the real instances exist.
 */

import type { Plugin } from '@keeco/cordis';
import type { Pool } from 'pg';
import { postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import type { AppConfig } from '@keeco/config';
import { agentContextPlugin, type AgentContextService } from '@keeco/agent-context';
import { createDocumentPlugin, SqlDocumentStore, type DocumentService } from '@keeco/document';
import {
  SqlProviderStore,
  SqlWebSearchAudit,
  createWebSearchUsageAdapter,
  type WebSearchService
} from '@keeco/websearch';
import { createWebSearchPlugin } from '@keeco/websearch';
import { SqlUsageOutbox, WebUsageLedger } from '@keeco/usage';
import { SecretsBox } from '@keeco/secrets';
import {
  IdentityAuthorizationService,
  SqlIdentityAuditWriter,
  SqlIdentityStore,
  SqlIdentityTransactor,
  SqlRoleDirectoryStore
} from '@keeco/identity';
import { SqlModelCatalogStore } from '@keeco/model-gateway';
import { createBudgetPlugin, type BudgetHost } from '../budget-plugin.js';
import { createNativeAgentToolsPlugin } from '../native-agent-tools.js';
import type { AgentMemorySource } from '@keeco/plugins/composition/libraries/memory-source';
import type { MemoryCommands } from '@keeco/memory';
import { PgRunStore } from '@keeco/agent-runtime';
import type { ExecutionInstructionProvider, ExecutionTarget } from '@keeco/agent-runtime';
import { HistoricalRunContexts } from '../historical-run-contexts.js';
import {
  websearchTenantAuthorization,
  type TenantPermissionAuthority
} from './websearch-authorization.js';
const searchProvider = optionalProvider<SearchProvider>(searchProviderEntries, 'search.provider');

type BudgetOptions = Parameters<typeof createBudgetPlugin>[0];
type WebSearchOptions = Parameters<typeof createWebSearchPlugin>[0];
type NativeToolsOptions = Parameters<typeof createNativeAgentToolsPlugin>[0];

/**
 * The five mounted plugin constructors. The default sources are this
 * deployment's compiled-in factories; the archive-backed sources load the
 * SAME factories from a publication's pinned bytes, so a Worker restoring an
 * old release mounts the pinned plugin code, not whatever the current
 * process happens to have imported.
 */
export interface WorkerCapabilitySources {
  readonly createBudgetPlugin: (options: BudgetOptions) => ReturnType<typeof createBudgetPlugin>;
  readonly createDocumentPlugin: typeof createDocumentPlugin;
  readonly agentContextPlugin: typeof agentContextPlugin;
  readonly createWebSearchPlugin: (
    options: WebSearchOptions
  ) => ReturnType<typeof createWebSearchPlugin>;
  readonly createNativeAgentToolsPlugin: (
    options: NativeToolsOptions
  ) => ReturnType<typeof createNativeAgentToolsPlugin>;
}

/** This deployment's compiled-in capability constructors. */
export const currentWorkerCapabilitySources: WorkerCapabilitySources = {
  createBudgetPlugin,
  createDocumentPlugin,
  agentContextPlugin,
  createWebSearchPlugin,
  createNativeAgentToolsPlugin
};

/** Loads staged package module namespaces from a publication's pinned bytes. */
export interface WorkerCapabilityArchive {
  importModule(name: string): Promise<Record<string, unknown>>;
}

function archivedFn(
  module: Record<string, unknown>,
  exportName: string,
  packageName: string
): (...args: never[]) => unknown {
  const value = module[exportName];
  if (typeof value !== 'function')
    throw new Error(
      `Archived package ${packageName} does not export ${exportName}; the pinned bytes cannot build this capability row`
    );
  return value as (...args: never[]) => unknown;
}

/**
 * Build the capability sources from a publication's staged archived packages
 * (R07.4): every mounted plugin constructor comes from the pinned bytes, with
 * missing exports refused — never silently replaced by the current version.
 */
export async function archivedWorkerCapabilitySources(
  archive: WorkerCapabilityArchive
): Promise<WorkerCapabilitySources> {
  const [document, agentContext, websearch, executionPlane] = await Promise.all([
    archive.importModule('@keeco/document'),
    archive.importModule('@keeco/agent-context'),
    archive.importModule('@keeco/websearch'),
    archive.importModule('@keeco/execution-plane')
  ]);
  const agentContextPlugin = agentContext.agentContextPlugin;
  // Cordis plugins take the Plugin.Object definition form here (the same
  // shape the compiled-in table passes), not a callable.
  if (agentContextPlugin === null || typeof agentContextPlugin !== 'object')
    throw new Error(
      'Archived package @keeco/agent-context does not export agentContextPlugin; the pinned bytes cannot build this capability row'
    );
  return {
    createBudgetPlugin: archivedFn(
      executionPlane,
      'createBudgetPlugin',
      '@keeco/execution-plane'
    ) as WorkerCapabilitySources['createBudgetPlugin'],
    createDocumentPlugin: archivedFn(
      document,
      'createDocumentPlugin',
      '@keeco/document'
    ) as WorkerCapabilitySources['createDocumentPlugin'],
    agentContextPlugin: agentContextPlugin as WorkerCapabilitySources['agentContextPlugin'],
    createWebSearchPlugin: archivedFn(
      websearch,
      'createWebSearchPlugin',
      '@keeco/websearch'
    ) as WorkerCapabilitySources['createWebSearchPlugin'],
    createNativeAgentToolsPlugin: archivedFn(
      executionPlane,
      'createNativeAgentToolsPlugin',
      '@keeco/execution-plane'
    ) as WorkerCapabilitySources['createNativeAgentToolsPlugin']
  };
}

/** A lazily-bound port: calls before binding fail loudly, never silently no-op. */
function deferPort<T extends object>(): { port: T; resolve(value: T): void } {
  let current: T | undefined;
  const port = new Proxy({} as T, {
    get(_target: T, property: string | symbol): unknown {
      if (!current)
        throw new Error(`deferred capability port ${String(property)} used before binding`);
      const value = Reflect.get(current as object, property, current);
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(current)
        : value;
    }
  });
  return { port, resolve: (value: T) => void (current = value) };
}

/** Inputs constructible before owner preparation. */
export interface WorkerCapabilityBuildDeps {
  readonly pool: Pool;
  readonly config: AppConfig;
  readonly log: (message: string) => void;
  /** Redis-backed rate windows when configured; PostgreSQL windows otherwise. */
  readonly windows: BudgetOptions['windows'];
  /**
   * B03/V86: the identity permission authority behind the websearch row's
   * dispatch-time authorization. Absent = the row constructs one over the
   * same PG identity directory the unified assemblies use — the owner row is
   * never mounted with a null authorization that would blanket-refuse (or,
   * worse, be relied on as "someone else enforces it later").
   */
  readonly tenantAuthorization?: TenantPermissionAuthority | null;
}

/** Late-bound references the worker pushes into the owner-mounted rows. */
export interface NativeToolRefs {
  session?: import('../native-agent-tools.js').NativeSessionCapabilities | null;
  memory?: unknown;
  /** The process's single memory write authority, bound like `memory`. */
  memoryCommands?: MemoryCommands | null;
  instructions?: unknown;
  web?: Pick<WebSearchService, 'search' | 'fetch'> | null;
}

/** The built rows plus their late-binding surface (B01 ownership boundary). */
export interface WorkerCapabilityRegistrations {
  /** The five owner-mountable rows, in mount order. */
  readonly rows: readonly { readonly name: string; readonly plugin: Plugin }[];
  /** Bind the mounted budget service's ports into the websearch row. */
  bindBudget(budget: BudgetHost): void;
  /** Bind this worker's lazy native-tool references into the native-tools row. */
  bindNativeRefs(refs: NativeToolRefs): void;
  /**
   * Project the owner-mounted services (keyed by row name) into the
   * `providedCapabilities` payload `composeExecutionWorker` consumes.
   */
  provided(mounted: Readonly<Record<string, unknown>>): {
    budget?: BudgetHost;
    document?: DocumentService;
    agentContext?: AgentContextService;
    websearch?: Pick<WebSearchService, 'search' | 'fetch'>;
    nativeTools?: {
      target: ExecutionTarget;
      /** US11: the mounted inventory ids, read off the concrete target. */
      capabilities: readonly string[];
      contribute(
        tools: readonly import('../native-agent-tools.js').NativeAgentToolContribution[]
      ): void | Promise<void>;
      bind(refs: NativeToolRefs): void;
    };
  };
}

/**
 * Build the five owner-mountable capability rows: budget, document,
 * agent-context, websearch, native-tools. Their dependencies that exist only
 * after mounting flow through deferred holders; `bindBudget` and
 * `bindNativeRefs` fill them as soon as the owning instances exist, and a
 * premature call surfaces as a loud error rather than a silent no-op. The
 * mounted plugin constructors come from `sources` — this deployment's
 * compiled-in factories by default, or a publication's pinned archive bytes
 * on the recovery path.
 */
export function buildWorkerCapabilityRegistrations(
  deps: WorkerCapabilityBuildDeps,
  sources: WorkerCapabilitySources = currentWorkerCapabilitySources
): WorkerCapabilityRegistrations {
  const { pool, config } = deps;
  const secretsBox = config.secrets
    ? new SecretsBox({
        ...(config.secrets.masterKey !== undefined ? { masterKey: config.secrets.masterKey } : {}),
        previousMasterKeys: config.secrets.previousMasterKeys,
        allowDevFallback: config.secrets.allowDevFallback
      })
    : null;
  const catalogStore = secretsBox
    ? new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
        preferences: { owner: 'account' }
      })
    : null;

  const budgetPlugin = sources.createBudgetPlugin({
    windows: deps.windows,
    usage: {
      store: new WebUsageLedger(pool),
      outbox: new SqlUsageOutbox(postgresEngine(pool, { detached: true }))
    },
    pricing: catalogStore
      ? {
          pricingFor: async ({ tenantId, modelCatalogId }) =>
            modelCatalogId
              ? ((await catalogStore.getModel(tenantId, modelCatalogId))?.pricing ?? null)
              : null
        }
      : null,
    onError: deps.log
  });

  const documentPlugin = sources.createDocumentPlugin(
    new SqlDocumentStore(postgresEngine(pool), createDocumentContentStore(config.artifacts))
  );

  const ratePort = deferPort<NonNullable<WebSearchOptions['rate']>>();
  const usagePort = deferPort<NonNullable<WebSearchOptions['usage']>>();
  // B03/V86: real dispatch-time authorization for the owner-mounted row —
  // the SAME per-call tenant permission mapping the API composition root and
  // the worker's unified assembly use (websearchTenantAuthorization), over
  // the same identity directory rows. Every search/fetch/manage call is
  // re-judged per dispatch from the sealed actor facts, so a revocation
  // lands on the next call. The old `authorization: null` row refused every
  // operation with 'unavailable' while claiming the consuming worker's
  // identity stack covered it — nothing ever injected that stack.
  const webAuthorization: TenantPermissionAuthority | null =
    deps.tenantAuthorization ??
    new IdentityAuthorizationService({
      users: new SqlIdentityStore(postgresEngine(pool, { detached: true })),
      directory: new SqlRoleDirectoryStore(postgresEngine(pool, { detached: true })),
      transactor: new SqlIdentityTransactor(postgresEngine(pool, { detached: true })),
      audit: new SqlIdentityAuditWriter()
    });
  const websearchEngine = postgresIsolatedEngine(pool);
  const websearchPlugin =
    searchProvider &&
    sources.createWebSearchPlugin({
      store: new SqlProviderStore(websearchEngine),
      provider: config.websearch.defaultProvider,
      audit: new SqlWebSearchAudit(websearchEngine),
      usage: usagePort.port,
      rate: ratePort.port,
      authorization: websearchTenantAuthorization(webAuthorization)
    });

  const memoryHolder: { current: AgentMemorySource | null } = { current: null };
  const memoryCommandsHolder: { current: MemoryCommands | null } = { current: null };
  const instructionsHolder: { current: ExecutionInstructionProvider | null } = { current: null };
  const webHolder: { current: Pick<WebSearchService, 'search' | 'fetch'> | null } = {
    current: null
  };
  const sessionHolder: {
    current: import('../native-agent-tools.js').NativeSessionCapabilities | null;
  } = { current: null };
  const nativeToolsPlugin = sources.createNativeAgentToolsPlugin({
    // Pool-constructed stores; the worker's memory/binding references enter
    // through the lazy holders bound by bindNativeRefs before first dispatch —
    // including the single memory write authority; this row never constructs
    // its own provider. memoryContexts is the read-only historical outer-run
    // reader (US11 slice (c)): unified Session runs carry no collaboration
    // context reference, so only historical in-flight runs still resolve here.
    store: new PgRunStore(pool),
    memoryContexts: new HistoricalRunContexts(postgresEngine(pool, { detached: true }))
      .memoryContexts,
    memory: () => memoryHolder.current,
    memoryCommands: () => memoryCommandsHolder.current,
    web: () => webHolder.current,
    instructions: () => instructionsHolder.current,
    session: () => sessionHolder.current
  });

  const rows = [
    { name: '@keeco/execution-plane/budget', plugin: budgetPlugin as Plugin },
    { name: '@keeco/document', plugin: documentPlugin as Plugin },
    { name: '@keeco/agent-context', plugin: sources.agentContextPlugin as Plugin },
    ...(websearchPlugin ? [{ name: '@keeco/websearch', plugin: websearchPlugin as Plugin }] : []),
    { name: '@keeco/execution-plane/native-tools', plugin: nativeToolsPlugin as Plugin }
  ];

  const bindNativeRefs = (refs: NativeToolRefs): void => {
    if (refs.memory !== undefined)
      memoryHolder.current = (refs.memory as AgentMemorySource | null) ?? null;
    if (refs.memoryCommands !== undefined)
      memoryCommandsHolder.current = refs.memoryCommands ?? null;
    if (refs.instructions !== undefined)
      instructionsHolder.current =
        (refs.instructions as ExecutionInstructionProvider | null) ?? null;
    if (refs.web !== undefined) webHolder.current = refs.web;
    if (refs.session !== undefined) sessionHolder.current = refs.session;
  };

  return {
    rows,
    bindBudget(budget) {
      ratePort.resolve(budget.quota as NonNullable<WebSearchOptions['rate']>);
      usagePort.resolve(
        createWebSearchUsageAdapter(budget.nonModel!.meter) as NonNullable<
          WebSearchOptions['usage']
        >
      );
    },
    bindNativeRefs,
    provided(mounted) {
      const budget = mounted['@keeco/execution-plane/budget'] as BudgetHost | undefined;
      const document = mounted['@keeco/document'] as DocumentService | undefined;
      const agentContext = mounted['@keeco/agent-context'] as AgentContextService | undefined;
      const websearchHost = mounted['@keeco/websearch'] as
        { service: WebSearchService } | undefined;
      const nativeToolsHost = mounted['@keeco/execution-plane/native-tools'] as
        | {
            target: ExecutionTarget & {
              readonly capabilities: readonly string[];
              mountOwners?: () => Promise<void>;
              bindContributions?: (
                tools: readonly import('../native-agent-tools.js').NativeAgentToolContribution[]
              ) => void;
            };
          }
        | undefined;
      return {
        ...(budget !== undefined ? { budget } : {}),
        ...(document !== undefined ? { document } : {}),
        ...(agentContext !== undefined ? { agentContext } : {}),
        ...(websearchHost !== undefined ? { websearch: websearchHost.service } : {}),
        ...(nativeToolsHost !== undefined
          ? {
              nativeTools: {
                target: nativeToolsHost.target,
                get capabilities() {
                  return nativeToolsHost.target.capabilities;
                },
                async contribute(
                  tools: readonly import('../native-agent-tools.js').NativeAgentToolContribution[]
                ) {
                  if (!nativeToolsHost.target.bindContributions)
                    throw new Error('creator_tool_owner_binding_unavailable');
                  nativeToolsHost.target.bindContributions(tools);
                  await nativeToolsHost.target.mountOwners?.();
                },
                bind: bindNativeRefs
              }
            }
          : {})
      };
    }
  };
}
