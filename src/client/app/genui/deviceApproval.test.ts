import { expect, it, vi } from 'vitest';
import { permissionsForDeviceActions } from '@keeco/contracts/mobile-device';
import { formatFullDateTime } from '@keeco/shared/format';
import {
  deviceApproval,
  deviceOutcome
} from '../../../../packages/plugins/src/modules/system-shared/client/deviceApproval';
const startAt = '2026-12-16T03:00:00.000Z',
  endAt = '2026-12-16T04:00:00.000Z';
const interval = { startAt, endAt };
const ref = '019a15af-3605-7400-91ec-ffc8191cc668';
it.each([
  ['provider.publish', { attachmentId: ref }],
  ['downloads.save', { attachmentId: ref }],
  ['downloads.open', {}],
  ['downloads.start', { url: 'https://example.org/note.txt', name: '笔记.txt' }],
  ['downloads.list', {}],
  ['downloads.cancel', { ref }],
  ['print.jobs', { ref }],
  ['print.cancel', { ref }],
  ['provider.remove', { ref }],
  ['provider.list', {}],
  ['camera.capture', { kind: 'video' }],
  ['audio.record', { seconds: 60 }],
  ['screen.record', { seconds: 15 }],
  ['speech.speak', { text: '提示', language: 'zh-CN' }],
  ['speech.recognize', {}],
  ['shortcut.run', { name: '记录灵感', text: '标题' }],
  ['focus.read', {}],
  ['notifications.read', {}],
  ['notification.cancel', { ref }],
  ['appAlarms.read', {}],
  ['appAlarm.cancel', { ref }],
  ['note.create', { title: '标题', body: '正文' }],
  ['app.open', { packageName: 'com.example.player' }],
  ['event.update', { ref, ...interval, notes: '' }],
  ['contact.update', { ref, addPhoneNumber: '+16505550000' }],
  ['clock.alarm', { hour: 7, minute: 5, label: '早起' }],
  ['maps.lookup', { query: '博物馆' }],
  ['steps.counter', {}],
  ['health.steps', interval],
  ['health.summary', { ...interval, kind: 'heartRate', includeSources: true }],
  ['usb.read', {}],
  ['mediaSessions.read', {}],
  ['media.control', { command: 'next', packageName: 'com.example.player' }],
  ['shortcut.pin', {}],
  ['widget.pin', {}],
  ['tile.add', {}],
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
it.each(['shortcut.pin', 'tile.add'])(
  'reviews the exact %s destination without adding files or submitting a draft',
  (name) => {
    const tool = 'device.' + name;
    expect(deviceApproval(tool, {})?.device?.fields).toEqual([
      { label: '点击后', value: '打开 KeeCo' }
    ]);
    for (const [destination, label] of [
      ['photo', '拍照'],
      ['photos', '选照片'],
      ['file', '选文件']
    ]) {
      const approval = deviceApproval(tool, { destination })?.device;
      expect(approval?.confirmLabel).toBe('在手机上核对');
      expect(approval?.fields).toEqual([
        { label: '点击后', value: label },
        { label: '附件去向', value: '本机新草稿，不会自动发送' }
      ]);
    }
    for (const input of [
      { destination: 'home' },
      { destination: 'file', path: 'private' },
      { destination: '__proto__' }
    ])
      expect(deviceApproval(tool, input)?.unavailable).toBe(true);
  }
);

it('limits widget review to a fixed request and distinguishes pin handoff from tile confirmation', () => {
  expect(deviceApproval('device.widget.pin', { destination: 'photo' })?.unavailable).toBe(true);
  expect(deviceApproval('device.widget.pin', {})?.device?.hint).toContain('系统桌面确认');
  for (const [name, label] of [
    ['shortcut.pin', '桌面快捷方式'],
    ['widget.pin', '桌面小组件'],
    ['tile.add', '快捷设置磁贴']
  ]) {
    const tool = 'device.' + name;
    expect(deviceOutcome(tool, { status: 'opened' })).toBe('已请求添加' + label);
    expect(deviceOutcome(tool, { status: 'completed' })).toBe(
      (name === 'tile.add' ? '已添加' : '已请求添加') + label
    );
    expect(deviceOutcome(tool, { status: 'cancelled' })).toBe('已取消系统操作');
  }
  for (const name of ['launcher.status', 'systemSearch.status', 'systemSearch.set']) {
    const tool = 'device.' + name;
    expect(
      deviceApproval(tool, name === 'systemSearch.set' ? { enabled: true } : {})?.device
    ).toBeUndefined();
    expect(deviceOutcome(tool, { status: 'completed' })).toBeUndefined();
  }
});

it('requires phone review for the selected health metric, time window and optional source identities', () => {
  const steps = deviceApproval('device.health.steps', interval)?.device;
  expect(steps?.confirmLabel).toBe('在手机上核对');
  expect(steps?.fields).toEqual([
    { label: '指标', value: '步数合计' },
    { label: '开始时间', value: formatFullDateTime(startAt) },
    { label: '结束时间', value: formatFullDateTime(endAt) },
    { label: '数据来源', value: '不包含' }
  ]);
  expect(steps?.hint).toContain('本次任务与获准使用的模型');
  for (const [kind, label] of [
    ['heartRate', '平均心率'],
    ['weight', '最近一次体重'],
    ['sleep', '睡眠时长'],
    ['workout', '运动时长']
  ]) {
    const card = deviceApproval('device.health.summary', {
      ...interval,
      kind,
      includeSources: true
    })?.device;
    expect(card?.confirmLabel).toBe('在手机上核对');
    expect(card?.fields).toContainEqual({ label: '指标', value: label });
    expect(card?.fields).toContainEqual({
      label: '数据来源',
      value: '包含来源名称或应用包名，最多 12 个'
    });
    expect(card?.hint).toContain('汇总和可见来源可能提供给本次任务与获准使用的模型');
  }
  for (const tool of ['device.health.steps', 'device.health.summary']) {
    const input = tool.endsWith('.steps') ? interval : { ...interval, kind: 'sleep' };
    for (const invalid of [
      { endAt: startAt },
      { endAt: '2026-12-23T03:00:00.001Z' },
      { includeSources: false },
      { kind: 'steps' }
    ])
      expect(deviceApproval(tool, { ...input, ...invalid })?.unavailable).toBe(true);
  }
});

it('summarizes health task results without revealing readings, app names or permission guesses', () => {
  const result = (data: unknown, tool = 'device.health.steps') =>
    deviceOutcome(tool, { isError: false, value: { status: 'completed', data } });
  expect(result({ unit: 'steps', value: 0 })).toBe('已读取汇总');
  expect(result({ unit: 'steps' })).toBe('本次没有可见数据，无法判断授权状态');
  const summary = { count: 1, unit: 'bpm', value: 78.5, sources: ['Private tracker'] };
  expect(result(summary, 'device.health.summary')).toBe('已读取汇总和可见来源');
  expect(result({ ...summary, sourcesTruncated: true }, 'device.health.summary')).toBe(
    '已读取汇总，系统未提供完整来源'
  );
  for (const data of [
    { unit: 'steps', sources: ['unexpected'] },
    { unit: 'steps', value: -1 },
    summary
  ])
    expect(result(data)).toBe('无法核实本次查询结果。');
  expect(result({ ...summary, count: 0 }, 'device.health.summary')).toBe('无法核实本次查询结果。');
  expect(deviceOutcome('device.health.steps', { status: 'cancelled' })).toBe('已取消系统操作');
  for (const [code, message] of [
    ['health_unavailable', '无法查询系统健康数据，请检查系统服务及读取权限。'],
    ['health_too_many_records', '健康记录过多，请缩短查询时段。'],
    ['health_timeout', '健康查询超时，请稍后重试。']
  ])
    expect(deviceOutcome('device.health.summary', { status: 'failed', code })).toBe(message);
});

it('asks for microphone access only for the in-app iOS video camera', () => {
  const capture = (input: object, android: boolean) =>
    permissionsForDeviceActions(
      ['camera.capture'],
      android,
      deviceApproval('device.camera.capture', input)?.device?.captureKind
    );
  expect(capture({}, false)).toEqual(['camera']);
  expect(capture({ kind: 'video' }, false)).toEqual(['camera', 'microphone']);
  expect(capture({ kind: 'video' }, true)).toEqual(['camera']);
});

it('distinguishes handing off to a clock from a confirmed app alarm', () => {
  expect(
    deviceApproval('device.clock.alarm', { hour: 7, minute: 5, label: '早起' })?.device?.fields
  ).toContainEqual({ label: '时间', value: '07:05', clock: true });
  expect(deviceOutcome('device.clock.alarm', { status: 'opened' })).toBe(
    '已交给系统时钟，请核对是否保存'
  );
  expect(deviceOutcome('device.appAlarm.create', { status: 'completed', ref })).toBe(
    '已创建 KeeCo 闹钟'
  );
  expect(deviceOutcome('device.media.control', { status: 'opened' })).toBe('已提交播放控制请求');
  expect(
    deviceOutcome('device.provider.publish', { status: 'failed', code: 'provider_session_expired' })
  ).toContain('授权已失效');
});

it('requires phone review of a public download and withholds private URL paths', () => {
  const name = '报告.pdf';
  const tool = 'device.downloads.start';
  const card = deviceApproval(tool, { name, url: 'https://example.org/secret/report.pdf' });
  expect(card?.device?.fields.map(({ value }) => value)).toEqual([
    'https://example.org',
    name,
    '系统下载目录 / KeeCo',
    '128 MiB'
  ]);
  expect(card?.device?.confirmLabel).toBe('在手机上核对');
  expect(card?.device?.hint).toContain('完整链接');
  expect(JSON.stringify(card)).not.toContain('secret');
  for (const url of [
    'http://example.org/x',
    'https://login:secret@example.org/x',
    'https://example.org/x?token=secret',
    'https://127.0.0.1/x'
  ]) {
    const invalid = deviceApproval(tool, { url, name });
    expect(invalid?.unavailable).toBe(true);
    expect(invalid?.device).toBeUndefined();
  }
  expect(deviceOutcome(tool, { status: 'completed', data: { ref, state: 'queued' } })).toBe(
    '已提交下载任务 · 已排队'
  );
});

it.each([
  ['print.jobs', 'print.cancel', '打印任务已取消'],
  ['downloads.list', 'downloads.cancel', '下载任务已取消']
])('distinguishes listing and cancelling a single job in %s', (list, cancel, message) => {
  const all = deviceApproval('device.' + list, {})?.device;
  expect(all?.fields[0]?.value).toBe('最近 50 条');
  expect(all?.hint).toContain('本账户在此设备上');
  const one = deviceApproval('device.' + list, { ref })?.device;
  expect(one?.fields[0]?.value).toBe('指定任务');
  expect(one?.fields.at(-1)?.value).toBe(ref.slice(-12));
  expect(one?.confirmLabel).toBe('允许本次查询');
  const tool = 'device.' + cancel;
  const card = deviceApproval(tool, { ref });
  expect(card?.device?.confirmLabel).toBe('在手机上核对');
  expect(card?.device?.fields.at(-1)?.value).toBe(ref.slice(-12));
  expect(JSON.stringify(card)).not.toContain(ref);
  expect(deviceApproval(tool, {})?.unavailable).toBe(true);
  expect(deviceOutcome(tool, { status: 'cancelled' })).toBe('未提交取消请求');
  expect(
    deviceOutcome(tool, { status: 'completed', data: { ref, state: 'cancel_requested' } }, ref)
  ).toBe('已申请取消，等待确认');
  expect(deviceOutcome(tool, { status: 'completed', data: { ref, state: 'cancelled' } }, ref)).toBe(
    message
  );
  expect(
    deviceOutcome(
      tool,
      { status: 'completed', data: { ref, state: 'cancelled' } },
      '019f0000-0000-7000-8000-000000000003'
    )
  ).toBe('结果待核对');
});

it('shows the requested time range before disclosing a call log', () => {
  expect(deviceApproval('device.calls.read', interval)?.device?.fields.map((x) => x.label)).toEqual(
    ['可见内容', '开始时间', '结束时间']
  );
});

it.each([
  ['event.create', { title: '彩排', ...interval }],
  ['reminder.create', { title: '买牛奶' }],
  [
    'reminder.location',
    { title: '散步', proximity: 'enter', place: '公园', latitude: 31, longitude: 121 }
  ]
] as const)('distinguishes a device picker from approving the default for %s', (action, input) => {
  const tool = 'device.' + action;
  expect(deviceApproval(tool, input)?.device?.confirmLabel).toBe('确认添加');
  expect(deviceApproval(tool, { ...input, chooseOnDevice: true })?.device?.confirmLabel).toBe(
    '在 iPhone 上选择'
  );
  expect(deviceApproval(tool, { ...input, chooseOnDevice: 'true' })?.unavailable).toBe(true);
});

it('keeps Android calendar targets on the phone and names the missing system handler', () => {
  vi.stubGlobal('navigator', { userAgent: 'Android' });
  try {
    const args = { ...interval, title: '例会' };
    const prompt = deviceApproval('device.event.create', { ...args, chooseOnDevice: true })?.device;
    expect(prompt?.confirmLabel).toBe('在手机上选择日历');
    expect(prompt?.hint).toContain('账号');
    expect(deviceApproval('device.event.create', args)?.device?.hint).toContain('多个可写日历');
    expect(
      deviceOutcome('device.event.create', { status: 'failed', code: 'calendar_unavailable' })
    ).toContain('没有可写日历');
    expect(
      deviceOutcome('device.calendar.create', { status: 'failed', code: 'handler_unavailable' })
    ).toContain('日历编辑器');
    expect(
      deviceOutcome('device.sms.compose', { status: 'failed', code: 'handler_unavailable' })
    ).toContain('短信应用');
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([true, false])('shows allDay=%s before a direct calendar write', (allDay) => {
  const { device } = deviceApproval('device.event.create', {
    title: '彩排',
    allDay,
    startAt: '2026-12-16T00:00:00+14:00',
    endAt: '2026-12-17T00:00:00+14:00'
  })!;
  if (allDay)
    expect(device?.fields.slice(1)).toEqual([
      { label: '开始日期', value: '2026-12-16' },
      { label: '结束日期（不含）', value: '2026-12-17' }
    ]);
  expect(device?.fields).toContainEqual({ label: '全天', value: allDay ? '是' : '否' });
});

it.each([
  ['display.brightness', 55, 'settings-write'],
  ['sound.ringer-mode', 'normal', 'do-not-disturb'],
  ['focus.do-not-disturb', true, 'do-not-disturb'],
  ['sound.volume.media', 25, undefined],
  ['network.wifi', true, undefined]
] as const)('uses only the system permission for %s', (key, value, expected) => {
  try {
    vi.stubGlobal('navigator', { userAgent: 'Android' });
    const details = deviceApproval('device.settings.set', { key, value });
    expect(details?.device).toBeTruthy();
    expect(details?.device?.settingsPermission).toBe(expected);
    vi.stubGlobal('navigator', { userAgent: 'iPhone' });
    expect(
      deviceApproval('device.settings.set', { key, value })?.device?.settingsPermission
    ).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});
it('identifies the file before handing it to the system share sheet', () => {
  const file = deviceApproval('device.file.share', {
    attachmentId: '019a15af-3605-7400-91ec-ffc8191cc668'
  });
  expect(file?.device?.fields).toEqual([
    { label: '附件', value: '1 个文件' },
    { label: '分享目标', value: '在系统分享面板中选择' }
  ]);
  expect(file?.reviewIdentifiers).toEqual([{ label: '附件编号末尾', value: 'ffc8191cc668' }]);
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

it('distinguishes aggregate access from permission to read individual media', () => {
  const query = deviceApproval('device.photos.read', {
    kind: 'video',
    countOnly: true,
    ...interval
  });
  expect(query?.action).toBe('统计视频数量');
  expect(query?.device?.fields.map((f) => f.value)).toContain('仅返回数量');
  expect(query?.device?.confirmLabel).toBe('允许统计');
  expect(query?.device?.hint).not.toContain('继续读取');
  expect(
    deviceOutcome('device.photos.read', { status: 'completed', totalCount: 0, records: [] })
  ).toContain('0 项');
  expect(deviceApproval('device.photos.read', { countOnly: true, cursor: '1' })?.unavailable).toBe(
    true
  );
});

it('keeps album names opt-in and describes the aggregate separately from individual photos', () => {
  const summary = deviceApproval('device.photos.read', { countOnly: true, includeAlbums: true });
  expect(summary?.action).toBe('统计照片、视频和相簿');
  expect(summary?.device?.fields).toEqual([
    { label: '范围', value: '已授权的相册内容' },
    { returnedData: true, label: '可见内容', value: '总数、照片数量和视频数量' },
    { label: '相簿信息', value: '名称和项目数量（最多 100 个相簿）' }
  ]);
  expect(summary?.device?.hint).toContain('不会发送照片');
  expect(
    deviceApproval('device.photos.read', { countOnly: true })?.device?.fields.map((f) => f.value)
  ).toEqual(['已授权的相册内容', '仅返回数量']);
  expect(deviceApproval('device.photos.read', { includeAlbums: true })?.unavailable).toBe(true);
  expect(
    deviceApproval('device.photos.read', { countOnly: true, includeAlbums: true, album: 'source' })
      ?.unavailable
  ).toBe(true);
  const file = deviceApproval('device.photo.fetch', { ref: 'asset-secret' });
  expect(file?.device?.confirmLabel).toBe('在手机上预览');
  expect(JSON.stringify(file)).not.toContain('asset-secret');
});

it('distinguishes a weather forecast using location from a request for coordinates', () => {
  const weather = deviceApproval('device.weather.read', { days: 7 })?.device;
  expect(weather?.fields.map((f) => f.value)).toEqual(['手机当前位置', '当地天气及 7 天预报']);
  expect(weather?.confirmLabel).toBe('允许一次');
  expect(deviceApproval('device.location.read', {})?.device?.fields[1]?.value).toContain('经纬度');
});

it('shows only the changed fields before local target review', () => {
  const update = deviceApproval('device.contact.update', {
    ref,
    organization: '',
    addPhoneNumber: '123456'
  });
  expect(update?.device?.fields).toEqual([
    { label: '单位', value: '清空' },
    { label: '新增号码', value: '123456' }
  ]);
  expect(update?.device?.confirmLabel).toBe('在手机上核对');
  expect(deviceApproval('device.event.update', { ref, startAt })?.unavailable).toBe(true);
  expect(deviceApproval('device.event.update', { ref, ...interval })?.device?.fields).toHaveLength(
    2
  );
  expect(deviceApproval('device.contact.update', { ref })?.unavailable).toBe(true);
});

it('explains before handoff that Clock may act right away', () => {
  expect(
    deviceApproval('device.clock.alarm', { hour: 7, minute: 0, label: '早起' })?.device?.hint
  ).toContain('可能直接设置');
  expect(
    deviceApproval('device.timer.start', { seconds: 300, label: '休息' })?.device?.hint
  ).toContain('可能立即开始');
});

it('lists only settings permissions that exist on the current platform', () => {
  const actions = ['settings.read', 'settings.set'] as const;
  expect(permissionsForDeviceActions(actions, false)).toEqual(['focus']);
  expect(permissionsForDeviceActions(actions, true)).toEqual(['settings-write', 'do-not-disturb']);
  expect(permissionsForDeviceActions(['settings.read'], true)).toEqual([]);
  expect(permissionsForDeviceActions(['settings.set'], false)).toEqual([]);
});

it('reviews each export and only confirms a verified full batch', () => {
  const ids = ['019a15af-3605-7400-91ec-ffc8191cc661', '019a15af-3605-7400-91ec-ffc8191cc662'];
  const tool = 'device.files.export';
  const card = deviceApproval(tool, { attachmentId: ids[0], additionalAttachmentIds: [ids[1]] });
  expect(card?.reviewIdentifiers?.map((item) => item.value)).toEqual(
    ids.map((id) => id.slice(-12))
  );
  expect(card?.device?.hint).toContain('不保留文件夹授权');
  expect(deviceApproval(tool, { attachmentId: ids[0] })?.unavailable).toBe(true);
  expect(deviceOutcome(tool, { status: 'completed', data: { exported: 2, total: 2 } })).toBe(
    '已导出 2 个附件'
  );
  for (const data of [
    undefined,
    { total: 2, exported: 1 },
    { total: 2, exported: 2, path: 'secret' }
  ])
    expect(deviceOutcome(tool, { status: 'completed', data })).toContain('无法确认');
  expect(
    deviceOutcome(tool, {
      status: 'failed',
      code: 'file_export_incomplete',
      data: { exported: 1, total: 2 }
    })
  ).toContain('已确认导出 1 个');
  expect(deviceOutcome(tool, { status: 'cancelled' })).toBe('已取消系统操作');
});

it('reviews every attachment in a handoff and never claims it was sent', () => {
  const ids = Array.from({ length: 9 }, (_, n) => '019a15af-3605-7400-91ec-ffc8191cc66' + n);
  const attachmentId = ids[0]!;
  const additionalAttachmentIds = ids.slice(1, 8);
  const card = deviceApproval('device.file.share', { attachmentId, additionalAttachmentIds });
  expect(card?.device?.fields).toContainEqual({ label: '附件', value: '8 个文件' });
  expect(card?.device?.hint).toContain('合计不超过 16 MiB');
  expect(card?.reviewIdentifiers).toEqual(
    ids.slice(0, 8).map((id) => ({ label: '附件编号末尾', value: id.slice(-12) }))
  );
  expect(JSON.stringify(card)).not.toContain('019a15af-3605-7400');
  for (const bad of [[], ids.slice(1), [attachmentId], [ids[1], ids[1]]]) {
    expect(
      deviceApproval('device.file.share', { attachmentId, additionalAttachmentIds: bad })
        ?.unavailable
    ).toBe(true);
  }
  expect(deviceOutcome('device.file.share', { status: 'opened' })).toBe('已打开系统分享面板');
  expect(deviceOutcome('device.file.share', { status: 'cancelled' })).toBe('已取消系统操作');
  expect(
    deviceOutcome('device.file.share', { status: 'failed', code: 'file_unavailable_or_too_large' })
  ).toContain('16 MiB');
  expect(
    deviceOutcome('device.file.share', { status: 'failed', code: 'handler_unavailable' })
  ).toContain('没有应用');
});

it('separates scan and connect and leaves network status free of location prompts', () => {
  expect(permissionsForDeviceActions(['bluetooth.pick'], false)).toEqual(['bluetooth']);
  expect(permissionsForDeviceActions(['bluetooth.pick'], true)).toEqual(['bluetooth-scan']);
  expect(
    permissionsForDeviceActions(['ble.status', 'ble.battery', 'bluetooth.read'], true)
  ).toEqual(['bluetooth']);
  expect(
    permissionsForDeviceActions(['wifi.read', 'wifiNetwork.status', 'wifiNetwork.join'], false)
  ).toEqual([]);
  expect(
    permissionsForDeviceActions(['wifiSetup.status', 'wifiSetup.settings', 'wifiSetup.save'], true)
  ).toEqual([]);
  expect(permissionsForDeviceActions(['wifi.read'], true)).toEqual(['location']);
});

it.each([
  ['Android', 12],
  ['iPhone', 15]
])('shows the actual Bluetooth scan window for %s', (agent, seconds) => {
  const browser = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent);
  try {
    const scan = deviceApproval('device.bluetooth.pick', {})?.device;
    expect(scan?.fields).toContainEqual({
      label: '范围',
      value: '搜索附近的低功耗蓝牙设备 ' + seconds + ' 秒'
    });
  } finally {
    browser.mockRestore();
  }
});
it('distinguishes playback readback from a submitted command in chat', () => {
  const tool = 'device.music.status';
  expect(deviceApproval(tool, {})?.device?.confirmLabel).toBe('允许本次查询');
  expect(deviceApproval(tool, { title: 'track' })?.unavailable).toBe(true);
  expect(permissionsForDeviceActions(['music.status'], false)).toEqual(['music']);
  expect(deviceOutcome(tool, { status: 'completed', data: { state: 'playing' } })).toBe('正在播放');
  expect(
    deviceOutcome(tool, { status: 'completed', data: { state: 'playing', title: 'secret' } })
  ).toBe('无法核实播放状态');
  for (const name of ['device.music.control', 'device.media.control']) {
    const output = (data?: unknown) => deviceOutcome(name, { status: 'completed', data });
    expect(output()).toBe('已提交播放控制请求，未核实结果');
    expect(output({ outcome: 'confirmed', state: 'playing', trackChanged: true })).toBe(
      '已核实曲目发生变化'
    );
    expect(output({ outcome: 'submitted', state: 'paused' })).toBe(
      '已提交播放控制请求，未核实结果'
    );
    expect(output({ outcome: 'confirmed', state: 'paused' })).toBe('已核实暂停播放');
  }
});

it.each([
  ['contact.create', 'write_unverified', '联系人是否已保存'],
  ['contact.update', 'write_unverified', '联系人是否已保存'],
  ['contact.delete', 'write_unverified', '联系人是否已删除'],
  ['event.update', 'write_unverified', '日程是否已修改'],
  ['event.delete', 'write_unverified', '日程是否已删除'],
  ['reminder.create', 'write_unverified', '提醒事项是否已保存'],
  ['reminder.location', 'write_unverified', '提醒事项是否已保存'],
  ['reminder.complete', 'write_unverified', '提醒事项是否已完成'],
  ['notification.schedule', 'write_unverified', '通知是否已安排'],
  ['weather.read', 'weather_unavailable', '现在取不到天气'],
  ['photo.save', 'write_unverified', '图片是否已保存'],
  ['settings.set', 'write_unverified', '核对系统设置'],
  ['home.set', 'write_unverified', '核对设备状态'],
  ['contact.pick', 'handler_unavailable', '号码选择器'],
  ['media.pick', 'handler_unavailable', '照片或视频选择器']
])('identifies what the owner must check after %s', (key, code, message) => {
  expect(deviceOutcome('device.' + key, { status: 'failed', code })).toContain(message);
});

it('shows all attachments and rejects ambiguous mail or PDF batches', () => {
  const attachmentId = '019a15af-3605-7400-91ec-ffc8191cc668';
  const additionalAttachmentIds = ['019a15af-3605-7400-91ec-ffc8191cc669'];
  for (const name of ['mail.compose', 'print.pdf']) {
    const mail = name === 'mail.compose';
    const fields = mail ? { to: 'user@example.org', subject: 'Draft', body: 'Hello' } : {};
    const card = deviceApproval('device.' + name, {
      ...fields,
      attachmentId,
      additionalAttachmentIds
    });
    expect(card?.reviewIdentifiers?.map(({ value }) => value)).toEqual(
      [attachmentId, ...additionalAttachmentIds].map((id) => id.slice(-12))
    );
    expect(card?.device?.fields).toContainEqual({
      label: '附件',
      value: mail ? '2 个文件' : '2 个 PDF 文件'
    });
    expect(
      deviceApproval('device.' + name, { ...fields, additionalAttachmentIds })?.unavailable
    ).toBe(true);
  }
});
it('reports only validated Android handoff evidence', () => {
  for (const action of ['file.share', 'share.text']) {
    const result = { status: 'opened', data: { outcome: 'selected' } };
    expect(deviceOutcome('device.' + action, result)).toBe('已选择分享目标，无法确认送达');
    expect(
      deviceOutcome('device.' + action, { ...result, data: { ...result.data, target: 'private' } })
    ).not.toContain('已选择');
  }
  expect(
    deviceOutcome('device.tile.add', { status: 'completed', data: { outcome: 'exists' } })
  ).toBe('快捷设置中已有此磁贴');
  expect(
    deviceOutcome('device.settings.open', {
      status: 'opened',
      data: { key: 'network.bluetooth', current: true }
    })
  ).toBe('蓝牙已开启');
  expect(
    deviceOutcome('device.settings.set', {
      status: 'completed',
      data: {
        key: 'focus.do-not-disturb',
        previous: true,
        current: true,
        filter: 'priority',
        ownRule: 'inactive'
      }
    })
  ).toBe('KeeCo 规则未生效，系统勿扰模式已开启');
});
