import {
  createContext,
  useContext,
  useState,
  useCallback,
  useSyncExternalStore,
  type ComponentType
} from 'react';
import type { Context, Plugin } from '@keeco/cordis';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { useSlotSignal } from '@keeco/client-ui';
import { performMobileDeviceAction } from '@keeco/shared/api/mobileDevice';
import { systemUI, deviceOwners } from '@keeco/plugins/composition/system-ui';
import { getSessionGeneration, onSessionChange } from '@keeco/shared/api/session';
import { useAuth } from '@keeco/shared/auth';
import { isLocalOwner } from '@keeco/shared/auth/subject';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { DeviceSettingsProps } from '@keeco/shared/pluginUI/deviceControls';
import { checkDeviceBinding, loadDeviceRuntime } from './deviceRuntime';
import type { CatalogInstall } from '../pages/capabilityInventory';
import type { PluginPackage } from '../pages/pluginLibraryPresentation';
import { personalDeviceTarget } from '../personalDeviceTarget';

type Scope = Omit<DeviceSettingsProps, 'invoke'>;
const SettingsContext = createContext<Scope | undefined>(undefined);

function BoundSettings({
  scope,
  Settings
}: {
  scope: Scope;
  Settings: ComponentType<DeviceSettingsProps>;
}) {
  const lifetime = useSlotSignal();
  // The provider remounts on every account, installation, revision or supported-action change.
  const [{ target, actions, generation, allowed }] = useState(() => ({
    target: Object.freeze({ ...scope.target }),
    actions: scope.actions,
    generation: scope.generation,
    allowed: new Set(scope.actions)
  }));
  const invoke = useCallback<DeviceSettingsProps['invoke']>(
    async (action, input, signal) => {
      if (!allowed.has(action)) throw new Error(interfaceCopy('插件已停用或暂不可用'));
      const check = () => checkDeviceBinding(generation, signal, lifetime);
      check();
      const result = await performMobileDeviceAction(action, input, signal, target);
      check();
      return result;
    },
    [allowed, generation, lifetime, target]
  );
  return <Settings {...scope} actions={actions} target={target} invoke={invoke} />;
}

const views = import.meta.glob<{ default: ComponentType<DeviceSettingsProps> }>(
  '../../../../packages/plugins/src/modules/system/{android,ios}/*/client/settings.tsx'
);

const calls = import.meta.glob<(ctx: Context) => void>(
  '../../../../packages/plugins/src/modules/system/{android,ios}/*/client/call.tsx',
  { eager: true, import: 'default' }
);

export const deviceSettingsFactories = Object.entries(systemUI).map(
  ([host, { key, version, packageKey, path, settings, call, runtime }]) => {
    const register =
      calls[`../../../../packages/plugins/src/modules/system/${path}/client/call.tsx`];
    const load =
      views[`../../../../packages/plugins/src/modules/system/${path}/client/settings.tsx`];
    const create = (): Plugin.Object => ({
      name: key + '.ui',
      inject: ['uiSurfaces', 'slots'],
      apply(ctx) {
        if (call) register(ctx);
        if (runtime)
          ctx.slots.register({ name: 'application.runtime', id: key + '.runtime' }, () =>
            loadDeviceRuntime(host)
          );
        if (!settings) return;
        ctx.uiSurfaces.register(ctx, {
          pluginKey: key,
          version,
          contractVersion: 1,
          id: key + '.settings',
          slot: 'plugin.detail',
          matches: ({ pluginPackage }) => pluginPackage === packageKey,
          async load() {
            const { default: Settings } = await load();
            return function DeviceSettings() {
              const props = useContext(SettingsContext);
              return props ? <BoundSettings scope={props} Settings={Settings} /> : null;
            };
          }
        });
      }
    });
    return [key, { versions: [version], create }] as const;
  }
);

type Props = Pick<DeviceSettingsProps, 'actions' | 'checking' | 'busy' | 'retry'> & {
  pkg: PluginPackage;
  row: CatalogInstall;
  can: (action: DeviceSettingsProps['actions'][number]) => boolean;
};

export function DeviceSettingsSurface({ pkg, row, actions: declared, can, ...props }: Props) {
  const { user } = useAuth();
  const generation = useSyncExternalStore(onSessionChange, getSessionGeneration);
  const host = pkg.hostKey;
  if (
    !host ||
    !Object.hasOwn(systemUI, host) ||
    !hostCapability('mobileRuntime') ||
    !isLocalOwner(user)
  )
    return null;
  const view = systemUI[host];
  const platform = androidPresentation() ? 'android' : 'ios';
  if (
    !view?.settings ||
    !view.path.startsWith(platform + '/') ||
    declared.some((action) => deviceOwners[platform][action] !== pkg.packageKey) ||
    view.packageKey !== pkg.packageKey ||
    view.version !== pkg.originalVersion ||
    pkg.packageId !== row.revision.packageId ||
    pkg.digest !== row.revision.digest ||
    !pkg.components.some(({ id, kind }) => id === 'host' && kind === 'bundle-host')
  )
    return null;
  const target = personalDeviceTarget(user, row, host);
  if (!target) return null;
  const actions = declared.filter(can);
  const identity = JSON.stringify([
    generation,
    target.ownerId,
    user.id,
    user.tenantId,
    user.deviceId,
    target.installationId,
    row.installation.controlVersion,
    pkg.digest,
    actions
  ]);
  return (
    <SettingsContext.Provider
      key={identity}
      value={{ ...props, actions, identity, generation, target }}
    >
      <PluginSurface
        slot="plugin.detail"
        id={view.key + '.settings'}
        pluginPackage={view.packageKey}
      />
    </SettingsContext.Provider>
  );
}
