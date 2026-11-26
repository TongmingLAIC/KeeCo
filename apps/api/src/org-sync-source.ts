import type { Pool } from 'pg';
import type { SecretsBox } from '@keeco/secrets';
import { OrgSyncError } from '@keeco/identity';
import { createFeishuDirectoryLoader } from '@keeco/plugins/feishu';
import { captureOrgSyncSource } from './org-sync-source-authority.js';

/** Trusted directory composition. Each source supplies normalized snapshots; the host owns proof and secrets. */
export function orgSnapshotLoader(
  pool: Pool,
  secrets: SecretsBox,
  captureInstallation?: (tenantId: string) => Promise<(() => Promise<void>) & { key: string }>
) {
  const loaders = new Map([
    [
      'feishu',
      createFeishuDirectoryLoader(async (tenantId, loginHostname) => {
        const check = await captureInstallation?.(tenantId);
        const captured = await captureOrgSyncSource(pool, {
          tenantId,
          provider: 'feishu',
          ...(loginHostname === undefined ? {} : { loginHostname })
        });
        return {
          externalOrgId: captured.externalOrgId,
          tenantName: captured.tenantName,
          clientId: captured.credentials.clientId,
          clientSecret: secrets.decrypt(
            captured.credentials.clientSecretSealed,
            new TextEncoder().encode(captured.credentials.purpose)
          ),
          complete: captured.complete,
          ...(check ? { check } : {})
        };
      })
    ]
  ]);
  return async (tenantId: string, provider: string, loginHostname?: string) => {
    const load = loaders.get(provider);
    if (!load)
      throw new OrgSyncError(
        'org_source_verification_unavailable',
        '该应用的组织来源验证尚不可用。',
        503
      );
    return load(tenantId, loginHostname);
  };
}
