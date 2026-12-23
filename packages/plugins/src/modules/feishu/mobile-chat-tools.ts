import type {
  MobileFeishuRequest,
  MobileFeishuResponse
} from '@keeco/contracts/mobile-native-bridge';
import type { BuiltinToolContribution } from '../types.js';
import { z } from 'zod';
import { mobileFeishuReads, type MobileFeishuQuery } from './mobile.js';

import { feishuCalendars, feishuEvents, feishuTasks, feishuReads } from './mobile.js';
const topics: Record<string, RegExp> = {
  attendance: /考勤|打卡记录|出勤|\battendance\b/iu,
  contacts:
    /同事|部门|员工|通讯录|联系人|找人|企业邮箱|\b(?:contacts?|people|colleagues?|department)\b/iu,
  im: /群聊|私聊|单聊|群成员|消息|聊天|群里|群组|\b(?:chats?|messages?|groups?)\b/iu,
  mail: /邮件|收件箱|未读信|发件箱|\b(?:e?mail|inbox)\b/iu,
  approval: /审批|申请进度|待批|\bapprovals?\b/iu,
  okr: /目标|关键结果|\b(?:okr|objectives?|key results?)\b/iu,
  docs: /文档|正文|段落|\/docx\/|\bdocs?\b|\bdocument\b/iu,
  drive: /云盘|云空间|文件|(?:找|搜|查).{0,8}文档|\b(?:drive|files?|folders?)\b/iu,
  wiki: /知识库|知识空间|\bwiki\b/iu,
  sheets: /电子表格|工作表|(?<!多维)表格|\b(?:sheets?|spreadsheet)\b/iu,
  base: /多维表|数据表|\b(?:base|bitable)\b/iu,
  meetings: /会议号|视频会议|录制|会议记录|会议纪要|会议回放|\b(?:vc|recording|meeting id)\b/iu,
  minutes: /妙记|逐字稿|\bminutes\b/iu
};
export function feishuTopicReads(text: string, previous?: string) {
  const last = mobileFeishuReads.find((t) => t.id === previous)?.group;
  const matched = new Set(Object.keys(topics).filter((group) => topics[group]!.test(text)));
  if (last) matched.add(last);
  if (matched.has('wiki')) {
    // A wiki URL identifies a node. Its underlying document type is only known after the lookup.
    for (const group of ['docs', 'sheets', 'base']) matched.add(group);
  }
  if (matched.has('meetings') && /纪要|妙记|录制|回放/iu.test(text)) {
    matched.add('docs');
    matched.add('minutes');
  }
  return mobileFeishuReads.filter((t) => matched.has(t.group)).map((t) => t.id);
}

type Invoke = (request: MobileFeishuRequest) => Promise<MobileFeishuResponse>;
const timestamp = z.iso.datetime({ offset: true });

