import { expect, it } from 'vitest';
import { mobileDeviceState } from './mobileDeviceState';

it('keeps a plugin installation distinct from the default assistant or a live reminder', () => {
  expect(mobileDeviceState(true, ['assistant.status'], true, [])).toBe('verify');
  expect(mobileDeviceState(true, ['screenTime.status'], false, [])).toBe('verify');
  expect(mobileDeviceState(false, ['assistant.status'], true, [])).toBe('off');
});

it('distinguishes an inactive plugin from a missing operation and an unsupported permission', () => {
  expect(mobileDeviceState(false, [], false, [])).toBe('off');
  expect(mobileDeviceState(true, [], false, [])).toBe('unavailable');
  expect(
    mobileDeviceState(true, ['contacts.read'], false, [
      { permission: 'contacts', state: 'unavailable' }
    ])
  ).toBe('unsupported');
});

it('does not infer broad access from missing or partial permission reports', () => {
  expect(mobileDeviceState(true, ['contacts.read'], false, undefined)).toBe('unknown');
  expect(mobileDeviceState(true, ['contacts.read'], false, [])).toBe('unknown');
  expect(
    mobileDeviceState(true, ['contacts.read'], false, [
      { permission: 'contacts', state: 'limited' }
    ])
  ).toBe('limited');
  expect(
    mobileDeviceState(true, ['contacts.read'], false, [{ permission: 'contacts', state: 'denied' }])
  ).toBe('permission');
  expect(
    mobileDeviceState(true, ['speech.recognize'], false, [
      { permission: 'speech', state: 'granted' },
      { permission: 'microphone', state: 'denied' }
    ])
  ).toBe('partial');
  expect(mobileDeviceState(true, ['speech.recognize'], true, undefined)).toBe('on');
});
