import type {
  mobileDeviceValues,
  MobileDeviceTarget,
  MobileDeviceResult,
  PersonalDeviceKind,
  MobileDeviceAction
} from '@keeco/contracts/mobile-device';
export interface DeviceSettingsProps {
  target: MobileDeviceTarget;
  generation: number;
  identity: string;
  actions: MobileDeviceAction[];
  busy: boolean;
  checking: boolean;
  retry(): void;
  invoke(
    action: MobileDeviceAction,
    input: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<MobileDeviceResult>;
}
export type Value<T extends keyof typeof mobileDeviceValues> = ReturnType<
  (typeof mobileDeviceValues)[T]['parse']
>;
export type DeviceControlAction = Extract<MobileDeviceAction, `${PersonalDeviceKind}.${string}`>;
export type Controls = {
  locked: boolean;
  actions: MobileDeviceAction[];
  execute: (action: DeviceControlAction, input?: Record<string, unknown>) => Promise<void>;
  collapse: () => void;
};
