import type { PluginRegistration } from '../../../composition/mount.js';
import { modelRoutingProjection } from '../public.js';

const name = '@keeco/plugins/model-routing';
export function modelRoutingRegistration(plugin: PluginRegistration['plugin']): PluginRegistration {
  return { name, plugin, projection: modelRoutingProjection };
}

export function modelRoutingInstalled<T extends { revision: { packageKey: string } }>(
  rows: readonly T[],
  active: (entry: T) => boolean
) {
  return rows.some((row) => row.revision.packageKey === name && active(row));
}
