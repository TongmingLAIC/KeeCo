import {
  mobileDeviceActions,
  mobileDeviceApprovable,
  mobileSettingLabels,
  type MobileDeviceAction
} from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { formatFullDateTime } from '@keeco/shared/format';
import { deviceOperationFailure } from '@keeco/shared/api/mobileDevice';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import type { ApprovalRequest } from '@keeco/shared/pluginUI/permissionControl';

type Detail = Pick<ApprovalRequest, 'action' | 'device' | 'unavailable' | 'reviewIdentifiers'>;
const readHint = () => interfaceCopy('请在手机上确认读取范围。');
const queryReview = (note = '') => ({
  confirmLabel: interfaceCopy('允许本次查询'),
  hint: note + interfaceCopy('仅限本次任务，可在以上范围内继续读取。')
});
const maskNumber = (number: string) => number.replace(/\d(?=(?:\D*\d){4})/g, '•');
const clockShortcut = () => hostCapability('mobileRuntime') && !androidPresentation();

export function deviceApproval(tool: unknown, input: unknown): Detail | undefined {
  const detail = describeDeviceAction(tool, input);
  if (!detail?.device || typeof tool !== 'string') return detail;
  const action = tool.slice('device.'.length);
  if (!Object.hasOwn(mobileDeviceActions, action)) return detail;
  detail.device.operation = action as MobileDeviceAction;
  if (action === 'media.pick') {
    detail.device.fields.push(
      { label: interfaceCopy('选择方式'), value: interfaceCopy('系统照片选择器') },
      { label: interfaceCopy('读取范围'), value: interfaceCopy('仅本次选择的内容') }
    );
  }
  if (action === 'contact.pick') {
    detail.device.fields.unshift({
      label: interfaceCopy('数据来源'),
      value: interfaceCopy('系统通讯录')
    });
  }
  if (action === 'folder.grant') {
    detail.device.fields = [
      { label: interfaceCopy('选择方式'), value: interfaceCopy('系统文件选择器') },
      { label: interfaceCopy('访问范围'), value: interfaceCopy('选中的文件夹') },
      { label: interfaceCopy('可用操作'), value: interfaceCopy('列出文件、取用资料') }
    ];
    detail.device.hint = interfaceCopy(
      '只选择本次任务所需的文件夹。你可以随时撤回授权，每次列出或取用文件都需要在手机上确认。'
    );
  }
  if (action === 'file.share') {
    detail.device.fields.push({
      label: interfaceCopy('分享目标'),
      value: interfaceCopy('在系统分享面板中选择')
    });
  }
  if (action === 'bluetooth.read') {
    detail.device.fields = [
      { label: interfaceCopy('读取范围'), value: interfaceCopy('已配对的设备') },
      { label: interfaceCopy('包含信息'), value: interfaceCopy('设备名称和类型') }
    ];
    detail.device.hint = interfaceCopy('本次读取配对列表，不会连接设备或更改配对关系。');
  }
  if (action === 'steps.read' || action === 'usage.read' || action === 'calls.read') {
    const parsed = mobileDeviceActions[action].safeParse(input);
    if (parsed.success) {
      const { startAt, endAt } = parsed.data;
      if (action === 'usage.read' && startAt && endAt) {
        detail.device.fields.push({
          label: interfaceCopy('统计周期'),
          value: [formatFullDateTime(startAt), formatFullDateTime(endAt)].join(' →\n')
        });
        return detail;
      }
      if (startAt)
        detail.device.fields.push({
          label: interfaceCopy('开始时间'),
          value: formatFullDateTime(startAt)
        });
      if (endAt)
        detail.device.fields.push({
          label: interfaceCopy('结束时间'),
          value: formatFullDateTime(endAt)
        });
    }
  }
  return detail;
}

