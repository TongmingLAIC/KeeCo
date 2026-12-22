import { expect, it } from 'vitest';
import { serviceAddress, withoutVerificationCode } from '../apps/mobile/host/device-messages.js';
import {
  mobileDeviceExternal,
  mobileDeviceStatus,
  mobilePhotoRecord,
  mobileMmsRecord
} from '../packages/contracts/src/mobile-device.js';

it.each([
  ['验证码 812345', '仅限本人'],
  ['Verification', 'A7d-22P'],
  ['OTP812345', 'Expires soon'],
  ['驗證', '碼 １２３４'],
  ['Your one-time password', '１２-３４-５６'],
  ['認証コード', 'A7d-22P'],
  ['Code', '٢١٣٤'],
  ['验证码', '８１ ２３ ４５']
])('withholds both fields of a verification message (%s)', (subject, body) => {
  const mms = mobileMmsRecord.parse({
    subject,
    body,
    at: '2026-01-01T12:00:00Z',
    ref: 'mms:1',
    number: '10086',
    direction: 'received',
    attachments: 0
  });
  const hidden = withoutVerificationCode(mms);
  expect(hidden).toEqual({ ...mms, subject: '••••', body: '••••', redacted: true });
  expect(withoutVerificationCode(hidden)).toEqual(hidden);
  expect(withoutVerificationCode({ title: subject, text: body })).toEqual({
    title: '••••',
    text: '••••',
    redacted: true
  });
});

it('keeps normal text, hides standalone codes and does not restore an older partial mask', () => {
  const normal = { subject: 'Delivery', body: '明天 1030 到，房间 2046' };
  expect(withoutVerificationCode(normal)).toEqual(normal);
  expect(withoutVerificationCode({ body: '398 492' })).toMatchObject({ body: '••••' });
  expect(withoutVerificationCode({ redacted: true, subject: 'private', body: '••••' })).toEqual({
    redacted: true,
    subject: '••••',
    body: '••••'
  });
});

it('accepts only bounded service number formats without stripping prefixes', () => {
  for (const sender of [
    '10000',
    '10010',
    '10086',
    '12306',
    '95555',
    '10690000',
    '10651234567890123456'
  ])
    expect(serviceAddress(sender), sender).toBe(true);
  for (const sender of [
    null,
    undefined,
    10086,
    '',
    'unknown',
    '+10086',
    '+8610086',
    ' 10086',
    '95555\n',
    '100-86',
    '1069',
    '10670000',
    '106900000000000000000',
    '+12025550100',
    '13800138000'
  ])
    expect(serviceAddress(sender), String(sender)).toBe(false);
});

it('rejects storage, audio route and photo coordinates at the host boundary', () => {
  const status = mobileDeviceStatus.parse({
    model: 'test',
    system: 'test',
    locale: 'en',
    timeZone: 'UTC',
    network: 'none',
    thermal: 'nominal',
    charging: false,
    networkMetered: false,
    lowPowerMode: false
  });
  for (const extra of [
    { storageFreeBytes: 0 },
    { storageTotalBytes: 256 },
    { audioOutput: 'personal' }
  ])
    expect(mobileDeviceStatus.safeParse({ ...status, ...extra }).success).toBe(false);
  const photo = mobilePhotoRecord.parse({
    ref: 'opaque',
    takenAt: '2026-01-01T12:00:00Z',
    width: 10,
    height: 10,
    kind: 'photo',
    favorite: false,
    screenshot: false
  });
  for (const extra of [{ latitude: 0 }, { longitude: 0 }])
    expect(mobilePhotoRecord.safeParse({ ...photo, ...extra }).success).toBe(false);
});

it('treats third-party titles and names as external content even when the account owns the record', () => {
  for (const action of [
    'calendar.read',
    'calendars.read',
    'contacts.read',
    'contact.pick',
    'photos.read',
    'photo.fetch',
    'albums.read',
    'reminders.read',
    'home.read',
    'music.read',
    'folders.read'
  ])
    expect(mobileDeviceExternal).toContain(action);
});
