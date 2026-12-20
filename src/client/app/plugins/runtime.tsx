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
import WebOpsDock from '../session/WebOpsDock';
import {
  UISurfaceRegistry,
  UISurfaceProvider,
  RegistryContext,
  UIAvailabilityContext
} from '@keeco/shared/pluginUI/index';
import { PluginSurface, SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import type { SlotName, SlotOwner } from '@keeco/client-ui';
import * as clientUI from '@keeco/client-ui';
import { linkeeMemConnection, memoryManagement } from '@keeco/plugins/memory/public';
import { createLinkeeMemLibraryUIPlugin, createMemoryUIPlugin } from '@keeco/plugins/memory/client';
import { createAutomationUIPlugin } from '@keeco/plugins/automation/client';
import { createModelRoutingUIPlugin } from '@keeco/plugins/model-routing/client';
import { createMonitorUIPlugin, monitorProjection } from '@keeco/plugins/monitor/client';
import { createKeeCoCreationUIPlugin } from '@keeco/plugins/authoring/client/creation';
import { bundledMeetingUIPlugin } from '@keeco/plugins/meeting/client';
import { createOfficeUIPlugin, OFFICE_UI_VERSIONS } from '@keeco/plugins/documents/client/plugin';
import { createConnectionsUIPlugin } from '@keeco/plugins/connections/client';
import { createStarmapUIPlugin, starmapProjection } from '@keeco/plugins/starmap/client';
import { createKleinUIPlugin } from '@keeco/plugins/klein/client';
import { createPermissionRecordsUIPlugin } from '@keeco/plugins/permission-control/client';
import { ResourceExplorer } from '../workspace/ResourceExplorer';
import { QueryMessage } from '../workspace/WorkspacePanelPrimitives';
import SessionMessageText from '../session/SessionMessageText';
import { pluginClientModuleSchema } from '@keeco/contracts';
import { ClientModuleLoader, type ClientModuleDescriptor } from './clientModules';
import { dshClientPlugin } from './dshClientAdapter';
import { ClientPluginFailuresContext } from './clientStatus';
import {
  ClientActivationContext,
  ComposerClientsContext,
  compareClientProviders,
  requestedClients,
  useClientActivation
} from './clientActivation';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

const snapshotSchema = z.object({
  bindings: z.array(
    z.object({
      pluginKey: z.string(),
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
  const factories = new Map<string, { versions: readonly string[]; create: () => Plugin.Object }>([
    ['keeco.creation', { versions: ['0.1.0'], create: createKeeCoCreationUIPlugin }],
    ['keeco.connections', { versions: ['0.1.0'], create: createConnectionsUIPlugin }],
    [
      starmapProjection.key,
      { versions: [starmapProjection.version], create: createStarmapUIPlugin }
    ],
    [
      memoryManagement.key,
      {
        versions: [memoryManagement.version],
        create: () =>
          createMemoryUIPlugin({
            Frame: ResourceExplorer,
            QueryMessage
          })
      }
    ],
    [
      linkeeMemConnection.serverName,
      { versions: [memoryManagement.version], create: createLinkeeMemLibraryUIPlugin }
    ],
    ['keeco.model-routing', { versions: ['0.1.0'], create: createModelRoutingUIPlugin }],
    [
      monitorProjection.key,
      { versions: [monitorProjection.version], create: createMonitorUIPlugin }
    ],
    ['keeco.meeting', { versions: ['0.1.0'], create: bundledMeetingUIPlugin }],
    [
      'keeco.automation',
      {
        versions: ['0.1.0'],
        create: () =>
          createAutomationUIPlugin({
            Frame: ResourceExplorer,
            QueryMessage,
            MessageText: SessionMessageText
          })
      }
    ],
    ['keeco.office', { versions: OFFICE_UI_VERSIONS, create: createOfficeUIPlugin }],
    ['keeco.klein', { versions: ['0.1.0'], create: createKleinUIPlugin }],
    [
      'keeco.permission-control',
      {
        versions: ['0.1.0'],
        create: () =>
          createPermissionRecordsUIPlugin(
            async () =>
              (await import('../permissions/PermissionActivityView')).PermissionActivityView
          )
      }
    ]
  ]);
  // Host-owned Web 操作 dock. It is not a bundled plugin binding: the dock must
  // exist whenever the composer renders, and its buttons decide visibility from
  // catalog and install facts themselves. No plugin directory is touched.
  const hostDockFiber = root.plugin({
    name: 'keeco-webops-host-ui',
    inject: ['uiSurfaces'],
    apply(ctx) {
      ctx.uiSurfaces.register(ctx, {
        pluginKey: 'keeco.webops',
        version: '0.1.0',
        contractVersion: 1,
        id: 'keeco.webops.dock',
        slot: 'session.composer.dock',
        load: async () => WebOpsDock
      });
    }
  });
  const fibers = new Map<
    string,
    {
      fiber: Fiber;
      generation: string;
      descriptor?: ClientModuleDescriptor;
      installationLocal?: boolean;
      disposeModule?: () => void;
    }
  >();
  const failures = new Map<string, string>();
  const memberViews = new Map<string, PluginMemberView>();
  let loader = options.loader;
  let pending: AbortController | undefined;
  let revision = 0;
  let closed = false;
  let appliedAccount: string | undefined;
  let chain: Promise<void> = Promise.resolve();
  const reconcile = (snapshot: UIPluginSnapshot, account?: string) => {
    const requested = ++revision;
    pending?.abort();
    chain = chain
      .catch(() => {})
      .then(async () => {
        if (closed || requested !== revision) return;
        const loading = new AbortController();
        pending = loading;
        const active = new Map(
          snapshot.bindings
            .filter((b) => {
              const module = factories.get(b.pluginKey);
              return Boolean(
                b.active && b.generation && module && module.versions.includes(b.version)
              );
            })
            .map((b) => [b.pluginKey, b])
        );
        const modules = new Map(
          (snapshot.modules ?? []).map((module) => [
            `installation:${module.installationId}`,
            module
          ])
        );
        // Keep one global dependency name. Additional member clients run in their own Cordis context.
        const sharedNames = new Set<string>();
        const installationLocal = new Set<string>();
        for (const [key, module] of [...modules].sort(([, left], [, right]) =>
          compareClientProviders(left, right)
        )) {
          if (sharedNames.has(module.moduleId) && module.members?.length)
            installationLocal.add(key);
          else sharedNames.add(module.moduleId);
        }
        const retired = new Set<string>();
        const changedDependencies = new Set<string>();
        for (const [key, binding] of fibers)
          if (
            appliedAccount !== account ||
            !!binding.installationLocal !== installationLocal.has(key) ||
            (modules.get(key)?.generation ?? active.get(key)?.generation) !== binding.generation ||
            (binding.descriptor &&
              (modules.get(key)?.moduleId !== binding.descriptor.moduleId ||
                JSON.stringify(modules.get(key)?.dependencies) !==
                  JSON.stringify(binding.descriptor.dependencies)))
          ) {
            retired.add(key);
            if (binding.descriptor && !binding.installationLocal)
              changedDependencies.add(binding.descriptor.moduleId);
          }
        // Consumers keep the exports they imported. Retire the complete old dependency closure.
        let expanded = true;
        while (expanded) {
          expanded = false;
          for (const [key, binding] of fibers) {
            if (
              retired.has(key) ||
              !binding.descriptor?.dependencies.some((name) => changedDependencies.has(name))
            )
              continue;
            retired.add(key);
            if (!binding.installationLocal) changedDependencies.add(binding.descriptor.moduleId);
            expanded = true;
          }
        }
        // Fibers were installed in dependency order; consumers release before their providers.
        for (const [key, binding] of [...fibers].reverse())
          if (retired.has(key)) {
            await binding.fiber.dispose();
            binding.disposeModule?.();
            fibers.delete(key);
          }
        appliedAccount = account;
        failures.clear();
        for (const [key, binding] of active)
          if (!fibers.has(key)) {
            let prepared: ReturnType<UISurfaceRegistry['prepare']> | undefined;
            let fiber: Fiber | undefined;
            try {
              prepared = registry.prepare(root, {
                ...(account ? { account } : {}),
                bundledPluginKey: key,
                moduleId: key,
                version: binding.version,
                generation: binding.generation!
              });
              fiber = prepared.context.plugin(factories.get(key)!.create());
              await fiber;
              loading.signal.throwIfAborted();
              if (fiber.state !== FiberState.ACTIVE) throw new Error('UI plugin is not active');
              prepared.publish();
              fibers.set(key, { fiber, generation: binding.generation! });
            } catch (error) {
              prepared?.dispose();
              await fiber?.dispose();
              if (loading.signal.aborted) throw error;
              failures.set(key, 'client_load_failed');
            }
          }
        const waiting = new Map(modules);
        // Dependency order is determined by approved module IDs, never by network timing.
        while (waiting.size && !loading.signal.aborted && !closed) {
          let progressed = false;
          for (const [key, descriptor] of waiting) {
            if (fibers.has(key)) {
              waiting.delete(key);
              progressed = true;
              continue;
            }
            if (
              descriptor.dependencies.some((name) =>
                [...waiting.values()].some((entry) => entry.moduleId === name)
              )
            )
              continue;
            waiting.delete(key);
            progressed = true;
            let loaded: Awaited<ReturnType<ClientModuleLoader['load']>> | undefined;
            let fiber: Fiber | undefined;
            let prepared: ReturnType<UISurfaceRegistry['prepare']> | undefined;
            try {
              loader ??= new ClientModuleLoader(document, {
                react: React,
                'react/jsx-runtime': jsxRuntime,
                '@keeco/client-ui': clientUI
              });
              const local = installationLocal.has(key);
              loaded = await loader.load(
                descriptor,
                loading.signal,
                local ? 'installation' : 'shared'
              );
              loading.signal.throwIfAborted();
              const plugin =
                descriptor.format === 'dsh-client-v1'
                  ? dshClientPlugin(loaded.exports, descriptor, registry)
                  : nativeClientPlugin(loaded.exports, descriptor);
              const context = local ? new Context() : root;
              if (local) {
                new UISurfaceRegistry(context);
              }
              prepared = context.uiSurfaces.prepare(context, {
                ...(account ? { account } : {}),
                installationId: descriptor.installationId,
                moduleId: descriptor.moduleId,
                version: descriptor.version,
                generation: descriptor.generation
              });
              fiber = prepared.context.plugin(plugin);
              await fiber;
              loading.signal.throwIfAborted();
              if (fiber.state !== FiberState.ACTIVE) throw new Error('UI plugin is not active');
              prepared.publish();
              const registered = new Map<string, PluginMemberView>();
              const lifetime = new AbortController();
              const exportedMembers = (
                loaded.exports as { members?: Record<string, unknown> } | null
              )?.members;
              for (const member of descriptor.members ?? []) {
                const View =
                  exportedMembers &&
                  Object.hasOwn(exportedMembers, member.id) &&
                  exportedMembers[member.id];
                if (typeof View !== 'function' || descriptor.format !== 'keeco-client-v1') continue;
                const id = pluginMemberViewKey(
                  descriptor.installationId,
                  descriptor.generation,
                  descriptor.moduleId,
                  member.kind,
                  member.id
                );
                registered.set(id, {
                  View: View as PluginMemberView['View'],
                  signal: lifetime.signal
                });
              }
              for (const [id, view] of registered) memberViews.set(id, view);
              const dispose = loaded.dispose;
              fibers.set(key, {
                fiber,
                generation: descriptor.generation,
                descriptor,
                installationLocal: local,
                disposeModule: () => {
                  lifetime.abort();
                  for (const id of registered.keys()) memberViews.delete(id);
                  dispose();
                }
              });
              // Cancellation belongs to the pending attempt only; mounted ownership is the Fiber.
              loaded = undefined;
            } catch {
              prepared?.dispose();
              await fiber?.dispose();
              loaded?.dispose();
              if (!loading.signal.aborted)
                failures.set(descriptor.installationId, 'client_load_failed');
            }
          }
          if (!progressed) {
            for (const descriptor of waiting.values())
              failures.set(descriptor.installationId, 'client_dependency_cycle');
            break;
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
      await hostDockFiber.dispose();
      await Promise.all(
        [...fibers.values()].map(async (b) => {
          await b.fiber.dispose();
          b.disposeModule?.();
        })
      );
      fibers.clear();
      loader?.dispose();
    }
  };
}
function nativeClientPlugin(value: unknown, descriptor: ClientModuleDescriptor): Plugin.Object {
  const source = value as { default?: unknown; uiApiVersion?: unknown } | null;
  if (source?.uiApiVersion !== undefined && source.uiApiVersion !== clientUI.CLIENT_UI_API_VERSION)
    throw new Error(`Client UI API version is unsupported: ${descriptor.moduleId}`);
  const plugin = (source?.default ?? source) as Plugin.Object | null;
  if (!plugin || typeof plugin.apply !== 'function')
    throw new Error(`Client plugin has no apply entry: ${descriptor.moduleId}`);
  return plugin;
}
let runtime: ReturnType<typeof createApplicationUI> | undefined;
function current() {
  return (runtime ??= createApplicationUI());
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
      state.error instanceof ApiError && [401, 403, 404].includes(state.error.status)
        ? false
        : activity?.capturing || (active.size > 0 && focused && activity?.visible !== false)
          ? 2_000
          : false,
    refetchIntervalInBackground: activity?.capturing ?? false,
    refetchOnWindowFocus: 'always',
    queryFn: async ({ signal }) => {
      const snapshot = snapshotSchema.parse(await apiQuery('/api/v1/ui-plugins', { signal }));
      // The native carrier ships this view without a managed installation.
      if (!hostCapability('managedPlugins'))
        snapshot.bindings.push({
          pluginKey: 'keeco.permission-control',
          version: '0.1.0',
          active: true,
          generation: 'native'
        });
      return snapshot;
    }
  });
  useEffect(() => {
    let alive = true;
    setFailed(false);
    const snapshot = status === 'authenticated' ? query.data : undefined;
    const data = snapshot && {
      bindings: snapshot.bindings,
      modules: query.isError ? [] : requestedClients(snapshot.modules ?? [], active)
    };
    void instance.reconcile(data ?? { bindings: [] }, key).then(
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
  }, [instance, key, status, query.data, query.isError, active]);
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
