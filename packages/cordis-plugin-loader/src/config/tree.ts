import { composeError, Context } from '@keeco/cordis';
import { loaderPlatform } from '../platform.js';
import { isNonNullable, type Dict } from '@keeco/cosmokit';
import { Entry, type EntryOptions } from './entry.js';
import { EntryGroup } from './group.js';

function members(entry: Entry): Entry[] {
  const { tree } = entry.parent;
  const result = [entry];
  const group = entry.subgroup;
  if (group?.tree !== tree) return result;
  for (const options of group.data) {
    const member = tree.store[options.id];
    if (member?.parent === group) result.push(...members(member));
  }
  return result;
}

export type EntryChange = import('../config-data.js').ConfigEntryChange<EntryGroup>;

/** Mutable tree of loader entries. Persistence is supplied by subclasses. */
export abstract class EntryTree {
  static readonly sep = ':';

  public ctx: Context;
  public enableLogs?: boolean;
  public root: EntryGroup;
  public store: Dict<Entry> = Object.create(null);

  constructor(ctx: Context) {
    this.ctx = ctx.extend({ baseUrl: ctx.baseUrl });
    this.root = new EntryGroup(this.ctx, this);
    const entry = this.ctx.fiber.entry;
    if (entry) entry.subtree = this;
  }

  get context(): Context {
    return this.ctx;
  }

  /** Iterate entries in this tree and any nested subtrees. */
  *entries(): Generator<Entry, void, void> {
    for (const entry of Object.values(this.store)) {
      yield entry;
      if (!entry.subtree) continue;
      yield* entry.subtree.entries();
    }
  }

  /** Return pending import and lifecycle tasks owned by this tree. */
  getTasks() {
    return [...this.entries()]
      .map((entry) => entry._task || entry._initTask || entry.fiber?.inertia)
      .filter(isNonNullable);
  }

  /** Wait until this tree has no pending import or lifecycle tasks. */
  async await() {
    while (true) {
      const tasks = this.getTasks();
      if (!tasks.length) break;
      await Promise.allSettled(tasks);
    }
    const entries = [...this.entries()];
    const errors = entries.flatMap((entry) =>
      entry._operationError ? [entry._operationError] : []
    );
    const results = await Promise.allSettled(entries.map((entry) => entry.fiber?.await()));
    errors.push(
      ...results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
    );
    if (errors.length)
      throw new AggregateError(
        errors,
        `Loader lifecycle failed: ${errors[0] instanceof Error ? errors[0].message : String(errors[0])}`,
        { cause: errors[0] }
      );
  }

  ensureId(options: Partial<EntryOptions>) {
    if (!options.id) {
      do {
        options.id = Math.random().toString(16).slice(2, 10);
      } while (this.store[options.id]);
    }
    return options.id!;
  }

  /** Resolve an entry by id, including nested ids separated by `EntryTree.sep`. */
  resolve(id: string) {
    const parts = id.split(EntryTree.sep);
    let tree: EntryTree | undefined = this;
    const final = parts.pop()!;
    for (const part of parts) {
      tree = tree.store[part]?.subtree;
      if (!tree) throw new Error(`cannot resolve entry ${id}`);
    }
    const entry = tree.store[final];
    if (!entry) throw new Error(`cannot resolve entry ${id}`);
    return entry;
  }

  resolveGroup(id: string | null) {
    if (!id) return this.root;
    const entry = this.resolve(id);
    if (!entry.subgroup) throw new Error(`entry ${id} is not a group`);
    return entry.subgroup;
  }

  /** Create an entry in the root group or a nested group. */
  async create(
    options: Omit<EntryOptions, 'id'> & { id?: string },
    parent: string | null = null,
    position = Infinity
  ) {
    const group = this.resolveGroup(parent);
    group.data.splice(position, 0, options as EntryOptions);
    const task = group.create(options);
    group.tree.commit({ id: options.id!, group, options: options as EntryOptions });
    return task;
  }

  /** Stop and remove an entry from its parent group. */
  async remove(id: string) {
    const entry = this.resolve(id);
    await entry.parent.remove(entry.options.id);
    entry.parent.tree.commit({ id: entry.options.id, group: entry.parent, legacy: entry.options });
  }

  /** Update an entry and optionally move it to another group. */
  async update(
    id: string,
    options: Omit<EntryOptions, 'id' | 'name'>,
    parent?: string | null,
    position?: number
  ) {
    const entry = this.resolve(id);
    if (entry.isRemoving) throw new Error(`Entry ${entry.id} is being removed`);
    const source = entry.parent;
    const legacy = { ...entry.options };
    if (parent !== undefined) {
      const target = this.resolveGroup(parent);
      for (let owner = target.ctx.fiber.entry; owner; owner = owner.parent.ctx.fiber.entry) {
        if (owner === entry) throw new Error('无法将条目移动到其自身的子树中。');
      }
      const moved = target.tree === source.tree ? [] : members(entry);
      for (const member of moved) {
        if (target.tree.store[member.options.id])
          throw new Error(`entry ${member.options.id} already exists in the target tree`);
      }
      source.unlink(entry.options);
      target.data.splice(position ?? Infinity, 0, entry.options);
      entry.parent = target;
      for (const member of moved) {
        delete source.tree.store[member.options.id];
        target.tree.store[member.options.id] = member;
        if (member.subgroup?.tree === source.tree) member.subgroup.tree = target.tree;
      }
    }
    const task = entry.update(options, false, true);
    const group = entry.parent;
    if (source.tree !== group.tree) {
      source.tree.commit({ id: legacy.id, group: source, legacy });
      group.tree.commit({ id: entry.options.id, group, options: entry.options });
    } else {
      group.tree.commit({
        id: entry.options.id,
        group,
        from: parent === undefined ? undefined : source,
        legacy,
        options: entry.options
      });
    }
    return task;
  }

  /** Import a plugin module from a specifier or `cordis:` builtin. */
  import(name: string, getOuterStack?: () => string[]) {
    if (name.startsWith('cordis:')) {
      return this.ctx.loader.builtins[name.slice(7)];
    }
    return composeError(async (info) => {
      // ModuleJob.run
      // onImport.tracePromise.__proto__
      // internal.import
      info.offset += 3;
      if (this.ctx.loader.internal) {
        return await this.ctx.loader.internal.import(name, this.ctx.baseUrl!, {});
      } else if (name.startsWith('.')) {
        return await loaderPlatform().importModule(new URL(name, this.ctx.baseUrl).href);
      } else {
        return await loaderPlatform().importModule(name);
      }
    }, getOuterStack);
  }

  commit(_change: EntryChange) {
    this.write();
  }

  /** Persist current tree state. In-memory trees may implement this as a no-op. */
  abstract write(): void;
}
