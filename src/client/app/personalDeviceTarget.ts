import { systemUI } from '@keeco/plugins/composition/system-ui';
import { mobileDeviceTarget } from '@keeco/contracts/mobile-device';
import type { AuthUser } from '@keeco/shared/auth';
import type { CatalogInstall } from './pages/capabilityInventory';

export function personalDeviceTarget(
  user: Pick<AuthUser, 'id' | 'ownerId' | 'tenantId'>,
  row: CatalogInstall,
  host: string
) {
  const { installation, revision } = row;
  if (
    !user.tenantId ||
    user.tenantId !== installation.tenantId ||
    installation.scopeKind !== 'user' ||
    installation.scopeId !== user.id ||
    !row.codeApproved ||
    installation.revokedAt ||
    row.control?.phase !== 'idle' ||
    installation.desiredState !== 'enabled' ||
    !['active', 'partially_active'].includes(installation.observedState) ||
    !installation.controlVersion ||
    !Object.hasOwn(systemUI, host) ||
    revision.packageKey !== systemUI[host]?.packageKey ||
    !revision.components.some(({ id, kind }) => id === 'host' && kind === 'bundle-host')
  )
    return;
  const target = mobileDeviceTarget.safeParse({
    ownerId: user.ownerId,
    installationId: installation.id
  });
  return target.success ? target.data : undefined;
}
