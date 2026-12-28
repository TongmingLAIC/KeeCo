import { defineProperty, isNullable } from '@keeco/cosmokit';
import type { Awaitable, Dict } from '@keeco/cosmokit';
import { Context } from './context.js';
import type { Plugin } from './registry.js';
import {
  buildOuterStack,
  composeError,
  DisposableList,
  getTraceable,
  isConstructor,
  isObject,
  symbols
} from './utils.js';
import type { Impl } from './reflect.js';
import type { StandardSchemaV1 } from '@standard-schema/spec';

declare module './context.js' {
  export interface Context extends Pick<Fiber, 'effect'> {
    /** The fiber (plugin runtime instance) that owns this context. */
    fiber: Fiber;
  }
}

const kValidationError = Symbol.for('ValidationError');

/** Error raised when plugin configuration fails standard-schema validation. */
export class ValidationError extends TypeError {
  name = 'ValidationError';

  /**
   * Build the aggregated message from schema issues.
   *
   * @param issues — the standard-schema issues, one message line each.
   */
  constructor(issues: readonly StandardSchemaV1.Issue[]) {
    super(
      `invalid config:\n` +
        issues
          .map((issue) => {
            if (issue.path) {
              return `  - ${issue.message} (at ${issue.path.join('.')})`;
            } else {
              return `  - ${issue.message}`;
            }
          })
          .join('\n')
    );
  }
}

Object.defineProperty(ValidationError.prototype, kValidationError, {
  value: true
});

/**
 * Validate and normalize config for a plugin runtime before it starts.
 *
 * @param runtime — the plugin runtime whose `Config` schema to apply.
 * @param config — the raw user config.
 * @returns the validated config, or `config` unchanged if the runtime has no schema.
 * @throws {ValidationError} when validation reports issues.
 */
export function resolveConfig(runtime: Plugin.Runtime, config: any) {
  if (!runtime.Config) return config;
  // TODO: async validation
  const result = runtime.Config['~standard'].validate(config);
  if ('then' in result) {
    throw new TypeError('不支持异步配置校验。');
  }
  if (result.issues) {
    throw new ValidationError(result.issues);
  } else {
    return (result as { value: unknown }).value;
  }
}

interface AsyncDisposable<T extends Awaitable<void> = Awaitable<void>> extends PromiseLike<
  () => T
> {
  (): T;
}

/**
 * Function returned by an effect to release resources during disposal.
 *
 * Disposers run in reverse registration order when the owning fiber unloads;
 * they may be async, in which case unloading awaits them.
 */
export type Disposable<T = any> = () => T;

/**
 * Effect body result accepted by `ctx.effect()` and plugin startup.
 *
 * Either a single disposer, a promise of one, or a (possibly async) iterable
 * yielding several — generator effects register each yielded disposer as it
 * is produced.
 */
export type Effect<T = any> = SyncEffect<T> | AsyncEffect<T>;

type SyncEffect<T = any> = Disposable<T> | Iterable<Disposable<T>, void, void>;

type AsyncEffect<T = any> = Promise<Disposable<T>> | AsyncIterable<Disposable<T>, void, void>;

/** Tree node used to expose nested effect labels for diagnostics. */
export interface EffectMeta {
  /** Human-readable effect label, e.g. `ctx.on("event")` or `ctx.provide("name")`. */
  label: string;
  /** Metadata of nested effects registered while this effect ran. */
  children: EffectMeta[];
}

interface EffectRunner<T> {
  epoch: T;
  execute: () => any;
  collect: (dispose: Disposable) => void;
  getOuterStack: () => string[];
}

// Public effect disposers remain single-shot, but structural owners and outer
// effects must still be able to join a cleanup that another caller started.
const effectInertia = new WeakMap<Disposable, () => void | Promise<void>>();

function runDisposable(dispose: Disposable) {
  const result = dispose();
  return effectInertia.get(dispose)?.() ?? result;
}

/** Notify plugin teardown without allowing one observer to break ownership cleanup. */
function emitPluginDisposed(context: Context, fiber: Fiber) {
  context.events.emitSafe('internal/plugin', fiber);
}

