import { createCapabilityIndex, type CapabilityDocument } from '@keeco/contracts';
import { mobileDeviceActions } from '@keeco/contracts/mobile-device';
import { capabilityDiscoveryTool } from '@keeco/plugins/sessions';
import { sessionToolEvidence, type RunRecord } from '@keeco/agent-runtime/portable';
import {
  feishuCalendars,
  feishuEvents,
  feishuReads,
  feishuTasks,
  feishuTopicReads
} from './feishu-chat-tools.js';
import {
  checkRequestedName,
  readTarget,
  planDeviceRequest,
  needsExplicitRequest
} from '@keeco/plugins/system-shared/discovery';

function matchesContacts(text: string, input: Record<string, unknown>) {
  const query = mobileDeviceActions['contacts.read'].safeParse(input);
  if (!query.success) return false;
  const { name, phoneNumber } = query.data;
  const target = readTarget(text);
  // An empty filter enumerates the address book. Reserve it for an explicit list request.
  if (!name && !phoneNumber)
    return /^(?:(?:我|手机|系统|本机|全部|所有|已授权|可见)的?)*(?:通讯录(?:中|里)?的?)?(?:联系人|通讯录)(?:列表)?$|^(?:(?:my|all|the|phone)\s+)*contacts$/iu.test(
      target
    );
  const value = target
    .replace(
      /^(?:(?:我|手机(?!号)|系统|本机)的?)?(?:(?:通讯录|联系人)(?:中|里)?的?)?(?:名叫|叫做|姓名为|号码为)?\s*/u,
      ''
    )
    .replace(/^(?:(?:my|the)\s+)?contacts?\s+(?:named\s+)?/iu, '')
    .replace(/^(?:手机号码?|电话号码)(?:为|是)?\s*/u, '')
    .replace(
      /(?:的?(?:手机号码?|电话号码|电话|邮箱|联系方式|联系人)|\s+in (?:my )?contacts)$/iu,
      ''
    )
    .trim();
  if (!value) return false;
  if (phoneNumber)
    return (
      /^[+]?\d[\d -]+$/u.test(value) &&
      value.replace(/[ -]/gu, '') === phoneNumber.replace(/[ -]/gu, '')
    );
  return (
    !!name &&
    !/^[+\d -]+$/u.test(value) &&
    name.normalize('NFKC').toLowerCase() === value.toLowerCase()
  );
}

const datedRead =
  /今天|明天|昨天|今日|明日|昨日|(?:本|这|上|下)周|\b(?:today|tomorrow|yesterday|week)\b/iu;

// Use local calendar boundaries, including across a daylight-saving transition.
function matchesPeriod(
  text: string,
  query: { startAt?: string | undefined; endAt?: string | undefined },
  now: number
) {
  const start = new Date(now);
  if (!Number.isFinite(start.getTime())) return false;
  if (!datedRead.test(text)) return true;
  start.setHours(0, 0, 0, 0);
  const week = /本周|这周|下周|上周|\bweek\b/iu.test(text);
  const next = /明天|明日|下周|\b(?:tomorrow|next week)\b/iu.test(text);
  const previous = /昨天|昨日|上周|\b(?:yesterday|last week)\b/iu.test(text);
  const current = /今天|今日|本周|这周|\b(?:today|this week)\b/iu.test(text);
  if ([next, previous, current].filter(Boolean).length !== 1 || !query.startAt || !query.endAt)
    return false;
  const days = week ? 7 : 1;
  const offset = week ? (start.getDay() + 6) % 7 : 0;
  start.setDate(start.getDate() - offset + (next ? days : previous ? -days : 0));
  const end = new Date(start);
  end.setDate(end.getDate() + days);
  return Date.parse(query.startAt) >= start.getTime() && Date.parse(query.endAt) <= end.getTime();
}

