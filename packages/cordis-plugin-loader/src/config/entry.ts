import { Context, Fiber, FiberState, Inject, resolveConfig } from '@keeco/cordis';
import {
  deepEqual,
  isNullable,
  updateVolatile,
  volatileEntries,
  type Volatile
} from '@keeco/cosmokit';
import { Loader } from '../core.js';
import { EntryGroup } from './group.js';
import { EntryTree } from './tree.js';
import { evaluate, isJsExpr } from './utils.js';
import { equalExceptVolatile } from './diff.js';

import type { EntryOptions } from '../config-data.js';
export type { EntryOptions } from '../config-data.js';

function takeEntries(object: {}, keys: string[]) {
  const result: [string, any][] = [];
  for (const key of keys) {
    if (!(key in object)) continue;
    result.push([key, object[key]]);
    delete object[key];
  }
  return result;
}

function sortKeys<T extends {}>(object: T, prepend = ['id', 'name'], append = ['config']): T {
  const part1 = takeEntries(object, prepend);
  const part2 = takeEntries(object, append);
  const rest = takeEntries(object, Object.keys(object)).sort(([a], [b]) => a.localeCompare(b));
  return Object.assign(object, Object.fromEntries([...part1, ...rest, ...part2]));
}

/** One configured plugin node inside an `EntryTree`. */
export class Entry {
  static readonly key = Symbol.for('cordis.entry');

  public ctx: Context;
  public fiber?: Fiber;
  public parent!: EntryGroup;
  // safety: call `entry.update()` immediately after creating an entry
  public options = {} as EntryOptions;
  public subgroup?: EntryGroup;
  public subtree?: EntryTree;
  readonly dispose: () => Promise<void>;

  _initTask?: Promise<void>;
  _task?: Promise<void>;
  _operationError?: unknown;
  private revision = 0;
  private removing = false;
  private appliedOptions = {} as EntryOptions;

  private enqueue(operation: () => Promise<void>) {
    const task = (this._task ?? Promise.resolve()).catch(() => {}).then(operation);
    this._task = task;
    void task.then(
      () => {
        this._operationError = undefined;
        if (this._task === task) this._task = undefined;
      },
      (error) => {
        this._operationError = error;
        if (this._task === task) this._task = undefined;
      }
    );
    return task;
  }

  get isRemoving() {
    return this.removing;
  }

  /** Invalidate pending imports immediately; retain ownership until cleanup confirms. */
  stop() {
    this.removing = true;
    ++this.revision;
    return this.enqueue(async () => {
      await this.fiber?.dispose();
    });
  }

  constructor(public loader: Loader) {
    this.ctx = loader.ctx.extend({ [Entry.key]: this });
    this.dispose = loader.ctx.effect(() => () => this.stop(), 'loader entry');
    this.context.emit('loader/entry-init', this);
  }

  get context(): Context {
    return this.ctx;
  }

  get id() {
    let id = this.options.id;
    if (this.parent.tree.ctx.fiber.entry) {
      id = this.parent.tree.ctx.fiber.entry.id + EntryTree.sep + id;
    }
    return id;
  }

  /** True when this entry or any owning parent entry is disabled. */
  get disabled() {
    // group is always enabled
    if (this.options.group) return false;
    let entry: Entry | undefined = this;
    do {
      if (this.disabledOf(entry.options)) return true;
      entry = entry.parent.ctx.fiber.entry;
    } while (entry);
    return false;
  }

  /**
   * Effective disabled state: a `!!js` expression evaluates against the loader
   * context. The raw node stays in the options, so write-back keeps the form.
   */
  private disabledOf(options: EntryOptions): boolean {
    return isJsExpr(options.disabled)
      ? Boolean(this.evaluate(options.disabled.__jsExpr))
      : Boolean(options.disabled);
  }

  evaluate(expr: string) {
    return evaluate(this.ctx, expr);
  }

  private _patchContext(diff: string[]) {
    return this.context.waterfall('loader/patch-context', this, () => {
      Object.setPrototypeOf(this.ctx, this.parent.ctx);

      if (this.fiber?.uid && (diff.includes('config') || this.options.group)) {
        return this.fiber.update(this.options.config, true);
      }
    });
  }

  async refresh() {
    if (this.fiber?.uid) return;
    if (this.disabled) return;
    await this.init();
  }

  /** Merge new options, restart as needed, and persist through the parent tree. */
  async update(options: Partial<EntryOptions>, create = false, force = false) {
    if (this.removing) throw new Error(`条目 ${this.id} 正在移除`);
    const revision = ++this.revision;

    // step 1: update options
    if (create) {
      this.options = options as EntryOptions;
    } else {
      for (const [key, value] of Object.entries(options)) {
        if (isNullable(value)) {
          delete this.options[key];
        } else {
          this.options[key] = value;
        }
      }
    }
    sortKeys(this.options);

    return this.enqueue(async () => {
      if (revision !== this.revision || this.removing) return;
      const legacy = this.appliedOptions;
      await this.applyUpdate(legacy, force, revision);
      if (revision === this.revision) this.appliedOptions = { ...this.options };
    });
  }

