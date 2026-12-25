import links, { type ConnectionLink } from '../../composition/bindings/connection.link.js';

export function linkFactory<K extends keyof ConnectionLink>(
  key: K,
  providers: readonly ConnectionLink[] = links
): ConnectionLink[K] {
  const owners = providers.filter((provider) => provider[key]);
  if (owners.length > 1) throw new Error('Duplicate connection link provider: ' + key);
  return owners[0]?.[key];
}
