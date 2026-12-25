import type { Context, Fiber, Plugin } from '@keeco/cordis';
import type { PluginRegistration } from './mount.js';
const activity = new WeakMap<object, () => boolean>();
const controlledImplementations = new WeakSet<Fiber>();

export function isControlledImplementation(fiber: Fiber): boolean {
  return controlledImplementations.has(fiber);
}

export function controlledPluginIsActive(plugin: Plugin | undefined): boolean | undefined {
  return plugin && activity.get(plugin)?.();
}

export interface RuntimePluginManagementEntry {
  key: string;
  name: string;
  version: string;
  consequence: string;
  href: string;
}

export interface RuntimePluginState {
  key: string;
  revision: number;
  enabled: boolean;
  phase: 'idle' | 'changing' | 'failed';
  commandKey: string | null;
}
export interface RuntimePluginControlStore {
  readonly scopeKey?: string;
  read(key: string): Promise<RuntimePluginState>;
  claim(
    key: string,
    expected: number,
    enabled: boolean,
    commandKey: string,
    subjectId: string
  ): Promise<RuntimePluginState>;
  settle(key: string, revision: number, phase: 'idle' | 'failed'): Promise<void>;
}
/** Every key that has controlled a plugin, its current one first. */
export function pluginControlKeys(
  controls: readonly { readonly key: string; readonly aliases: readonly string[] }[]
): (pluginKey: string) => readonly string[] {
  const seen = new Set<string>();
  const known = new Map<string, readonly string[]>();
  for (const { key, aliases } of controls) {
    const keys = [key, ...aliases];
    for (const name of keys) {
      if (!name || seen.has(name)) throw Error('Conflicting control key: ' + name);
      seen.add(name);
    }
    known.set(key, keys);
  }
  return (pluginKey) => known.get(pluginKey) ?? [pluginKey];
}

/**
 * A plugin key is enabled unless a runtime-control row explicitly disables it
 * or records a failed change. A missing table means this host has no control
 * rows, so nothing has been disabled. Remote decision hosts require an
 * affirmative, settled control record before they can act for the user.
 */
export async function pluginKeyEnabled(
  query: (sql: string, values: readonly string[]) => Promise<readonly object[]>,
  scope: string,
  keys: readonly string[],
  options?: { requireActive: boolean }
): Promise<boolean> {
  for (const key of keys) {
    let rows: readonly object[];
    try {
      rows = await query(
        'SELECT enabled, phase FROM runtime_plugin_controls WHERE scope_key=$1 AND plugin_key=$2',
        [scope, key]
      );
    } catch (error) {
      if (options?.requireActive) return false;
      const message = error instanceof Error ? error.message : String(error);
      if (/runtime_plugin_controls|no such table|42P01/i.test(message)) return true;
      return false;
    }
    const row = rows[0];
    if (!row || !('enabled' in row)) {
      if (options?.requireActive) return false;
      continue;
    }
    const phase = 'phase' in row ? row.phase : undefined;
    if (
      Number(row.enabled) !== 1 ||
      phase === 'failed' ||
      (options?.requireActive && phase !== 'idle')
    )
      return false;
  }
  return true;
}

export class RuntimePluginControlError extends Error {
  constructor(readonly code: 'conflict' | 'unavailable' | 'denied') {
    super(code);
  }
}

/** Management adapter for explicitly supplied Cordis entries. Cordis owns all resources;
 * this adapter stores intent and never discovers modules or supplies resource permissions. */
export interface RuntimePluginLifecycle {
  initialize?(ctx: Context): void;
  /** Explicit disabled intent, including recovery. Never called by ordinary fiber disposal. */
  disable(ctx: Context): Promise<void>;
  enable?(ctx: Context): Promise<void>;
}

export class RuntimePluginControls {
  private readonly entries = new Map<
    string,
    {
      current: () => Fiber | undefined;
      apply(enabled: boolean): Promise<void>;
    }
  >();
  private tail: Promise<unknown> = Promise.resolve();
  private readonly applying = new Set<string>();
  constructor(
    private readonly store: RuntimePluginControlStore,
    private readonly synchronizedKeys: readonly string[] = []
  ) {}

  get scopeKey(): string {
    if (!this.store.scopeKey) throw new Error('runtime_control_scope_missing');
    return this.store.scopeKey;
  }

  async authorizationSnapshot(
    key: string
  ): Promise<{ scopeKey: string; key: string; revision: number } | null> {
    if (!this.store.scopeKey) throw new Error('runtime_control_scope_missing');
    const state = await this.store.read(key);
    return state.enabled && state.phase === 'idle'
      ? { scopeKey: this.store.scopeKey, key, revision: state.revision }
      : null;
  }

