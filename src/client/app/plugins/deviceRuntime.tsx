import { useCallback, useContext, type ComponentType } from 'react';
import { useSlotSignal } from '@keeco/client-ui';
import { deviceOwners, systemUI } from '@keeco/plugins/composition/system-ui';
import { apiGet } from '@keeco/shared/api/client';
import { performMobileDeviceAction } from '@keeco/shared/api/mobileDevice';
import { getSessionGeneration, isSessionAttemptPending } from '@keeco/shared/api/session';
import { useAuth } from '@keeco/shared/auth';
import { isLocalOwner } from '@keeco/shared/auth/subject';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { DeviceRuntimeProps } from '@keeco/shared/pluginUI/deviceRuntime';
import { SelectionPublisherContext } from '../homeSelection';
import type { CatalogInstall } from '../pages/capabilityInventory';
import { personalDeviceTarget } from '../personalDeviceTarget';

export function checkDeviceBinding(
  generation: number,
  signal: AbortSignal,
  lifetime?: AbortSignal
) {
  signal.throwIfAborted();
  lifetime?.throwIfAborted();
  if (!lifetime) throw new Error(interfaceCopy('插件已停用或暂不可用'));
  if (isSessionAttemptPending() || getSessionGeneration() !== generation)
    throw new Error(interfaceCopy('账号已切换，请重新操作。'));
}

const runtimes = import.meta.glob<{ default: ComponentType<DeviceRuntimeProps> }>(
  '../../../../packages/plugins/src/modules/system/{android,ios}/*/client/runtime.tsx'
);

export async function loadDeviceRuntime(host: string) {
  const { path, packageKey, version } = systemUI[host]!;
  const { default: Runtime } =
    await runtimes[`../../../../packages/plugins/src/modules/system/${path}/client/runtime.tsx`]();
  return function DeviceRuntime() {
    const { user } = useAuth();
    const { ownerId, id, tenantId, deviceId } = isLocalOwner(user) ? user : {};
    const lifetime = useSlotSignal();
    const publish = useContext(SelectionPublisherContext);
    const platform = androidPresentation() ? 'android' : 'ios';
    const bind = useCallback<DeviceRuntimeProps['bind']>(
      async (action, signal) => {
        if (!ownerId || !id || !tenantId || deviceOwners[platform][action] !== packageKey) return;
        const generation = getSessionGeneration();
        const check = () => checkDeviceBinding(generation, signal, lifetime);
        check();
        const rows = await apiGet<CatalogInstall[]>('/api/v1/standard-plugins/installations', {
          signal
        });
        check();
        const targets = rows
          .filter(({ revision }) => revision.originalVersion === version)
          .map((row) => personalDeviceTarget({ ownerId, id, tenantId }, row, host))
          .filter(Boolean);
        const [target] = targets;
        if (targets.length !== 1 || !target) return;
        return async (input) => {
          check();
          const result = await performMobileDeviceAction(action, input, signal, target);
          check();
          return result;
        };
      },
      [ownerId, id, tenantId, platform, lifetime]
    );
    if (
      !lifetime ||
      !ownerId ||
      !id ||
      !tenantId ||
      !publish ||
      !hostCapability('mobileRuntime') ||
      !path.startsWith(platform + '/')
    )
      return null;
    return (
      <Runtime
        key={JSON.stringify([ownerId, id, tenantId, deviceId])}
        ownerId={ownerId}
        packageKey={packageKey}
        publish={publish}
        lifetime={lifetime}
        bind={bind}
      />
    );
  };
}
