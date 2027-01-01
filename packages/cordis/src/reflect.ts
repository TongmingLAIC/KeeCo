import { defineProperty, isNullable } from '@keeco/cosmokit';
import type { Dict } from '@keeco/cosmokit';
import { Context } from './context.js';
import { getTraceable, symbols, withProps } from './utils.js';
import { Fiber, FiberState } from './fiber.js';

declare module './context.js' {
  interface Context {
    /**
     * Read a service from the store without the inject requirement.
     *
     * @param name — the service name.
     * @param strict — when `true` (default), only return implementations
     * whose providing fiber is currently active.
     * @returns the service value, or `undefined` when not (yet) provided.
     */
    get<K extends string & keyof this>(name: K, strict?: boolean): undefined | this[K];
    /** Same as above for service names outside the typed `Context` surface. */
    get(name: string, strict?: boolean): any;
    /**
     * Overwrite a provided service's value.
     *
     * Only the fiber that provided the service may set it; setting an
     * unprovided name throws.
     *
     * @param name — the service name.
     * @param value — the new service value.
     */
    set<K extends string & keyof this>(name: K, value: undefined | this[K]): void;
    /** Same as above for service names outside the typed `Context` surface. */
    set(name: string, value: any): void;
    /**
     * Register a service implementation owned by the current fiber.
     *
     * The service becomes visible to dependents in the same isolation scope
     * once the fiber is active; it is unregistered (waking dependents) when
     * the returned disposer runs or the fiber unloads. Throws if the name is
     * already provided in this scope or declared as an accessor.
     *
     * @param name — the service name.
     * @param value — the service value.
     * @returns a disposer that unregisters the service.
     */
    provide<K extends string & keyof this>(name: K, value: undefined | this[K]): () => void;
    /** Same as above for service names outside the typed `Context` surface. */
    provide(name: string, value?: any): () => void;
    /**
     * Define a computed context property backed by get/set hooks.
     *
     * The accessor is removed when the current fiber unloads. Throws if the
     * name is already declared.
     *
     * @param name — the context property name.
     * @param options — the `get` hook and optional `set` hook.
     */
    accessor(name: string, options: Omit<Property.Accessor, 'type'>): void;
    /**
     * Expose selected members of a service directly on `ctx`.
     *
     * Each mixed-in key becomes an accessor that forwards to the service
     * (binding methods to it), so e.g. `ctx.on` forwards to `ctx.events.on`.
     * Mixins are removed when the current fiber unloads.
     *
     * @param name — the context property holding the source service.
     * @param mixins — keys to forward, or a source-key → ctx-key map.
     */
    mixin<K extends string & keyof this>(
      name: K,
      mixins: (keyof this & keyof this[K])[] | Dict<string>
    ): void;
    /** Same as above with a source object instead of a context property name. */
    mixin<T extends {}>(source: T, mixins: (keyof this & keyof T)[] | Dict<string>): void;
  }
}

function enhanceError(error: Error) {
  const lines = error.stack!.split('\n');
  lines.splice(0, 2, `Error: ${error.message}`);
  error.stack = lines.join('\n');
  return error;
}

const RESERVED_WORDS = ['prototype', 'then'];

// - is a symbol
// - is a reserved word (prototype, then)
// - is a number string (0, 1, 2, ...)
// - starts with `_`
export function isSpecialProperty(prop: string | symbol): prop is symbol {
  return (
    typeof prop === 'symbol' ||
    RESERVED_WORDS.includes(prop) ||
    parseInt(prop).toString() === prop ||
    prop.startsWith('_')
  );
}

/** Context property definition known by the reflection service. */
export type Property = Property.Service | Property.Accessor;

/** Property definition variants understood by `ReflectService`. */
export namespace Property {
  /** Service property backed by a provided implementation. */
  export interface Service {
    /** Discriminator. */
    type: 'service';
  }

  /** Computed context property backed by custom get/set hooks. */
  export interface Accessor {
    /** Discriminator. */
    type: 'accessor';
    /** Compute the property value; `error` carries the caller stack for diagnostics. */
    get: (this: Context, receiver: any, error: Error) => any;
    /** Internal accessors that never consume a caller error may avoid capturing a stack. */
    getWithoutError?: (this: Context, receiver: any) => any;
    /** Optional setter; return `false` to reject the write. */
    set?: (this: Context, value: any, receiver: any, error: Error) => boolean;
  }
}

