import { expect, it } from 'vitest';
import { deviceApproval } from './deviceApproval';
const startAt = '2026-12-16T03:00:00.000Z',
  endAt = '2026-12-16T04:00:00.000Z';
const interval = { startAt, endAt };
it.each([
  ['location.read', {}],
  ['calendar.create', { ...interval, title: '彩排' }],
  ['reminder.create', { title: '带上演示设备', dueAt: startAt }],
  ['home.set', { ref: 'one', on: true, brightness: 50 }],
  ['steps.read', interval],
  ['music.read', {}],
  ['media.pick', {}],
  ['contact.pick', {}],
  ['bluetooth.read', {}],
  ['usage.read', interval],
  ['calls.read', interval],
  ['sms.compose', { recipients: ['13800000000'], body: '彩排时间调整为下午三点。' }],
  ['systemNotifications.read', {}],
  ['settings.set', { key: 'display.brightness', value: 55 }],
  ['alarm.set', { at: startAt, label: '发布现场彩排' }],
  ['folder.grant', {}],
  ['file.share', { attachmentId: '019a15af-3605-7400-91ec-ffc8191cc668' }],
  ['share.text', { text: '请核对分享内容' }]
] as const)('exposes only validated %s calls to the device review', (operation, input) => {
  const tool = 'device.' + operation;
  expect(deviceApproval(tool, input)?.device?.operation).toBe(operation);
  const malformed = deviceApproval(tool, { ...input, unexpected: true });
  expect(malformed?.unavailable).toBe(true);
  expect(malformed?.device).toBeUndefined();
});
it('shows the requested time range before disclosing a call log', () => {
  expect(deviceApproval('device.calls.read', interval)?.device?.fields.map((x) => x.label)).toEqual(
    ['可见内容', '开始时间', '结束时间']
  );
});

it.each([true, false])('shows allDay=%s before a direct calendar write', (allDay) => {
  const { device } = deviceApproval('device.event.create', { ...interval, title: '彩排', allDay })!;
  expect(device?.fields).toContainEqual({ label: '全天', value: allDay ? '是' : '否' });
});

it.each([
  ['display.brightness', 55, 'settings-write'],
  ['sound.ringer-mode', 'normal', 'do-not-disturb'],
  ['focus.do-not-disturb', true, 'do-not-disturb'],
  ['sound.volume.media', 25, undefined],
  ['network.wifi', true, undefined]
] as const)('uses only the system permission for %s', (key, value, expected) => {
  const details = deviceApproval('device.settings.set', { key, value });
  expect(details?.device).toBeTruthy();
  expect(details?.device?.settingsPermission).toBe(expected);
});
it('identifies the file before handing it to the system share sheet', () => {
  const file = deviceApproval('device.file.share', {
    attachmentId: '019a15af-3605-7400-91ec-ffc8191cc668'
  });
  expect(file?.device?.fields).toContainEqual({ label: '附件编号末尾', value: 'ffc8191cc668' });
});

it('shows the exact music query and file access scope before a device decision', () => {
  const music = deviceApproval('device.music.read', { query: '爵士乐' });
  expect(music?.device?.fields.map((field) => field.value)).toEqual([
    '爵士乐',
    '标题和时长',
    '歌手名称',
    '专辑名称'
  ]);
  expect(
    deviceApproval('device.folder.grant', {})?.device?.fields.map((field) => field.value)
  ).toEqual(['系统文件选择器', '选中的文件夹', '列出文件、取用资料']);
});

it('uses a percentage for brightness and retains timeout units as supplied', () => {
  expect(
    deviceApproval('device.settings.set', {
      key: 'display.brightness',
      value: 75
    })?.device?.fields.at(-1)?.value
  ).toBe('75%');
  expect(
    deviceApproval('device.settings.set', {
      key: 'display.screen-timeout',
      value: 30
    })?.device?.fields.at(-1)?.value
  ).toBe('30');
});
