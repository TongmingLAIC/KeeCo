import {
  type ApplicationInstallationPredicates,
  applicationDomain,
  applicationDomainPermissions,
  applicationPolicyCapability
} from '@keeco/execution-plane';
import applications, {
  type PersonalApplication
} from '@keeco/plugins/composition/bindings/personal.application';
import connections, {
  type PersonalConnection
} from '@keeco/plugins/composition/bindings/personal.connection';
import repositories from '@keeco/plugins/composition/bindings/repository.provider';
import type { LocalPluginAuthority } from '../local-plugin-authority.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import { pluginPermissionScope } from '../plugin-permission-scope.js';

type PersonalScope = {
  current: ReturnType<typeof pluginPermissionScope>['current'];
  predicates: ApplicationInstallationPredicates;
};

const packageFor = (id: string) => {
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw Error('Invalid personal plugin key: ' + id);
  return '@keeco/plugins/' + id;
};

export function personalAuthorities(
  create: (packageKey: string) => LocalPluginAuthority,
  entries: readonly PersonalApplication[] = applications,
  providers: readonly PersonalConnection[] = connections,
  repositoryProviders: readonly { id: string; name: string }[] = repositories
) {
  const authorities = new Map<string, LocalPluginAuthority>();
  const authority = (id: string) => {
    if (!authorities.has(id)) authorities.set(id, create(packageFor(id)));
    return authorities.get(id)!;
  };
  const domains = new Map<string, PersonalApplication>();
  for (const entry of entries) {
    const { domain } = entry;
    const permissions = applicationDomainPermissions(domain);
    if (
      domains.has(domain) ||
      !permissions.length ||
      entry.capabilities?.some((id) => !permissions.includes(id))
    )
      throw Error('Invalid or duplicate personal application: ' + domain);
    domains.set(domain, entry);
    authority(domain);
  }
  const connectionPlugins = new Map<string, LocalPluginAuthority>();
  const bind = ({ id, aliases = [] }: PersonalConnection) => {
    for (const key of [id, ...aliases]) {
      if (!key || connectionPlugins.has(key)) throw Error('Duplicate connection provider: ' + key);
      connectionPlugins.set(key, authority(id));
    }
  };
  const linkOwners = providers.filter((provider) => provider.links);
  if (linkOwners.length > 1) throw Error('Duplicate personal link owner');
  const linkOwner = linkOwners[0];
  for (const provider of providers) bind(provider);
  for (const { id, name } of repositoryProviders) {
    if (name !== packageFor(id)) throw Error('Repository owner mismatch: ' + id);
    bind({ id });
  }

  return {
    authority,
    applications: [...domains.values()],
    async captureConnection(
      provider: string,
      scope: { tenantId: string; userId: string },
      mode: 'use' | 'installed'
    ) {
      const plugin = connectionPlugins.get(provider);
      if (!plugin) return;
      const actor = {
        tenantId: scope.tenantId,
        subjectKind: 'user' as const,
        subjectId: scope.userId
      };
      const binding = await plugin.resolve(actor, undefined, mode);
      if (!binding) throw new PluginUnavailableError();
      return () => plugin.assert(actor, binding);
    },
    links: linkOwner?.links,
    linkAuthority: linkOwner ? authority(linkOwner.id) : null,
    builtinComponentAuthority(capability: string) {
      const domain = applicationDomain(capability);
      return domain && domains.has(domain) ? authority(domain) : undefined;
    },
    scopes(
      owner: Parameters<typeof pluginPermissionScope>[0]['owner'],
      activeProducers: ReadonlyMap<string, unknown>,
      embedded: ReadonlyMap<string, PersonalScope>
    ) {
      const scopes = new Map(embedded);
      for (const [domain, entry] of domains) {
        if (embedded.has(domain)) throw Error('Reserved personal application: ' + domain);
        if (entry.producer && !activeProducers.has('bundle.' + domain)) continue;
        scopes.set(
          domain,
          pluginPermissionScope({
            owner,
            authority: () => authority(domain),
            destination: entry.destination,
            capabilities: entry.capabilities ?? applicationDomainPermissions(domain),
            ...(entry.policyAliases ? { permission: applicationPolicyCapability } : {})
          })
        );
      }
      return scopes;
    }
  };
}
