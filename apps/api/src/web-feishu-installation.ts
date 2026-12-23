import { webDirectoryFor } from './composition/web/connector-catalog.js';
import { OrgSyncError, type OrgSyncSourceAuthority } from '@keeco/identity';
import { PluginUnavailableError } from './plugin-errors.js';
import type { HostBundleOwner } from './builtin-bundles.js';
import {
  readApplicationInstallationPin,
  applicationInstallationPinKey
} from './web-application-installation.js';
/** The directory preview is persisted. Bind it to the same installation when
 * applying on another process, under the business transaction's lifecycle lock. */
export function webDirectoryAuthority(
  original: OrgSyncSourceAuthority,
  host: Pick<HostBundleOwner, 'binding'>,
  available: (packageKey: string) => boolean
): OrgSyncSourceAuthority {
  return {
    async verify(reader, context) {
      const account = webDirectoryFor(context.input.provider);
      if (!account)
        throw new OrgSyncError(
          'org_source_verification_unavailable',
          '该应用的组织来源验证尚不可用。',
          503
        );
      const { tenantId } = context.input;
      if (!available(account.packageKey)) throw new PluginUnavailableError(account.label);
      await reader.query(
        'SELECT tenant_id FROM plugin_standard_tenants WHERE tenant_id=$1 FOR SHARE',
        [tenantId]
      );
      const pin = await readApplicationInstallationPin(
        reader,
        host,
        tenantId,
        { kind: 'enterprise', id: tenantId },
        undefined,
        account.packageKey,
        account.label
      );
      const prefix = applicationInstallationPinKey(pin) + '/';
      if (!context.proof.reference.startsWith(prefix))
        throw new OrgSyncError(
          'org_source_changed',
          account.label + '安装已变更，请重新预览组织目录。',
          409
        );
      return original.verify(reader, {
        ...context,
        proof: { ...context.proof, reference: context.proof.reference.slice(prefix.length) }
      });
    }
  };
}
