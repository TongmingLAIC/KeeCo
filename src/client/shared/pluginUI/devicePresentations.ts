import { deviceOwners, devicePaths } from '@keeco/plugins/composition/system-ui';
import type { MobileDeviceAction } from '@keeco/contracts/mobile-device';

type Platform = 'android' | 'ios';

export function deviceOwner(platform: Platform, action: MobileDeviceAction) {
  return deviceOwners[platform][action];
}

// Historical receipts can outlive an installation. Only static presentation code is selected here.
export function devicePresentations<T>(
  modules: Record<string, Partial<Record<MobileDeviceAction, T>>>
) {
  const byPlatform: Record<Platform, Map<string, T>> = { android: new Map(), ios: new Map() };
  for (const [path, entries] of Object.entries(modules)) {
    const [, platform, directory] = path.match(/\/system\/(android|ios)\/([^/]+)\/client\//u) ?? [];
    if (platform !== 'android' && platform !== 'ios')
      throw new Error('Unexpected device presentation path: ' + path);
    const views = byPlatform[platform];
    for (const [action, view] of Object.entries(entries)) {
      if (views.has(action))
        throw new Error('Duplicate device presentation: ' + platform + '/' + action);
      const owner = deviceOwner(platform, action as MobileDeviceAction);
      if (!owner || devicePaths[owner] !== platform + '/' + directory)
        throw new Error('Unexpected device presentation owner: ' + path + ' ' + action);
      views.set(action, view);
    }
  }
  return (action: string, platform?: Platform | 'mobile'): T | undefined => {
    if (platform === 'android' || platform === 'ios') return byPlatform[platform].get(action);
    const android = byPlatform.android.get(action);
    const ios = byPlatform.ios.get(action);
    if (android !== undefined && ios !== undefined && android !== ios) return;
    return android ?? ios;
  };
}
