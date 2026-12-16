import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type {
  BoundTool,
  ExecutionBindingAuthorityDeps,
  ExecutionPrincipal
} from '@keeco/agent-runtime';
import type { LocalPluginAuthority } from './local-plugin-authority.js';
import type { PluginComponentBinding } from '@keeco/contracts';

type Resolution = Awaited<ReturnType<LocalPluginAuthority['resolve']>>;
type ResolutionScope = Map<LocalPluginAuthority, { key: string; pending: Promise<Resolution> }>;

const resolutionScopes = new AsyncLocalStorage<ResolutionScope>();

/**
 * Opens the per-submission memo scope for component resolution. One
 * submission binds the same principal against every tool, and a package's
 * resolved contribution does not depend on the tool, so each package
 * resolves once per submission instead of once per tool. Dispatch-time
 * `revalidate`/`withCommitGuard` stay outside the scope and keep their exact
 * per-tool checks.
 */
export function withPluginComponentScope<T>(task: () => Promise<T>): Promise<T> {
  return resolutionScopes.run(new Map(), task);
}

const principalKey = (principal: ExecutionPrincipal) =>
  JSON.stringify([
    principal.tenantId,
    principal.subject.kind,
    principal.subject.id,
    principal.localOwnerAuthentication?.ownerId ?? null,
    principal.localOwnerAuthentication?.deviceId ?? null
  ]);

/** Joins existing native tool binding to the installation's exact live contribution. */
export function localPluginComponents(options: {
  owner(): Promise<{ ownerId: string; deviceId: string; tenantId: string; userId: string } | null>;
  authority(capability: string): LocalPluginAuthority | undefined;
  context?(actor: {
    tenantId: string;
    subjectId: string;
  }): Promise<ReadonlyMap<string, PluginComponentBinding | null>>;
}): NonNullable<ExecutionBindingAuthorityDeps['components']> {
  const actorOf = async (principal: ExecutionPrincipal) => {
    const owner = await options.owner();
    if (
      !owner ||
      principal.subject.kind !== 'user' ||
      principal.subject.id !== owner.userId ||
      principal.tenantId !== owner.tenantId ||
      principal.localOwnerAuthentication?.ownerId !== owner.ownerId ||
      principal.localOwnerAuthentication.deviceId !== owner.deviceId
    )
      throw new Error('plugin_component_owner_changed');
    return { tenantId: owner.tenantId, subjectKind: 'user' as const, subjectId: owner.userId };
  };
  const current = async (principal: ExecutionPrincipal, tool: BoundTool) => {
    const authority = options.authority(tool.capability);
    if (!authority || !tool.component) throw new Error('plugin_component_unavailable');
    const actor = await actorOf(principal);
    await authority.assert(actor, tool.component);
    return { authority, actor, binding: tool.component };
  };
  return {
    ...(options.context
      ? {
          async context(principal: ExecutionPrincipal, tools: readonly BoundTool[]) {
            const actor = await actorOf(principal);
            const installed = await options.context!(actor);
            return new Map(
              tools.flatMap((tool) => {
                const authority = options.authority(tool.capability);
                if (!authority) return [];
                if (tool.application) throw new Error('plugin_component_conflicting_source');
                const component = installed.get(authority.packageKey) ?? null;
                if (tool.component && !isDeepStrictEqual(tool.component, component))
                  throw new Error('plugin_component_changed');
                return [[tool.capability, component] as const];
              })
            );
          }
        }
      : {}),
    async resolve(principal, tool) {
      const authority = options.authority(tool.capability);
      if (!authority) return undefined;
      if (tool.application) throw new Error('plugin_component_conflicting_source');
      const scope = resolutionScopes.getStore();
      const key = scope === undefined ? undefined : principalKey(principal);
      const cached = scope === undefined ? undefined : scope.get(authority);
      let binding: Resolution;
      if (cached !== undefined && cached.key === key) binding = await cached.pending;
      else {
        const entry = {
          key: key ?? '',
          pending: (async () =>
            authority.resolve(await actorOf(principal), undefined, 'installed'))()
        };
        if (scope !== undefined && key !== undefined) {
          scope.set(authority, entry);
          entry.pending.catch(() => {
            if (scope.get(authority) === entry) scope.delete(authority);
          });
        }
        binding = await entry.pending;
      }
      if (tool.component && !isDeepStrictEqual(tool.component, binding))
        throw new Error('plugin_component_changed');
      return binding;
    },
    async revalidate(principal, tool) {
      await current(principal, tool);
    },
    async withCommitGuard(principal, tools, task) {
      const sealedPrincipal = structuredClone(principal),
        sealedTools = structuredClone(tools);
      const uses: Awaited<ReturnType<typeof current>>[] = [];
      const guarded = new Map<LocalPluginAuthority, Set<string>>();
      for (const tool of sealedTools) {
        const authority = options.authority(tool.capability);
        const key = JSON.stringify(tool.component);
        if (authority && guarded.get(authority)?.has(key)) continue;
        const use = await current(sealedPrincipal, tool);
        uses.push(use);
        const keys = guarded.get(use.authority) ?? new Set<string>();
        keys.add(key);
        guarded.set(use.authority, keys);
      }
      const verify = async () => {
        if (
          !isDeepStrictEqual(principal, sealedPrincipal) ||
          !isDeepStrictEqual(tools, sealedTools)
        )
          throw new Error('plugin_component_binding_changed');
        await actorOf(sealedPrincipal);
      };
      const consume = async (index: number): Promise<Awaited<ReturnType<typeof task>>> => {
        const use = uses[index];
        if (use) return use.authority.withCommit(use.actor, use.binding, () => consume(index + 1));
        await verify();
        const result = await task();
        await verify();
        return result;
      };
      return consume(0);
    }
  };
}
