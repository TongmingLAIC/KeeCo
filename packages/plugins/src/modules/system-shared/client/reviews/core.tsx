import { launcherLabel } from '../launcher';
import {
  mobileDeviceActions,
  mobileDeviceLabels,
  mobileDeviceApprovable,
  mobileAgentReads,
  type MobileDeviceAction
} from '@keeco/contracts/mobile-device';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { formatFullDateTime } from '@keeco/shared/format';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { musicState, playbackOutcome } from '../devicePlayback';
import { deviceJobOutcome } from '../deviceJobs';
import type { ApprovalRequest } from '@keeco/shared/pluginUI/permissionControl';

export type Detail = Pick<
  ApprovalRequest,
  'action' | 'device' | 'unavailable' | 'reviewIdentifiers'
>;
export interface CallSummary {
  status: string;
  tone: 'warning' | 'success' | 'neutral';
  note?: string | undefined;
  content: import('react').ReactNode;
}
export interface Review {
  permission?: {
    title: string;
    confirm?: string;
    headingFromFirstField?: boolean;
    messageLabel?: string;
    detail?: [string, string];
    whenPermissionMissing?: [string, string];
  };
  expanded?: import('react').ComponentType<{ result: unknown }>;
  summary?(call: {
    tool: string;
    input: unknown;
    device: Detail['device'];
    status: string;
    output: Record<string, unknown> | undefined;
    approval: 'approved' | 'rejected' | 'cancelled' | null;
    truncated: boolean;
    outcome: () => string | undefined;
  }): CallSummary | undefined;
  describe?: (tool: string, input: unknown) => Detail;
  adjust?: (
    device: NonNullable<Detail['device']>,
    action: MobileDeviceAction,
    input: unknown
  ) => void;
  completed?: string;
  opened?: string;
  cancelled?: string;
  unavailable?: string;
  outcome?: (tool: string, result: Record<string, unknown>, ref: unknown) => string | undefined;
}
export type Reviews = Partial<Record<MobileDeviceAction, Review>>;
export const readHint = () => interfaceCopy('请在手机上确认读取范围。');
export const queryReview = (note = '') => ({
  confirmLabel: interfaceCopy('允许本次查询'),
  hint: note + interfaceCopy('仅限本次任务，可在以上范围内继续读取。')
});
export const maskNumber = (number: string) => number.replace(/\d(?=(?:\D*\d){4})/g, '•');
export const direct = (timed = false) =>
  interfaceCopy(
    timed ? '按手机本地时间直接保存，无需再次确认。' : '直接保存到手机，无需再次确认。'
  );
