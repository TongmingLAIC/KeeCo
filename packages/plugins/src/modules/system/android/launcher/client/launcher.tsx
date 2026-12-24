import type { MobileDraftDestination } from '@keeco/contracts/mobile-device';

export const launcherLabels = {
  home: '打开 KeeCo',
  photo: '拍照',
  photos: '选照片',
  file: '选文件'
} satisfies Record<MobileDraftDestination | 'home', string>;

export function launcherLabel(key: unknown) {
  return typeof key === 'string' && Object.hasOwn(launcherLabels, key)
    ? launcherLabels[key as keyof typeof launcherLabels]
    : undefined;
}