/**
 * Lifecycle state for one plugin fiber.
 *
 * `PENDING` — waiting for required services; `LOADING` — the plugin callback
 * is running; `ACTIVE` — loaded and providing; `FAILED` — the callback or its
 * config threw; `UNLOADING` — disposers are running; `DISPOSED` — the fiber
 * was removed and cannot restart.
 */
export enum FiberState {
  PENDING,
  LOADING,
  ACTIVE,
  FAILED,
  DISPOSED,
  UNLOADING
}

/** Framework error with a stable machine-readable code. */
export class CordisError extends Error {
  /**
   * @param code — the stable error code; also the default message.
   * @param message — optional human-readable override.
   */
  constructor(
    public code: CordisError.Code,
    message?: string
  ) {
    super(message ?? CordisError.Code[code]);
  }
}

/** Cordis error code definitions. */
export namespace CordisError {
  export type Code = keyof typeof Code;

  export const Code = {
    INACTIVE_EFFECT: 'cannot create effect on inactive context'
  } as const;
}

const INACTIVE = '__INACTIVE__';

/**
 * Runtime instance of one plugin application.
 *
 * A fiber tracks dependency state, validated config, lifecycle effects, and
 * cleanup for the plugin context returned by `ctx.plugin()`.
 */
export class Fiber {
  /** Unique id within the registry; 0 for the root fiber, `null` once disposed. */
  public uid: number | null;
  /** The context this fiber's plugin runs in (extends the parent context). */
  public readonly ctx: Context;
  /** The validated plugin config (updated by `update()`). */
  public config: any;
  /** The raw plugin config, re-resolved before each activation. */
  public _config: any;
  /** Current lifecycle state; transitions emit `internal/status`. */
  public state = FiberState.PENDING;
  /** Dispose this fiber: unload the plugin, then settle once cleanup finished. */
  public readonly dispose: () => Promise<void>;
  /** Snapshot of required service implementations while loaded; `undefined` otherwise. */
  public store: Dict<Impl> | undefined;
  /** The in-flight load/unload transition, if one is currently running. */
  public inertia: Promise<void> | undefined;

  public readonly _hooks: Dict<DisposableList<Function>> = Object.create(null);
  public readonly _disposables = new DisposableList<Disposable>();
  /** Implementations owned by this fiber, independent of injection and isolation labels. */
  public readonly _provided = new Set<Impl>();

  // Same as `this.ctx`, but with a more specific type.
  protected context: Context;

  private readonly scopeLabel?: string;
  private _error: any;
  private _cleanupError: unknown;
  private _revision = 0;
  /** A timed-out cleanup is unconfirmed; it is never reported as released. */
  public cleanupTimeoutMs = 30_000;
  private _runner: EffectRunner<string>;
  private _store: Dict<Impl> = Object.create(null);