  private async applyUpdate(legacy: EntryOptions, force: boolean, revision: number) {
    // step 2: execute
    if (this.disabled) {
      await this.fiber?.dispose();
      // A disabled entry has no running fiber. Keep the handle until disposal
      // succeeds, then retire its previous startup error along with the fiber.
      this.fiber = undefined;
      return;
    }

    // step 3: check if options are changed
    if (this.fiber?.uid) {
      const changes = Object.keys({ ...this.options, ...legacy }).filter(
        (key) => !deepEqual(this.options[key], legacy[key], key === 'config')
      );
      // Only an active fiber in an unchanged context takes volatile-only config changes without a remount.
      const volatileOnly =
        changes.length === 1 &&
        changes[0] === 'config' &&
        this.fiber.state === FiberState.ACTIVE &&
        Object.getPrototypeOf(this.ctx) === this.parent.ctx &&
        equalExceptVolatile(legacy.config, this.options.config, this.fiber.runtime?.Config);
      if (volatileOnly) this.fiber._config = this.options.config;
      const pending = volatileOnly && this._commitVolatile() ? [] : changes;
      if (!pending.length && !force) return;
      this.context.emit('loader/partial-dispose', this, legacy, true);
      await this._patchContext(pending);
    } else {
      // A failed dispose leaves a dead Fiber holding retryable resources.
      // Never replace its handle before that cleanup succeeds.
      await this.fiber?.dispose();
      if (revision !== this.revision || this.removing) return;
      await this.initialize(revision);
    }
  }

  /**
   * Parse a volatile-only raw config change and commit its values into the running fiber's references.
   * An invalid candidate is logged and leaves the running references unchanged; the raw config stays retained for the next activation.
   * @returns `false` when an ordinary effective value changed, so the caller applies the ordinary update lifecycle.
   */
  private _commitVolatile(): boolean {
    const fiber = this.fiber!;
    const refs = volatileEntries(fiber.config);
    if (!refs.length) return true;
    const raw = this.options.config;
    let candidate: unknown;
    try {
      candidate = resolveConfig(
        fiber.runtime!,
        fiber.ctx.waterfall(fiber, 'internal/config', raw, () => raw)
      );
    } catch (error) {
      this.ctx.logger.warn('%C 的 volatile 配置更新失败', this.options.id);
      this.ctx.logger.warn(error);
      return true;
    }
    if (!deepEqual(fiber.config, candidate, true)) {
      this.ctx.logger.debug(
        '%C 的普通配置值与其 volatile 值一同变化；正在应用普通更新',
        this.options.id
      );
      return false;
    }
    const paths = refs.flatMap(({ path, ref }) => {
      const source = path.reduce<unknown>(
        (value, key) => Reflect.get(value as object, key),
        candidate
      ) as Volatile<unknown>;
      if (deepEqual(ref.get(), source.get(), true)) return [];
      updateVolatile(ref, source);
      return [path];
    });
    if (!paths.length) return true;
    const self: Context = Object.create(fiber.ctx);
    self[Context.filter] = (owner: Context) => owner.fiber === fiber;
    try {
      fiber.ctx.emit(self, 'loader/volatile-update', paths);
    } catch (error) {
      // A listener failure must not fail the entry update; every value is already committed.
      this.ctx.logger.warn(error);
    }
    return true;
  }

  getOuterStack = () => {
    let entry: Entry | undefined = this;
    const result: string[] = [];
    do {
      result.push(`    at ${entry.parent.tree.ctx.baseUrl}#${entry.options.id}`);
      entry = entry.parent.ctx.fiber.entry;
    } while (entry);
    return result;
  };

  /** Import and start the configured plugin if it is not already running. */
  async init() {
    if (this.removing || this.disabled) return;
    const revision = this.revision;
    return this.enqueue(async () => {
      if (this.removing || this.disabled || revision !== this.revision || this.fiber?.uid) return;
      await this.fiber?.dispose();
      await this.initialize(revision);
    });
  }

  private async initialize(revision: number) {
    try {
      await (this._initTask ??= this._init(revision));
    } finally {
      this._initTask = undefined;
    }
    const notify = () => {
      if (this.loader.getTasks().length) return;
      this.ctx.reflect.notify(['loader']);
    };
    this.fiber?.await().then(notify, notify);
  }

  private async _init(revision: number) {
    let exports: any;
    try {
      exports = await this.parent.tree.import(this.options.name, this.getOuterStack);
    } catch (error) {
      this.ctx.logger.error(error);
      throw error;
    }
    if (revision !== this.revision || this.removing || this.disabled) return;
    this.parent.ctx.fiber.assertActive();
    const plugin = this.loader.unwrapExports(exports);
    await this._patchContext([]);
    if (revision !== this.revision || this.removing || this.disabled) return;
    this.loader.showLog(this, 'apply');
    this.fiber = this.ctx.registry.plugin(
      plugin,
      this.options.config,
      this.getOuterStack
    ).ctx.fiber;
  }
}