function describeDeviceAction(tool: unknown, input: unknown): Detail | undefined {
  if (tool === 'device.location.read' || tool === 'device.weather.read') {
    const weather = tool === 'device.weather.read';
    const action = interfaceCopy(weather ? '查看本地天气' : '获取当前位置');
    const result = mobileDeviceActions[weather ? 'weather.read' : 'location.read'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const days = ('days' in result.data && result.data.days) || 3;
    return {
      action,
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy('允许一次'),
        fields: [
          { label: interfaceCopy('定位范围'), value: interfaceCopy('手机当前位置') },
          {
            label: interfaceCopy('可见内容'),
            value: weather
              ? interfaceCopy('当地天气及 {{days}} 天预报', { days })
              : interfaceCopy('经纬度、定位精度、地名和时间')
          },
          ...(!weather
            ? [{ label: interfaceCopy('接收方'), value: interfaceCopy('当前任务') }]
            : [])
        ],
        hint: interfaceCopy(
          weather ? '仅定位一次，用于查询当地天气。' : '仅定位一次，定位精度由手机设置决定。'
        )
      }
    };
  }
  if (tool === 'device.maps.search') {
    const action = interfaceCopy('在地图中搜索地点');
    const result = mobileDeviceActions['maps.search'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy('搜索地点'),
        fields: [
          { label: interfaceCopy('搜索词'), value: result.data.query },
          {
            label: interfaceCopy('可见内容'),
            value: interfaceCopy('最多 5 个地点的名称、地址和经纬度')
          }
        ],
        hint: interfaceCopy('将搜索词交给“地图”查询。KeeCo 不会主动发送你的位置。')
      }
    };
  }
  if (tool === 'device.maps.route' || tool === 'device.maps.open') {
    const opens = tool === 'device.maps.open';
    const action = interfaceCopy(opens ? '在地图中查看路线' : '估算路线与时间');
    const result = mobileDeviceActions[opens ? 'maps.open' : 'maps.route'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy(opens ? '打开地图' : '查询路线'),
        fields: [
          { label: interfaceCopy('起点'), value: interfaceCopy('当前位置') },
          { label: interfaceCopy('目的地纬度'), value: String(result.data.latitude) },
          { label: interfaceCopy('目的地经度'), value: String(result.data.longitude) },
          {
            label: interfaceCopy('出行方式'),
            value: interfaceCopy(result.data.mode === 'drive' ? '驾车' : '步行')
          }
        ],
        hint: interfaceCopy(
          opens
            ? '将目的地和出行方式交给“地图”，由你决定是否开始导航。'
            : '使用当前位置查询路线，仅将预计距离和用时提供给本次任务。'
        )
      }
    };
  }
  if (tool === 'device.readingList.add') {
    const action = interfaceCopy('添加到 Safari 阅读列表');
    const result = mobileDeviceActions['readingList.add'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy('确认添加'),
        fields: [
          ...(result.data.title
            ? [{ label: interfaceCopy('标题'), value: result.data.title }]
            : []),
          { label: interfaceCopy('网址'), value: result.data.url }
        ],
        hint: interfaceCopy('确认后，链接将直接加入 Safari 阅读列表。')
      }
    };
  }
  if (tool === 'device.text.translate') {
    const action = interfaceCopy('翻译文字');
    const result = mobileDeviceActions['text.translate'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'chat',
        confirmLabel: interfaceCopy('开始翻译'),
        fields: [
          { label: interfaceCopy('源语言'), value: result.data.source },
          { label: interfaceCopy('目标语言'), value: result.data.target },
          { label: interfaceCopy('原文'), value: result.data.text }
        ],
        hint: interfaceCopy('使用系统翻译，将译文提供给本次任务。首次使用可能需要下载语言包。')
      }
    };
  }
  if (tool === 'device.document.scan') {
    const action = interfaceCopy('扫描文档');
    const result = mobileDeviceActions['document.scan'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const pdf = result.data.format === 'pdf';
    return {
      action,
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy('打开扫描仪'),
        fields: [
          {
            label: interfaceCopy('输出格式'),
            value: interfaceCopy(pdf ? 'PDF 附件' : '识别出的文字')
          }
        ],
        hint: interfaceCopy(
          pdf
            ? '用相机扫描后，将你确认的页面作为 PDF 附件提供给本次任务。'
            : '用相机扫描并在本机识别文字，最多将 16,000 个字符提供给本次任务。'
        )
      }
    };
  }
  if (tool === 'device.bluetooth.pick') {
    const action = interfaceCopy('选择附近的蓝牙设备');
    if (!mobileDeviceActions['bluetooth.pick'].safeParse(input).success)
      return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy('开始搜索'),
        fields: [
          { label: interfaceCopy('范围'), value: interfaceCopy('搜索附近的低功耗蓝牙设备 15 秒') },
          { label: interfaceCopy('可见内容'), value: interfaceCopy('所选设备的名称和信号强度') }
        ],
        hint: interfaceCopy('只将你点选的设备信息提供给本次任务，不会连接或配对。')
      }
    };
  }
  if (tool === 'device.reminder.location') {
    const action = interfaceCopy('新建地点提醒');
    const result = mobileDeviceActions['reminder.location'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'calendar',
        confirmLabel: interfaceCopy('确认添加'),
        message: result.data.title,
        fields: [
          {
            label: interfaceCopy('触发条件'),
            value: interfaceCopy(result.data.proximity === 'enter' ? '到达时' : '离开时')
          },
          { label: interfaceCopy('地点'), value: result.data.place },
          { label: interfaceCopy('纬度'), value: String(result.data.latitude) },
          { label: interfaceCopy('经度'), value: String(result.data.longitude) }
        ],
        hint: interfaceCopy('保存到系统默认提醒列表。触发地点提醒需要开启定位服务。')
      }
    };
  }
  if (tool === 'device.music.control') {
    const action = interfaceCopy('控制系统音乐播放');
    const result = mobileDeviceActions['music.control'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const { command, ref } = result.data;
    const operation = {
      play: ref ? '替换播放队列并播放' : '继续播放',
      pause: '暂停播放',
      next: '下一首',
      previous: '上一首',
      queue: '加入播放队列末尾'
    }[command];
    return {
      action,
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy('在手机上核对'),
        fields: [{ label: interfaceCopy('操作'), value: interfaceCopy(operation) }],
        hint: interfaceCopy('请在手机上核对曲目，确认后控制“音乐”的播放。')
      }
    };
  }
  if (tool === 'device.mail.compose') {
    const action = interfaceCopy('起草邮件');
    const result = mobileDeviceActions['mail.compose'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const { to, subject, body, attachmentId } = result.data;
    return {
      action,
      device: {
        icon: 'chat',
        confirmLabel: interfaceCopy('打开邮件编辑器'),
        fields: [
          { label: interfaceCopy('收件人'), value: to },
          { label: interfaceCopy('主题'), value: subject || interfaceCopy('无主题') },
          ...(attachmentId
            ? [{ label: interfaceCopy('附件'), value: interfaceCopy('1 个文件') }]
            : []),
          { label: interfaceCopy('正文'), value: body || interfaceCopy('无正文') }
        ],
        hint: interfaceCopy('草稿将在邮件中打开，需手动发送。')
      }
    };
  }
  if (typeof tool === 'string' && Object.hasOwn(attachments, tool)) {
    const [name, title, content, confirm, hint] = attachments[tool as keyof typeof attachments];
    const action = interfaceCopy(title);
    const result = mobileDeviceActions[name].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    return {
      action,
      ...(name === 'file.share'
        ? {
            reviewIdentifiers: [
              { label: interfaceCopy('附件编号末尾'), value: result.data.attachmentId.slice(-12) }
            ]
          }
        : {}),
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy(confirm),
        fields: [{ label: interfaceCopy('附件'), value: interfaceCopy(content) }],
        hint: interfaceCopy(hint)
      }
    };
  }
  if (tool === 'device.health.summary') {
    const action = interfaceCopy('查询健康数据摘要');
    const result = mobileDeviceActions['health.summary'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const { kind, startAt, endAt } = result.data;
    const metric = {
      heartRate: '平均心率',
      sleep: '睡眠时长',
      weight: '最近一次体重',
      workout: '运动时长'
    }[kind];
    return {
      action,
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy('在手机上核对'),
        fields: [
          { label: interfaceCopy('指标'), value: interfaceCopy(metric) },
          { label: interfaceCopy('开始时间'), value: formatFullDateTime(startAt) },
          { label: interfaceCopy('结束时间'), value: formatFullDateTime(endAt) }
        ],
        hint: interfaceCopy('请在手机上确认读取范围。本次任务只会收到记录数和汇总结果。')
      }
    };
  }
  if (tool === 'device.nfc.read') {
    const action = interfaceCopy('读取 NFC 标签');
    if (!mobileDeviceActions['nfc.read'].safeParse(input).success)
      return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy('在手机上核对'),
        fields: [
          { label: interfaceCopy('可见内容'), value: interfaceCopy('一枚标签中的第一条文本或网址') }
        ],
        hint: interfaceCopy('请在手机上确认后靠近标签。不会打开网址或写入标签。')
      }
    };
  }
  if (tool === 'device.share.text') {
    const action = interfaceCopy('分享文本');
    const result = mobileDeviceActions['share.text'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'chat',
        confirmLabel: interfaceCopy('打开分享面板'),
        message: result.data.text,
        fields: [
          { label: interfaceCopy('目标应用'), value: interfaceCopy('由你在系统分享面板中选择') }
        ],
        hint: interfaceCopy('如需保存，请在所选应用中确认。KeeCo 无法核实保存结果。')
      }
    };
  }
  if (tool === 'device.media.pick' || tool === 'device.file.pick') {
    const media = tool === 'device.media.pick';
    const action = interfaceCopy(media ? '选择照片或视频' : '选择文件');
    if (!mobileDeviceActions[media ? 'media.pick' : 'file.pick'].safeParse(input).success)
      return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy('打开选择器'),
        fields: [
          {
            label: interfaceCopy('可见内容'),
            value: interfaceCopy(media ? '你选择的一张照片或一段视频' : '你选择的一个文件')
          }
        ],
        hint: interfaceCopy('请在系统选择器中选取一项。所选内容会作为附件提供给本次任务。')
      }
    };
  }
  if (tool === 'device.sms.compose') {
    const action = interfaceCopy('打开系统短信');
    const result = mobileDeviceActions['sms.compose'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'chat',
        confirmLabel: action,
        message: result.data.body,
        fields: result.data.recipients.map((number) => ({
          label: interfaceCopy('收件人'),
          value: number,
          masked: maskNumber(number)
        })),
        hint: interfaceCopy('短信需手动发送。')
      }
    };
  }
  if (tool === 'device.contact.pick') {
    const action = interfaceCopy('选择联系人');
    if (!mobileDeviceActions['contact.pick'].safeParse(input).success)
      return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'profile',
        confirmLabel: action,
        fields: [
          { label: interfaceCopy('操作'), value: interfaceCopy('选择一个电话号码') },
          { label: interfaceCopy('可见内容'), value: interfaceCopy('所选姓名与号码') }
        ],
        hint: interfaceCopy('只会将你选中的姓名与号码提供给当前任务。')
      }
    };
  }
  if (tool === 'device.contacts.read') {
    const action = interfaceCopy('查看通讯录');
    const result = mobileDeviceActions['contacts.read'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const { name, phoneNumber } = result.data;
    return {
      action,
      device: {
        icon: 'profile',
        fields: [
          { label: interfaceCopy('范围'), value: interfaceCopy('仅限你允许访问的联系人') },
          ...(name ? [{ label: interfaceCopy('筛选姓名'), value: name }] : []),
          ...(phoneNumber
            ? [
                {
                  label: interfaceCopy('筛选号码'),
                  value: phoneNumber,
                  masked: maskNumber(phoneNumber)
                }
              ]
            : []),
          { label: interfaceCopy('可见内容'), value: interfaceCopy('姓名、单位、电话和邮箱') }
        ],
        ...queryReview()
      }
    };
  }
  if (tool === 'device.alarm.set') {
    const shortcut = clockShortcut();
    const action = interfaceCopy('设闹钟');
    const result = mobileDeviceActions['alarm.set'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const at = new Date(result.data.at);
    return {
      action,
      device: {
        icon: 'mobile',
        clock: {
          time: new Intl.DateTimeFormat(interfaceLocale(), {
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
            ...(at.getSeconds() ? { second: '2-digit' } : {})
          }).format(at),
          caption: [
            new Intl.DateTimeFormat(interfaceLocale(), {
              year: 'numeric',
              month: 'short',
              day: 'numeric',
              weekday: 'short'
            }).format(at),
            Intl.DateTimeFormat().resolvedOptions().timeZone
          ].join(' · '),
          handoff: shortcut
        },
        confirmLabel: interfaceCopy(shortcut ? '打开快捷指令' : '确认设置'),
        message: result.data.label,
        fields: [
          {
            clock: true,
            label: interfaceCopy('本地时间'),
            value: formatFullDateTime(result.data.at)
          },
          {
            clock: true,
            label: interfaceCopy('时区'),
            value: Intl.DateTimeFormat().resolvedOptions().timeZone
          },
          ...(shortcut
            ? [{ label: interfaceCopy('快捷指令'), value: 'KeeCo 时钟闹钟' }]
            : [{ label: interfaceCopy('重复'), value: interfaceCopy('仅一次') }])
        ],
        hint: interfaceCopy(
          shortcut
            ? '需先配置同名快捷指令。打开后会传入时间和标签，请在“时钟”中核对闹钟。'
            : '闹钟由 KeeCo 设置和管理。'
        )
      }
    };
  }
  if (tool === 'device.alarm.cancel') {
    const action = interfaceCopy('取消闹钟或倒计时');
    const result = mobileDeviceActions['alarm.cancel'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy('在手机上核对'),
        fields: [{ label: interfaceCopy('对象'), value: interfaceCopy('一个闹钟或倒计时') }],
        hint: interfaceCopy('请在手机上核对时间和标签，再确认取消。')
      }
    };
  }
  if (typeof tool === 'string' && Object.hasOwn(timed, tool)) {
    const [name, title, icon] = timed[tool as keyof typeof timed];
    const action = interfaceCopy(title);
    const result = mobileDeviceActions[name].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const time = 'at' in result.data ? result.data.at : result.data.dueAt;
    const notes = 'at' in result.data ? result.data.body : result.data.notes;
    return {
      action,
      device: {
        icon,
        confirmLabel: interfaceCopy('确认添加'),
        message: result.data.title,
        fields: [
          ...(time && name === 'reminder.create'
            ? [
                { label: interfaceCopy('日期'), value: formatFullDateTime(time).slice(0, 10) },
                { label: interfaceCopy('提醒时间'), value: formatFullDateTime(time).slice(11) }
              ]
            : time
              ? [{ label: interfaceCopy('时间'), value: formatFullDateTime(time) }]
              : []),
          ...(notes ? [{ label: interfaceCopy('备注'), value: notes }] : [])
        ],
        hint: direct(true)
      }
    };
  }
  if (tool === 'device.event.create') {
    const action = interfaceCopy('新建日程');
    const result = mobileDeviceActions['event.create'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const event = result.data;
    return {
      action,
      device: {
        icon: 'calendar',
        confirmLabel: interfaceCopy('确认添加'),
        message: event.title,
        fields: [
          { label: interfaceCopy('全天'), value: interfaceCopy(event.allDay ? '是' : '否') },
          { label: interfaceCopy('开始时间'), value: formatFullDateTime(event.startAt) },
          { label: interfaceCopy('结束时间'), value: formatFullDateTime(event.endAt) },
          ...(event.location ? [{ label: interfaceCopy('地点'), value: event.location }] : []),
          ...(event.notes ? [{ label: interfaceCopy('备注'), value: event.notes }] : [])
        ],
        hint: direct(true)
      }
    };
  }
  if (tool === 'device.contact.create') {
    const action = interfaceCopy('新建联系人');
    const result = mobileDeviceActions['contact.create'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const contact = result.data;
    return {
      action,
      device: {
        icon: 'profile',
        message: contact.name,
        fields: [
          ...(contact.organization
            ? [{ label: interfaceCopy('单位'), value: contact.organization }]
            : []),
          ...(contact.phoneNumbers ?? []).map((value) => ({
            label: interfaceCopy('电话'),
            value
          })),
          ...(contact.emailAddresses ?? []).map((value) => ({
            label: interfaceCopy('邮箱'),
            value
          }))
        ],
        hint: direct()
      }
    };
  }
  if (tool === 'device.timer.start') {
    const shortcut = clockShortcut();
    const action = interfaceCopy('开始计时');
    const result = mobileDeviceActions['timer.start'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const { seconds, label } = result.data;
    return {
      action,
      device: {
        icon: 'mobile',
        clock: {
          time: [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
            .map((value) => String(value).padStart(2, '0'))
            .join(':'),
          caption: interfaceCopy('计时器'),
          handoff: shortcut
        },
        confirmLabel: interfaceCopy(shortcut ? '打开快捷指令' : '打开系统时钟'),
        message: label,
        fields: [
          {
            clock: true,
            label: interfaceCopy('时长'),
            value: [
              [Math.floor(seconds / 3600), '小时'],
              [Math.floor((seconds % 3600) / 60), '分钟'],
              [seconds % 60, '秒']
            ]
              .filter(([value]) => value)
              .map(([value, unit]) => `${value} ${interfaceCopy(String(unit))}`)
              .join(' ')
          },
          ...(shortcut ? [{ label: interfaceCopy('快捷指令'), value: 'KeeCo 时钟计时器' }] : [])
        ],
        hint: interfaceCopy(
          shortcut
            ? '需先配置同名快捷指令。打开后会传入时长和标签，请在“时钟”中核对计时器。'
            : '时长和标签将交给系统时钟，请在时钟中确认。'
        )
      }
    };
  }
  if (tool === 'device.home.set') {
    const action = interfaceCopy('操作家庭设备');
    const result = mobileDeviceActions['home.set'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const { on, brightness } = result.data;
    return {
      action,
      device: {
        icon: 'mobile',
        fields: [
          { label: interfaceCopy('对象'), value: interfaceCopy('你在手机上确认的那一个设备') },
          ...(on === undefined
            ? []
            : [{ label: interfaceCopy('开关'), value: interfaceCopy(on ? '开' : '关') }]),
          ...(brightness === undefined
            ? []
            : [{ label: interfaceCopy('亮度'), value: `${brightness}%` }])
        ],
        hint: interfaceCopy('允许后，手机上会显示具体是哪一项，由你确认。')
      }
    };
  }
  if (typeof tool === 'string' && Object.hasOwn(chosen, tool)) {
    const [name, title, icon, subject] = chosen[tool as keyof typeof chosen];
    const action = interfaceCopy(title);
    if (!mobileDeviceActions[name].safeParse(input).success) return { action, unavailable: true };
    return {
      action,
      device: {
        icon,
        fields: [{ label: interfaceCopy('对象'), value: interfaceCopy(subject) }],
        hint: interfaceCopy('允许后，手机上会显示具体是哪一项，由你确认。')
      }
    };
  }
  if (tool === 'device.settings.set' || tool === 'device.settings.open') {
    const set = tool === 'device.settings.set';
    const action = interfaceCopy(set ? '修改系统设置' : '打开系统设置页');
    const result = mobileDeviceActions[set ? 'settings.set' : 'settings.open'].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const value = 'value' in result.data ? result.data.value : undefined;
    // Android separates display writes and notification policy access. Stream volume needs neither.
    const key = result.data.key;
    const settingsPermission =
      key === 'display.brightness' || key === 'display.screen-timeout'
        ? ('settings-write' as const)
        : key === 'sound.ringer-mode' || key === 'focus.do-not-disturb'
          ? ('do-not-disturb' as const)
          : undefined;
    return {
      action,
      device: {
        icon: 'mobile' as const,
        ...(set && settingsPermission ? { settingsPermission } : {}),
        fields: [
          {
            label: interfaceCopy('设置项'),
            value: interfaceCopy(mobileSettingLabels[result.data.key])
          },
          ...(value === undefined
            ? []
            : [
                {
                  label: interfaceCopy('目标值'),
                  value:
                    typeof value === 'number'
                      ? key === 'display.brightness'
                        ? `${value}%`
                        : String(value)
                      : interfaceCopy(settingValues[String(value)]!)
                }
              ])
        ],
        hint: set ? direct() : interfaceCopy('允许后会打开系统页面，由你自己操作。')
      }
    };
  }
  if (tool === 'device.folder.revoke') {
    const action = interfaceCopy('撤回文件夹授权');
    if (!mobileDeviceActions['folder.revoke'].safeParse(input).success)
      return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy('确认撤回'),
        fields: [{ label: interfaceCopy('对象'), value: interfaceCopy('一个已授权的文件夹') }],
        hint: interfaceCopy('确认后，KeeCo 将失去对该文件夹的访问权限，文件不会被删除。')
      }
    };
  }
  if (typeof tool === 'string' && Object.hasOwn(plain, tool)) {
    const [name, title, icon, visible] = plain[tool as keyof typeof plain];
    const action = interfaceCopy(title);
    const result = mobileDeviceActions[name].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const fields = [];
    if (name === 'reminders.read') {
      const done = 'completed' in result.data && result.data.completed;
      fields.push({
        label: interfaceCopy('范围'),
        value: interfaceCopy(done ? '仅已完成' : '仅未完成')
      });
    }
    if (name === 'music.read') {
      return {
        action,
        device: {
          icon,
          fields: [
            'query' in result.data && result.data.query
              ? { label: interfaceCopy('搜索词'), value: result.data.query }
              : { label: interfaceCopy('范围'), value: interfaceCopy('获准访问的音乐库') },
            { label: interfaceCopy('曲目'), value: interfaceCopy('标题和时长') },
            { label: interfaceCopy('艺人'), value: interfaceCopy('歌手名称') },
            { label: interfaceCopy('专辑'), value: interfaceCopy('专辑名称') }
          ],
          ...queryReview(interfaceCopy('还会读取播放次数和最近播放时间，音频文件仍保留在设备上。'))
        }
      };
    }
    if ('path' in result.data && result.data.path) {
      fields.push({ label: interfaceCopy('相对路径'), value: result.data.path });
    }
    fields.push({ label: interfaceCopy('可见内容'), value: interfaceCopy(visible) });
    return {
      action,
      device: {
        icon,
        fields,
        ...((mobileDeviceApprovable as readonly string[]).includes(name)
          ? queryReview()
          : {
              hint: (unprompted as readonly string[]).includes(name)
                ? interfaceCopy('这项操作不需要系统权限。')
                : name === 'folder.list'
                  ? interfaceCopy('请在手机上核对文件夹。本次任务可按需继续读取该目录的内容列表。')
                  : name === 'folder.fetch'
                    ? interfaceCopy(
                        '请在手机上核对文件夹和文件名。确认后，文件会作为附件提供给本次任务。'
                      )
                    : readHint()
            })
      }
    };
  }
  if (tool === 'device.photo.fetch') {
    const action = interfaceCopy('添加照片或视频');
    if (!mobileDeviceActions['photo.fetch'].safeParse(input).success)
      return { action, unavailable: true };
    return {
      action,
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy('在手机上预览'),
        fields: [
          { label: interfaceCopy('附件'), value: interfaceCopy('1 张照片或 1 段视频') },
          { label: interfaceCopy('添加到'), value: interfaceCopy('当前会话') }
        ],
        hint: interfaceCopy('在手机上预览并确认后，才会发送附件。')
      }
    };
  }
  if (tool === 'device.photos.read') {
    const result = mobileDeviceActions['photos.read'].safeParse(input);
    if (!result.success) return { action: interfaceCopy('查看相册信息'), unavailable: true };
    const { startAt, endAt, kind, album, countOnly, includeAlbums } = result.data;
    const media = kind ?? 'all';
    const titles = includeAlbums
      ? { photo: '统计照片和相簿', video: '统计视频和相簿', all: '统计照片、视频和相簿' }
      : countOnly
        ? { photo: '统计照片数量', video: '统计视频数量', all: '统计照片和视频数量' }
        : { photo: '查看照片信息', video: '查看视频信息', all: '查看照片和视频信息' };
    return {
      action: interfaceCopy(titles[media]),
      device: {
        icon: 'mobile',
        fields: [
          {
            label: interfaceCopy('范围'),
            value: interfaceCopy(album ? '指定相簿' : '已授权的相册内容')
          },
          ...(startAt
            ? [{ label: interfaceCopy('开始时间'), value: formatFullDateTime(startAt) }]
            : []),
          ...(endAt
            ? [{ label: interfaceCopy('结束时间'), value: formatFullDateTime(endAt) }]
            : []),
          {
            label: interfaceCopy('可见内容'),
            value: interfaceCopy(
              countOnly
                ? includeAlbums && media === 'all'
                  ? '总数、照片数量和视频数量'
                  : '仅返回数量'
                : '总数、拍摄时间、位置坐标、尺寸、时长、收藏和截屏标记'
            )
          },
          ...(includeAlbums
            ? [
                {
                  label: interfaceCopy('相簿信息'),
                  value: interfaceCopy('名称和项目数量（最多 100 个相簿）')
                }
              ]
            : [])
        ],
        ...(countOnly
          ? {
              confirmLabel: interfaceCopy(album ? '在手机上核对' : '允许统计'),
              hint: interfaceCopy('不会发送照片、视频或单项信息。')
            }
          : album
            ? {
                confirmLabel: interfaceCopy('在手机上核对'),
                hint: interfaceCopy('在手机上核对相簿后，可在本次任务中继续读取。')
              }
            : queryReview(interfaceCopy('获取照片或视频需另行确认。')))
      }
    };
  }
  if (
    tool === 'device.calendar.create' ||
    tool === 'device.calendar.list' ||
    tool === 'device.calendar.read'
  ) {
    const create = tool === 'device.calendar.create';
    const action = interfaceCopy(create ? '打开系统日历' : '查看日程');
    const creation = create ? mobileDeviceActions['calendar.create'].safeParse(input) : undefined;
    const result =
      creation ??
      mobileDeviceActions[
        tool === 'device.calendar.read' ? 'calendar.read' : 'calendar.list'
      ].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const event = result.data;
    const fields = [
      { label: interfaceCopy('开始时间'), value: formatFullDateTime(event.startAt) },
      { label: interfaceCopy('结束时间'), value: formatFullDateTime(event.endAt) }
    ];
    if (creation?.success) {
      const event = creation.data;
      fields.unshift({ label: interfaceCopy('日程'), value: event.title });
      if (event.location) fields.push({ label: interfaceCopy('地点'), value: event.location });
      if (event.notes) fields.push({ label: interfaceCopy('备注'), value: event.notes });
    } else {
      fields.push(
        { label: interfaceCopy('范围'), value: interfaceCopy('仅限你允许的日历') },
        {
          label: interfaceCopy('可见内容'),
          value: interfaceCopy(
            tool === 'device.calendar.read'
              ? '所属日历、标题、起止时间、全天标记、地点和备注'
              : '标题、起止时间、全天标记和地点'
          )
        }
      );
    }
    return {
      action,
      device: {
        icon: 'calendar',
        fields,
        ...(tool === 'device.calendar.read'
          ? queryReview()
          : create
            ? {
                confirmLabel: action,
                hint: interfaceCopy('请在系统日历中核对并保存。')
              }
            : { hint: readHint() })
      }
    };
  }
}

/** The card shows the whole effect, so the person's approval is the confirmation. */
const direct = (timed = false) =>
  interfaceCopy(
    timed ? '按手机本地时间直接保存，无需再次确认。' : '直接保存到手机，无需再次确认。'
  );
const unprompted = ['status.read', 'settings.read', 'access.read', 'folders.read', 'signals.read'];
const attachments = {
  'device.print.pdf': [
    'print.pdf',
    '打印 PDF',
    '1 个 PDF 文件',
    '打开打印面板',
    '请预览文件并在系统打印面板中选择打印机和份数。'
  ],
  'device.wallet.add': [
    'wallet.add',
    '添加到钱包',
    '1 张票证',
    '在钱包中核对',
    '请在系统界面中核对票证，再决定是否添加到钱包。'
  ],
  'device.file.export': [
    'file.export',
    '导出文件',
    '1 个文件',
    '选择保存位置',
    '请在系统文件选择器中核对文件名，选择保存位置后再保存。'
  ],
  'device.file.share': [
    'file.share',
    '转发文件',
    '1 个文件',
    '打开分享面板',
    '请在系统分享面板中核对文件，再选择分享对象。'
  ],
  'device.photo.save': [
    'photo.save',
    '保存到相册',
    '1 张图片',
    '在手机上核对',
    '请在手机上确认是否将这张图片保存到相册。'
  ]
} as const;
// The card cannot show what a ref names; the device shows it before anything changes.
const chosen = {
  'device.event.delete': ['event.delete', '删除日程', 'calendar', '你在手机上确认的那一条日程'],
  'device.contact.delete': [
    'contact.delete',
    '删除联系人',
    'profile',
    '你在手机上确认的那一位联系人'
  ],
  'device.reminder.complete': [
    'reminder.complete',
    '完成提醒事项',
    'calendar',
    '你在手机上确认的那一条提醒事项'
  ],
  'device.folder.grant': [
    'folder.grant',
    '选择可访问的文件夹',
    'mobile',
    '你在系统界面里选的文件夹'
  ]
} as const;
const timed = {
  'device.reminder.create': ['reminder.create', '新建提醒事项', 'calendar'],
  'device.notification.schedule': ['notification.schedule', '定时发系统通知', 'mobile']
} as const;
const settingValues: Record<string, string> = {
  true: '开',
  false: '关',
  normal: '响铃',
  vibrate: '振动',
  silent: '静音'
};
const plain = {
  'device.settings.read': [
    'settings.read',
    '读取系统设置',
    'mobile',
    '亮度、音量、勿扰和网络开关等设置的当前值'
  ],
  'device.status.read': [
    'status.read',
    '读取手机状态',
    'mobile',
    '电量、网络、存储空间、时区和系统版本'
  ],
  'device.access.read': ['access.read', '查看系统授权状态', 'mobile', '各项系统授权是否已经允许'],
  'device.calendars.read': ['calendars.read', '读取日历列表', 'calendar', '各个日历的名称和账户'],
  'device.albums.read': ['albums.read', '查看相簿', 'mobile', '相簿名称、照片和视频数量'],
  'device.usage.read': ['usage.read', '读取应用使用情况', 'mobile', '各应用在前台的时长'],
  'device.bluetooth.read': [
    'bluetooth.read',
    '读取已配对的蓝牙设备',
    'mobile',
    '已配对设备的名称和类型'
  ],
  'device.steps.read': ['steps.read', '读取步数', 'mobile', '步数、步行距离和爬楼层数'],
  'device.music.read': [
    'music.read',
    '读取音乐库',
    'mobile',
    '歌曲名称、歌手、专辑、时长、播放次数和最近播放时间'
  ],
  'device.folders.read': ['folders.read', '读取已授权的文件夹', 'mobile', '已授权文件夹的名称'],
  'device.folder.list': ['folder.list', '列出文件夹内容', 'mobile', '文件的名称、大小和修改时间'],
  'device.folder.fetch': [
    'folder.fetch',
    '取用文件夹里的文件',
    'mobile',
    '你在手机上确认的那个文件'
  ],
  'device.mms.read': ['mms.read', '读取彩信', 'chat', '彩信的号码、主题和文字，验证码除外'],
  'device.reminders.read': [
    'reminders.read',
    '读取提醒事项',
    'calendar',
    '提醒事项的列表、标题、备注、到期时间和完成状态'
  ],
  'device.alarms.read': [
    'alarms.read',
    '读取已设的闹钟',
    'mobile',
    '仅限 KeeCo 设置的闹钟和倒计时的状态及时间'
  ],
  'device.sms.read': ['sms.read', '读取短信', 'chat', '短信的号码、时间和正文，验证码除外'],
  'device.calls.read': ['calls.read', '读取通话记录', 'mobile', '通话的号码、姓名、时间和时长'],
  'device.systemNotifications.read': [
    'systemNotifications.read',
    '读取系统通知',
    'mobile',
    '你选中的应用在通知栏里现有的通知，验证码除外'
  ],
  'device.signals.read': [
    'signals.read',
    '读取新到的短信、来电和通知',
    'chat',
    '你订阅的短信、未接来电和通知里新到的内容，验证码除外'
  ],
  'device.wifi.read': ['wifi.read', '读取 Wi-Fi 名称', 'mobile', '现在连着的 Wi-Fi 的名称'],
  'device.home.read': [
    'home.read',
    '读取家庭设备',
    'mobile',
    '家庭名称、房间、设备名称、类型、在线状态、开关和亮度'
  ]
} as const;
const completed: Record<string, string> = {
  'device.maps.search': '地点搜索已完成',
  'device.maps.route': '已获取预计距离和用时',
  'device.readingList.add': '已添加到 Safari 阅读列表',
  'device.document.scan': '已扫描文档',
  'device.bluetooth.pick': '已选择蓝牙设备',
  'device.text.translate': '已完成翻译',
  'device.reminder.location': '地点提醒已保存',
  'device.music.control': '已确认音乐播放状态',
  'device.print.pdf': '已提交打印任务',
  'device.health.summary': '已查询健康数据摘要',
  'device.nfc.read': '已读取 NFC 标签',
  'device.share.text': '系统分享已完成，请在所选应用中核对保存结果',
  'device.media.pick': '所选照片或视频已添加为附件',
  'device.file.pick': '所选文件已添加为附件',
  'device.file.export': '文件已导出',
  'device.photo.save': '图片已保存到相册',
  'device.calendar.read': '已读取日程',
  'device.contacts.read': '已读取联系人',
  'device.photos.read': '已读取相册',
  'device.photo.fetch': '已取用照片或视频',
  'device.status.read': '已读取手机状态',
  'device.location.read': '已读取位置',
  'device.reminders.read': '已读取提醒事项',
  'device.reminder.create': '提醒事项已新建',
  'device.alarms.read': '已读取闹钟',
  'device.alarm.set': '闹钟已设好',
  'device.alarm.cancel': '已取消所选闹钟或倒计时',
  'device.notification.schedule': '通知已排定',
  'device.settings.read': '已读取系统设置',
  'device.settings.set': '系统设置已修改',
  'device.settings.open': '已打开系统设置页',
  'device.sms.read': '已读取短信',
  'device.calls.read': '已读取通话记录',
  'device.systemNotifications.read': '已读取系统通知',
  'device.access.read': '已查看系统授权状态',
  'device.calendars.read': '已读取日历列表',
  'device.albums.read': '已读取相簿列表',
  'device.usage.read': '已读取应用使用情况',
  'device.bluetooth.read': '已读取蓝牙设备',
  'device.steps.read': '已读取步数',
  'device.music.read': '已读取音乐库',
  'device.folders.read': '已读取文件夹列表',
  'device.folder.list': '已列出文件夹内容',
  'device.folder.fetch': '已取用文件',
  'device.folder.grant': '文件夹已授权',
  'device.folder.revoke': '文件夹授权已撤回',
  'device.mms.read': '已读取彩信',
  'device.event.create': '日程已新建',
  'device.event.delete': '日程已删除',
  'device.contact.create': '联系人已新建',
  'device.contact.delete': '联系人已删除',
  'device.reminder.complete': '提醒事项已完成',
  'device.timer.start': '计时已开始',
  'device.signals.read': '已读取新到的内容',
  'device.weather.read': '已读取天气',
  'device.wifi.read': '已读取 Wi-Fi 名称',
  'device.home.read': '已读取家庭设备',
  'device.home.set': '家庭设备已操作'
};
const opened: Record<string, string> = {
  'device.maps.open': '已打开地图，请在地图中核对路线',
  'device.music.control': '已交给“音乐”，请核对播放状态',
  'device.mail.compose': '已交给系统邮件，无法确认送达',
  'device.wallet.add': '已打开票证界面，请在钱包中核对结果',
  'device.alarm.set': '已打开快捷指令，请到“时钟”核对结果',
  'device.timer.start': '已交给系统时钟',
  'device.share.text': '已打开系统分享面板',
  'device.file.share': '已打开系统分享面板',
  'device.sms.compose': '已打开短信编辑器',
  'device.settings.open': '已打开系统设置页',
  'device.calendar.create': '已打开日历编辑器'
};
const failures: Record<string, string> = {
  alarm_time_unsupported: '请选择下一次出现的本地整分钟，不能指定更晚的日期、秒数或重复。',
  mail_unavailable: '请先在系统邮件中配置可用账户',
  mail_failed: '系统邮件操作失败',
  print_unavailable: '当前无法打开系统打印面板',
  print_failed: '打印任务提交失败，请检查打印机',
  wallet_unavailable: '当前无法打开钱包',
  reading_list_unavailable: '当前无法访问 Safari 阅读列表',
  reading_list_failed: '添加到 Safari 阅读列表失败',
  scan_failed: '文档扫描失败，请重试',
  translation_too_long: '译文过长，请缩短原文后重试',
  translation_unavailable: '当前无法翻译，请检查语言包和语言组合',
  bluetooth_off: '请先打开蓝牙',
  bluetooth_unavailable: '当前无法使用蓝牙',
  health_unavailable: '当前无法查询健康数据',
  nfc_unavailable: '当前无法读取 NFC 标签',
  nfc_unsupported_record: '此标签没有可读取的文本或网址',
  permission_denied: '系统设置未允许访问',
  settings_panel_required: '需要你在系统页面里切换',
  outside_scope: '不在你允许读取的范围内',
  model_not_allowed: '当前模型未被允许接收手机数据',
  foreground_required: '请在手机上打开 KeeCo 后继续',
  schedule_expired: '时间已失效，请重新选择未来的时间',
  alarm_changed: '闹钟或倒计时已变化，请重新核对后再取消',
  alarm_result_unknown: '设置结果未知，请先核对 KeeCo 的闹钟和倒计时，避免重复设置',
  share_failed: '系统分享失败，请检查所选应用',
  sms_unavailable: '此设备目前无法发送短信',
  sms_failed: '系统短信发送失败',
  invalid_media: '请选择照片或视频',
  media_unavailable_or_too_large: '照片或视频无法读取或过大，请重新选择',
  file_unavailable_or_too_large: '文件无法读取或过大，请重新选择'
};

export function deviceOutcome(tool: unknown, output: unknown) {
  if (
    typeof tool !== 'string' ||
    (!Object.hasOwn(completed, tool) &&
      !Object.hasOwn(opened, tool) &&
      tool !== 'device.contact.pick' &&
      tool !== 'device.calendar.list')
  )
    return;
  if (!output || typeof output !== 'object') return;
  if ('isError' in output && output.isError === true) return interfaceCopy('操作失败');
  const result =
    'isError' in output && output.isError === false && 'value' in output ? output.value : output;
  if (!result || typeof result !== 'object' || !('status' in result)) return;
  if (result.status === 'failed') {
    const code = 'code' in result ? result.code : undefined;
    const message = deviceOperationFailure(code, tool.slice('device.'.length));
    if (message) return message;
    if (
      (tool === 'device.alarm.set' || tool === 'device.timer.start') &&
      code === 'handler_unavailable' &&
      clockShortcut()
    )
      return interfaceCopy('无法打开快捷指令，请检查是否已安装“快捷指令”并配置同名指令。');
    if (tool === 'device.alarm.cancel' && code === 'data_unavailable')
      return interfaceCopy('无法核对这项闹钟或倒计时，请重新查看列表');
    return interfaceCopy(
      typeof code === 'string' && Object.hasOwn(failures, code) ? failures[code]! : '操作失败'
    );
  }
  if (result.status === 'cancelled') return interfaceCopy('已取消系统操作');
  if (
    (tool === 'device.alarm.set' || tool === 'device.timer.start') &&
    clockShortcut() &&
    (result.status === 'opened' || result.status === 'completed')
  )
    return interfaceCopy('已打开快捷指令，请到“时钟”核对结果');
  if (result.status === 'opened' && Object.hasOwn(opened, tool))
    return interfaceCopy(opened[tool]!);
  if (
    tool === 'device.mail.compose' &&
    result.status === 'completed' &&
    'code' in result &&
    result.code === 'draft_saved'
  )
    return interfaceCopy('邮件草稿已保存');
  if (tool === 'device.calendar.create' && result.status === 'completed')
    return interfaceCopy('日程已保存');
  if (tool === 'device.contact.pick' && result.status === 'completed')
    return interfaceCopy('已选择联系人');
  if (tool === 'device.calendar.list' && result.status === 'completed')
    return interfaceCopy('已读取日程');
  if (
    tool === 'device.photos.read' &&
    result.status === 'completed' &&
    'totalCount' in result &&
    typeof result.totalCount === 'number' &&
    Number.isSafeInteger(result.totalCount) &&
    result.totalCount >= 0
  )
    return interfaceCopy('符合条件的项目共 {{count}} 项', { count: result.totalCount });
  if (completed[tool] && result.status === 'completed') return interfaceCopy(completed[tool]);
}