export function feishuChatTools(
  invoke: Invoke,
  now: () => number,
  query: (command: MobileFeishuQuery) => Promise<Record<string, unknown>>
): BuiltinToolContribution[] {
  const tool = (
    id: string,
    operation: { zh: string; en: string },
    description: string,
    schema: z.ZodObject,
    request: (args: Record<string, unknown>, id: string) => MobileFeishuRequest
  ): BuiltinToolContribution => ({
    id,
    display: { provider: { zh: '飞书', en: 'Feishu' }, operation },
    sideEffect: 'none',
    parallelRead: false,
    schema,
    description,
    async run(args, run, signal) {
      signal?.throwIfAborted();
      // The model never chooses the account. A new consent cannot inherit an earlier read.
      const pin = run.binding?.tools.find((tool) => tool.capability === id)?.component;
      if (pin?.packageKey !== '@keeco/plugins/feishu' || !pin.connectionId)
        throw new Error('飞书连接不可用，请在插件中心连接飞书。');
      const command = request(args, pin.connectionId);
      const result = await invoke(command);
      signal?.throwIfAborted();
      if (result.phase === 'error' && result.reason === 'failed')
        throw new Error('飞书查询未完成，请稍后重试。');
      if (
        (result.phase !== 'tasks' && result.phase !== 'calendars' && result.phase !== 'events') ||
        result.phase !== command.action ||
        result.id !== pin.connectionId
      )
        throw new Error('飞书授权已更改或不可用，请在插件中心检查连接后重新查询。');
      if (result.phase === 'tasks' && command.action === 'tasks') {
        const tasks = new Map(result.items.map((task) => [task.guid, task]));
        const cursors = new Set(command.cursor ? [command.cursor] : []);
        let cursor = result.cursor;
        let partial = false;
        for (let page = 1; cursor && page < 5; page++) {
          if (cursors.has(cursor)) {
            partial = true;
            cursor = undefined;
            break;
          }
          cursors.add(cursor);
          signal?.throwIfAborted();
          const next = await invoke({ ...command, cursor });
          signal?.throwIfAborted();
          if (next.phase === 'error' && next.reason === 'failed') {
            partial = true;
            break;
          }
          if (next.phase !== 'tasks' || next.id !== pin.connectionId)
            throw new Error('飞书连接已变化，无法继续读取任务。');
          for (const item of next.items) tasks.set(item.guid, item);
          cursor = next.cursor;
        }
        return {
          source: '飞书',
          phase: 'tasks',
          items: [...tasks.values()],
          more: !!cursor || partial,
          ...(cursor ? { cursor } : {}),
          ...(partial ? { warning: '飞书后续分页查询未完成，以下仅为部分任务。' } : {})
        };
      }
      const { id: _id, phase, ...data } = result;
      return {
        source: '飞书',
        phase,
        ...(command.action === 'events'
          ? { calendarId: command.calendarId, from: command.from, to: command.to }
          : {}),
        ...data
      };
    }
  });
  return [
    tool(
      feishuCalendars,
      { zh: '列出飞书日历', en: 'List Feishu calendars' },
      '列出本机已授权飞书账号可读的日历，先获取 calendarId。只读取用户指定的日历，同名时先澄清。若有 nextOffset，用它作为 offset 继续读取。',
      z.strictObject({ offset: z.int().min(0).max(999).optional() }),
      ({ offset }, id) => ({
        action: 'calendars',
        id,
        ...(typeof offset === 'number' ? { offset } : {})
      })
    ),
    tool(
      feishuEvents,
      { zh: '查看飞书日程', en: 'Read Feishu calendar events' },
      '按飞书日历列表返回的 calendarId 读取日程。查今天省略 from 和 to，自动按设备当地零点到次日零点查询。其他区间同时提供含时区的 ISO 时间，左闭右开，最长 31 天。more 表示结果不完整。',
      z.strictObject({
        calendarId: z.string().min(1).max(1024),
        from: timestamp.optional(),
        to: timestamp.optional()
      }),
      ({ calendarId, from, to }, id) => {
        if ((from === undefined) !== (to === undefined))
          throw new Error('请同时给出飞书日程的开始和结束时间。');
        const start = new Date(now());
        start.setHours(0, 0, 0, 0);
        const end = new Date(start);
        end.setDate(end.getDate() + 1);
        return {
          action: 'events',
          id,
          calendarId: String(calendarId),
          from: (typeof from === 'string' ? new Date(from) : start).toISOString(),
          to: (typeof to === 'string' ? new Date(to) : end).toISOString()
        };
      }
    ),
    tool(
      feishuTasks,
      { zh: '查看我的飞书未完成任务', en: 'Read my open Feishu tasks' },
      '只读本人负责且未完成的飞书任务与待办。若有 cursor，传回 cursor 继续读取下一页，未读完时注明结果不完整。',
      z.strictObject({
        completed: z.literal(false).optional(),
        cursor: z.string().min(1).max(1024).optional()
      }),
      ({ cursor }, id) => ({
        action: 'tasks',
        id,
        ...(typeof cursor === 'string' ? { cursor } : {})
      })
    ),
    ...mobileFeishuReads.map(({ id, title, description, schema }): BuiltinToolContribution => ({
      id,
      description,
      schema,
      sideEffect: 'none',
      parallelRead: false,
      display: { provider: { zh: '飞书', en: 'Feishu' }, operation: { zh: title, en: id } },
      async run(args, run, signal) {
        signal?.throwIfAborted();
        const pin = run.binding?.tools.find((t) => t.capability === id)?.component;
        if (pin?.packageKey !== '@keeco/plugins/feishu' || !pin.connectionId)
          throw new Error('飞书连接不可用，请在插件中心连接飞书。');
        const data = await query({ action: 'query', tool: id, id: pin.connectionId, args });
        signal?.throwIfAborted();
        return { ...data, source: '飞书' };
      }
    }))
  ];
}