  registration(
    key: string,
    registration: PluginRegistration,
    lifecycle?: RuntimePluginLifecycle
  ): PluginRegistration {
    if (typeof registration.plugin !== 'object')
      throw new Error('Controlled entry must declare an object plugin');
    return { ...registration, plugin: this.wrap(key, registration.plugin, lifecycle) };
  }

  wrap<C>(
    key: string,
    plugin: Plugin.Object<C>,
    lifecycle?: RuntimePluginLifecycle
  ): Plugin.Object<C> {
    const wrapper: Plugin.Object<C> = {
      ...plugin,
      name: `${plugin.name}-control`,
      apply: async (ctx, config) => {
        lifecycle?.initialize?.(ctx);
        if (this.entries.has(key)) throw new Error('Duplicate runtime plugin control');
        let fiber: Fiber | undefined;
        const entry = {
          current: () => fiber,
          async apply(enabled: boolean) {
            if (!enabled) await lifecycle?.disable(ctx);
            else await lifecycle?.enable?.(ctx);
            if (enabled && fiber?.state === 2) return;
            if (fiber) {
              await fiber.dispose();
              fiber = undefined;
            }
            if (enabled) {
              fiber = ctx.plugin(plugin, config);
              controlledImplementations.add(fiber.ctx.fiber);
              await fiber;
              if (fiber.state !== 2) throw new RuntimePluginControlError('unavailable');
            }
          }
        };
        this.entries.set(key, entry);
        ctx.effect(() => async () => {
          this.entries.delete(key);
          await this.tail.catch(() => {});
          await fiber?.dispose();
        });
        const state = await this.store.read(key);
        try {
          await entry.apply(state.enabled);
          if (state.phase !== 'idle') await this.store.settle(key, state.revision, 'idle');
        } catch {
          await this.store.settle(key, state.revision, 'failed');
        }
      }
    };
    activity.set(wrapper, () => this.entries.get(key)?.current()?.state === 2);
    return wrapper;
  }

  async view(key: string, synchronize = this.synchronizedKeys.includes(key)) {
    let state = await this.store.read(key);
    const owner = this.entries.get(key);
    if (
      synchronize &&
      owner &&
      state.phase === 'idle' &&
      state.enabled !== (owner.current()?.state === 2)
    ) {
      // A different host settled the change. Serialize with local commands and
      // re-read after the wait, without issuing another command or audit event.
      const job = this.tail
        .catch(() => {})
        .then(async () => {
          state = await this.store.read(key);
          if (
            this.entries.get(key) === owner &&
            state.phase === 'idle' &&
            state.enabled !== (owner.current()?.state === 2)
          )
            await owner.apply(state.enabled);
        });
      this.tail = job;
      await job;
    }
    const active = owner?.current()?.state === 2;
    return {
      ...state,
      active,
      available: !!owner,
      status:
        state.phase === 'failed'
          ? 'failed'
          : state.phase === 'changing'
            ? this.applying.has(key)
              ? 'changing'
              : 'failed'
            : active
              ? 'enabled'
              : state.enabled
                ? 'unavailable'
                : 'disabled'
    };
  }

  change(
    key: string,
    expected: number,
    enabled: boolean,
    commandKey: string,
    subjectId: string,
    authorize: () => Promise<boolean> = async () => true
  ) {
    const job = this.tail
      .catch(() => {})
      .then(async () => {
        if (!(await authorize())) throw new RuntimePluginControlError('denied');
        const owner = this.entries.get(key);
        if (!owner) throw new RuntimePluginControlError('unavailable');
        const current = await this.store.read(key);
        if (current.commandKey === commandKey) {
          if (current.enabled !== enabled || current.revision !== expected + 1)
            throw new RuntimePluginControlError('conflict');
          return this.view(key, false);
        }
        this.applying.add(key);
        try {
          // Finish a previously persisted stop before replacing its intent with enable.
          // A crash here must still recover the stop, not silently resurrect old attempts.
          if (enabled && !current.enabled && current.phase !== 'idle') {
            if (current.revision !== expected) throw new RuntimePluginControlError('conflict');
            await owner.apply(false);
            await this.store.settle(key, current.revision, 'idle');
          }
          const claimed = await this.store.claim(key, expected, enabled, commandKey, subjectId);
          try {
            await owner.apply(enabled);
            await this.store.settle(key, claimed.revision, 'idle');
          } catch {
            await this.store.settle(key, claimed.revision, 'failed');
          }
        } finally {
          this.applying.delete(key);
        }
        return this.view(key, false);
      });
    this.tail = job;
    return job;
  }
}
