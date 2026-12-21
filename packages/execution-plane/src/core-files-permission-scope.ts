import { applicationDomains, applicationPolicyCapability } from './application-permission-port.js';
import type {
  ApplicationInstallationPredicates,
  ApplicationPermissionScope
} from './application-permission-declarations-core.js';

// Core scope pins the existing host owner and device. A plugin installation or an old
// prepared call cannot supply that identity. Recheck the owner inside the commit.
export function coreFilesPermissionScope(
  owner: () => Promise<{
    ownerId: string;
    deviceId: string;
    userId: string;
    tenantId: string;
  } | null>
) {
  const current = async (
    ownerId: string,
    capability: string,
    retained?: ApplicationPermissionScope
  ) => {
    const identity = await owner().catch((reason: unknown) => {
      if (reason instanceof Error && reason.message === 'local_owner_inactive') return null;
      throw reason;
    });
    if (
      !identity ||
      identity.ownerId !== ownerId ||
      !(applicationDomains.files as readonly string[]).includes(
        applicationPolicyCapability(capability)
      )
    )
      return null;
    const scope = {
      ownerId,
      installationId: ownerId,
      revisionId: identity.deviceId,
      versionId: identity.deviceId,
      controlRevision: 1,
      destination: '本机个人文件与会话附件'
    };
    if (
      retained &&
      (retained.ownerId !== ownerId ||
        retained.installationId !== scope.installationId ||
        retained.revisionId !== scope.revisionId ||
        retained.versionId !== scope.versionId ||
        retained.controlRevision !== scope.controlRevision ||
        retained.destination !== scope.destination)
    )
      return null;
    return scope;
  };
  const predicates: ApplicationInstallationPredicates = async (capability, scope) => {
    if (!(await current(scope.ownerId, capability, scope))) throw new Error('files_owner_changed');
    return [
      {
        sql: `SELECT 1 FROM host_owners h
          JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id
          JOIN identity_tenants t ON t.id=h.tenant_id
          WHERE h.owner_id=? AND h.device_id=? AND u.status='active' AND t.status='active'`,
        params: [scope.ownerId, scope.revisionId],
        expectRows: 1,
        repeatableRead: true
      }
    ];
  };
  return { current, predicates };
}