function matchesReadInput(text: string, name: string, input: Record<string, unknown>, now: number) {
  if (!input || 'cursor' in input || 'album' in input) return false;
  const counting =
    /多少|有几|几张|几段|几条|几场|统计|总数|数量|数一下|\b(?:count|how many|number of)\b/iu.test(
      text
    );
  // Other native reads return records even if the user asked only for a count.
  if (name !== 'device.photos.read' && counting) return false;
  if (name === 'device.contacts.read') return matchesContacts(text, input);
  // Keep review when the requested date or time cannot be matched to local day/week boundaries.
  if (
    /[\d一二三四五六七八九十]\s*(?:年|月|日|号|点|天)|\d+-\d+|周[一二三四五六日天]|星期|前天|后天|早上|上午|下午|晚上|中午|昨晚|明早|(?:本|这|上|下)个?月|\b(?:morning|afternoon|evening|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/iu.test(
      text
    )
  )
    return false;
  if (name === 'device.photos.read') {
    const query = mobileDeviceActions['photos.read'].safeParse(input);
    if (
      !query.success ||
      query.data.includeAlbums ||
      (counting && !query.data.countOnly) ||
      !matchesPeriod(text, query.data, now)
    )
      return false;
    const photo = /照片|相片|图片|几张|\b(?:photos?|pictures?|images?)\b/iu.test(text);
    const video = /视频|影片|\bvideos?\b/iu.test(text);
    return photo === video || query.data.kind === (photo ? 'photo' : 'video');
  }
  if (name !== 'device.calendar.read' && datedRead.test(text)) return false;
  if (name === 'device.albums.read')
    return mobileDeviceActions['albums.read'].safeParse(input).success;
  if (name === 'device.calendars.read')
    return mobileDeviceActions['calendars.read'].safeParse(input).success;
  if (name === 'device.reminders.read') {
    const query = mobileDeviceActions['reminders.read'].safeParse(input);
    const done = /已完成|已经完成|\bcompleted\b/iu.test(text);
    return query.success && !!query.data.completed === done;
  }
  if (name === 'device.calendar.read') {
    const query = mobileDeviceActions['calendar.read'].safeParse(input);
    return query.success && matchesPeriod(text, query.data, now);
  }
  return false;
}

/** Rank only native actions in the current binding. Discovery never grants access. */
export function mobileDeviceDiscovery(
  prompt: string,
  context?: RunRecord['input']['sessionContext']
) {
  const device = planDeviceRequest(prompt);
  const { request, localSchedule, read, readText } = device;
  const preferred = new Set<string>();
  const repeat =
    /^(?:请|帮我|请帮我)?(?:再查一下|重新查一下|再查一遍|再看看|刷新一下|check again|refresh)[。.!！?？]*$/iu.test(
      request.trim()
    );
  const availability = /空档|空闲|有空|\bfree time\b/iu.test(request) && !localSchedule;
  const previous =
    context && (repeat || availability)
      ? sessionToolEvidence(context.sections).at(-1)?.tool
      : undefined;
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
  for (const name of device.preferred) preferred.add(name);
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
    return device.accepts(name);
  };
  return {
    accepts,
    requestsRead(name: string, input: Record<string, unknown>, now: number) {
      return (
        name === read &&
        preferred.has(name) &&
        accepts(name) &&
        matchesReadInput(readText, name, input, now)
      );
    },
    initial(candidates: CapabilityDocument[]) {
      const healthCandidate = device.candidates(candidates);
      const index = createCapabilityIndex(
        candidates.filter(
          ({ name }) =>
            accepts(name) && (feishu || !feishuReads.includes(name)) && healthCandidate(name)
        )
      );
      const route = index.route(device.rankText, {
        preset: [...preferred],
        minScore: 8,
        coverDistinctTerms: true,
        minOwnerShare: 0.5,
        topK: 5,
        maxTools: 3,
        maxBytes: 8192
      });
      return route.selected.map((tool) => tool.name);
    },
    search(query: string, available?: (name: string) => boolean) {
      return device.search(query, accepts, available);
    }
  };
}

/** An already loaded tool cannot turn this turn's direct request into a UI handoff. */
export function assertRequestedDeviceEntry(
  prompt: string,
  tool: string,
  args: Record<string, unknown>,
  context?: RunRecord['input']['sessionContext']
) {
  checkRequestedName(prompt, tool, args['name']);
  if (
    (needsExplicitRequest(tool) ||
      /^device\.(?:calendars?|event|reminders?|contacts?|sms|mail|email|files?|folders?)\./u.test(
        tool
      ) ||
      tool === 'device.folder.grant') &&
    !mobileDeviceDiscovery(prompt, context).accepts(tool)
  )
    throw new Error('device_handoff_not_requested');
}

type DiscoveryCatalog = Parameters<typeof capabilityDiscoveryTool>[0];

export function mobileDiscoveryTool(
  authority: DiscoveryCatalog & Required<Pick<DiscoveryCatalog, 'filterDiscoverable'>>,
  previous: Parameters<typeof capabilityDiscoveryTool>[1]
): ReturnType<typeof capabilityDiscoveryTool> {
  const base = capabilityDiscoveryTool(
    {
      ...authority,
      filterDiscoverable(run, ids, ...args) {
        const names = ids.filter(
          mobileDeviceDiscovery(run.input.prompt, run.input.sessionContext).accepts
        );
        return authority.filterDiscoverable(run, names, ...args);
      }
    },
    previous
  );
  return {
    ...base,
    run(input, run, signal, dispatch) {
      const query = input['query'];
      if (typeof query === 'string' && !input['names'])
        input = {
          ...input,
          query: mobileDeviceDiscovery(run.input.prompt, run.input.sessionContext).search(
            query,
            (name) => run.binding?.tools.some((item) => item.capability === name) === true
          )
        };
      return base.run(input, run, signal, dispatch);
    }
  };
}
