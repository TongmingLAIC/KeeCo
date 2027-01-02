import type { Fiber } from '@keeco/cordis';
import {
  canonicalPluginContract as canonical,
  pluginAccountOperation,
  pluginContractOf,
  PluginCapabilityMismatch,
  type PluginDeclaration
} from '@keeco/contracts';
import type { ToolRuntime } from './tools.js';

export { bundleToolContract } from '@keeco/contracts';
export function declaredTool(fiber: Fiber, id: string) {
  const entry = fiber.entry;
  const declaration = pluginContractOf(fiber);
  const tool = declaration?.capabilities.find((item) => item.id === id);
  if (
    !tool ||
    tool.kind !== 'tool' ||
    ('entry' in tool && tool.entry && tool.entry !== entry?.options.id)
  )
    throw new PluginCapabilityMismatch(`调用方 Bundle 未声明工具：${id}`);
  return structuredClone(tool);
}

export function verifyPluginCapabilities(
  declaration: PluginDeclaration,
  tools: Pick<ToolRuntime, 'pluginToolContracts'> | undefined,
  entries: readonly Fiber[],
  sessionCapabilities: (module: string) => readonly string[] = () => []
): void {
  if (declaration.specVersion === '1.1') {
    for (const cap of declaration.capabilities) {
      if (cap.kind === 'tool') continue;
      const root = entries.find((f) => f.entry?.options.id === cap.entry);
      if (!root) throw new PluginCapabilityMismatch('缺少能力条目：' + cap.entry);
      if (cap.availability === 'host') continue;
      let present = false;
      const account = pluginAccountOperation(cap);
      if (account) {
        const connections = root.ctx.get('connections' as never) as
          | { ownsOperation?(entry: object, connector: string, operation: string): boolean }
          | undefined;
        present = !!connections?.ownsOperation?.(
          root.entry!,
          account.connectorId,
          account.operationId
        );
      } else if (cap.kind === 'session')
        present = sessionCapabilities(root.entry!.options.name).includes(cap.id);
      if ((cap.kind === 'service' || cap.kind === 'application') && cap.service && cap.operation) {
        const owned = [
          root,
          ...Array.from(root.ctx.registry.values()).flatMap((runtime) =>
            [...runtime.fibers].filter((f) => f.entry === root.entry)
          )
        ];
        present = owned.some((f) =>
          [...f._provided].some(
            (impl) =>
              impl.name === cap.service &&
              impl.value &&
              typeof impl.value[cap.operation!] === 'function'
          )
        );
      }
      if (!present)
        throw new PluginCapabilityMismatch('缺少归属的 ' + cap.kind + ' 注册：' + cap.id);
    }
  }
  const expected = new Map(
    declaration.capabilities.filter((c) => c.kind === 'tool').map((item) => [item.id, item])
  );
  for (const tool of tools?.pluginToolContracts(new Set(entries)) ?? []) {
    const capability = expected.get(tool.id);
    if (!capability) throw new PluginCapabilityMismatch(`未声明的插件工具：${tool.id}`);
    if (
      ('entry' in capability && capability.entry && capability.entry !== tool.entry) ||
      canonical(capability.input) !== canonical(tool.input) ||
      canonical(capability.output) !== canonical(tool.output) ||
      capability.effect !== tool.effect ||
      canonical(capability.permissions) !== canonical(tool.permissions)
    )
      throw new PluginCapabilityMismatch(`插件工具契约不匹配：${tool.id}`);
    expected.delete(tool.id);
  }
  if (expected.size)
    throw new PluginCapabilityMismatch(`缺少插件工具注册：${[...expected.keys()].join(', ')}`);
}
