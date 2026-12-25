import { androidEventCreation } from '@keeco/contracts/mobile-device';
import {
  type DevicePlugin,
  paged,
  confirmed,
  untrusted,
  bounded,
  text,
  summary
} from '../define.js';

export default {
  actions: {
    'calendar.list': {
      guide: `查询限31天和100条，truncated 为 true 时需缩小时间段。${confirmed}${untrusted}`
    },
    'calendar.create': {
      completedAs: ({ ios }) => (ios ? 'completed' : 'opened'),
      guide: ({ ios }) =>
        ios
          ? '在 iOS 日历编辑器中填写日程。本人保存后系统回传 completed，取消或失败不得重试。'
          : '把日程交给 Android 日历编辑器，由本人保存。opened 仅说明已交给日历应用，不能确认已保存。不得自动改为直接写入。'
    },
    'calendar.read': {
      guide: `时间段最长31天。${bounded('系统日历', '默认是全部日历')}${paged}${confirmed}${untrusted}`
    },
    'calendars.read': { guide: `列出手机里的各个日历和所属账户。${paged}${confirmed}` },
    'event.create': {
      guide: ({ ios, calendarChooser }) =>
        `${
          ios
            ? '保存到系统默认日历。指定日历或要求重复时传 chooseOnDevice=true，由本人在 iPhone 上选择。完整访问且非全天时，可选每天共 7 次或每周共 4 次。'
            : calendarChooser
              ? '新建一次日程。要求选择或指定日历时传 chooseOnDevice=true。多个可写日历时须本人在手机上选择，不得猜测选择结果。'
              : '本机仅支持写入系统选定的日历，无法指定目标日历。'
        }全天日程按输入日期计算。起止均为含时区的零点，结束日不含。仅凭 ref 无法确认选择项。单次日程可用返回的 ref 更新或删除。write_unverified 时先检查系统日历，避免重复添加。${confirmed}`,
      schema: ({ ios, calendarChooser }) =>
        ios || calendarChooser ? undefined : androidEventCreation
    },
    'event.update': {
      guide: `修改系统日历内已有的单次日程。ref 来自 calendar.read 或上次写入。只提交要改的字段，换时间须同时给 startAt 和 endAt。本人在手机上核对原日程和修改内容。后续使用返回的新 ref。write_unverified 时先查询日历核对，禁止重复修改。${confirmed}`
    },
    'event.delete': {
      guide: `删除一个日程，ref 来自 calendar.read 或 event.create。重复日程只删这一次。手机上的确认框会显示要删的是哪一个。write_unverified 时先查询日历核对，禁止重复删除。${confirmed}`
    }
  },
  catalog({ has, ios }) {
    return summary(
      has('calendars.read') &&
        text('查看本机可用的日历。', 'View the calendars available on this device.'),
      (has('calendar.read') || has('calendar.list')) &&
        text('按授权范围查找日程。', 'Find events within your allowed scope.'),
      has('event.create') &&
        (ios
          ? text('直接添加可仅授权写入。', 'Adding events directly can use write-only access.')
          : text(
              '直接添加需要日历读写权限。',
              'Adding events directly requires calendar read and write access.'
            )),
      has('event.update') &&
        has('event.delete') &&
        text('修改或删除前请核对原日程。', 'Review the event before editing or deleting it.'),
      has('calendar.create') &&
        text(
          '打开系统编辑器时，请在其中确认保存。',
          'When the calendar editor opens, save the event there.'
        )
    );
  }
} satisfies DevicePlugin;
