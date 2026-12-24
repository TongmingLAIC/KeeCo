import type { ReactNode } from 'react';
import { parsePath, useLocation, useNavigate } from 'react-router-dom';
import { MobileWordmark } from '@keeco/components/mobile/MobileWordmark';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useAuth } from '@keeco/shared/auth';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { useOptionalAgentCatalog } from '../plugins/agentCatalog';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { useUserDefaultModel } from '@keeco/shared/hooks/useUserDefaultModel';
import sparkles from '@keeco/shared/assets/mobile/settings/sparkles.svg';
import sprite from '@keeco/shared/assets/mobile/robot.png';
import next from '@keeco/shared/assets/mobile/settings/next.svg';
import model from '@keeco/shared/assets/mobile/settings/model.svg';
import plugin from '@keeco/shared/assets/mobile/settings/plugin.svg';
import skill from '@keeco/shared/assets/mobile/settings/skill.svg';
import mcp from '@keeco/shared/assets/mobile/settings/mcp.svg';
import shield from '@keeco/shared/assets/mobile/settings/shield.svg';
import { MobileHomeDevices } from '../desktop/MobileHomeDevices';
import { homeDeviceParams, isDesktopHome } from '@keeco/shared/menu/homeDevice';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { usePluginCatalog } from '../pages/usePluginCatalog';
import { pluginInventory } from '../pages/capabilityInventory';
import { pluginAuthorizationRows } from '../pages/pluginAuthorizationRows';
import { pluginInstallActive } from '../pages/pluginEnablement';
import { pluginMembers } from '../pages/pluginLibraryPresentation';
import { useMobileAppUpdate } from './MobileAppUpdate';

const artwork: Record<string, string> = {
  models: model,
  'capability-plugins': plugin,
  'capability-skills': skill,
  'capability-mcp': mcp,
  about: shield
};

export function mobileSettingsIcon(id: string) {
  if (id === 'capability-agents')
    return <img className="mobile-settings-sparkles" alt="" src={sparkles} />;
  if (id === 'general')
    return (
      <span className="mobile-settings-sprite">
        <img src={sprite} alt="" />
      </span>
    );
  return artwork[id] && <img alt="" src={artwork[id]} />;
}

export function useMobileSettingDetails(enabled: boolean) {
  const { user } = useAuth();
  const language = useInterfaceLanguage();
  const native = hostCapability('mobileRuntime');
  const agentDirectory = native && enabled && !user?.unavailableFeatures?.includes('agentCatalog');
  const agents = useOptionalAgentCatalog(undefined, { enabled: agentDirectory, retry: false });
  const defaults = useUserDefaultModel({ enabled });
  const catalog = usePluginCatalog(null, false, enabled);
  const update = useMobileAppUpdate();
  const details: Record<string, ReactNode> = {
    general: interfaceCopy('外观与语言'),
    about: update?.noticeVersion ? (
      <span className="mobile-update-available">
        {interfaceCopy('新版本 {{v0}}', { v0: update.noticeVersion })}
      </span>
    ) : (
      (update?.state?.currentVersion ?? import.meta.env.VITE_APP_VERSION?.trim())
    )
  };
  if (!enabled) return details;
  if (defaults.isSuccess)
    details.models = defaults.data.available
      ? (defaults.data.displayName ?? interfaceCopy('默认模型'))
      : interfaceCopy(defaults.data.defaultModelId === 'auto' ? '未配置' : '默认模型暂不可用');
  if (agentDirectory && agents?.isSuccess && defaults.isSuccess)
    details['capability-agents'] = interfaceCopy('{{count}} 个可用助手', {
      count: defaults.data.available
        ? agents.data.filter((agent) => agent.executionAvailable).length
        : 0
    });
  if (!catalog.isSuccess) return details;
  const { installations, packages } = catalog.data;
  const installed = pluginAuthorizationRows(catalog.data, { native, mobile: true });
  const skills = pluginInventory('skills', packages, installations, language).filter((row) =>
    pluginInstallActive(row.state)
  ).length;
  const connected = pluginInventory('mcp', packages, installations, language).filter(
    (row) => row.state === 'connected' || pluginInstallActive(row.state)
  ).length;
  details['capability-plugins'] = interfaceCopy('{{count}} 个已安装', { count: installed.length });
  if (!native) {
    const active = installations
      .filter((row) => pluginInstallActive(row.installation.observedState))
      .flatMap((row) => pluginMembers(row.revision, 'agents')).length;
    if (active)
      details['capability-agents'] = interfaceCopy('{{count}} 个已启用', { count: active });
  }
  if (skills) details['capability-skills'] = interfaceCopy('{{count}} 个已启用', { count: skills });
  if (connected)
    details['capability-mcp'] = interfaceCopy('{{count}} 个已连接', { count: connected });
  return details;
}

export function MobileSettingsDevice() {
  const { user } = useAuth();
  const shell = useSharedSessionLayout();
  const navigate = useNavigate();
  const { state } = useLocation();
  const from = state?.settingsReturnTo;
  const { pathname = '', search = '' } = parsePath(typeof from === 'string' ? from : '');
  const params = new URLSearchParams(search);
  const selected = params.get(pathname.startsWith('/session/') ? 'device' : 'homeDevice') ?? '';
  const localName = androidPresentation()
    ? interfaceCopy('这台 Android 手机')
    : /iPhone/i.test(globalThis.navigator?.userAgent ?? '')
      ? interfaceCopy('这台 iPhone')
      : user?.deviceName || interfaceCopy('本机');
  return (
    <MobileHomeDevices
      localLabel={localName}
      selected={selected}
      onSelect={(id) => {
        if (shell?.beforeNavigate?.() ?? true)
          navigate({
            pathname: '/',
            search: homeDeviceParams(
              isDesktopHome({ pathname, search }) ? params : '',
              id
            ).toString()
          });
      }}
      renderTrigger={(label) => (
        <span className="mobile-settings-device-row">
          <span className="mobile-settings-device">
            <MobileWordmark />
            <small>
              {label}
              {!selected && '  ·  ' + interfaceCopy('本机空间')}
            </small>
          </span>
          <img src={next} alt="" />
        </span>
      )}
    />
  );
}
