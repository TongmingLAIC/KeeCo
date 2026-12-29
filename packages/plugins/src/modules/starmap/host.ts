import links, { type ConnectionLink } from '../../composition/bindings/connection.link.js';

export function linkFactory<K extends keyof ConnectionLink>(
  key: K,
  providers: readonly ConnectionLink[] = links
): ConnectionLink[K] {
  const owners = providers.filter((provider) => provider[key]);
  if (owners.length > 1) throw new Error('重复的连接链接提供者：' + key);
  return owners[0]?.[key];
}