  /**
   * Create a fiber. Plugin authors normally obtain fibers from `ctx.plugin()`
   * rather than constructing them directly.
   *
   * @param parent — the context the plugin was loaded from.
   * @param config — raw config, validated against the runtime's schema.
   * @param inject — resolved dependency map (service name → intercept config).
   * @param runtime — the shared plugin runtime, or `null` for the root fiber.
   * @param getOuterStack — captures the caller stack for effect diagnostics.
   */
  constructor(
    public parent: Context,
    config: any,
    public inject: Dict<any>,
    public runtime: Plugin.Runtime | null,
    getOuterStack: () => string[],
    scope?: { owner?: Context; label: string }
  ) {
    this._config = config;
    if (runtime) this.cleanupTimeoutMs = parent.fiber.cleanupTimeoutMs;
    const collect = (dispose: Disposable) => {
      this._disposables.push(dispose);
    };

    if (runtime) {
      this.uid = parent.registry.counter;
      this.ctx = this.context = parent.extend({ fiber: this });
      const updateSubscriptions = () => {
        if (this.uid !== null) this.ctx.reflect.watch(this);
      };
      this.inject = new Proxy(inject, {
        set(target, prop, value) {
          const result = Reflect.set(target, prop, value);
          updateSubscriptions();
          return result;
        },
        deleteProperty(target, prop) {
          const result = Reflect.deleteProperty(target, prop);
          updateSubscriptions();
          return result;
        },
        defineProperty(target, prop, descriptor) {
          const result = Reflect.defineProperty(target, prop, descriptor);
          updateSubscriptions();
          return result;
        }
      });

      const injectEntries = Object.entries(this.inject);
      if (injectEntries.length) {
        this.ctx[Context.intercept] = Object.create(parent[Context.intercept]);
        for (const [name, config] of injectEntries) {
          if (isNullable(config)) continue;
          this.ctx[Context.intercept][name] = config;
        }
      }

      this._runner = {
        epoch: INACTIVE,
        getOuterStack,
        execute: function () {
          if (isConstructor(runtime.callback)) {
            const instance = new runtime.callback(this.ctx, this.config);
            for (const hook of instance?.[symbols.initHooks] ?? []) {
              hook();
            }
            return instance?.[symbols.init]?.();
          } else {
            return runtime.callback(this.ctx, this.config);
          }
        },
        collect
      };

      this.dispose = parent.fiber.effect(() => {
        const remove = runtime.fibers.push(this);
        return async () => {
          this.uid = null;
          this.ctx.reflect.unwatch(this);
          emitPluginDisposed(this.context, this);
          if (this.ctx.registry.has(runtime.callback)) {
            remove();
            if (!runtime.fibers.length) {
              this.ctx.registry.delete(runtime.callback);
            }
          }
          await this._finishDisposal();
        };
      }, 'ctx.plugin()');

      try {
        // Publish only after the parent owns a fully assigned disposer. A
        // synchronous observer may dispose either this fiber or its parent.
        this.context.emit('internal/plugin', this);
      } catch (error) {
        // Publication failed synchronously. The disposer removes the child
        // from both the parent and runtime before control escapes.
        void Promise.resolve(this.dispose()).catch((reason) => this.ctx.logger.error(reason));
        throw error;
      }

      // Keep the initial notification's historical PENDING view. The loader
      // may also extend `inject` in that notification, so resolve dependencies
      // only after publication. A reentrant parent unload makes the child
      // disposer responsible for draining any PENDING effects instead.
      if (this.uid !== null && parent.fiber.state !== FiberState.UNLOADING) {
        this.ctx.reflect.watch(this);
        for (const name of Object.keys(this.inject)) {
          this._checkImpl(name);
        }
        this._refresh();
      }
    } else {
      this.uid = 0;
      this.ctx = this.context = parent;
      this.state = FiberState.ACTIVE;
      this.store = Object.create(null);
      this._runner = {
        epoch: '',
        getOuterStack,
        execute: () => {},
        collect
      };
      this.scopeLabel = scope?.label;
      if (scope?.owner) {
        this.cleanupTimeoutMs = scope.owner.fiber.cleanupTimeoutMs;
        this.dispose = scope.owner.fiber.effect(() => () => this._closeScope(), scope.label);
        // The owner can inspect the branch. A plugin inside it can only walk
        // back to its local service root, including through fiber.parent.
        Object.defineProperty(this.dispose[symbols.effect], 'children', {
          get: () => this.getEffects()
        });
      } else {
        this.dispose = scope ? () => this._closeScope() : () => this.restart();
      }
    }
  }

  private _assertRestartable() {
    this.assertActive();
    if (this.scopeLabel !== undefined) throw new Error('不能重启命名空间根节点。');
  }

  private async _closeScope() {
    if (this.state === FiberState.DISPOSED && !this._cleanupError) return;
    this.uid = null;
    await this._finishDisposal();
  }

  private async _finishDisposal() {
    this._setEpoch(INACTIVE);
    // Pending fibers and cleanup retries can own effects without an epoch transition.
    if (!this.inertia) {
      this._updateState(() => {
        this.inertia = this._unload();
        return FiberState.UNLOADING;
      });
    }
    while (this.inertia) await this.inertia;
    if (this._cleanupError) throw this._cleanupError;
  }

