import type { BoundSessionPlugin } from '@keeco/agent-runtime';
import type { StandardActor } from '@keeco/plugin-platform';
import { DATA_SESSION_INSTRUCTIONS, type DataSettings } from '@keeco/plugins/data';
import { z } from 'zod';
import { pluginComponentBindingSchema } from '@keeco/contracts';
import { isDataSelection } from '../chat.js';
import type { DataPluginBinding, DataPluginPort } from '../../../libraries/analysis/binding.js';
export type { DataPluginBinding, DataPluginPort } from '../../../libraries/analysis/binding.js';
export const dataPluginBindingSchema = pluginComponentBindingSchema.extend({
  packageKey: z.literal('@keeco/plugins/data'),
  componentId: z.literal('host')
});
export function dataPluginEntry(
  binding: DataPluginBinding,
  operations: string[],
  settings?: DataSettings
): BoundSessionPlugin {
  const sealed = dataPluginBindingSchema.parse(binding);
  return {
    selection: {
      cordis: { sourceNamespace: 'keeco-data', packageKey: 'keeco-data' },
      operations: [...operations]
    },
    version: sealed.packageDigest,
    entry: {
      id: `data-plugin-${sealed.installationId}`,
      name: `keeco-data.${sealed.packageDigest.slice(7)}`,
      config: {
        dataPlugin: sealed,
        dataInstructions: DATA_SESSION_INSTRUCTIONS,
        ...(settings ? { dataSettings: structuredClone(settings) } : {})
      }
    },
    inject: ['sessionCapabilities', 'systemPrompt', 'tools'],
    provide: []
  };
}
export function dataPluginContextOf(entry: BoundSessionPlugin): DataPluginBinding | null {
  const config = entry.entry.config as Record<string, unknown> | undefined;
  if (!config || !Object.hasOwn(config, 'dataPlugin')) return null;
  const parsed = dataPluginBindingSchema.safeParse(config['dataPlugin']);
  if (!parsed.success || !isDataSelection(entry.selection))
    throw new Error('data_plugin_binding_invalid');
  const expected = dataPluginEntry(parsed.data, []);
  if (
    entry.version !== expected.version ||
    entry.entry.id !== expected.entry.id ||
    entry.entry.name !== expected.entry.name ||
    Object.hasOwn(config, 'context')
  )
    throw new Error('data_plugin_binding_invalid');
  return parsed.data;
}
export async function validateDataPluginBinding(
  port: Pick<DataPluginPort, 'assert'>,
  actor: StandardActor,
  entry: BoundSessionPlugin
) {
  const binding = dataPluginContextOf(entry);
  if (!binding) throw new Error('data_plugin_binding_required');
  await port.assert(actor, binding);
  return binding;
}
export async function validateDataPluginModule(
  port: Pick<DataPluginPort, 'resolveHistorical' | 'assert'>,
  actor: StandardActor,
  entry: BoundSessionPlugin
) {
  const binding = dataPluginContextOf(entry);
  if (!binding) throw new Error('data_plugin_binding_required');
  await port.assert(actor, await port.resolveHistorical(actor, binding));
}
