import contributions from '../composition/bindings/tool.catalog.js';

export type BuiltinMigrationStatus = 'migrated' | 'pending';

interface ModuleIdentity {
  readonly module: string;
  readonly entrypoint: string;
  readonly status: BuiltinMigrationStatus;
  readonly owner: string;
}
export interface BuiltinModuleDeclaration extends ModuleIdentity {
  readonly operationCount: number;
  readonly capabilities: readonly string[];
}

type Text = readonly [title: string, description: string];
type Provider = { readonly id: string; readonly name: string };
type CatalogCapability = string | { readonly id: string; readonly planEvidence: true };
const capabilityId = (tool: CatalogCapability) => (typeof tool === 'string' ? tool : tool.id);
interface ToolGroup {
  readonly capabilities: readonly CatalogCapability[];
  readonly provider?: Provider;
  readonly domain?: string;
}

export type ToolCatalogContribution = (ModuleIdentity | { module?: never }) & {
  readonly groups: readonly ToolGroup[];
  readonly executor?: string;
  readonly operationTitle?: boolean;
  readonly providerNames?: Readonly<Record<string, string>>;
  readonly zh?: Readonly<Record<string, Text>>;
  readonly en?: Readonly<Record<string, Text>>;
};

interface CatalogTool {
  readonly owner: string | undefined;
  readonly provider: Provider | undefined;
  readonly domain: string | undefined;
  readonly operationTitle: boolean;
  readonly zh: Text | undefined;
  readonly en: Text | undefined;
  readonly providerNames: Readonly<Record<string, string>> | undefined;
}

export function composeToolCatalog(entries: readonly ToolCatalogContribution[]) {
  const modules: BuiltinModuleDeclaration[] = [];
  const tools = new Map<string, CatalogTool>();
  const executors = new Map<string, Provider>();
  for (const entry of entries) {
    const capabilities = entry.groups.flatMap((group) => group.capabilities.map(capabilityId));
    if (entry.module !== undefined) {
      const { module, entrypoint, owner, status } = entry;
      if (
        !module ||
        !/^@keeco\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(entrypoint) ||
        modules.some((row) => row.module === module || row.entrypoint === entrypoint)
      )
        throw new Error('Invalid or duplicate built-in module: ' + module);
      modules.push({
        module,
        entrypoint,
        owner,
        status,
        capabilities,
        operationCount: capabilities.length
      });
    }
    if (entry.executor) {
      const provider = entry.groups[0]?.provider;
      if (!provider || entry.groups.length !== 1 || executors.has(entry.executor))
        throw new Error('Invalid or duplicate executor: ' + entry.executor);
      executors.set(entry.executor, provider);
    }
    for (const group of entry.groups)
      for (const capability of group.capabilities) {
        const id = capabilityId(capability);
        if (!id || tools.has(id)) throw new Error('Invalid or duplicate tool: ' + id);
        tools.set(id, {
          owner: entry.module,
          provider: group.provider,
          domain: group.domain,
          operationTitle: entry.operationTitle === true,
          zh: entry.zh?.[id],
          en: entry.en?.[id],
          providerNames: entry.providerNames
        });
      }
    for (const name of [...Object.keys(entry.zh ?? {}), ...Object.keys(entry.en ?? {})]) {
      if (!capabilities.includes(name)) throw new Error('Undeclared tool presentation: ' + name);
    }
  }
  return {
    modules,
    tool: (id: string) => tools.get(id),
    executor: (key: string) => executors.get(key)
  };
}

export type ToolCatalog = Readonly<ReturnType<typeof composeToolCatalog>>;
export const builtinToolCatalog: ToolCatalog = composeToolCatalog(contributions);
export const builtinModuleDeclarations: readonly BuiltinModuleDeclaration[] =
  builtinToolCatalog.modules;
export const builtinToolMetadata = builtinToolCatalog.tool;
export const builtinExecutorProvider = builtinToolCatalog.executor;

export function builtinCapabilityOwner(id: string): string | undefined {
  return builtinToolMetadata(id)?.owner;
}
