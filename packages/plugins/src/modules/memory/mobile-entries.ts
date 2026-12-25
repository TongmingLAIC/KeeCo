import { mobilePackageKey } from './capabilities/memory.portable.js';
import { CoreMemoryHost, memoryProjection } from './capabilities/memory.portable.js';
import { sha256Hex } from '@keeco/contracts/sha256';
import type { MobileEntry as TrustedEntryHandler } from '../../composition/slots/mobile.host.js';
import type {
  MobileRuntimeHost,
  MobileRuntimeService
} from '../../composition/slots/mobile.runtime.js';
import type { AccountAuthentication } from '@keeco/identity';
import type { HostRoute } from '@keeco/contracts/host-route';
import type { MemoryScopeAccess } from './portable.js';
import {
  memoryTools,
  createMemoryContextPlugin,
  memoryWriteContributor,
  memoryPreferenceInstructions,
  type MemorySelectionOptions
} from './portable.js';
import {
  forgetMemoryRoute,
  memoryDocumentRoute,
  memoryHistoryIndexRoute,
  memoryHistoryRoute,
  memoryHistoryVersionRoute,
  memoryRecallPreviewRoute,
  memoryRoutes,
  memoryScopesRoute,
  memoryUnavailable,
  saveMemoryDocumentRoute,
  type MemoryRouteContext
} from './capabilities/memory.portable.js';
import { RouteError } from '@keeco/contracts/host-route';
import { trustedRouteEntry } from '@keeco/plugin-platform/composition/portable';
import { mobileMemoryPayloads } from '@keeco/contracts/mobile-memory';
import {
  localCoreMemory,
  type CoreMemoryPort,
  PortableCallGate,
  CoreMemoryError,
  type ResourceMemoryProvider,
  type MemoryCommands,
  type MemoryWritePolicySource
} from '@keeco/memory/portable';
import { applyCoreMemorySchema } from '@keeco/local-schema';
import { sqliteEngine } from '@keeco/storage/driver';

interface ScopedMemoryActor {
  account?: AccountAuthentication;
  user?: { id: string; tenantId: string };
}

interface MemoryCallRouteContext {
  read(sessionId: string, itemId: string): Promise<unknown>;
}

type Provider = ResourceMemoryProvider & MemoryCommands & MemoryWritePolicySource;
type Core = CoreMemoryPort<ScopedMemoryActor>;

declare module '../../composition/slots/mobile.runtime.js' {
  interface MobileRuntimeHost {
    openMemory(input: {
      denied(): Error;
      actor(): Promise<{ ownerId: string; tenantId: string; userId: string }>;
      openStore(
        authority: (actor: ScopedMemoryActor, write: boolean) => Promise<MemoryScopeAccess[]>
      ): Promise<Core>;
    }): Promise<{ core: Core; provider: Provider; dispose(): Promise<void> }>;
    calls():
      | {
          read(
            actor: { tenantId: string; userId: string },
            sessionId: string,
            itemId: string
          ): Promise<unknown>;
        }
      | undefined;
    memoryCallRoute: HostRoute<MemoryCallRouteContext>;
    MemoryCallError: new (code: 'memory_call_unavailable' | 'memory_call_changed') => Error;
  }
  interface MobileGeneration {
    configureMemory(
      provider: Provider,
      instructions: typeof memoryPreferenceInstructions
    ): Promise<NonNullable<MemorySelectionOptions['queryFor']>>;
  }
}

export interface TrustedMemoryServices extends MobileRuntimeService {
  readonly core: Core;
  readonly provider: Provider;
  dispose(): Promise<void>;
  authorizeResultTransfer(entry: string, payload: unknown): Promise<null | (() => Promise<void>)>;
}

export async function openTrustedMemory(
  options: MobileRuntimeHost
): Promise<TrustedMemoryServices> {
  let result!: TrustedMemoryServices;
  await options.composition.mount({
    name: mobilePackageKey,
    projection: memoryProjection,
    plugin: {
      name: 'LinkeeMem',
      provide: ['memory'],
      async apply(ctx) {
        const owner = await openMemoryEntries(options);
        ctx.effect(() => () => owner.dispose());
        new CoreMemoryHost(ctx, { core: owner.core });
        result = owner;
      }
    }
  });
  return result;
}

