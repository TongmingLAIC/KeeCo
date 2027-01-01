import type { Dispose, SlotKind, SlotPresentation, SlotScope, SlotSource } from '@keeco/client-ui';

export interface SlotDeclaration {
  name: string;
  kind: SlotKind;
  scope: SlotScope;
  /** The host offers this position as a choice, so every contribution must say how it is named. */
  presentation?: boolean;
}

/** Identity, not the public name, authorizes rendering this declaration lifetime. */
export interface SlotHandle extends SlotDeclaration {
  readonly token: symbol;
}

export interface SlotEntry<T> {
  readonly token: symbol;
  readonly name: string;
  readonly id: string;
  readonly key?: string;
  readonly priority: number;
  readonly order: number;
  readonly legacy: boolean;
  readonly source?: SlotSource;
  readonly presentation?: SlotPresentation;
  readonly value: T;
  readonly onRemove?: Dispose;
  readonly declaration?: symbol;
}

type Declaration = { handle: SlotHandle; parent?: symbol; dispose: Dispose };
type Injection = {
  name: string;
  effect: () => void | Dispose;
  active?: SlotHandle;
  cleanup?: Dispose;
};
const providerIdentity = (source?: SlotSource) =>
  JSON.stringify(source ? [source.account, source.installationId, source.bundledPluginKey] : null);

