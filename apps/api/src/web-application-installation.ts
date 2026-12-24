import type { Pool } from 'pg';
import type { StandardRevision } from '@keeco/plugin-platform';
import {
  pgOwnsPersonalPluginPartition,
  pgPluginOwner,
  type PluginOwnerReader
} from '@keeco/identity';
import { PluginUnavailableError } from './plugin-errors.js';
import type { HostBundleOwner } from './builtin-bundles.js';

export function webAccountPluginInstallation(
  pool: Pool,
  host: Pick<HostBundleOwner, 'binding'>,
  available: () => boolean,
  packageKey: string,
  label: string
) {
  return async (tenantId: string, userId?: string, reader?: PluginOwnerReader) => {
    const read = async (reader: PluginOwnerReader = pool) => {
      if (!available()) throw new PluginUnavailableError(label);
      const owner = await pgPluginOwner(reader, tenantId);
      const personal = owner.kind === 'account';
      if (
        personal &&
        (!userId || !(await pgOwnsPersonalPluginPartition(reader, { tenantId, userId })))
      )
        throw new PluginUnavailableError(label);
      return readApplicationInstallationPin(
        reader,
        host,
        tenantId,
        owner,
        personal ? userId : undefined,
        packageKey,
        label
      );
    };
    const pin = await read(reader);
    return Object.assign(
      async (reader?: PluginOwnerReader) => {
        const current = await read(reader);
        if (
          current.id !== pin.id ||
          current.revision !== pin.revision ||
          current.resource !== pin.resource
        )
          throw new PluginUnavailableError(label);
      },
      { key: applicationInstallationPinKey(pin), installationId: pin.id }
    );
  };
}

type Pin = { id: string; revision: number; resource: string };
export const applicationInstallationPinKey = (pin: Pin) =>
  [pin.id, pin.revision, pin.resource].join(':');
export async function readApplicationInstallationPin(
  reader: PluginOwnerReader,
  host: Pick<HostBundleOwner, 'binding'>,
  tenantId: string,
  owner: { kind: string; id: string },
  userId: string | undefined,
  packageKey: string,
  label: string
) {
  const result = await reader.query(
    `SELECT i.id, i.control_version AS revision, a->>'resourceId' AS resource, r.record AS installed
         FROM plugin_installations i
         JOIN plugin_packages p ON p.id=i.package_id AND p.tenant_id=i.tenant_id
         JOIN plugin_standard_revisions r ON r.id=p.id AND r.tenant_id=i.tenant_id
         JOIN plugin_standard_controls c ON c.id=i.id AND c.tenant_id=i.tenant_id
         CROSS JOIN LATERAL jsonb_array_elements(c.record->'acquisitions') a
         WHERE i.tenant_id=$1 AND i.scope_kind=$2 AND i.scope_id IS NOT DISTINCT FROM $3
           AND p.package_key=$4 AND p.source_namespace IN ('bundle','keeco-manifest')
           AND r.record->>'packageId'=p.id::text AND r.record->>'packageKey'=p.package_key
           AND r.record->>'digest'=p.digest AND p.status='available' AND r.record->'owner'->>'kind'=$5
           AND r.record->'owner'->>'id'=$6 AND i.desired_state='enabled'
           AND i.observed_state IN ('active','partially_active') AND c.record->>'phase'='idle'
           AND a->>'componentId'='host' AND a->>'released'='false' AND a->>'failure' IS NULL
           AND a->>'resourceId' IS NOT NULL AND a->>'packageId'=p.id::text
           AND (a->>'controlVersion')::bigint=i.control_version
           AND (SELECT b.record->>'action' FROM plugin_standard_audits b WHERE b.tenant_id=$1
                AND b.record->>'action' IN ('code_approved','code_revoked')
                AND b.record->'detail'->>'packageId'=p.id::text AND b.record->'detail'->>'digest'=p.digest
                ORDER BY b.id DESC LIMIT 1)='code_approved'
         LIMIT 2`,
    [tenantId, userId ? 'user' : 'tenant', userId ?? null, packageKey, owner.kind, owner.id]
  );
  if (result.rows.length !== 1) throw new PluginUnavailableError(label);
  const { id, revision, resource, installed } = result.rows[0]! as Pin & {
    installed: StandardRevision;
  };
  if (!installed || host.binding(installed)?.supply.packageKey !== packageKey)
    throw new PluginUnavailableError(label);
  return { id, revision, resource };
}
