import { isPermissionSlot } from './permissionControl';
import { Service, Context } from '@keeco/cordis';
import { createContext, lazy, type ComponentType } from 'react';
/** Host-owned retirement of one optional surface occurrence. */
export const SurfaceFailureContext = createContext<(() => void) | undefined>(undefined);
export {
  SlotSignalContext as SignalContext,
  useSlotSignal as useSurfaceSignal
} from '@keeco/client-ui';
import type { SessionConnectionRequiredCardProps } from '@keeco/shared/pluginUI/connections';
import type {
  Slots,
  SlotName,
  SlotMap,
  SlotOwner,
  SlotPresentation,
  SlotRegistration,
  SlotSource
} from '@keeco/client-ui';
import { SlotCore, type SlotHandle, type SlotEntry } from './slotCore';

const activation = Symbol('client-ui-activation');
type PendingEntry = { install(): void; dispose(): void };
type Activation = { published: boolean; closed: boolean; entries: Set<PendingEntry> };
type RegistrationScope = SlotSource & { [activation]?: Activation };

/** Host facts only; surface presence never conveys resource authority. */
export interface SurfaceProps {
  pluginPackage?: string;
  connection?: SessionConnectionRequiredCardProps;
  settings?: {
    subjectId?: string;
    models?: { value: string; label: string; disabled?: boolean }[];
  };
  turn?: { calls: readonly { itemId: string; sessionId: string; kind?: string }[] };
  event?: { kind: 'memory'; sessionId: string; callItemId: string };
  project?: { id: string; active: boolean; onBrowse?: () => void };
  onLocationChange?: (href: string) => void;
  /**
   * Composer dock bridge, supplied by the host to `session.composer.dock`
   * contributions only. Prefill stages text for the person to review; it never
   * submits. The optional attach payload joins the named plugin to the session
   * composition through the ordinary selection owner, so the instruction can
   * actually reach the plugin's session operation. Opening a tool reuses the
   * existing workspace tab chain.
   */
  composerPrefill?: (
    text: string,
    attach?: { selection: import('@keeco/contracts').SessionPluginSelection; operations: string[] }
  ) => void;
  composerToolOpen?: (kind: 'browser') => void;
}

export interface UIContribution {
  id: string;
  installationId?: string;
  slot: string;
  pluginKey: string;
  version: string;
  contractVersion: 1;
  title?: string;
  order?: number;
  matches?: (props: SurfaceProps) => boolean;
  load: () => Promise<ComponentType<SurfaceProps>>;
}

export interface Binding extends UIContribution {
  generation: number;
  signal: AbortSignal;
  View: ComponentType<SurfaceProps>;
}

export interface TypedBinding {
  id: string;
  slot: string;
  generation: number;
  source: SlotSource;
  signal: AbortSignal;
  matches?: (props: unknown) => boolean;
  load: () => Promise<ComponentType<Record<string, unknown>>>;
  View: ComponentType<Record<string, unknown>>;
}

declare module '@keeco/cordis' {
  interface Context {
    uiSurfaces: UISurfaceRegistry;
    slots: Slots;
  }
}