/** Concrete service implementation record stored in the root reflect service. */
export interface Impl {
  ctx: Context;
  isolate: symbol;
  /** The service name. */
  name: string;
  /** The fiber that provided the service (owns its lifetime). */
  fiber: Fiber;
  /** The current service value. */
  value?: any;
  /** Optional availability predicate consulted before dependents may load. */
  check?: () => boolean;
}

/**
 * Reflection and service-resolution layer installed as `ctx.reflect`.
 *
 * This service powers the context proxy, service registration, accessors, and
 * the mixins that expose core service methods directly on `ctx`.
 */
export class ReflectService {
  /** Proxy traps implementing service resolution for every context object. */
  static handler: ProxyHandler<Context> = {
    get: (target, prop, ctx: Context) => {
      if (isSpecialProperty(prop)) {
        return Reflect.get(target, prop, ctx);
      }
      if (Reflect.has(target, prop)) {
        return getTraceable(ctx, Reflect.get(target, prop, ctx));
      }

      let error: Error | undefined;
      const callerError = () => (error ??= new Error(`未声明 inject 时无法读取属性 "${prop}"`));

      try {
        const def = target.reflect.props[prop];
        if (def?.type === 'accessor') {
          return def.getWithoutError
            ? def.getWithoutError.call(ctx, ctx[symbols.receiver])
            : def.get.call(ctx, ctx[symbols.receiver], callerError());
        }

        const site = (ctx[symbols.shadow] as Context | undefined) ?? ctx;
        if (!site.fiber.runtime) return ctx.reflect.get(prop, false);
        const resolve = () => {
          let table = site[symbols.isolate];
          const key = table[prop];
          let fiber = site.fiber;
          while (true) {
            let own: Impl | undefined;
            for (const provision of fiber._provided) {
              if (provision.name === prop && provision.isolate === key) own = provision;
            }
            if (own) return getTraceable(ctx, own.value);
            while (table !== fiber.ctx[symbols.isolate]) {
              if (!table || Object.hasOwn(table, prop)) throw callerError();
              table = Object.getPrototypeOf(table);
            }
            const impl = fiber.store?.[prop];
            if (impl) return getTraceable(ctx, impl.value);
            if (prop in fiber.inject) {
              callerError().message = `cannot get required service "${prop}" in inactive context`;
              throw error;
            }
            if (!fiber.runtime) throw callerError();
            fiber = fiber.parent.fiber;
          }
        };
        const events = ctx.events;
        return events._hooks['internal/get']?.length
          ? events.waterfall('internal/get', ctx, prop, callerError(), resolve)
          : resolve();
      } catch (e: any) {
        throw error && e === error ? enhanceError(e) : e;
      }
    },

    set: (target, prop, value, ctx: Context) => {
      if (isSpecialProperty(prop)) {
        return Reflect.set(target, prop, value, ctx);
      }

      const error = new Error(`未声明 provide 时无法设置属性 "${prop}"`);
      const def = target.reflect.props[prop];
      if (!def) {
        if (!ctx.fiber.runtime) return Reflect.set(target, prop, value, ctx);
        throw enhanceError(error);
      }

      try {
        if (def.type === 'accessor') {
          if (!def.set) return false;
          return def.set.call(ctx, value, ctx[symbols.receiver], error);
        }

        return ctx.events.waterfall('internal/set', ctx, prop, value, error, () => {
          return ctx.reflect.set(prop, value, error);
        });
      } catch (e: any) {
        throw e === error ? enhanceError(e) : e;
      }
    },

    has: (target, prop) => {
      if (isSpecialProperty(prop)) {
        return Reflect.has(target, prop);
      }
      if (Reflect.has(target, prop)) return true;
      return !!target.reflect.props[prop];
    }
  };

  /** Service implementations, keyed by isolation label. */
  public store: Dict<Impl, symbol> = Object.create(null);
  /** Declared context properties (services and accessors), by name. */
  public props: Dict<Property> = Object.create(null);
  private readonly injectors = new Map<string, Set<Fiber>>();
  private readonly subscriptions = new WeakMap<Fiber, Set<string>>();

