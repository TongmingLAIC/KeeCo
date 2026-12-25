import type { PluginClientModule, PluginClientRequirement } from '@keeco/contracts';
import type { RuntimeFactory } from '@keeco/shared/pluginUI/runtime';
import satisfies from 'semver/functions/satisfies';
import type { UIPluginSnapshot } from './runtime';

type Requirement = Pick<PluginClientRequirement, 'id' | 'optional'> & { version?: string };

export function clientRequirements(source: {
  dependencies?: readonly string[];
  requires?: readonly PluginClientRequirement[];
}) {
  const requirements = new Map<string, Requirement>();
  for (const id of source.dependencies ?? []) requirements.set(id, { id });
  for (const item of source.requires ?? []) requirements.set(item.id, item);
  return requirements;
}

export function compatibleClient(requirement: Requirement, version: string) {
  return requirement.version === undefined || satisfies(version, requirement.version);
}

export function startsWithHost(client: PluginClientModule) {
  return client.format === 'keeco-client-v1' && client.immediately === true;
}

type Factory = Omit<RuntimeFactory, 'pluginKey'>;
export interface Client {
  key: string;
  moduleId: string;
  alias?: string;
  version: string;
  generation: string;
  source: Factory | PluginClientModule;
  providers: Map<string, { names: string[]; optional: boolean }>;
  local: boolean;
}

function uniqueBy<T>(values: readonly T[], key: (item: T) => string | undefined) {
  const index = new Map<string, T | null>();
  for (const value of values) {
    const id = key(value);
    if (id !== undefined) index.set(id, index.has(id) ? null : value);
  }
  return index;
}

function* resolveClients(
  snapshot: UIPluginSnapshot,
  factories: ReadonlyMap<string, Factory>,
  hostModules: Readonly<Record<string, unknown>>,
  failures: Map<string, string>
): Generator<Client> {
  const bindings = uniqueBy(snapshot.bindings, (item) => item.pluginKey);
  const replacements = uniqueBy(snapshot.bindings, (item) => item.installationId);
  const claims = uniqueBy(snapshot.bindings, (item) => item.moduleId);
  for (const [pluginKey, binding] of bindings) {
    if (!binding) {
      failures.set(pluginKey, 'client_module_conflict');
      continue;
    }
    if (binding.installationId !== undefined || binding.moduleId !== undefined) continue;
    const factory = factories.get(pluginKey);
    if (!binding.active || !binding.generation || !factory?.versions.includes(binding.version))
      continue;
    yield {
      key: pluginKey,
      moduleId: pluginKey,
      version: binding.version,
      generation: binding.generation,
      source: factory,
      providers: new Map(),
      local: false
    };
  }
  const modules = uniqueBy(snapshot.modules ?? [], (item) => item.installationId);
  for (const [installationId, descriptor] of modules) {
    const binding = replacements.get(installationId);
    // Only an exact host binding can transfer a shipped name to a particular approved artifact.
    if (
      !descriptor ||
      binding === null ||
      Object.hasOwn(hostModules, descriptor.moduleId) ||
      ((factories.has(descriptor.moduleId) || bindings.has(descriptor.moduleId)) &&
        binding?.pluginKey !== descriptor.moduleId) ||
      (claims.has(descriptor.moduleId) && claims.get(descriptor.moduleId) !== binding) ||
      (binding &&
        (!binding.active ||
          bindings.get(binding.pluginKey) !== binding ||
          Object.hasOwn(hostModules, binding.pluginKey) ||
          binding.moduleId !== descriptor.moduleId ||
          binding.version !== descriptor.version ||
          binding.generation !== descriptor.generation))
    ) {
      failures.set(installationId, 'client_module_conflict');
      continue;
    }
    yield {
      key: 'installation:' + installationId,
      moduleId: descriptor.moduleId,
      ...(binding ? { alias: binding.pluginKey } : {}),
      version: descriptor.version,
      generation: descriptor.generation,
      source: descriptor,
      providers: new Map(),
      local: false
    };
  }
}