/** Browser contributions owned by their local Cordis scope. */
export class UISurfaceRegistry extends Service {
  private generation = 0;
  readonly core = new SlotCore<Binding | TypedBinding>();
  readonly hostSlots: Partial<Record<SlotName, SlotHandle>>;
  private legacyEntries: readonly Binding[] = [];
  constructor(ctx: Context) {
    super(ctx, 'uiSurfaces');
    this.hostSlots = {
      'application.runtime': this.core.declare({
        name: 'application.runtime',
        kind: 'list',
        scope: 'root'
      }).handle,
      'session.extensions': this.core.declare({
        name: 'session.extensions',
        kind: 'list',
        scope: 'session-maybe'
      }).handle,
      'composer.actions': this.core.declare({
        name: 'composer.actions',
        kind: 'list',
        scope: 'session-maybe'
      }).handle,
      'plugin.settings': this.core.declare({
        name: 'plugin.settings',
        kind: 'keyed',
        scope: 'root'
      }).handle,
      'permission.records': this.core.declare({
        name: 'permission.records',
        kind: 'keyed',
        scope: 'session-maybe'
      }).handle,
      'plugin.model': this.core.declare({ name: 'plugin.model', kind: 'keyed', scope: 'root' })
        .handle,
      'project.panel': this.core.declare({ name: 'project.panel', kind: 'list', scope: 'root' })
        .handle,
      'resource.viewer': this.core.declare({
        name: 'resource.viewer',
        kind: 'keyed',
        scope: 'session'
      }).handle,
      'session.call.status': this.core.declare({
        name: 'session.call.status',
        kind: 'list',
        scope: 'session'
      }).handle,
      'session.call': this.core.declare({ name: 'session.call', kind: 'list', scope: 'session' })
        .handle,
      'home.panel': this.core.declare({
        name: 'home.panel',
        kind: 'list',
        scope: 'root',
        presentation: true
      }).handle
    };
    this.core.subscribe(() => {
      this.legacyEntries = this.core
        .snapshot()
        .filter((entry) => entry.legacy)
        .map((entry) => entry.value as Binding)
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
    });
    new SlotService(ctx, this);
  }
  snapshot = () => this.legacyEntries;
  subscribe = (listener: () => void) => this.core.subscribe(listener);
  /** Host-only: bind the approved installation to the Cordis service scope. */
  scope(ctx: Context, source: SlotSource) {
    return ctx.intercept('slots', Object.freeze({ ...source }));
  }
  /** Prepare registry changes without exposing a partially applied plugin. */
  prepare(ctx: Context, source: SlotSource) {
    const state: Activation = { published: false, closed: false, entries: new Set() };
    const context = ctx.intercept('slots', { ...source, [activation]: state });
    const dispose = () => {
      if (state.closed) return;
      state.closed = true;
      this.core.batch(() => {
        const errors: unknown[] = [];
        for (const entry of [...state.entries]) {
          try {
            entry.dispose();
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length) throw new AggregateError(errors, 'Client UI activation cleanup failed');
      });
    };
    return {
      context,
      dispose,
      publish: () => {
        if (state.closed) throw new Error('Client UI activation was canceled');
        if (state.published) return;
        this.core.batch(() => {
          try {
            state.published = true;
            for (const entry of state.entries) entry.install();
          } catch (error) {
            dispose();
            throw error;
          }
        });
      }
    };
  }
  private add(ctx: Context, entry: SlotEntry<Binding | TypedBinding>) {
    const state = (ctx[Context.intercept].slots as RegistrationScope | undefined)?.[activation];
    if (!state) return this.core.add(entry);
    if (state.closed) throw new Error('Client UI activation was canceled');
    let remove: (() => void) | undefined;
    const pending: PendingEntry = {
      install: () => {
        remove = this.core.add(entry);
      },
      dispose: () => {
        if (!state.entries.delete(pending)) return;
        if (remove) remove();
        else entry.onRemove?.();
      }
    };
    state.entries.add(pending);
    try {
      if (state.published) pending.install();
    } catch (error) {
      pending.dispose();
      throw error;
    }
    return pending.dispose;
  }
  register(ctx: Context, entry: UIContribution) {
    if (isPermissionSlot(entry.slot)) throw new Error('Reserved permission slot');
    if (
      entry.contractVersion !== 1 ||
      !entry.pluginKey ||
      !entry.id ||
      !entry.slot ||
      !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(entry.version)
    )
      throw new Error('Invalid UI contribution');
    if (this.legacyEntries.some((value) => value.id === entry.id))
      throw new Error('UI contribution already registered');
    const lifetime = new AbortController();
    const binding: Binding = {
      ...entry,
      generation: ++this.generation,
      signal: lifetime.signal,
      View: lazy(async () => {
        const View = await entry.load();
        lifetime.signal.throwIfAborted();
        return { default: View };
      })
    };
    return ctx.effect(() => {
      return this.add(ctx, {
        token: Symbol(entry.id),
        name: entry.slot,
        id: entry.id,
        priority: 0,
        order: entry.order ?? 0,
        legacy: true,
        value: binding,
        onRemove: () => lifetime.abort()
      });
    });
  }
  registerSlot<N extends SlotName>(
    ctx: Context,
    source: SlotSource,
    options: SlotRegistration<N>,
    load: () => Promise<ComponentType<SlotOwner<N>>>
  ) {
    if (isPermissionSlot(options?.name)) throw new Error('Reserved permission slot');
    const kind = this.core.kind(options?.name);
    if (!kind) throw new Error(`Slot is not declared: ${options?.name}`);
    const presentation = options.presentation as SlotPresentation | undefined;
    // A getter is first read by the host; a fixed title must name the contribution from the start.
    const validPresentation =
      presentation === undefined ||
      (typeof presentation === 'object' &&
        presentation !== null &&
        (typeof presentation.title === 'function' ||
          (typeof presentation.title === 'string' && Boolean(presentation.title.trim()))) &&
        (presentation.description === undefined || typeof presentation.description === 'string') &&
        Object.keys(presentation).every((key) => key === 'title' || key === 'description'));
    if (
      typeof load !== 'function' ||
      (options.matches !== undefined && typeof options.matches !== 'function') ||
      Object.keys(options).some(
        (key) =>
          !['name', 'id', 'key', 'order', 'priority', 'matches', 'presentation'].includes(key)
      ) ||
      (kind === 'list' &&
        (typeof options.id !== 'string' || !options.id || options.key !== undefined)) ||
      (kind === 'keyed' &&
        (typeof options.key !== 'string' || !options.key || options.id !== undefined)) ||
      (kind === 'single' && (options.id !== undefined || options.key !== undefined)) ||
      !validPresentation
    )
      throw new Error('Invalid slot registration contract');
    const lifetime = new AbortController();
    const id = options.id ?? options.key ?? options.name;
    const binding: TypedBinding = {
      id,
      slot: options.name,
      generation: ++this.generation,
      source: Object.freeze({
        account: source.account,
        installationId: source.installationId,
        bundledPluginKey: source.bundledPluginKey,
        moduleId: source.moduleId,
        version: source.version,
        generation: source.generation
      }),
      signal: lifetime.signal,
      matches: options.matches as TypedBinding['matches'],
      load: load as unknown as TypedBinding['load'],
      View: lazy(async () => {
        lifetime.signal.throwIfAborted();
        const View = await load();
        lifetime.signal.throwIfAborted();
        return { default: View as unknown as TypedBinding['View'] };
      })
    };
    return ctx.effect(() =>
      this.add(ctx, {
        token: Symbol(id),
        name: options.name,
        id,
        key: options.key,
        priority: options.priority ?? 0,
        order: options.order ?? 0,
        legacy: false,
        source: binding.source,
        presentation,
        value: binding,
        onRemove: () => lifetime.abort()
      })
    );
  }
}

/** Cordis traces this.ctx to the calling fiber; effects never attach to the root. */
class SlotService extends Service<SlotSource> implements Slots {
  constructor(
    ctx: Context,
    private registry: UISurfaceRegistry
  ) {
    super(ctx, 'slots');
  }
  register<N extends SlotName>(
    options: SlotRegistration<N>,
    load: () => Promise<ComponentType<SlotOwner<N>>>
  ) {
    const source = this[Service.resolveConfig]();
    return this.registry.registerSlot(this.ctx, source, options, load);
  }
  declare<N extends SlotName>(definition: {
    name: N;
    kind: SlotMap[N]['kind'];
    scope: SlotMap[N]['scope'];
  }) {
    if (isPermissionSlot(definition.name)) throw new Error('Reserved permission slot');
    return this.ctx.effect(() => {
      const declaration = this.registry.core.declare(definition);
      this.registry.hostSlots[definition.name] = declaration.handle;
      return () => {
        if (this.registry.hostSlots[definition.name] === declaration.handle)
          delete this.registry.hostSlots[definition.name];
        declaration.dispose();
      };
    });
  }
  inject<N extends SlotName>(name: N, effect: () => void | (() => void)) {
    return this.ctx.effect(() => this.registry.core.inject(name, effect));
  }
}

export const RegistryContext = createContext<UISurfaceRegistry | null>(null);

export const UIAvailabilityContext = createContext<
  { ready: boolean; error?: boolean; retry?: () => void; managementHref?: string } | undefined
>(undefined);

export const UISurfaceProvider = RegistryContext.Provider;
