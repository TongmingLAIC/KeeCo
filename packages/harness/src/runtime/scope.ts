/**
 * Scoped-context primitives (adopted from deepseek-harness `dsh-scope`,
 * commit 477b4f420553e8a52c2fbccc464d7561b239c443, MIT; see
 * docs/runtime/upstream-lock.json and THIRD-PARTY-NOTICES.md).
 *
 * KeeCo owns this implementation. The semantics are preserved exactly:
 * mint a Cordis context that tags registrations with an opaque identity,
 * build routing-only event carriers for that identity, and share the
 * insertion-ordered storage/effect-ownership tables scope-aware registries
 * are built on. Scope is a resource/visibility boundary, never a tenant
 * security sandbox.
 *
 * Adoption record: logic and interface shapes ported verbatim from the
 * upstream compiled output (`dsh-scope/lib/index.js`); the only changes are
 * the local Cordis import (`@keeco/cordis`) and TypeScript types restored
 * from the upstream `.d.ts` surface.
 */

import { Context } from '@keeco/cordis';

/**
 * Opaque scope identity: the tag written by {@link createScope}.
 *
 * Structurally `object`, deliberately not branded: keys are minted as plain
 * objects ({@link mintScope}) and an agent subject serves as its own key
 * ({@link agentCarrier}). Scope is a resource/visibility boundary, never a
 * tenant security sandbox, so nominal typing would add no safety.
 */
export type ScopeKey = object;

/** Brand marking a value as a scope carrier for one tagged service type. */
declare const ScopedBrand: unique symbol;

/**
 * The type of a scope routing carrier for `T`: a value {@link scopeTarget}
 * built from a `T`, preserving its call signature while admitting scope-aware
 * event listeners. The brand is phantom — it exists only at compile time.
 */
export type Scoped<T extends object> = object & {
  readonly [ScopedBrand]: T;
};

/** Context tag written by {@link createScope}. */
const kScope = Symbol('keeco.scope');

/** The key associated with each carrier; presence distinguishes an unkeyed carrier from a non-carrier. */
const carrierKeys = new WeakMap<object, ScopeKey | undefined>();

/**
 * The enclosing scope of each key. One relation powers both directions of
 * scope nesting: registration views inherit DOWN the chain (a child scope
 * sees its ancestors' layers — {@link ScopedLayers}), and event admission
 * extends UP it (a listener tagged with an ancestor receives events
 * dispatched to a descendant key — {@link scopeTarget}).
 */
const scopeParents = new WeakMap<ScopeKey, ScopeKey | undefined>();

/** Cycle-checked write shared by the bind and every rebind. */
function linkScopeParent(key: ScopeKey, parent: ScopeKey | undefined): void {
  for (let cursor = parent; cursor !== undefined; cursor = scopeParents.get(cursor)) {
    if (cursor === key) throw new Error('keeco 作用域：父级作用域链接会形成环。');
  }
  scopeParents.set(key, parent);
}

/** The binding {@link bindScopeParent} returns; alone may re-link its key. */
export interface ScopeParentBinding {
  rebind(next: ScopeKey | undefined): void;
}

/**
 * Bind `parent` as `key`'s enclosing scope, once.
 *
 * A key that already has a parent throws: there is no open re-link path, so a
 * scope's ancestry cannot be moved by anyone but the original binder, who
 * alone receives the {@link ScopeParentBinding}. A link that would close a
 * cycle is rejected, because every chain consumer walks parents to the root.
 */
export function bindScopeParent(key: ScopeKey, parent: ScopeKey | undefined): ScopeParentBinding {
  if (scopeParents.has(key))
    throw new Error(
      'keeco scope: scope key is already bound to a parent; re-linking requires the binding returned by the original bind'
    );
  linkScopeParent(key, parent);
  return {
    rebind(parent: ScopeKey): void {
      linkScopeParent(key, parent);
    }
  };
}

/**
 * Read one key's enclosing scope.
 * @returns its parent key, or `undefined` for a root scope.
 */
export function scopeParentOf(key: ScopeKey): ScopeKey | undefined {
  return scopeParents.get(key);
}

/**
 * The chain from a key to its root ancestor.
 * @returns keys nearest-first: `[key, parent, grandparent, …]`.
 */
export function scopeChainOf(key: ScopeKey | undefined): ScopeKey[] {
  const chain: ScopeKey[] = [];
  for (let cursor = key; cursor !== undefined; cursor = scopeParents.get(cursor)) {
    chain.push(cursor);
  }
  return chain;
}