// The authenticated projection contains only approved clients. Activation still needs a root.
export function planClients(
  snapshot: UIPluginSnapshot,
  factories: ReadonlyMap<string, Factory>,
  hostModules: Readonly<Record<string, unknown>>,
  requested?: ReadonlySet<string>
) {
  const roots = new Set<Client>();
  const providers = new Map<string, Client>();
  const failures = new Map<string, string>();
  const fail = (client: Client, code = 'client_load_failed') => {
    failures.set(
      'installationId' in client.source ? client.source.installationId : client.key,
      code
    );
  };
  const installed = new Map<string, Client[]>();
  for (const client of resolveClients(snapshot, factories, hostModules, failures)) {
    const { source, moduleId } = client;
    if (
      !('installationId' in source) ||
      startsWithHost(source) ||
      !requested ||
      requested.has(source.installationId)
    )
      roots.add(client);
    const group = installed.get(moduleId) ?? [];
    group.push(client);
    installed.set(moduleId, group);
  }
  const hasMembers = (client: Client) =>
    'members' in client.source && !!client.source.members?.length;
  for (const [id, group] of installed) {
    const shared = group.filter((item) => !hasMembers(item));
    if (shared.length > 1) {
      for (const item of shared) if (roots.delete(item)) fail(item, 'client_module_conflict');
    } else if (shared.length === 1 || group.length === 1) {
      const client = shared[0] ?? group[0]!;
      providers.set(id, client);
      if (client.alias) providers.set(client.alias, client);
    }
  }

  const needed = new Set(roots);
  const waiting = new Map<string, Client>();
  for (const client of needed) {
    let failure: string | undefined;
    for (const requirement of clientRequirements(client.source).values()) {
      const { id, version, optional } = requirement;
      if (!version && Object.hasOwn(hostModules, id)) continue;
      const provider = providers.get(id);
      if (!provider || !compatibleClient(requirement, provider.version)) {
        if (!optional) {
          failure = !version
            ? 'client_load_failed'
            : provider
              ? 'client_dependency_incompatible'
              : 'client_dependency_unavailable';
        }
        continue;
      }
      const dependency = client.providers.get(provider.key) ?? { names: [], optional: true };
      dependency.names.push(id);
      if (!optional) dependency.optional = false;
      client.providers.set(provider.key, dependency);
      needed.add(provider);
    }
    if (failure) fail(client, failure);
    else waiting.set(client.key, client);
  }

  const ordered = new Map<string, Client>();
  while (waiting.size) {
    const before = waiting.size;
    for (const client of waiting.values()) {
      if ([...client.providers.keys()].some((key) => waiting.has(key))) continue;
      waiting.delete(client.key);
      let missing = false;
      for (const [key, requirement] of client.providers) {
        if (ordered.has(key)) continue;
        if (!requirement.optional) missing = true;
        client.providers.delete(key);
      }
      if (missing) fail(client, 'client_dependency_unavailable');
      else ordered.set(client.key, client);
    }
    if (before !== waiting.size) continue;

    // Every remaining node is waiting. Only break optional links that belong to the cycle.
    const path = new Map<string, string>();
    let key = waiting.keys().next().value!;
    while (!path.has(key)) {
      const next = [...waiting.get(key)!.providers.keys()].find((id) => waiting.has(id))!;
      path.set(key, next);
      key = next;
    }
    const keys = [...path.keys()];
    const cycle = keys.slice(keys.indexOf(key)).sort();
    const optional = cycle.find((id) => waiting.get(id)!.providers.get(path.get(id)!)!.optional);
    if (optional) waiting.get(optional)!.providers.delete(path.get(optional)!);
    else {
      for (const id of cycle) {
        fail(waiting.get(id)!, 'client_dependency_cycle');
        waiting.delete(id);
      }
    }
  }

  const reachable = new Set([...roots].map((item) => item.key));
  for (const key of reachable) {
    for (const provider of ordered.get(key)?.providers.keys() ?? []) reachable.add(provider);
  }
  for (const key of ordered.keys()) if (!reachable.has(key)) ordered.delete(key);
  // A member can have several receipts. Only one of them owns global slots.
  for (const group of installed.values()) {
    const clients = group.filter((item) => ordered.has(item.key));
    clients.sort(
      (a, b) => Number(hasMembers(a)) - Number(hasMembers(b)) || a.key.localeCompare(b.key)
    );
    for (const client of clients.slice(1)) client.local = true;
  }
  return { ordered, failures };
}
