import { expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  mobileDeviceActions,
  mobileDevicePersonal,
  type MobileDeviceAction
} from '@keeco/contracts/mobile-device';
import { deviceOwners, devicePaths, systemUI } from '@keeco/plugins/composition/system-ui';
import type { Review } from '@keeco/plugins/libraries/devices/reviews';
import type { DeviceReceipts, ReceiptRenderer } from '@keeco/shared/pluginUI/deviceReceipt';
import { devicePresentations } from '@keeco/shared/pluginUI/devicePresentations';
import { deviceAttachments } from './deviceAttachments';

const manifests = import.meta.glob<string>(
  '../../../../packages/plugins/src/modules/system/{android,ios}/*/keeco.yaml',
  { query: '?raw', import: 'default', eager: true }
);
const settings = import.meta.glob(
  '../../../../packages/plugins/src/modules/system/{android,ios}/*/client/settings.tsx'
);
const calls = import.meta.glob(
  '../../../../packages/plugins/src/modules/system/{android,ios}/*/client/call.tsx'
);
const runtimes = import.meta.glob(
  '../../../../packages/plugins/src/modules/system/{android,ios}/*/client/runtime.tsx'
);
const reviews = import.meta.glob<Partial<Record<MobileDeviceAction, Review>>>(
  '../../../../packages/plugins/src/modules/system/{android,ios}/*/client/review.tsx',
  { import: 'default', eager: true }
);
const receipts = import.meta.glob<DeviceReceipts>(
  '../../../../packages/plugins/src/modules/system/{android,ios}/*/client/receipt.tsx',
  { import: 'default', eager: true }
);

it('loads only the declared settings, reviews and receipt actions from each platform package', () => {
  const review = devicePresentations<Review>(reviews);
  const receipt = devicePresentations<ReceiptRenderer>(receipts);
  const personal = new Set<string>(mobileDevicePersonal);
  const owners = { android: {}, ios: {} } as Record<'android' | 'ios', Record<string, string>>;
  const projected: string[] = [];
  for (const [path, manifest] of Object.entries(manifests)) {
    const entry = parse(manifest);
    const directory = path.slice(0, -'keeco.yaml'.length);
    const platform: 'android' | 'ios' = entry.spec.platforms[0];
    const host: string = entry.metadata.name;
    const packageKey = '@keeco/plugins/' + host;
    expect(devicePaths[packageKey]).toBe(directory.split('/system/')[1]?.slice(0, -1));
    const hasSettings = Object.hasOwn(settings, directory + 'client/settings.tsx');
    const hasCall = Object.hasOwn(calls, directory + 'client/call.tsx');
    const hasRuntime = Object.hasOwn(runtimes, directory + 'client/runtime.tsx');
    if (hasSettings || hasCall || hasRuntime) {
      projected.push(host);
      expect(systemUI[host]).toMatchObject({
        version: entry.metadata.version,
        settings: hasSettings,
        call: hasCall,
        runtime: hasRuntime,
        packageKey,
        path: directory.split('/system/')[1]?.slice(0, -1)
      });
    }
    const cards = reviews[directory + 'client/review.tsx'];
    const history = receipts[directory + 'client/receipt.tsx'];
    for (const action of Object.keys(entry.spec.operations) as MobileDeviceAction[]) {
      expect(owners[platform][action], path + ' ' + action).toBeUndefined();
      owners[platform][action] = packageKey;
      expect(review(action, platform), path + ' ' + action).toBe(cards?.[action]);
      expect(receipt(action, platform), path + ' ' + action).toBe(history?.[action]);
      if (!personal.has(action)) {
        expect.soft(review(action)?.describe, path + ' ' + action).toBeTypeOf('function');
      }
    }
    for (const action of [...Object.keys(cards ?? {}), ...Object.keys(history ?? {})]) {
      expect(Object.hasOwn(entry.spec.operations, action), path + ' ' + action).toBe(true);
    }
  }
  expect(Object.keys({ ...owners.ios, ...owners.android }).sort()).toEqual(
    Object.keys(mobileDeviceActions).sort()
  );
  expect(projected.sort()).toEqual(Object.keys(systemUI).sort());
  expect(owners).toEqual(deviceOwners);
});

it('rejects duplicate action ownership and does not guess the platform for conflicting historical layouts', () => {
  const android = { 'calendar.read': 'android' };
  const lookup = devicePresentations({
    '/system/android/calendar/client/review.tsx': android,
    '/system/ios/calendar/client/review.tsx': { 'calendar.read': 'ios' }
  });
  expect(lookup('calendar.read', 'android')).toBe('android');
  expect(lookup('calendar.read', 'ios')).toBe('ios');
  expect(lookup('calendar.read', 'mobile')).toBeUndefined();
  expect(lookup('calendar.read')).toBeUndefined();
  expect(() =>
    devicePresentations({
      '/system/android/calendar/client/review.tsx': android,
      '/system/android/other/client/review.tsx': android
    })
  ).toThrow('Duplicate device presentation');
  expect(() => devicePresentations({ '/system/android/other/client/review.tsx': android })).toThrow(
    'Unexpected device presentation owner'
  );
});

it('keeps browser paths and clipboard contents for the final phone confirmation', () => {
  const review = devicePresentations<Review>(reviews);
  const browser = review('browser.open')!.describe!;
  const clipboard = review('clipboard.write')!.describe!;
  const dial = review('phone.dial')!.describe!;
  const prompt = browser('device.browser.open', { url: 'https://example.org/private?key=secret' });
  expect(prompt.device?.fields[0]?.value).toBe('https://example.org');
  expect(JSON.stringify(prompt)).not.toMatch(/private|secret/);
  expect(browser('device.browser.open', { url: 'http://example.org' }).unavailable).toBe(true);
  expect(JSON.stringify(clipboard('device.clipboard.write', { text: 'secret' }))).not.toContain(
    'secret'
  );
  expect(clipboard('device.clipboard.write', { text: '' }).unavailable).toBe(true);
  expect(dial('device.phone.dial', { number: '+12025550142' }).device?.fields[0]?.masked).toMatch(
    /^\+•+0142$/
  );
  expect(dial('device.phone.dial', { number: '12;1234' }).unavailable).toBe(true);
});

it.each(['android', 'ios'] as const)(
  'registers only owned %s operations for composer files',
  (platform) => {
    const { sources, batches, inbox, saves, references } = deviceAttachments[platform];
    expect(sources).toMatchObject({
      file: { action: 'file.pick' },
      photos: { action: 'media.pick' },
      photo: { action: 'camera.capture', input: { kind: 'photo' } },
      video: { action: 'camera.capture', input: { kind: 'video' } },
      screen: { action: 'screen.record' },
      audio: { action: 'audio.record' }
    });
    expect(sources.scan?.action).toBe(platform === 'ios' ? 'document.scan' : undefined);
    expect(inbox?.action).toBe('share.receive');
    expect(batches.share?.action).toBe('file.share');
    expect(batches.export?.action).toBe('files.export');
    expect(saves).toEqual({ download: 'file.export', savePhoto: 'photo.save' });
    expect(references.get('folder')?.action).toBe('folder.fetch');
    expect(references.get('photo')?.action).toBe('photo.fetch');
  }
);
