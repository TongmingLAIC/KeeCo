import { z } from 'zod';
import { apiCommand, apiQuery } from './client';
import { withPluginDeactivation } from '../pluginUI/deactivation';
export const runtimePluginControlsKey = ['runtime-plugin-management'] as const;

export const runtimePluginListSchema = z.object({
  scope: z.string(),
  canManage: z.boolean(),
  entries: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      version: z.string(),
      consequence: z.string(),
      href: z.string(),
      revision: z.number().int(),
      enabled: z.boolean(),
      active: z.boolean(),
      available: z.boolean(),
      status: z.enum(['enabled', 'disabled', 'changing', 'failed', 'unavailable'])
    })
  )
});
export type RuntimePluginView = z.infer<typeof runtimePluginListSchema>['entries'][number];
export const runtimePluginsApi = {
  list: async (signal?: AbortSignal) =>
    runtimePluginListSchema.parse(await apiQuery('/api/v1/runtime-plugins/controls', { signal })),
  change: (command: {
    key: string;
    enabled: boolean;
    expectedRevision: number;
    idempotencyKey: string;
  }) => {
    const change = () =>
      apiCommand<{ status: RuntimePluginView['status'] }>(
        '/api/v1/runtime-plugins/controls',
        command
      );
    return command.enabled
      ? change()
      : withPluginDeactivation({ bundledPluginKey: command.key }, change);
  }
};

const governanceEntry = z.object({
  key: z.string(),
  name: z.string(),
  identifier: z.string(),
  icon: z.string().optional(),
  entryId: z.string(),
  version: z.string(),
  source: z.string(),
  publisher: z.string(),
  status: z.string(),
  situation: z.string(),
  note: z.string(),
  permission: z.string(),
  manageable: z.boolean(),
  enterprise: z.boolean(),
  textConfiguration: z.boolean(),
  controlVersion: z.number().int().nullable(),
  capabilities: z.array(z.string()),
  operations: z.array(z.string()),
  dependencies: z.array(z.string())
});
const textFields = z.object({
  form: z.enum(['NFC', 'NFKC']),
  casing: z.enum(['preserve', 'lower', 'upper'])
});
const governanceDetail = z.object({
  entry: governanceEntry,
  observedAt: z.string(),
  configuration: z
    .object({
      desired: textFields.nullable(),
      effective: textFields.nullable(),
      savedAt: z.string().nullable(),
      effectiveAt: z.string().nullable(),
      matchesEffective: z.boolean(),
      pendingReason: z.enum(['calls', 'restart', 'unconfirmed']).nullable()
    })
    .nullable(),
  history: z.array(
    z.object({ kind: z.string(), at: z.string(), result: z.string().nullable(), actor: z.string() })
  )
});
export type GovernancePlugin = z.infer<typeof governanceEntry>;
export type TextPluginFields = z.infer<typeof textFields>;
export type GovernanceDetail = z.infer<typeof governanceDetail>;
export type PluginGovernanceChange =
  { action: 'enable' | 'disable' } | { action: 'configure'; values: TextPluginFields };
const governancePath = '/api/v1/runtime-plugins/governance';
export const pluginGovernanceApi = {
  list: async (tenantId: string, signal?: AbortSignal) =>
    z
      .object({ entries: z.array(governanceEntry), observedAt: z.string() })
      .parse(
        await apiQuery(governancePath, { query: { tenantId }, inheritTenantScope: false, signal })
      ),
  detail: async (tenantId: string, key: string, signal?: AbortSignal) =>
    governanceDetail.parse(
      await apiQuery(governancePath + '/detail', {
        query: { tenantId, key },
        inheritTenantScope: false,
        signal
      })
    ),
  change: (
    tenantId: string,
    key: string,
    expectedControlVersion: number,
    command: PluginGovernanceChange,
    idempotencyKey: string
  ) =>
    apiCommand(
      governancePath,
      { key, expectedControlVersion, ...command },
      {
        query: { tenantId },
        inheritTenantScope: false,
        headers: { 'Idempotency-Key': idempotencyKey }
      }
    )
};
