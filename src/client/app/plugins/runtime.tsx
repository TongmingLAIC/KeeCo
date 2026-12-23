import {
  PluginMemberViewsContext,
  pluginMemberViewKey,
  type PluginMemberView
} from '@keeco/shared/pluginUI/members';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { Context, FiberState, type Fiber, type Plugin } from '@keeco/cordis';
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { useContext, useEffect, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useQueryFocus } from '@keeco/shared/hooks/useQueryFocus';
import { readHostBridge } from '@keeco/shared/host/hostBridge';
import { listenForUIPluginChanges } from './uiPluginRefresh';
import { z } from 'zod';
import { apiQuery } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { useAuth } from '@keeco/shared/auth';
import {
  UISurfaceRegistry,
  UISurfaceProvider,
  RegistryContext,
  UIAvailabilityContext
} from '@keeco/shared/pluginUI/index';
import { PluginSurface, SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import type { SlotName, SlotOwner } from '@keeco/client-ui';
import * as clientUI from '@keeco/client-ui';
import { discoverContributions } from '@keeco/shared/pluginUI/discovery';
import type { RuntimeFactory, RuntimeHost } from '@keeco/shared/pluginUI/runtime';
import { ResourceExplorer } from '../workspace/ResourceExplorer';
import { QueryMessage } from '../workspace/WorkspacePanelPrimitives';
import SessionMessageText from '../session/SessionMessageText';
import { pluginClientModuleSchema } from '@keeco/contracts';
import { planClients, startsWithHost, type Client } from './clientDependencies';
import { ClientModuleLoader, type ClientExport } from './clientModules';
import { deviceSettingsFactories } from './deviceSettings';
import { dshClientPlugin } from './dshClientAdapter';
import { ClientPluginFailuresContext } from './clientStatus';
import {
  ClientActivationContext,
  ComposerClientsContext,
  useClientActivation
} from './clientActivation';

const hostModules = { react: React, 'react/jsx-runtime': jsxRuntime, '@keeco/client-ui': clientUI };
const factories = new Map<string, Omit<RuntimeFactory, 'pluginKey'>>(deviceSettingsFactories);
for (const { pluginKey, ...factory } of discoverContributions<RuntimeFactory[]>(
  'runtime',
  import.meta.glob('../../../../packages/plugins/src/modules/**/client/contributions/runtime.ts', {
    eager: true,
    import: 'default'
  })
).flat()) {
  if (!pluginKey || !factory.versions.length || typeof factory.create !== 'function')
    throw new Error(`Invalid runtime factory: ${pluginKey}`);
  if (factories.has(pluginKey)) throw new Error(`Duplicate runtime factory: ${pluginKey}`);
  factories.set(pluginKey, factory);
}

const snapshotSchema = z.object({
  bindings: z.array(
    z.object({
      pluginKey: z.string().min(1),
      installationId: z.string().min(1).optional(),
      moduleId: z.string().min(1).optional(),
      version: z.string(),
      active: z.boolean(),
      generation: z.string().nullable()
    })
  ),
  modules: z.array(pluginClientModuleSchema).optional()
});
export type UIPluginSnapshot = z.infer<typeof snapshotSchema>;
/** Browser factories come from bundled modules or approved content-pinned installations. */
export function createApplicationUI(
  initial?: UIPluginSnapshot,
  options: {
    loader?: Pick<ClientModuleLoader, 'load' | 'dispose'>;
  } = {}
) {
  const root = new Context(),
    registry = new UISurfaceRegistry(root);
  const host: RuntimeHost = {
    Frame: ResourceExplorer,
    QueryMessage,
    MessageText: SessionMessageText,
    async loadSessionHistory() {
      const [{ listSessions, getSessionItems }, { presentCall }] = await Promise.all([
        import('../session/sessionApi'),
        import('../session/callPresentation')
      ]);
      return { listSessions, getSessionItems, presentCall };
    }
  };
  const fibers = new Map<
    string,
    {
      fiber: Fiber;
      generation: string;
      moduleId: string;
      alias: string | undefined;
      version: string;
      exports: unknown;
      local: boolean;
      providers: Set<string>;
      disposeModule?: () => void;
    }
  >();
  const failures = new Map<string, string>();
  const memberViews = new Map<string, PluginMemberView>();
  let loader = options.loader;
  type LoadedClient = { entry?: Plugin.Object; exports: unknown; dispose?: () => void };
  const load = async (
    { source, local }: Client,
    signal: AbortSignal,
    imports: ReadonlyMap<string, ClientExport>
  ): Promise<LoadedClient> => {
    if ('installationId' in source) {
      loader ??= new ClientModuleLoader(document, hostModules);
      return loader.load(source, signal, local ? 'installation' : 'shared', imports);
    }
    const entry = source.create(
      host,
      new Map([...imports].map(([id, value]) => [id, value.exports]))
    );
    return { entry, exports: entry.exports };
  };
  let pending: AbortController | undefined;
  let revision = 0;
  let closed = false;
  let appliedAccount: string | undefined;
  let chain: Promise<void> = Promise.resolve();
  // Insertion order is topological. Always release consumers before their providers.
  const retire = async (remove: (key: string) => boolean) => {
    const retired = new Set<string>();
    for (const [key, binding] of fibers) {
      if (remove(key) || [...binding.providers].some((id) => retired.has(id))) retired.add(key);
    }
    for (const key of [...retired].reverse()) {
      const binding = fibers.get(key)!;
      await binding.fiber.dispose();
      binding.disposeModule?.();
      fibers.delete(key);
    }
  };
  const reconcile = (
    snapshot: UIPluginSnapshot,
    account?: string,
    active?: ReadonlySet<string>
  ) => {
    const requested = ++revision;
    pending?.abort();
    chain = chain
      .catch(() => {})
      .then(async () => {
        if (closed || requested !== revision) return;
        const loading = new AbortController();
        pending = loading;
        const plan = planClients(snapshot, factories, hostModules, active);
        await retire((key) => {
          const old = fibers.get(key)!;
          const next = plan.ordered.get(key);
          return (
            appliedAccount !== account ||
            !next ||
            old.local !== next.local ||
            old.generation !== next.generation ||
            old.version !== next.version ||
            old.moduleId !== next.moduleId ||
            old.alias !== next.alias ||
            [...old.providers].some((id) => !next.providers.has(id))
          );
        });
        appliedAccount = account;
        failures.clear();
        for (const [id, code] of plan.failures) failures.set(id, code);
        for (const [key, client] of plan.ordered) {
          if (loading.signal.aborted || closed) break;
          const { source, moduleId, version, generation, local } = client;
          const providers = new Set<string>();
          const imports = new Map<string, ClientExport>();
          let missing = false;
          for (const [id, requirement] of client.providers) {
            const provider = fibers.get(id);
            if (!provider) {
              if (!requirement.optional) missing = true;
              continue;
            }
            providers.add(id);
            for (const name of requirement.names)
              imports.set(name, { version: provider.version, exports: provider.exports });
          }
          const previous = fibers.get(key);
          // An optional provider can recover without changing the consumer's generation.
          if (previous && previous.providers.size !== providers.size)
            await retire((id) => id === key);
          if (fibers.has(key)) continue;
          const descriptor = 'installationId' in source ? source : undefined;
          if (missing) {
            failures.set(descriptor?.installationId ?? key, 'client_dependency_unavailable');
            continue;
          }
          let loaded: LoadedClient | undefined;
          let fiber: Fiber | undefined;
          let prepared: ReturnType<UISurfaceRegistry['prepare']> | undefined;
          try {
            loaded = await load(client, loading.signal, imports);
            loading.signal.throwIfAborted();
            const { exports } = loaded;
            const plugin =
              descriptor?.format === 'dsh-client-v1'
                ? dshClientPlugin(exports, descriptor, registry)
                : nativeClientPlugin(loaded.entry ?? exports, moduleId);
            const context = local ? new Context() : root;
            if (local) new UISurfaceRegistry(context);
            prepared = context.uiSurfaces.prepare(context, {
              ...(account ? { account } : {}),
              ...(descriptor
                ? { installationId: descriptor.installationId }
                : { bundledPluginKey: key }),
              moduleId,
              version,
              generation
            });
            fiber = prepared.context.plugin(plugin);
            await fiber;
            loading.signal.throwIfAborted();
            if (fiber.state !== FiberState.ACTIVE) throw new Error('UI plugin is not active');
            prepared.publish();
            const registered = new Map<string, PluginMemberView>();
            const lifetime = new AbortController();
            if (descriptor?.format === 'keeco-client-v1') {
              const members = (exports as { members?: Record<string, unknown> } | null)?.members;
              for (const member of descriptor.members ?? []) {
                const View = members && Object.hasOwn(members, member.id) && members[member.id];
                if (typeof View !== 'function') continue;
                const id = pluginMemberViewKey(
                  descriptor.installationId,
                  generation,
                  moduleId,
                  member.kind,
                  member.id
                );
                registered.set(id, {
                  View: View as PluginMemberView['View'],
                  signal: lifetime.signal
                });
              }
            }
            for (const [id, view] of registered) memberViews.set(id, view);
            const dispose = loaded.dispose;
            fibers.set(key, {
              fiber,
              moduleId,
              alias: client.alias,
              version,
              generation,
              exports,
              providers,
              local,
              disposeModule: () => {
                lifetime.abort();
                for (const id of registered.keys()) memberViews.delete(id);
                dispose?.();
              }
            });
          } catch {
            prepared?.dispose();
            await fiber?.dispose();
            loaded?.dispose?.();
            if (!loading.signal.aborted)
              failures.set(descriptor?.installationId ?? key, 'client_load_failed');
          }
        }
        if (pending === loading) pending = undefined;
      });
    return chain;
  };
  // A module being bundled is not evidence that its backend owner is active.
  const ready = reconcile(initial ?? { bindings: [] });
  return {
    registry,
    ready,
    reconcile,
    memberViews: (snapshot?: UIPluginSnapshot) => {
      if (!snapshot) return new Map(memberViews);
      const current = new Map<string, PluginMemberView>();
      for (const module of snapshot.modules ?? []) {
        for (const member of module.members ?? []) {
          const id = pluginMemberViewKey(
            module.installationId,
            module.generation,
            module.moduleId,
            member.kind,
            member.id
          );
          const view = memberViews.get(id);
          if (view && !view.signal.aborted) current.set(id, view);
        }
      }
      return current;
    },
    clientFailures: () => new Map(failures),
    async dispose() {
      closed = true;
      pending?.abort();
      await chain.catch(() => {});
      await retire(() => true);
      loader?.dispose();
    }
  };
}
function nativeClientPlugin(value: unknown, moduleId: string): Plugin.Object {
  const source = value as { default?: unknown; uiApiVersion?: unknown } | null;
  if (source?.uiApiVersion !== undefined && source.uiApiVersion !== clientUI.CLIENT_UI_API_VERSION)
    throw new Error(`Client UI API version is unsupported: ${moduleId}`);
  const plugin = (source?.default ?? source) as Plugin.Object | null;
  if (!plugin || typeof plugin.apply !== 'function')
    throw new Error(`Client plugin has no apply entry: ${moduleId}`);
  return plugin;
}
let runtime: ReturnType<typeof createApplicationUI> | undefined;
function current() {
  return (runtime ??= createApplicationUI());
}
function projectionUnavailable(error: unknown) {
  return error instanceof ApiError && [401, 403, 404].includes(error.status);
}
function SynchronizedUI({ children }: { children: ReactNode }) {
  const instance = current();
  const { user, status } = useAuth();
  const key = JSON.stringify([authSubjectId(user), user?.tenantId]);
  const { request, active } = useClientActivation(key);
  const [applied, setApplied] = useState<{
    snapshot: UIPluginSnapshot;
    account: string | undefined;
  }>();
  const [failed, setFailed] = useState(false);
  const client = useQueryClient();
  useEffect(() => listenForUIPluginChanges(client), [client]);
  const [activity, setActivity] = useState<{ visible: boolean; capturing: boolean }>();
  const focused = useQueryFocus();
  useEffect(() => {
    const host = readHostBridge();
    if (!host?.getWindowActivity || !host.onWindowActivity) return;
    let current = true;
    let received = false;
    const release = host.onWindowActivity((state) => {
      received = true;
      setActivity(state);
      if (state.visible) void client.invalidateQueries({ queryKey: ['ui-plugin-state'] });
    });
    void host
      .getWindowActivity()
      .then((state) => {
        if (current && !received) setActivity(state);
      })
      .catch(() => {});
    return () => {
      current = false;
      release();
    };
  }, [client]);
  const query = useQuery<UIPluginSnapshot>({
    queryKey: ['ui-plugin-state', key],
    enabled: status === 'authenticated',
    retry: false,
    staleTime: 0,
    // Keep the revocation check live while a runtime client or capture is in use.
    refetchInterval: ({ state }) =>
      projectionUnavailable(state.error)
        ? false
        : activity?.capturing ||
            ((active.size > 0 ||
              state.data?.modules?.some(startsWithHost) ||
              state.data?.bindings.some(
                (binding) =>
                  binding.active &&
                  (binding.installationId || factories.get(binding.pluginKey)?.requires?.length)
              )) &&
              focused &&
              activity?.visible !== false)
          ? 2_000
          : false,
    refetchIntervalInBackground: activity?.capturing ?? false,
    refetchOnWindowFocus: 'always',
    queryFn: async ({ signal }) =>
      snapshotSchema.parse(await apiQuery('/api/v1/ui-plugins', { signal }))
  });
  useEffect(() => {
    let alive = true;
    setFailed(false);
    const snapshot =
      status === 'authenticated' && !projectionUnavailable(query.error) ? query.data : undefined;
    // A transient network error must not tear down an independent bundled capture.
    const data =
      snapshot && query.isError ? { bindings: snapshot.bindings, modules: [] } : snapshot;
    void instance.reconcile(data ?? { bindings: [] }, key, active).then(
      () => {
        if (alive) setApplied(data ? { snapshot: data, account: key } : undefined);
      },
      () => {
        if (alive) setFailed(true);
      }
    );
    return () => {
      alive = false;
    };
  }, [instance, key, status, query.data, query.isError, query.error, active]);
  useEffect(
    () => () => {
      void instance.reconcile({ bindings: [] });
    },
    [instance]
  );
  return (
    <UIAvailabilityContext.Provider
      value={{
        ready:
          status === 'authenticated' &&
          !failed &&
          !!applied?.snapshot &&
          applied?.account === key &&
          !!query.data,
        error: query.isError || failed,
        managementHref: '/market/plugins?manage=runtime',
        retry: () => {
          void query.refetch();
        }
      }}
    >
      <ClientPluginFailuresContext.Provider value={instance.clientFailures()}>
        <PluginMemberViewsContext.Provider
          value={
            status === 'authenticated' &&
            !failed &&
            !query.isError &&
            !!applied &&
            applied.account === key &&
            query.data
              ? instance.memberViews(query.data)
              : new Map()
          }
        >
          <ClientActivationContext.Provider value={request}>
            <ComposerClientsContext.Provider
              value={{
                account: key,
                modules:
                  status === 'authenticated' && !query.isError
                    ? (query.data?.modules?.filter((item) => item.format === 'dsh-client-v1') ?? [])
                    : []
              }}
            >
              {children}
            </ComposerClientsContext.Provider>
          </ClientActivationContext.Provider>
        </PluginMemberViewsContext.Provider>
      </ClientPluginFailuresContext.Provider>
    </UIAvailabilityContext.Provider>
  );
}
export function ApplicationUIProvider({
  children,
  synchronize = false
}: {
  children: ReactNode;
  synchronize?: boolean;
}) {
  const existing = useContext(RegistryContext);
  if (existing && !synchronize) return <>{children}</>;
  return (
    <UISurfaceProvider value={current().registry}>
      {synchronize ? <SynchronizedUI>{children}</SynchronizedUI> : children}
    </UISurfaceProvider>
  );
}
export function ApplicationSurface(props: React.ComponentProps<typeof PluginSurface>) {
  return (
    <ApplicationUIProvider>
      <PluginSurface {...props} />
    </ApplicationUIProvider>
  );
}
export function ApplicationSlot<N extends SlotName>(props: {
  name: N;
  owner: SlotOwner<N>;
  entryKey?: string;
  installationId?: string;
  bundledPluginKey?: string;
  fallback?: ReactNode;
}) {
  return (
    <ApplicationUIProvider>
      <SlotOutlet {...props} />
    </ApplicationUIProvider>
  );
}
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    void runtime?.dispose();
    runtime = undefined;
  });