const unprompted = ['status.read', 'settings.read', 'access.read', 'folders.read', 'signals.read'];
export function standard(
  name:
    | 'provider.publish'
    | 'downloads.save'
    | 'downloads.open'
    | 'downloads.list'
    | 'downloads.cancel'
    | 'print.jobs'
    | 'print.cancel'
    | 'provider.list'
    | 'provider.remove'
    | 'camera.capture'
    | 'audio.record'
    | 'screen.record'
    | 'speech.speak'
    | 'speech.recognize'
    | 'shortcut.run'
    | 'focus.read'
    | 'notifications.read'
    | 'notification.cancel'
    | 'appAlarms.read'
    | 'appAlarm.cancel'
    | 'maps.lookup'
    | 'note.create'
    | 'steps.counter'
    | 'usb.read'
    | 'music.status'
    | 'mediaSessions.read'
    | 'media.control'
    | 'app.open'
    | 'shortcut.pin'
    | 'widget.pin'
    | 'tile.add',
  hint: string,
  confirmLabel?: string
): NonNullable<Review['describe']> {
  return (_tool, input) => {
    const action = interfaceCopy(mobileDeviceLabels[name]);
    const parsed = mobileDeviceActions[name].safeParse(input);
    if (!parsed.success) return { action, unavailable: true };
    const values = parsed.data;
    const fields: { label: string; value: string }[] = [];
    const add = (label: string, value: string) =>
      fields.push({ label: interfaceCopy(label), value });
    const captureKind =
      name === 'camera.capture'
        ? 'kind' in values && values.kind === 'video'
          ? 'video'
          : 'photo'
        : undefined;
    if (captureKind) add('拍摄方式', interfaceCopy(captureKind === 'video' ? '视频' : '照片'));
    if ('seconds' in values)
      add('时长上限', interfaceCopy('{{count}} 秒', { count: values.seconds }));
    if (name === 'speech.speak' || name === 'speech.recognize')
      add(
        '语言',
        'language' in values && values.language ? values.language : interfaceCopy('系统默认')
      );
    if (name === 'shortcut.pin' || name === 'tile.add') {
      const target = launcherLabel('destination' in values ? values.destination : 'home');
      if (!target) return { action, unavailable: true };
      add('点击后', interfaceCopy(target));
      if ('destination' in values) add('附件去向', interfaceCopy('本机新草稿，不会自动发送'));
    }
    if ('name' in values) add('快捷指令', values.name);
    if ('text' in values && values.text)
      add(name === 'shortcut.run' ? '传入内容' : '朗读内容', values.text);
    if ('title' in values) {
      add('标题', values.title);
      add('正文', values.body);
    }
    if (name === 'print.jobs' || name === 'downloads.list') {
      add('查询范围', interfaceCopy('ref' in values && values.ref ? '指定任务' : '最近 50 条'));
      add(
        '可见内容',
        interfaceCopy(
          name === 'print.jobs'
            ? '任务名称、编号、创建时间和状态'
            : '文件名、任务编号、创建时间、状态、进度和失败原因'
        )
      );
    }
    if ('ref' in values && values.ref) add('编号末尾', values.ref.slice(-12));
    if ('attachmentId' in values) add('附件编号', values.attachmentId);
    if ('query' in values) add('搜索词', values.query);
    if ('packageName' in values) add('应用包名', values.packageName);
    if ('command' in values)
      add(
        '操作',
        interfaceCopy(
          { play: '播放', pause: '暂停', next: '下一首', previous: '上一首' }[values.command]
        )
      );
    if (!fields.length) add('操作', action);
    return {
      action,
      device: {
        icon: 'mobile',
        ...(captureKind ? { captureKind } : {}),
        fields,
        confirmLabel: interfaceCopy(confirmLabel ?? '在手机上核对'),
        hint: interfaceCopy(hint)
      }
    };
  };
}
export function attachments(
  name: 'print.pdf' | 'files.export' | 'file.export' | 'file.share' | 'photo.save',
  title: string,
  content: string,
  confirm: string,
  hint: string
): NonNullable<Review['describe']> {
  return (_tool, input) => {
    const action = interfaceCopy(title);
    const result = mobileDeviceActions[name].safeParse(input);
    if (!result.success) return { action, unavailable: true };
    const {
      attachmentId,
      additionalAttachmentIds = []
    }: { attachmentId: string; additionalAttachmentIds?: string[] } = result.data;
    const ids = [attachmentId, ...additionalAttachmentIds];
    return {
      action,
      ...(name === 'file.share' || name === 'files.export' || name === 'print.pdf'
        ? {
            reviewIdentifiers: ids.map((id) => ({
              label: interfaceCopy('附件编号末尾'),
              value: id.slice(-12)
            }))
          }
        : {}),
      device: {
        icon: 'mobile',
        confirmLabel: interfaceCopy(confirm),
        fields: [
          {
            label: interfaceCopy('附件'),
            value:
              ids.length > 1
                ? interfaceCopy(
                    name === 'print.pdf' ? '{{count}} 个 PDF 文件' : '{{count}} 个文件',
                    { count: ids.length }
                  )
                : interfaceCopy(content)
          }
        ],
        hint: interfaceCopy(hint)
      }
    };
  };
}
export function timed(
  name: 'reminder.create' | 'notification.schedule',
  title: string,
  icon: NonNullable<Detail['device']>['icon']
): NonNullable<Review['describe']> {
  return (_tool, input) => {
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
  };
}
export function chosen(
  name: 'event.delete' | 'contact.delete' | 'reminder.complete' | 'folder.grant',
  title: string,
  icon: NonNullable<Detail['device']>['icon'],
  subject: string
): NonNullable<Review['describe']> {
  return (_tool, input) => {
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
  };
}
export function plain(
  name:
    | 'settings.read'
    | 'status.read'
    | 'access.read'
    | 'calendars.read'
    | 'albums.read'
    | 'usage.read'
    | 'bluetooth.read'
    | 'steps.read'
    | 'music.read'
    | 'folders.read'
    | 'folder.list'
    | 'folder.fetch'
    | 'mms.read'
    | 'reminders.read'
    | 'alarms.read'
    | 'sms.read'
    | 'calls.read'
    | 'systemNotifications.read'
    | 'signals.read'
    | 'wifi.read'
    | 'home.read',
  title: string,
  icon: NonNullable<Detail['device']>['icon'],
  visible: string
): NonNullable<Review['describe']> {
  return (_tool, input) => {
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
    fields.push({
      ...(Object.hasOwn(mobileAgentReads, name) && { returnedData: true as const }),
      label: interfaceCopy('可见内容'),
      value: interfaceCopy(visible)
    });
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
  };
}
export const chooseOnDevice: NonNullable<Review['adjust']> = (device, action, input) => {
  if (
    ['event.create', 'reminder.create', 'reminder.location'].includes(action) &&
    input &&
    typeof input === 'object' &&
    'chooseOnDevice' in input &&
    input.chooseOnDevice === true
  ) {
    const androidEvent = action === 'event.create' && androidPresentation();
    device.confirmLabel = interfaceCopy(androidEvent ? '在手机上选择日历' : '在 iPhone 上选择');
    device.hint = interfaceCopy(
      androidEvent
        ? '请在手机上核对日历和账号。保存后会读回这条日程。'
        : action === 'event.create'
          ? '在手机上选择日历后再添加。只写权限下无法回读。'
          : action === 'reminder.location'
            ? '在手机上选择清单后再添加。地点提醒需要开启定位服务。'
            : '在手机上选择清单后再添加。'
    );
  }
};
export const timeWindow: NonNullable<Review['adjust']> = (device, action, input) => {
  if (action === 'steps.read' || action === 'usage.read' || action === 'calls.read') {
    const parsed = mobileDeviceActions[action].safeParse(input);
    if (parsed.success) {
      const { startAt, endAt } = parsed.data;
      if (action === 'usage.read' && startAt && endAt) {
        device.fields.push({
          label: interfaceCopy('统计周期'),
          value: [formatFullDateTime(startAt), formatFullDateTime(endAt)].join(' →\n')
        });
        return;
      }
      if (startAt)
        device.fields.push({
          label: interfaceCopy('开始时间'),
          value: formatFullDateTime(startAt)
        });
      if (endAt)
        device.fields.push({
          label: interfaceCopy('结束时间'),
          value: formatFullDateTime(endAt)
        });
    }
  }
};
export const jobResult: NonNullable<Review['outcome']> = (tool, result, ref) => {
  if (result.status !== 'completed') return;
  const job = deviceJobOutcome(tool, result, ref);
  return job?.detail ?? job?.label;
};
export const playbackResult: NonNullable<Review['outcome']> = (tool, result) => {
  if (result.status === 'completed')
    return tool === 'device.music.status' ? musicState(result.data) : playbackOutcome(result.data);
};