/** One store for legacy surfaces and typed slots. No application or React state. */
export class SlotCore<T> {
  private entries: readonly SlotEntry<T>[] = [];
  private declarations = new Map<string, Declaration>();
  private injections = new Set<Injection>();
  private listeners = new Set<() => void>();
  private revision = 0;
  private batchDepth = 0;
  private changed = false;
  snapshot = () => this.entries;
  version = () => this.revision;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(entries = this.entries) {
    this.entries = entries;
    if (this.batchDepth) {
      this.changed = true;
      return;
    }
    this.revision++;
    for (const listener of this.listeners) listener();
  }
  batch<R>(operation: () => R): R {
    this.batchDepth++;
    try {
      return operation();
    } finally {
      this.batchDepth--;
      if (!this.batchDepth && this.changed) {
        this.changed = false;
        this.publish();
      }
    }
  }
  isLive(handle: SlotHandle) {
    return this.declarations.get(handle.name)?.handle === handle;
  }
  kind(name: string) {
    return this.declarations.get(name)?.handle.kind;
  }
  declare(definition: SlotDeclaration, parent?: symbol): { handle: SlotHandle; dispose: Dispose } {
    if (
      !definition.name ||
      !['single', 'list', 'keyed'].includes(definition.kind) ||
      !['root', 'session', 'session-maybe'].includes(definition.scope)
    )
      throw new Error('无效的插槽声明');
    if (this.declarations.has(definition.name)) throw new Error(`插槽已声明：${definition.name}`);
    if (parent && !this.entries.some((entry) => entry.token === parent))
      throw new Error('插槽所有者不可用');
    const handle = Object.freeze({ ...definition, token: Symbol(definition.name) });
    const dispose = () => {
      if (!this.isLive(handle)) return;
      this.declarations.delete(handle.name);
      const errors: unknown[] = [];
      for (const injection of [...this.injections])
        if (injection.active === handle) {
          const cleanup = injection.cleanup;
          delete injection.active;
          delete injection.cleanup;
          try {
            cleanup?.();
          } catch (error) {
            errors.push(error);
          }
        }
      for (const entry of [...this.entries])
        if (!entry.legacy && entry.declaration === handle.token) {
          try {
            this.remove(entry.token);
          } catch (error) {
            errors.push(error);
          }
        }
      this.publish();
      if (errors.length) throw new AggregateError(errors, 'Slot cleanup failed');
    };
    this.declarations.set(handle.name, { handle, ...(parent ? { parent } : {}), dispose });
    try {
      for (const injection of [...this.injections])
        if (injection.name === handle.name && this.isLive(handle)) this.start(injection, handle);
    } catch (error) {
      dispose();
      throw error;
    }
    this.publish();
    return { handle, dispose };
  }
  private start(injection: Injection, handle: SlotHandle) {
    if (!this.injections.has(injection)) return;
    injection.active = handle;
    const cleanup = injection.effect() || undefined;
    if (injection.active === handle && this.isLive(handle) && this.injections.has(injection))
      injection.cleanup = cleanup;
    else cleanup?.();
  }
  inject(name: string, effect: () => void | Dispose): Dispose {
    const injection: Injection = { name, effect };
    this.injections.add(injection);
    try {
      const handle = this.declarations.get(name)?.handle;
      if (handle) this.start(injection, handle);
    } catch (error) {
      this.injections.delete(injection);
      throw error;
    }
    return () => {
      if (!this.injections.delete(injection)) return;
      const cleanup = injection.cleanup;
      delete injection.active;
      delete injection.cleanup;
      cleanup?.();
    };
  }
  add(entry: SlotEntry<T>): Dispose {
    if (!entry.legacy) {
      const declaration = this.declarations.get(entry.name)?.handle;
      if (!declaration) throw new Error(`插槽未声明：${entry.name}`);
      if (
        !entry.source ||
        !!entry.source.installationId === !!entry.source.bundledPluginKey ||
        !entry.source.generation
      )
        throw new Error('插槽注册需要宿主来源');
      if (!Number.isFinite(entry.order) || !Number.isFinite(entry.priority))
        throw new Error('无效的插槽顺序');
      if (
        (declaration.kind === 'list' && !entry.id) ||
        (declaration.kind === 'keyed' && !entry.key)
      )
        throw new Error('插槽注册需要候选身份');
      if (declaration.presentation ? !entry.presentation : entry.presentation !== undefined)
        throw new Error(
          declaration.presentation ? '插槽注册需要 presentation' : '插槽注册不接受 presentation'
        );
      const cell = (value: SlotEntry<T>) =>
        declaration.kind === 'single' ? '' : declaration.kind === 'keyed' ? value.key : value.id;
      // Different installations are selected by the host before priority is compared.
      if (
        this.entries.some(
          (value) =>
            !value.legacy &&
            value.name === entry.name &&
            providerIdentity(value.source) === providerIdentity(entry.source) &&
            cell(value) === cell(entry) &&
            value.priority === entry.priority
        )
      )
        throw new Error('该优先级已注册插槽候选');
    } else if (this.entries.some((value) => value.legacy && value.id === entry.id)) {
      throw new Error('UI 贡献已注册');
    }
    this.publish([
      ...this.entries,
      entry.legacy
        ? entry
        : { ...entry, declaration: this.declarations.get(entry.name)!.handle.token }
    ]);
    return () => this.remove(entry.token);
  }
  private remove(token: symbol) {
    const removed = this.entries.find((entry) => entry.token === token);
    if (!removed) return;
    // Publish removal even when a child cleanup fails.
    this.entries = this.entries.filter((entry) => entry.token !== token);
    const errors: unknown[] = [];
    try {
      removed.onRemove?.();
    } catch (error) {
      errors.push(error);
    }
    for (const declaration of [...this.declarations.values()])
      if (declaration.parent === token) {
        try {
          declaration.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
    this.publish();
    if (errors.length) throw new AggregateError(errors, 'Slot child cleanup failed');
  }
  select(
    handle: SlotHandle,
    options: {
      entryKey?: string;
      installationId?: string;
      bundledPluginKey?: string;
      eligible?: (entry: SlotEntry<T>) => boolean;
      /** Optional list consumers can omit an ambiguous cell without losing unrelated entries. */
      onConflict?: (cell: string) => void;
    } = {}
  ): readonly SlotEntry<T>[] {
    if (!this.isLive(handle)) throw new Error('插槽渲染句柄不再被拥有');
    const candidates = this.entries.filter(
      (entry) =>
        entry.name === handle.name &&
        (!options.installationId || entry.source?.installationId === options.installationId) &&
        (!options.bundledPluginKey ||
          entry.source?.bundledPluginKey === options.bundledPluginKey) &&
        (handle.kind !== 'keyed' || entry.key === options.entryKey) &&
        (!options.eligible || options.eligible(entry))
    );
    const cells = new Map<string, SlotEntry<T>>();
    const conflicts = new Set<string>();
    for (const entry of candidates) {
      const cell = handle.kind === 'single' ? '' : handle.kind === 'keyed' ? entry.key! : entry.id;
      if (conflicts.has(cell)) continue;
      const previous = cells.get(cell);
      if (previous && providerIdentity(previous.source) !== providerIdentity(entry.source)) {
        if (handle.kind === 'list' && options.onConflict) {
          cells.delete(cell);
          conflicts.add(cell);
          options.onConflict(cell);
          continue;
        }
        throw new Error(`需要选择插槽提供方：${handle.name}`);
      }
      if (!previous || entry.priority < previous.priority) cells.set(cell, entry);
    }
    return [...cells.values()].sort(
      (a, b) =>
        a.order - b.order ||
        (a.legacy && b.legacy
          ? a.id.localeCompare(b.id)
          : this.entries.indexOf(a) - this.entries.indexOf(b))
    );
  }
}
