import { assetLocalization, type AccountResourceCatalogEntry } from '@keeco/contracts';
import { StandardPluginError, type StandardPluginService } from '@keeco/plugin-platform';
import type { Pool } from 'pg';
import { standardPluginCatalogEntry } from './standard-plugin-catalog-entry.js';
import type { StandardMcpSession } from './standard-mcp-session.js';

export type DeviceCapabilityMetadata = Omit<AccountResourceCatalogEntry, 'source'>;

export async function listEnterpriseDeviceSkills(pool: Pool, tenantId: string) {
  const { rows } = await pool.query<{
    id: string;
    name: unknown;
    description: unknown;
    i18n: unknown;
  }>(
    `SELECT s.id,s.name,s.description,s.i18n
     FROM skills s JOIN skill_revisions v ON v.tenant_id=s.tenant_id AND v.skill_id=s.id
       AND v.id=s.latest_revision_id
     WHERE s.tenant_id=$1 AND s.status='active' AND v.status='ready' AND NOT v.revoked
       AND EXISTS (SELECT 1 FROM enterprise_creator_reviews r
         WHERE r.tenant_id=s.tenant_id AND r.kind='skill' AND r.decision='approved'
           AND r.target_id=s.id AND r.target_revision_id=v.id)
     ORDER BY s.id`,
    [tenantId]
  );
  return rows.map((row): DeviceCapabilityMetadata => {
    const text = assetLocalization(row);
    return { ...text, id: row.id, name: text.name || row.id };
  });
}

export async function listEnterpriseDevicePlugins(
  service: StandardPluginService,
  bundles: Parameters<typeof standardPluginCatalogEntry>[1],
  actor: { tenantId: string; userId: string }
) {
  const installations = await service
    .listInstallations({
      tenantId: actor.tenantId,
      subjectKind: 'user',
      subjectId: actor.userId
    })
    .catch((error: unknown) => {
      if (error instanceof StandardPluginError && error.code === 'unauthorized') return null;
      throw error;
    });
  if (!installations) return null;
  return installations.flatMap(({ installation, control, codeApproved, revision }) => {
    if (
      installation.scopeKind !== 'tenant' ||
      installation.desiredState !== 'enabled' ||
      installation.observedState !== 'active' ||
      control.phase !== 'idle' ||
      !codeApproved
    )
      return [];
    const pkg = standardPluginCatalogEntry(revision, bundles);
    if (pkg.origin === 'builtin') return [];
    const text = assetLocalization({
      name: typeof pkg.name === 'string' ? pkg.name : { zh: pkg.name['zh-CN'], en: pkg.name.en },
      description:
        typeof pkg.summary === 'string'
          ? pkg.summary
          : { zh: pkg.summary['zh-CN'], en: pkg.summary.en }
    });
    return [{ ...text, id: installation.id, name: text.name || revision.packageKey }];
  });
}

export async function listEnterpriseDeviceMcp(
  session: StandardMcpSession,
  actor: { tenantId: string; userId: string }
): Promise<DeviceCapabilityMetadata[] | null> {
  const rows = await session.catalog(actor).catch((error: unknown) => {
    if (error instanceof StandardPluginError && error.code === 'unauthorized') return null;
    throw error;
  });
  return (
    rows?.flatMap((row) => {
      const installation = row.sessionInstallation;
      if (installation?.scopeKind !== 'tenant' || !row.sessionExecution) return [];
      const text = assetLocalization(row.product);
      const selection = row.sessionExecution.selection;
      if (!('operations' in selection)) return [];
      const components = new Set(
        selection.operations.flatMap((operation) => {
          const end = operation.indexOf('#');
          return end > 0 ? [operation.slice(0, end)] : [];
        })
      );
      return [...components].map((component) => ({
        ...text,
        id: installation.id + '/' + component,
        name: text.name || installation.id
      }));
    }) ?? null
  );
}