async function openMemoryEntries(options: MobileRuntimeHost): Promise<TrustedMemoryServices> {
  const { memoryCallRoute, MemoryCallError } = options;
  let disposed = false;
  const actor = async () => {
    if (disposed) throw new Error('core_memory_closed');
    const account = await options.resolveCurrent();
    if (!account?.scope) throw new CoreMemoryError('memory_denied');
    return {
      ownerId: account.ownerId,
      tenantId: account.scope.tenantId,
      userId: account.scope.userId
    };
  };
  const owner = await options.openMemory({
    denied: () => new CoreMemoryError('memory_denied'),
    openStore: async (authority) => {
      await applyCoreMemorySchema(options.driver);
      return localCoreMemory(
        sqliteEngine(options.driver),
        authority,
        new PortableCallGate(options.createAsyncContext<PortableCallGate>())
      );
    },
    actor
  });
  const entries = new Map<string, TrustedEntryHandler>();
  const caller = async () => {
    try {
      return await actor();
    } catch (error) {
      if (error instanceof Error && error.message === 'core_memory_closed')
        throw memoryUnavailable();
      throw new RouteError(401, 'authentication_required', '请先登录。');
    }
  };
  const mount = {
    invalid: { ok: false, status: 400, code: 'memory_invalid', message: '请检查记忆内容。' },
    failure(error: unknown): never {
      throw error;
    },
    async context(): Promise<MemoryRouteContext> {
      const current = await caller();
      const source = { user: { id: current.userId, tenantId: current.tenantId } };
      return {
        memory: {
          scopes: () => owner.core.scopes(source),
          document: (scope) => owner.core.document(source, scope),
          saveDocument: (input) => owner.core.saveDocument(source, input),
          forget: (input) => owner.core.forget(source, input),
          history: (scope) => owner.core.history(source, scope),
          historyIndex: (scope, page) => owner.core.historyIndex(source, scope, page),
          historyVersion: (scope, revision) => owner.core.historyVersion(source, scope, revision)
        },
        selection: () => options.selection?.()
      };
    }
  } as const;
  const entry = (
    route: (typeof memoryRoutes)[number],
    operation: Exclude<keyof typeof mobileMemoryPayloads, 'memory.call'>
  ) =>
    trustedRouteEntry<MemoryRouteContext>(route, {
      ...mount,
      payload: mobileMemoryPayloads[operation] as never,
      request: ({ view: _view, ...payload }) =>
        route.method === 'GET' ? { query: payload } : { body: payload }
    });
  for (const route of [
    memoryScopesRoute,
    memoryDocumentRoute,
    saveMemoryDocumentRoute,
    forgetMemoryRoute,
    memoryRecallPreviewRoute
  ])
    entries.set(route.operation, entry(route, route.operation));
  // One bridge operation carries the three history reads; `view` names the route.
  const history = {
    list: entry(memoryHistoryRoute, 'memory.document.history'),
    index: entry(memoryHistoryIndexRoute, 'memory.document.history'),
    version: entry(memoryHistoryVersionRoute, 'memory.document.history')
  };
  entries.set('memory.document.history', (raw, ...rest) =>
    history[
      (raw as { view?: unknown } | null)?.view === 'index'
        ? 'index'
        : (raw as { view?: unknown } | null)?.view === 'version'
          ? 'version'
          : 'list'
    ](raw, ...rest)
  );
  entries.set(
    'memory.call',
    trustedRouteEntry<MemoryCallRouteContext>(memoryCallRoute, {
      ...mount,
      payload: mobileMemoryPayloads['memory.call'],
      async context() {
        const current = await caller();
        return {
          async read(sessionId, itemId) {
            const reader = options.calls();
            if (!reader) throw new MemoryCallError('memory_call_unavailable');
            return reader.read(current, sessionId, itemId);
          }
        };
      }
    })
  );
  return {
    entries,
    provider: owner.provider,
    tools: memoryTools({ memory: () => owner.provider, memoryCommands: () => owner.provider }),
    async install({ context, composer, configureMemory }) {
      const provider = owner.provider;
      const queryFor = await configureMemory(provider, memoryPreferenceInstructions);
      await context.plugin(createMemoryContextPlugin({ memory: provider, composer, queryFor }));
      context.effect(
        () => composer.addContributor(memoryWriteContributor(provider)),
        'mobile-memory-write-policy'
      );
    },
    get core() {
      return owner.core;
    },
    async authorizeResultTransfer(entry, payload) {
      if (
        entry !== 'memory.document.get' &&
        entry !== 'memory.document.history' &&
        entry !== 'memory.call'
      )
        return null;
      const initial = await actor();
      const sameActor = async () => {
        const current = await actor();
        if (
          current.ownerId !== initial.ownerId ||
          current.tenantId !== initial.tenantId ||
          current.userId !== initial.userId
        )
          throw new CoreMemoryError('memory_denied');
        return { user: { id: current.userId, tenantId: current.tenantId } };
      };
      if (entry === 'memory.call') {
        const input = mobileMemoryPayloads['memory.call'].parse(payload);
        const read = async () => {
          await sameActor();
          const reader = options.calls();
          if (!reader) throw new MemoryCallError('memory_call_unavailable');
          return sha256Hex(
            JSON.stringify(await reader.read(initial, input.sessionId, input.itemId))
          );
        };
        const fingerprint = await read();
        return async () => {
          if ((await read()) !== fingerprint) throw new MemoryCallError('memory_call_changed');
        };
      }
      const input = mobileMemoryPayloads[entry].parse(payload);
      const scope = { kind: input.kind, id: input.id };
      // Every owner write (including forget) atomically appends a version.
      // Revalidate through its bounded metadata read rather than loading the
      // current document's full body for every fragment or history page.
      const readRevision = async () =>
        (await owner.core.historyIndex(await sameActor(), scope, { limit: 1 })).items[0]
          ?.revision ?? 0;
      const revision = await readRevision();
      return async () => {
        if ((await readRevision()) !== revision) throw new CoreMemoryError('memory_conflict');
      };
    },
    async dispose() {
      disposed = true;
      await owner.dispose();
    }
  };
}
