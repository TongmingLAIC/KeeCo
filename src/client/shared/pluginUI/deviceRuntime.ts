import type { MobileDeviceAction, MobileDeviceResult } from '@keeco/contracts/mobile-device';

export type HomeSelection = {
  ownerId: string;
  receive: (append: (text?: string) => void) => void;
};

export type DeviceRuntimeProps = {
  ownerId: string;
  packageKey: string;
  lifetime: AbortSignal;
  publish(entry: HomeSelection): () => void;
  bind(
    action: MobileDeviceAction,
    signal: AbortSignal
  ): Promise<((input: Record<string, unknown>) => Promise<MobileDeviceResult>) | undefined>;
};