/** What {@link createScope} returns: the scoped context and disposal boundaries. */
export interface ScopeHandle {
  /** The scoped context: inherits the minting plugin's dependency API. */
  readonly ctx: Context;
  /** The raw backing fiber disposer (does not wait async inertia). */
  readonly rawDispose: () => Promise<void>;
  /** Shared quiescent disposal — follows async teardown to completion. */
  readonly dispose: () => Promise<void>;
}

/** Follow a Cordis fiber through asynchronous teardown even if its raw disposer was already claimed. */
async function quiesceFiber(fiber: {
  dispose(): Promise<void>;
  inertia?: Promise<unknown> | undefined;
}): Promise<void> {
  await Promise.resolve(fiber.dispose());
  while (fiber.inertia !== undefined) await fiber.inertia;
}

/** Shared no-op plugin used as the backing scope fiber. */
function scope(): void {}

/**
 * Mint a scope under `ctx`. The scoped context inherits the minting plugin's
 * dependency API and owns every registration made through it.
 */
export function createScope(
  ctx: Context,
  key: ScopeKey,
  options?: { readonly parent?: ScopeKey }
): ScopeHandle {
  if (options?.parent !== undefined) bindScopeParent(key, options.parent);
  const fiber = ctx.plugin(scope);
  const scoped = fiber.ctx.extend({ [kScope]: key });
  let disposing: Promise<void> | undefined;
  return {
    ctx: scoped,
    rawDispose: fiber.dispose,
    dispose: () => (disposing ??= quiesceFiber(fiber))
  };
}

/**
 * Read the nearest scope tag inherited by a context.
 * @returns its scope key, or `undefined` for an unscoped context.
 */
export function scopeOf(ctx: Context): ScopeKey | undefined {
  return (ctx as unknown as Record<symbol, ScopeKey | undefined>)[kScope];
}

/**
 * Build an opaque receiver that preserves the base filter, admits untagged
 * listeners globally, and admits tagged listeners for a matching key or any
 * of its ancestors ({@link bindScopeParent}): a listener owned by an
 * enclosing scope receives every descendant scope's events. A tag BELOW the
 * dispatch key stays excluded — events flow up the chain, never down.
 */
export function scopeTarget<T extends object>(base: T, key: ScopeKey | undefined): Scoped<T> {
  const baseFilter = (base as { [Context.filter]?: (ctx: Context) => boolean })[Context.filter];
  const carrier = {
    [Context.filter](ctx: Context): boolean {
      if (baseFilter !== undefined && !baseFilter.call(base, ctx)) return false;
      const tag = scopeOf(ctx);
      if (tag === undefined) return true;
      for (let cursor = key; cursor !== undefined; cursor = scopeParents.get(cursor)) {
        if (cursor === tag) return true;
      }
      return false;
    }
  } as T;
  carrierKeys.set(carrier, key);
  return carrier as Scoped<T>;
}

/**
 * Test whether a value is a scope carrier.
 */
export function isScopeCarrier(value: unknown): value is Scoped<object> {
  return typeof value === 'object' && value !== null && carrierKeys.has(value);
}

/**
 * Read a carrier's routing key.
 * @returns the carrier key, or `undefined` for an unkeyed/non-carrier value.
 */
export function carrierKeyOf(value: unknown): ScopeKey | undefined {
  if (!isScopeCarrier(value)) return undefined;
  return carrierKeys.get(value as object);
}

/**
 * Insertion-ordered named entries with caller-owned duplicate diagnostics.
 *
 * Values are borrowed. Iterators are live within one nonempty table
 * generation; draining the table detaches them from later insertions. Each
 * successful insertion returns an idempotent undo for that exact entry.
 */
export class NamedEntries<V> {
  private readonly duplicateError: (name: string) => Error;
  private data: Map<string, V> = new Map();

  constructor(duplicateError: (name: string) => Error) {
    this.duplicateError = duplicateError;
  }

  /**
   * Insert one unique name.
   * @returns an idempotent undo that removes only this insertion.
   */
  insert(name: string, value: V): () => void {
    const data = this.data;
    if (data.has(name)) throw this.duplicateError(name);
    data.set(name, value);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      data.delete(name);
      if (data.size === 0 && this.data === data) this.data = new Map();
    };
  }

  /** Read one named value (`undefined` when absent). */
  get(name: string): V | undefined {
    return this.data.get(name);
  }

  /** Test one name for membership. */
  has(name: string): boolean {
    return this.data.has(name);
  }

  /** Iterate live names in insertion order. */
  keys(): IterableIterator<string> {
    return this.data.keys();
  }

  /** Iterate live entries in insertion order. */
  entries(): IterableIterator<[string, V]> {
    return this.data.entries();
  }

  /** Iterate live values in insertion order. */
  values(): IterableIterator<V> {
    return this.data.values();
  }

  /** Whether this table has no entries. */
  isEmpty(): boolean {
    return this.data.size === 0;
  }
}