  /** The plugin's display name, inherited from the nearest named ancestor, else `'root'`. */
  get name() {
    let fiber: Fiber = this;
    do {
      if (fiber.runtime?.name) return fiber.runtime.name;
      fiber = fiber.parent.fiber;
    } while (fiber !== fiber.parent.fiber);
    return fiber.scopeLabel ?? 'root';
  }

  /**
   * Throw if the fiber has already been disposed.
   *
   * @returns nothing when the fiber is still active.
   * @throws {CordisError} `INACTIVE_EFFECT` when the fiber's uid has been cleared.
   */
  assertActive() {
    if (this.uid !== null) return;
    throw new CordisError('INACTIVE_EFFECT');
  }

  private _execute<T>(runner: EffectRunner<T>) {
    const oldEpoch = runner.epoch;
    return composeError((info) => {
      const safeCollect = (dispose: void | Disposable) => {
        if (typeof dispose === 'function') {
          runner.collect(dispose);
        } else if (!isNullable(dispose)) {
          throw new TypeError('效果无效。');
        }
      };
      const effect: Effect = runner.execute.call(this);
      if (typeof effect === 'function') {
        return runner.collect(effect);
      } else if (isNullable(effect)) {
        // return
      } else if (!isObject(effect)) {
        throw new TypeError('效果无效。');
      } else if ('then' in effect) {
        return effect.then(safeCollect);
      } else if (Symbol.iterator in effect) {
        info.error = new Error();
        const iter = effect[Symbol.iterator]();
        while (true) {
          const result = iter.next();
          safeCollect(result.value);
          if (result.done) return;
        }
      } else if (Symbol.asyncIterator in effect) {
        const iter = effect[Symbol.asyncIterator]();
        return (async () => {
          // force async stack trace
          await Promise.resolve();
          info.error = new Error();
          let done = false;
          try {
            while (runner.epoch === oldEpoch) {
              const result = await iter.next();
              done = !!result.done;
              safeCollect(result.value);
              if (done) return;
            }
          } finally {
            if (!done) await iter.return?.();
          }
        })();
      } else {
        throw new TypeError('效果无效。');
      }
    }, runner.getOuterStack);
  }