export function discover(
  request: string,
  localSchedule: boolean,
  previousTool: () => string | undefined
) {
  const repeat =
    /^(?:请|帮我|请帮我)?(?:再查一下|重新查一下|再查一遍|再看看|刷新一下|check again|refresh)[。.!！?？]*$/iu.test(
      request.trim()
    );
  const availability = /空档|空闲|有空|\bfree time\b/iu.test(request) && !localSchedule;
  const previous = repeat || availability ? previousTool() : undefined;
  const preferred = new Set<string>();
  const lastRead = repeat || previous === feishuEvents ? previous : undefined;
  const feishu =
    (lastRead && feishuReads.includes(lastRead)) || /飞书|\b(?:feishu|lark)\b/iu.test(request);
  const topics = feishu ? feishuTopicReads(request, lastRead) : [];
  const feishuCalendar =
    lastRead === feishuEvents ||
    lastRead === feishuCalendars ||
    (feishu &&
      (!topics.length || /日程|日历|行程|calendar|agenda/iu.test(request)) &&
      /日程|日历|行程|会议|安排|空档|\b(?:agenda|schedule|calendar|events?|meetings?)\b/iu.test(
        request
      ));
  const feishuTask =
    lastRead === feishuTasks ||
    (feishu &&
      (!topics.length || /飞书(?:的)?(?:任务|待办)|我的待办|my tasks/iu.test(request)) &&
      /任务|待办|\b(?:tasks?|to-?dos?)\b/iu.test(request));
  if (feishuCalendar) {
    preferred.add(feishuCalendars);
    preferred.add(feishuEvents);
  }
  if (feishuTask) preferred.add(feishuTasks);
  if (topics.includes('feishu-workspace.get-wiki-node') && /\/wiki\//iu.test(request))
    preferred.add('feishu-workspace.get-wiki-node');
  if (topics.includes('feishu-mail.get-message')) {
    preferred.add('feishu-mail.get-message');
    preferred.add(
      /搜索|查找|搜一下|\bsearch\b/iu.test(request)
        ? 'feishu-mail.search-messages'
        : 'feishu-mail.list-messages'
    );
  }
  if (topics.includes('feishu-im.list-messages') && /消息|聊天记录|messages?/iu.test(request)) {
    if (!/oc_[\w-]+/iu.test(request)) preferred.add('feishu-im.search-chats');
    preferred.add('feishu-im.list-messages');
  }
  if (topics.length && topics.length <= 3) for (const name of topics) preferred.add(name);
  if (lastRead && topics.includes(lastRead)) preferred.add(lastRead);
  const accepts = (name: string) => {
    if (feishuReads.includes(name)) {
      if (!feishu) return !localSchedule;
      return (
        (!feishuCalendar && !feishuTask && !topics.length) ||
        preferred.has(name) ||
        topics.includes(name)
      );
    }
    if (!name.startsWith('device.')) return true;
    if (
      feishu &&
      !/(?:本机|系统|手机)(?:上的?|的)?(?:通讯录|联系人|短信|邮件|文件)|\b(?:phone|device|local) (?:contacts?|files?|messages?)\b/iu.test(
        request
      ) &&
      /^device\.(?:contacts?|sms|mail|email|files?|folders?)\./u.test(name)
    )
      return false;
    if (feishu && !localSchedule && /^device\.(?:calendars?|event|reminders?)\./u.test(name))
      return false;
    return true;
  };

  return {
    preferred,
    accepts,
    initial: (name: string) => Boolean(feishu) || !feishuReads.includes(name)
  };
}
