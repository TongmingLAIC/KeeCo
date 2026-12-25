import type { Pool } from 'pg';
import type { SecretsBox } from '@keeco/secrets';
import { OrgSyncError } from '@keeco/identity';
import { webDirectoryFor } from './composition/web/connector-catalog.js';
import { captureOrgSyncSource } from './org-sync-source-authority.js';

/** Trusted directory composition. Each source supplies normalized snapshots; the host owns proof and secrets. */
export function orgSnapshotLoader(
  pool: Pool,
  secrets: SecretsBox,
  captureInstallation?: (
    tenantId: string,
    provider: string
  ) => Promise<(() => Promise<void>) & { key: string }>
) {
  return async (tenantId: string, provider: string, loginHostname?: string) => {
    const account = webDirectoryFor(provider);
    if (!account)
      throw new OrgSyncError(
        'org_source_verification_unavailable',
        '该应用的组织来源验证尚不可用。',
        503
      );
    const load = account.directory.create(async (tenantId, loginHostname) => {
      const check = await captureInstallation?.(tenantId, provider);
      const captured = await captureOrgSyncSource(pool, {
        tenantId,
        provider,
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
    });
    return load(tenantId, loginHostname);
  };
}