  /**
   * Register a cleanup-aware effect on this fiber.
   *
   * `execute` runs immediately; the disposers it produces are collected and
   * run (in reverse order) either when the returned disposer is called or
   * when the fiber unloads, whichever comes first. Calling the disposer twice
   * is a no-op. Throws `CordisError('INACTIVE_EFFECT')` if the fiber is
   * already disposed, and `TypeError` if `execute` returns an invalid shape.
   *
   * @param execute — the effect body; see {@link Effect} for accepted shapes.
   * @param label — effect label shown in `getEffects()` diagnostics.
   * @returns a disposer that tears the effect down and settles once done.
   */
  effect(execute: () => SyncEffect, label?: string): Disposable<Promise<void>>;
  /** Same as above for async effects; the disposer is also awaitable. */
  effect(execute: () => Effect, label?: string): AsyncDisposable<Promise<void>>;
  effect(execute: () => Effect, label = 'anonymous'): any {
    this.assertActive();
    if (this.state === FiberState.UNLOADING) {
      throw new CordisError('INACTIVE_EFFECT');
    }

    const disposables: Disposable[] = [];
    const releases = new Map<Disposable, { task: Promise<void>; confirmed: boolean }>();
    let disposing = false;
    let disposalTask: void | Promise<void>;
    const dispose = () => {
      if (disposing) return disposalTask;
      disposing = true;
      const errors: unknown[] = [];
      const failed: Disposable[] = [];
      const attempt = (disposable: Disposable) => {
        try {
          let release = releases.get(disposable);
          if (release?.confirmed) {
            releases.delete(disposable);
            return;
          }
          if (!release) {
            const result = runDisposable(disposable);
            if (!(isObject(result) && 'then' in result)) return;
            release = { task: Promise.resolve(result).then(() => {}), confirmed: false };
            const state = release;
            releases.set(disposable, state);
            state.task.then(
              () => {
                state.confirmed = true;
              },
              () => {
                releases.delete(disposable);
              }
            );
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          return Promise.race([
            release.task,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error('Effect cleanup deadline exceeded')),
                this.cleanupTimeoutMs
              );
            })
          ])
            .then(
              () => {
                releases.delete(disposable);
              },
              (error) => {
                errors.push(error);
                failed.push(disposable);
              }
            )
            .finally(() => {
              if (timer) clearTimeout(timer);
            });
        } catch (error) {
          errors.push(error);
          failed.push(disposable);
        }
      };
      const finish = () => {
        if (!errors.length) return;
        disposables.push(...failed.reverse());
        disposing = false;
        disposalTask = undefined;
        throw new AggregateError(errors, `效果清理失败：${label}`);
      };
      let task!: void | Promise<void>;
      for (const disposable of disposables.splice(0).reverse()) {
        if (task) {
          task = task.then(() => attempt(disposable));
        } else {
          const result = attempt(disposable);
          if (isObject(result) && 'then' in result) {
            task = result as any;
          }
        }
      }
      if (task) return (disposalTask = task.then(finish));
      finish();
    };

    const meta: EffectMeta = { label, children: [] };
    const runner: EffectRunner<boolean> = {
      execute,
      epoch: true,
      collect: (dispose) => {
        disposables.push(dispose);
        this._disposables.delete(dispose);
        if (dispose[symbols.effect]) {
          meta.children.push(dispose[symbols.effect]);
        }
      },
      getOuterStack: buildOuterStack()
    };

    let task: void | Promise<void>;
    let executing = true;
    let resolveSetup: (() => void) | undefined;
    let rejectSetup: ((reason: unknown) => void) | undefined;
    let setupBarrier: Promise<void> | undefined;
    let inFlight: void | Promise<void>;
    let removeWrapper = () => false;

    const waitForSetup = () => {
      setupBarrier ??= new Promise<void>((resolve, reject) => {
        resolveSetup = resolve;
        rejectSetup = reject;
      });
      return setupBarrier;
    };

    const disposeAfter = (setup: PromiseLike<void>) => {
      return Promise.resolve(setup).then(
        () => dispose(),
        async (reason) => {
          await dispose();
          throw reason;
        }
      );
    };

    const finalizeDisposal = (callback: () => void | Promise<void>) => {
      const result = callback();
      if (isObject(result) && 'then' in result) {
        const pending = Promise.resolve(result)
          .then(() => {
            removeWrapper();
            this._disposables.delete(wrapper);
          })
          .finally(() => {
            if (inFlight === pending) inFlight = undefined;
          });
        return (inFlight = pending);
      }
      removeWrapper();
      this._disposables.delete(wrapper);
      return result;
    };

    const wrapper = defineProperty(
      () => {
        // A synchronous setup failure can race an owner unload that already
        // captured this wrapper but has not invoked it yet. The failed effect is
        // never returned publicly, so let that internal caller await rollback.
        if (!runner.epoch) {
          if (inFlight) return inFlight;
          if (disposables.length) return finalizeDisposal(dispose);
          return;
        }
        runner.epoch = false;
        return finalizeDisposal(() => {
          if (executing) return disposeAfter(waitForSetup());
          return task ? disposeAfter(task) : dispose();
        });
      },
      symbols.effect,
      meta
    ) as AsyncDisposable;
    effectInertia.set(wrapper, () => inFlight);

    // Make the effect visible to a reentrant owner unload before execute()
    // runs any plugin code. Async teardown stays owner-visible until it
    // settles, allowing an outer effect to join cleanup another caller began.
    removeWrapper = this._disposables.push(wrapper);
    try {
      task = this._execute(runner);
    } catch (reason) {
      executing = false;
      runner.epoch = false;
      let cleanup: void | Promise<void>;
      try {
        cleanup = finalizeDisposal(dispose);
      } finally {
        rejectSetup?.(reason);
      }
      if (isObject(cleanup) && 'then' in cleanup) {
        cleanup.catch((error) => this.ctx.logger.error(error));
      }
      throw reason;
    }
    executing = false;
    if (setupBarrier) {
      Promise.resolve(task).then(resolveSetup, rejectSetup);
    }

    // prevent unhandled rejection — both from `task` itself and from the
    // disposer chain if it fails to settle cleanly.
    (task as Promise<void> | undefined)
      ?.catch(() => {
        if (!runner.epoch) return dispose();
        return finalizeDisposal(dispose);
      })
      .catch((error) => this.ctx.logger.error(error));

    const disposeAsync = () => {
      if (!runner.epoch) return;
      runner.epoch = false;
      return finalizeDisposal(dispose);
    };
    wrapper.then = async (onFulfilled, onRejected) => {
      return Promise.resolve(task)
        .then(() => disposeAsync)
        .then(onFulfilled, onRejected);
    };
    return wrapper;
  }

  /**
   * Return metadata for currently registered effects.
   *
   * @returns one {@link EffectMeta} tree per labeled live effect.
   */
  getEffects() {
    return [...this._disposables]
      .map<EffectMeta>((dispose) => dispose[symbols.effect])
      .filter(Boolean);
  }

  private _getState() {
    if (this.uid === null) return FiberState.DISPOSED;
    if (this._error || this._cleanupError) return FiberState.FAILED;
    if (this._runner.epoch !== INACTIVE) return FiberState.ACTIVE;
    return FiberState.PENDING;
  }

  private _updateState(callback: () => void | FiberState) {
    const oldState = this.state;
    const nextState = callback() as FiberState | undefined;
    this.state = nextState ?? this._getState();
    if (oldState === this.state) return;
    // FIXME internal/fiber-info
    this.context.events.emitSafe('internal/status', this, oldState);

    // only notify changes between ACTIVE and NON-ACTIVE states
    if (oldState !== FiberState.ACTIVE && this.state !== FiberState.ACTIVE) return;
    for (const impl of [...this._provided]) {
      impl.ctx.reflect.notify([impl.name]);
    }
  }

  _checkImpl(name: string) {
    const impl = this.ctx.reflect._getImpl(name, true);
    if (!impl) return delete this._store[name];
    try {
      if (impl.check && !impl.check.call(getTraceable(this.ctx, impl.value))) {
        return delete this._store[name];
      }
    } catch (error) {
      impl.fiber.ctx.logger.error(error);
      return delete this._store[name];
    }
    this._store[name] = impl;
  }

  _refresh() {
    let epoch: string | boolean = false;
    epoch = '';
    for (const name of Object.keys(this.inject)) {
      const impl = this._store[name];
      if (!impl) {
        epoch = INACTIVE;
        break;
      }
      epoch += ':' + impl.fiber.uid;
    }
    this._setEpoch(epoch);
  }

  private _setEpoch(epoch: string) {
    // A dependency notification is not permission to overlap an activation
    // with resources whose previous teardown failed. Recovery is explicit.
    if (epoch !== INACTIVE && this._cleanupError) return;
    const oldEpoch = this._runner.epoch;
    if (epoch === oldEpoch) return;
    this._runner.epoch = epoch;
    if (this.inertia) return;
    this._updateState(() => {
      if (epoch !== INACTIVE && oldEpoch === INACTIVE) {
        this.inertia = this._reload();
        return FiberState.LOADING;
      } else {
        this.inertia = this._unload();
        return FiberState.UNLOADING;
      }
    });
  }

  private _resolveConfig(config: any) {
    config = this.context.waterfall(this, 'internal/config', config, () => config);
    return this.runtime ? resolveConfig(this.runtime, config) : config;
  }

  private async _reload() {
    this.store = { ...this._store };
    const oldEpoch = this._runner.epoch;
    const revision = this._revision;
    try {
      await Promise.resolve();
      // A disposer queued before this checkpoint may already have invalidated
      // the load. Do not run plugin code for a stale epoch; the state update
      // below will drain any effects collected while the fiber was PENDING.
      if (this._runner.epoch === oldEpoch && revision === this._revision) {
        this.config = this._resolveConfig(this._config);
        await this._execute(this._runner);
        this._error = undefined;
      }
    } catch (reason) {
      // impl guarantees that the error is non-null (?)
      this.ctx.logger.error(reason);
      if (revision === this._revision) {
        this._error = reason;
        this._runner.epoch = INACTIVE;
      }
    }
    this._updateState(() => {
      if (this._runner.epoch === oldEpoch && revision === this._revision) {
        this.inertia = undefined;
      } else {
        this.inertia = this._unload();
        return FiberState.UNLOADING;
      }
    });
  }

  private async _unload() {
    // The caller installs this promise as inertia before completion can clear it,
    // including the empty-disposable case.
    await Promise.resolve();
    const failures: unknown[] = [];
    const retry: Disposable[] = [];
    // clear() already returns reverse registration order. Await each cleanup
    // before releasing the resources it may still depend on.
    for (const dispose of this._disposables.clear()) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const cleanup = composeError(() => runDisposable(dispose), this._runner.getOuterStack);
        if (!isObject(cleanup) || !('then' in cleanup)) continue;
        await Promise.race([
          cleanup,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Cleanup unconfirmed after ${this.cleanupTimeoutMs}ms`)),
              this.cleanupTimeoutMs
            );
          })
        ]);
      } catch (reason) {
        failures.push(reason);
        retry.push(dispose);
        this.ctx.logger.error(reason);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    // Preserve that same order on a later retry.
    for (const dispose of retry.reverse()) this._disposables.push(dispose);
    this._cleanupError = failures.length
      ? new AggregateError(failures, 'Fiber 清理失败。')
      : undefined;
    if (failures.length) this._runner.epoch = INACTIVE;
    // A retrying disposer may still need its original injected services.
    if (!failures.length) this.store = undefined;
    this._updateState(() => {
      if (this._runner.epoch === INACTIVE) {
        this.inertia = undefined;
      } else {
        this.inertia = this._reload();
        return FiberState.LOADING;
      }
    });
  }

  /**
   * Wait for current lifecycle work and rethrow startup errors.
   *
   * @returns this fiber, once it has settled into a stable state.
   * @throws the config-validation or plugin-startup error, if any.
   */
  async await() {
    while (this.inertia) {
      await this.inertia;
    }
    if (this._cleanupError) throw this._cleanupError;
    if (this._error) throw this._error;
    return this;
  }

  /** Join dependency teardown, optionally retrying it without reactivating the plugin. */
  async _awaitCleanup(retry = false) {
    while (this.inertia) await this.inertia;
    if (retry && this._cleanupError) {
      this._updateState(() => {
        this.inertia = this._unload();
        return FiberState.UNLOADING;
      });
      while (this.inertia) await this.inertia;
    }
    if (this._cleanupError) throw this._cleanupError;
  }

  /**
   * Dispose and immediately reload this plugin with its current config.
   *
   * @returns a promise resolving once the reload settled.
   * @throws {CordisError} `INACTIVE_EFFECT` when the fiber is already disposed.
   */
  async restart() {
    this._assertRestartable();
    this._revision++;
    if (this._cleanupError) await this._awaitCleanup(true);
    this._setEpoch(INACTIVE);
    this._refresh();
    await this.await();
  }

  /**
   * Validate and apply new config, then restart the plugin.
   *
   * Runs the `internal/update` waterfall first, so update hooks (and HMR)
   * can veto or replace the restart.
   *
   * @param config — the new raw config; validated before anything restarts.
   * @param noSave — hint for persistence hooks not to write the change back.
   * @returns nothing; the restart runs behind the `internal/update` waterfall.
   * @throws {ValidationError} when the new config fails validation.
   */
  update(config: any, noSave = false) {
    this._assertRestartable();
    this._config = config;
    if (this.state !== FiberState.ACTIVE) {
      this._revision++;
      // Config resolution may access injected services, so defer it until the
      // fiber can activate.
      this._error = undefined;
      this._setEpoch(INACTIVE);
      this._refresh();
      return;
    }
    config = this._resolveConfig(config);
    return this.context.waterfall(this, 'internal/update', config, noSave, () => {
      this.config = config;
      this._error = undefined;
      return this.restart();
    });
  }
}
