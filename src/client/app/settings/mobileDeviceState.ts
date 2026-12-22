import {
  personalDeviceKinds,
  permissionsForDeviceActions,
  type mobileAccess,
  type MobileDeviceAction
} from '@keeco/contracts/mobile-device';

export const deviceStates = {
  on: '已启用',
  verify: '查看系统状态',
  partial: '部分系统权限未允许',
  limited: '部分允许',
  permission: '需要系统权限',
  off: '未启用',
  unknown: '系统权限待核实',
  unavailable: '当前不可用',
  unsupported: '此设备不支持'
} as const;

export function mobileDeviceState(
  active: boolean,
  offered: MobileDeviceAction[],
  android: boolean,
  access: ReturnType<typeof mobileAccess.parse>['access'] | undefined
): keyof typeof deviceStates {
  // The live tool list also excludes plugins the person switched off.
  if (!active) return 'off';
  if (!offered.length) return 'unavailable';
  // The plugin can be enabled before the person grants access or assigns the role.
  if (offered.some((name) => personalDeviceKinds.some((kind) => name === kind + '.status')))
    return 'verify';
  const needed = permissionsForDeviceActions(offered, android);
  if (!needed.length) return 'on';
  const states = needed.map((key) => access?.find((row) => row.permission === key)?.state);
  if (states.includes(undefined)) return 'unknown';
  if (states.every((state) => state === 'granted')) return 'on';
  if (states.every((state) => state === 'granted' || state === 'limited')) return 'limited';
  if (
    states.some((state) => state === 'granted' || state === 'limited') ||
    offered.some((action) => permissionsForDeviceActions([action], android).length === 0)
  )
    return 'partial';
  return states.every((state) => state === 'unavailable') ? 'unsupported' : 'permission';
}
