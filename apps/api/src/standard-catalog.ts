import entries, {
  type StandardLifecycle,
  type StandardPluginHosts
} from '@keeco/plugins/composition/bindings/standard.lifecycle';

type CatalogEntry = ReturnType<NonNullable<StandardLifecycle['catalog']>>;

export function standardCatalog(
  inputs: StandardPluginHosts,
  webView?: (key: string) => Promise<{ active: boolean; status: string } | null | undefined>
): {
  hosts: StandardPluginHosts;
  offers: CatalogEntry['offer'][];
  registry: NonNullable<CatalogEntry['registry']>[];
} {
  const providers: readonly StandardLifecycle[] = entries;
  const hosts: StandardPluginHosts = { ...inputs };
  const keys = new Set<string>();
  const offers = [];
  const registry = [];
  for (const provider of providers) {
    if (keys.has(provider.key)) throw Error('Duplicate standard plugin: ' + provider.key);
    keys.add(provider.key);
    if (webView && provider.webHosts) {
      const services = provider.webHosts(() => webView(provider.runtimeKey));
      for (const key of Object.keys(services))
        if (Object.hasOwn(hosts, key)) throw Error('Duplicate standard plugin service: ' + key);
      Object.assign(hosts, services);
    }
    const entry = provider.catalog?.(hosts);
    if (!entry) continue;
    if (
      entry.offer.key !== provider.key ||
      entry.offer.agentPlugin.packageKey !== provider.packageKey
    )
      throw Error('Standard plugin offer owner mismatch: ' + provider.key);
    offers.push(entry.offer);
    if (entry.registry) registry.push(entry.registry);
  }
  return { hosts, offers, registry };
}