  /** Maintain the reverse dependency index, including Loader-added injection declarations. */
  watch(fiber: Fiber) {
    const names = new Set(Object.keys(fiber.inject));
    const previous = this.subscriptions.get(fiber);
    for (const name of previous ?? []) {
      if (names.has(name)) continue;
      const fibers = this.injectors.get(name)!;
      fibers.delete(fiber);
      if (!fibers.size) this.injectors.delete(name);
    }
    for (const name of names) {
      let fibers = this.injectors.get(name);
      if (!fibers) this.injectors.set(name, (fibers = new Set()));
      fibers.add(fiber);
    }
    this.subscriptions.set(fiber, names);
  }

  unwatch(fiber: Fiber) {
    for (const name of this.subscriptions.get(fiber) ?? []) {
      const fibers = this.injectors.get(name)!;
      fibers.delete(fiber);
      if (!fibers.size) this.injectors.delete(name);
    }
    this.subscriptions.delete(fiber);
  }

  constructor(public ctx: Context) {
    defineProperty(this, symbols.tracker, {
      property: 'ctx',
      noShadow: true
    });

    this.mixin('reflect', ['get', 'set', 'provide', 'accessor', 'mixin']);
    this.mixin('fiber', ['runtime', 'effect']);
    this.mixin('registry', ['inject', 'plugin']);
    this.mixin('events', ['on', 'once', 'parallel', 'emit', 'serial', 'bail', 'waterfall']);
  }

  /**
   * Read a service from the store without the inject requirement.
   *
   * @param name — the service name.
   * @param strict — when `true`, only return implementations whose providing
   * fiber is currently active.
   * @returns the service value, or `undefined` when not (yet) provided.
   */
  get(name: string, strict = true) {
    return getTraceable(this.ctx, this._getImpl(name, strict)?.value);
  }

  _getImpl(name: string, strict = true) {
    const key = this.ctx[symbols.isolate][name];
    const impl = key && this.store[key];
    if (!impl) return;
    if (strict && impl.fiber.state !== FiberState.ACTIVE) return;
    return impl;
  }

  /**
   * Overwrite a provided service's value.
   *
   * @param name — the service name.
   * @param value — the new service value.
   * @param error — carrier for the caller stack in diagnostics.
   * @returns `true` on success.
   * @throws when `name` was never provided, or was provided by another fiber.
   */
  set(name: string, value: any, error?: Error) {
    const key = this.ctx[symbols.isolate][name];
    const impl = this.store[key];
    if (!impl) {
      throw new Error(`未声明 provide 时无法设置属性 "${name}"`);
    }
    if (impl.fiber !== this.ctx.fiber) {
      throw new Error(`无法在多个 fiber 中设置属性 "${name}"`);
    }
    impl.value = value;
    return true;
  }

  /**
   * Register a service implementation owned by the current fiber.
   *
   * See the `ctx.provide()` overload above for the full contract.
   *
   * @param name — the service name.
   * @param value — the service value.
   * @param check — optional availability predicate for dependents.
   * @returns a disposer that unregisters the service.
   */
  provide(name: string, value?: any, check?: () => boolean) {
    return this.ctx.fiber.effect(
      () => {
        if (!this.props[name]) {
          this.props[name] ??= { type: 'service' };
        } else if (this.props[name].type !== 'service') {
          throw new Error(`属性 "${name}" 已声明为 ${this.props[name].type}`);
        }

        this.ctx.root[symbols.isolate][name] ??= Symbol(name);
        const key = this.ctx[symbols.isolate][name];
        const impl: Impl = {
          name,
          value,
          ctx: this.ctx,
          isolate: key,
          fiber: this.ctx.fiber,
          check
        };
        if (this.store[key]) {
          throw new Error(`服务 "${name}" 已注册在 <${this.store[key].fiber.name}>`);
        }
        this.store[key] = impl;
        this.ctx.fiber._provided.add(impl);
        if (this.ctx.fiber.state === FiberState.ACTIVE) {
          this.notify([name]);
        }
        let dependents: Fiber[] | undefined;
        return async () => {
          const retry = !!dependents;
          if (!dependents) {
            // A failed withdrawal remains retryable, but must never withdraw
            // a replacement implementation or lose its original dependents.
            if (this.store[impl.isolate] === impl) delete this.store[impl.isolate];
            dependents = this.notify([name]);
          }
          const results = await Promise.allSettled(
            dependents.map((fiber) => fiber._awaitCleanup(retry))
          );
          const errors = results.flatMap((result) =>
            result.status === 'rejected' ? [result.reason] : []
          );
          if (errors.length) throw new AggregateError(errors, `服务 ${name} 清理失败`);
          // ensure self access before dependencies cleanup
          this.ctx.fiber._provided.delete(impl);
        };
      },
      `ctx.provide(${JSON.stringify(name)})`
    );
  }

