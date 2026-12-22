import { deviceOwners, devicePaths } from '@keeco/plugins/composition/system-ui';
import type { MobileDeviceAction } from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

export type FailureDetail = { input: Record<string, unknown>; data: unknown };
type Failure = string | ((detail?: FailureDetail) => string);
export type DeviceFailures = {
  messages?: Record<string, string>;
  actions?: Partial<Record<MobileDeviceAction, Record<string, Failure>>>;
  bridge?: Record<string, string>;
  approval?: Record<string, string>;
};

// Error codes can survive a removed installation and some older receipts omit
// the action. A shared code must have one meaning on both platforms.
const messages = new Map<string, string>();
const bridge = new Map<string, string>();
const approval = new Map<string, string>();
const actions = new Map<string, Map<string, Failure>>();
function merge<T>(map: Map<string, T>, entries?: Record<string, T>) {
  for (const [code, message] of Object.entries(entries ?? {})) {
    if (map.has(code) && map.get(code) !== message)
      throw new Error('Conflicting device failure: ' + code);
    map.set(code, message);
  }
}
const plugins = import.meta.glob<DeviceFailures>(
  '../../../../packages/plugins/src/modules/system/{android,ios}/*/client/failures.tsx',
  { eager: true, import: 'default' }
);
for (const [path, plugin] of Object.entries(plugins)) {
  const [, platform, folder] = path.match(/\/system\/(android|ios)\/([^/]+)\/client\//u) ?? [];
  if (platform !== 'android' && platform !== 'ios')
    throw new Error('Invalid device failure path: ' + path);
  merge(messages, plugin.messages);
  merge(bridge, plugin.bridge);
  merge(approval, plugin.approval);
  for (const [action, failures] of Object.entries(plugin.actions ?? {})) {
    const owner = deviceOwners[platform][action];
    if (!owner || devicePaths[owner] !== platform + '/' + folder)
      throw new Error('Invalid device failure owner: ' + path + ' ' + action);
    const entries = actions.get(action) ?? new Map<string, Failure>();
    merge(entries, failures);
    actions.set(action, entries);
  }
}
export function pluginFailure(code: string, action?: string, detail?: FailureDetail) {
  const message = (action ? actions.get(action)?.get(code) : undefined) ?? messages.get(code);
  if (message) return typeof message === 'string' ? interfaceCopy(message) : message(detail);
}

export function deviceFailureFallback(source: 'approval' | 'bridge', code: unknown) {
  return typeof code === 'string'
    ? (source === 'approval' ? approval : bridge).get(code)
    : undefined;
}
