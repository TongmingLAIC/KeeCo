import { Context } from './context.js';
import { FiberState } from './fiber.js';
import { isSpecialProperty } from './reflect.js';

type ScopeOperation = (source: any, ...args: any[]) => unknown;

/** The trusted exporter defines the cross-namespace API, including the values its
 * operations return. Return domain data or narrowly scoped handles, never the source Context.
 */
export interface ScopeServiceExport {
  from: string;
  name: string;
  methods: Readonly<Record<string, ScopeOperation>>;
}

interface PortBinding {
  name: string;
  from: string;
  operations: [string, ScopeOperation][];
}

/** One activation of the upstream injection owns one local registration. */
function bindPort(provider: Context, local: Context, { from, name, operations }: PortBinding) {
  const implementation = provider.reflect._getImpl(from);
  if (!implementation) return;
  let active = true;
  const port = Object.create(null);
  for (const [key, invoke] of operations) {
    port[key] = (...args: unknown[]) => {
      if (
        !active ||
        local.root.fiber.uid === null ||
        local.fiber.uid === null ||
        provider.fiber.uid === null ||
        provider.reflect._getImpl(from) !== implementation
      )
        throw new Error(`作用域导出已撤回：${name}`);
      const source = provider.get(from);
      if (implementation.check && !implementation.check.call(source))
        throw new Error(`作用域导出已撤回：${name}`);
      return invoke(source, ...args);
    };
  }
  const withdraw = local.provide(name, Object.freeze(port));
  return () => {
    active = false;
    return withdraw();
  };
}

/** Mount a service and event namespace on the owner's fiber. Imports default to empty.
 * ready confirms export subscriptions are installed. An absent source stays unavailable
 * until its provider activates. The handle remains disposable if setup fails.
 */
export function mountServiceScope(
  owner: Context,
  label: string,
  exports: readonly ScopeServiceExport[] = []
) {
  // A dependency restart must use the same export contract as the initial mount.
  const entries = exports.map(({ name, from, methods }) => ({
    name,
    from,
    operations: Object.entries(methods)
  }));
  const context = new Context({ owner, label });
  async function prepareExports() {
    const names = new Set<string>();
    for (const { name } of entries) {
      if (!name.trim() || isSpecialProperty(name) || name in context || names.has(name))
        throw new Error(`无效的作用域导出：${name}`);
      names.add(name);
    }
    if (!entries.length) return;
    const fiber = await context.plugin({
      name: 'scope-exports',
      async apply(local) {
        for (const entry of entries) {
          const subscription = owner.inject([entry.from], (provider) =>
            bindPort(provider, local, entry)
          );
          local.effect(() => () => subscription.dispose(), `scope export: ${entry.name}`);
          await subscription;
        }
      }
    });
    if (context.fiber.uid === null || fiber.state !== FiberState.ACTIVE)
      throw new Error('导出设置期间作用域已关闭');
  }
  return { context, ready: prepareExports(), dispose: context.fiber.dispose };
}