  /**
   * Re-evaluate every fiber that requires one of the given services.
   *
   * @param names — the service names that changed.
   * @param filter — restricts notification to matching isolation scopes.
   * @returns the fibers whose dependency state was refreshed.
   */
  notify(
    names: string[],
    filter = (ctx: Context, name: string) =>
      ctx[symbols.isolate][name] === this.ctx[symbols.isolate][name]
  ) {
    const fibers: Fiber[] = [];
    const candidates = new Set<Fiber>();
    for (const name of names) {
      for (const fiber of this.injectors.get(name) ?? []) candidates.add(fiber);
    }
    for (const fiber of candidates) {
      if (fiber.uid === null) continue;
      let hasUpdate = false;
      for (const name of names) {
        if (!(name in fiber.inject)) continue;
        if (!filter(fiber.ctx, name)) continue;
        hasUpdate = true;
        fiber._checkImpl(name);
      }
      if (!hasUpdate) continue;
      fiber._refresh();
      fibers.push(fiber);
    }
    for (const name of names) {
      const self: Context = Object.create(this.ctx);
      self[symbols.filter] = (target: Context) => filter(target, name);
      this.ctx.events.emit(self, 'internal/service', name, this._getImpl(name, false)?.value);
    }
    return fibers;
  }

  /**
   * Define a computed context property backed by get/set hooks.
   *
   * @param name — the context property name.
   * @param options — the `get` hook and optional `set` hook.
   * @returns a disposer that removes the accessor.
   */
  accessor(name: string, options: Omit<Property.Accessor, 'type'>) {
    return this.ctx.fiber.effect(
      () => {
        if (name in this.props) {
          throw new Error(`属性 "${name}" 已声明为 ${this.props[name].type}`);
        }
        this.props[name] = { type: 'accessor', ...options };
        return () => delete this.props[name];
      },
      `ctx.accessor(${JSON.stringify(name)})`
    );
  }

  /**
   * Expose selected members of a service directly on `ctx`.
   *
   * See the `ctx.mixin()` overload above for the full contract.
   *
   * @param source — a context property name or a source object.
   * @param mixins — keys to forward, or a source-key → ctx-key map.
   * @returns a disposer that removes all created accessors.
   */
  mixin(source: any, mixins: string[] | Dict<string>) {
    const self = this;
    return this.ctx.fiber.effect(
      function* () {
        const entries = Array.isArray(mixins)
          ? mixins.map((key) => [key, key])
          : Object.entries(mixins);
        for (const [key, value] of entries) {
          const get = function (this: Context, receiver: any) {
            const service = this[source];
            if (isNullable(service)) return service;
            const mixin = receiver ? withProps(receiver, service) : service;
            const value = Reflect.get(service, key, mixin);
            if (typeof value !== 'function') return value;
            return value.bind(mixin ?? service);
          };
          yield self.accessor(value, {
            get,
            getWithoutError: get,
            set(value, receiver, error) {
              const service = this[source];
              const mixin = receiver ? withProps(receiver, service) : service;
              return Reflect.set(service, key, value, mixin);
            }
          });
        }
      },
      `ctx.mixin(${JSON.stringify(source)})`
    );
  }

  /**
   * Attach this context's tracing wrapper to a value.
   *
   * @param value — the value to wrap.
   * @returns the traceable wrapper (or the value itself when not applicable).
   */
  trace<T>(value: T) {
    return getTraceable(this.ctx, value);
  }

  /**
   * Wrap a callback so calls trace `this` and arguments to this context.
   *
   * @param callback — the function to wrap.
   * @returns a proxy delegating to `callback` with traced values.
   */
  bind<T extends Function>(callback: T) {
    return new Proxy(callback, {
      apply: (target, thisArg, args) => {
        return Reflect.apply(
          target,
          this.trace(thisArg),
          args.map((arg) => this.trace(arg))
        );
      },
      construct: (target, args, newTarget) => {
        return Reflect.construct(
          target,
          args.map((arg) => this.trace(arg)),
          newTarget
        );
      }
    });
  }
}
