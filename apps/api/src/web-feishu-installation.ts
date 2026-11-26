import type { Pool } from 'pg';
import { OrgSyncError, type OrgSyncSourceAuthority } from '@keeco/identity';
import { PluginUnavailableError } from './plugin-errors.js';
import {
  webAccountPluginInstallation,
  readApplicationInstallationPin,
  applicationInstallationPinKey
} from './web-application-installation.js';
export { webAccountPluginInstallation } from './web-application-installation.js';

/** Shared Fibers are deployment-owned. Pin each use to the tenant's committed
 * installation; any replica can check it without owning the activation process. */
export function webFeishuInstallation(pool: Pool, digest: string, available: () => boolean) {
  return webAccountPluginInstallation(pool, digest, available, '@keeco/plugins/feishu', '飞书');
}
/** The directory preview is persisted. Bind it to the same installation when
 * applying on another process, under the business transaction's lifecycle lock. */
export function feishuDirectoryAuthority(
  original: OrgSyncSourceAuthority,
  digest: string,
  available: () => boolean
): OrgSyncSourceAuthority {
  return {
    async verify(reader, context) {
      if (context.input.provider !== 'feishu') return original.verify(reader, context);
      const { tenantId } = context.input;
      if (!available()) throw new PluginUnavailableError('飞书');
      await reader.query(
        'SELECT tenant_id FROM plugin_standard_tenants WHERE tenant_id=$1 FOR SHARE',
        [tenantId]
      );
      const pin = await readApplicationInstallationPin(
        reader,
        digest,
        tenantId,
        { kind: 'enterprise', id: tenantId },
        undefined,
        '@keeco/plugins/feishu',
        '飞书'
      );
      const prefix = applicationInstallationPinKey(pin) + '/';
      if (!context.proof.reference.startsWith(prefix))
        throw new OrgSyncError('org_source_changed', '飞书安装已变更，请重新预览组织目录。', 409);
      return original.verify(reader, {
        ...context,
        proof: { ...context.proof, reference: context.proof.reference.slice(prefix.length) }
      });
    }
  };
}