/**
 * Insertion-ordered anonymous entries with independent registration identity.
 *
 * Equal values remain separate registrations. Values are borrowed, and
 * iterators are live within one nonempty table generation; draining the table
 * detaches them from later appends.
 */
export class AnonymousEntries<V> {
  private data: Map<symbol, V> = new Map();

  /** Append one independently owned value; returns an idempotent undo for this exact append. */
  append(value: V): () => void {
    const data = this.data;
    const key = Symbol();
    data.set(key, value);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      data.delete(key);
      if (data.size === 0 && this.data === data) this.data = new Map();
    };
  }

  /** Iterate live values in insertion order. */
  values(): IterableIterator<V> {
    return this.data.values();
  }

  /** Whether this table has no entries. */
  isEmpty(): boolean {
    return this.data.size === 0;
  }
}

/** One scope's aggregate contribution to a registry. */
export interface ScopeLayer {
  /** Whether every table in this layer is empty. */
  isEmpty(): boolean;
}

/** Options for {@link ScopedLayers.effect}. */
export interface ScopedEffectOptions {
  /** Cordis effect label. */
  readonly label?: string;
  /** Optional change notification (default `true`). */
  readonly notify?: boolean;
}

/**
 * Own the global and exact-scope layers for one registry.
 *
 * Reads never create scoped layers. Registrations derive both visibility and
 * effect ownership from the supplied Cordis context, collect undo before
 * notification, and reclaim only a completely empty aggregate layer.
 */
export class ScopedLayers<L extends ScopeLayer> {
  private readonly createLayer: (scope: ScopeKey | undefined) => L;
  private readonly onChange: () => void;
  /** The eagerly constructed context-global layer. */
  readonly global: L;
  private readonly scoped = new Map<ScopeKey, L>();

  constructor(createLayer: (scope: ScopeKey | undefined) => L, onChange: () => void) {
    this.createLayer = createLayer;
    this.onChange = onChange;
    this.global = createLayer(undefined);
  }

  /**
   * Read an existing exact-scope overlay. Deliberately chain-blind: callers
   * addressing one scope's OWN contributions must not silently pick up an
   * ancestor's — use {@link ScopedLayers.chainLayers} where inheritance is
   * the point.
   */
  peek(scope: ScopeKey | undefined): L | undefined {
    if (scope === undefined) return undefined;
    return this.scoped.get(scope);
  }

  /**
   * Existing overlays along the scope's parent chain, farthest ancestor first
   * and the exact scope last, so a caller layering them in order gives the
   * nearest scope the final word.
   */
  chainLayers(scope: ScopeKey | undefined): L[] {
    const layers: L[] = [];
    for (const key of scopeChainOf(scope).reverse()) {
      const layer = this.scoped.get(key);
      if (layer !== undefined) layers.push(layer);
    }
    return layers;
  }

  /**
   * Materialize global named entries followed by scope-chain shadows,
   * farthest ancestor first, so the nearest scope's entry wins a name.
   */
  merge<P>(scope: ScopeKey | undefined, pick: (layer: L) => NamedEntries<P>): Map<string, P> {
    const merged = new Map<string, P>(pick(this.global).entries());
    for (const layer of this.chainLayers(scope)) {
      for (const [name, value] of pick(layer).entries()) merged.set(name, value);
    }
    return merged;
  }

  /**
   * Attach one synchronous layer mutation to its registration context.
   * @returns the exact disposer returned by `ctx.effect()`.
   */
  effect(ctx: Context, action: (layer: L) => () => void, options: ScopedEffectOptions): () => void {
    const scope = scopeOf(ctx);
    const notify = options.notify ?? true;
    return ctx.effect(
      function* (this: ScopedLayers<L>) {
        let layer: L;
        let created = false;
        if (scope === undefined) {
          layer = this.global;
        } else {
          const existing = this.scoped.get(scope);
          if (existing === undefined) {
            layer = this.createLayer(scope);
            this.scoped.set(scope, layer);
            created = true;
          } else {
            layer = existing;
          }
        }
        let undo: () => void;
        try {
          undo = action(layer);
        } catch (error) {
          if (scope !== undefined && created && layer.isEmpty()) this.scoped.delete(scope);
          throw error;
        }
        yield () => {
          undo();
          if (scope !== undefined && layer.isEmpty()) this.scoped.delete(scope);
          if (notify) this.onChange();
        };
        if (notify) this.onChange();
      }.bind(this),
      options.label
    );
  }
}
