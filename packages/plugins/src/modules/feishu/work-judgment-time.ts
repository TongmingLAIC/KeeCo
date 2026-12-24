import {
  todoWallTime,
  todoWallToInstant,
  type FeishuWorkRecord,
  type FeishuWorkSettings
} from '@keeco/contracts';

const offer = /报价|锁价|\b(?:quote|quotation)\b/i;
const expiry =
  /到期|失效|截止|截至|有效(?:期|至)|前有效|改为|延长至|延至|推迟至|expire|valid until/i;
const deadline = /截止|截至|最晚|务必|之前|[\d点时半分]\s*前/;
const clock =
  /(?<![\d:：])([01]?\d|2[0-3])(?:[:：]([0-5]\d)|\s*[点时](半|[0-5]?\d分?)?)(?![\d:：])/g;
const days = /(?<!\d)(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?|今天|今日|今晚|今早|明天|明日|后天/g;

function wallDeadline(sentence: string, at: string, zone: string) {
  const times = [...sentence.matchAll(clock)];
  const dates = [...sentence.matchAll(days)];
  if (
    times.length !== 1 ||
    dates.length > 1 ||
    /星期|周[一二三四五六日天]|下月|昨日|昨天|若|假如|可能|取消|作废|原定|不再|待确认|UTC|GMT|[+-]\d{2}:?\d{2}\b|[ap]\.?m\b|当地时间|纽约时间|香港时间|伦敦时间|美东|美西/i.test(
      sentence.replace(/\bPO-\d+/gi, '')
    ) ||
    (zone !== 'Asia/Shanghai' && /北京时间|中国时间/.test(sentence))
  )
    return null;
  const date = dates[0];
  let day: string;
  if (date?.[1]) day = date[1] + '-' + date[2]!.padStart(2, '0') + '-' + date[3]!.padStart(2, '0');
  else {
    if (/\d{1,2}[-/月]\d{1,2}/.test(sentence.replace(/\bPO[-_\d]+/gi, ''))) return null;
    const delta = date?.[0] === '后天' ? 2 : date?.[0].startsWith('明') ? 1 : 0;
    const sent = todoWallTime(at, zone).slice(0, 10);
    day = new Date(Date.parse(sent + 'T00:00:00Z') + delta * 86400000).toISOString().slice(0, 10);
  }
  const t = times[0]!;
  let hour = Number(t[1]);
  if (/下午|晚上|今晚/.test(sentence) && hour < 12) hour += 12;
  const minute = t[2] ?? (t[3] === '半' ? '30' : (t[3] ?? '00').replace('分', '').padStart(2, '0'));
  const instant = todoWallToInstant(day + 'T' + String(hour).padStart(2, '0') + ':' + minute, zone);
  return instant ? { dueAt: instant, inferredDate: !date } : null;
}

function expiration(message: FeishuWorkRecord, zone: string, quote: boolean) {
  if (quote && message.source !== 'mail') return;
  const text = [message.title, message.text].join('\n');
  if (quote && !offer.test(text)) return;
  const marker = quote ? expiry : deadline;
  if (quote && /作废|撤回|取消|另行通知|延期未定|暂缓|不再有效/.test(text)) return null;
  const sentences = text
    .split(/[。!?！？;；\n]/)
    .filter((s) => marker.test(s) && /\d\s*[:：点时]/.test(s));
  if (!sentences.length) return quote && marker.test(text) ? null : undefined;
  if (text.endsWith('…') || sentences.length > 1) return null;
  return wallDeadline(sentences[0]!, message.at, zone);
}

function describeWindow(settings: FeishuWorkSettings, dueAt: string, now: Date, quote: boolean) {
  const due = Date.parse(dueAt);
  const latest = quote ? due - settings.leadMinutes * 60_000 : due;
  const urgentAt = latest - 120 * 60_000;
  const display = (time: number) =>
    todoWallTime(new Date(time).toISOString(), settings.timezone).slice(0, 16).replace('T', ' ');
  const review = [urgentAt, latest, due].find((time) => time > now.getTime());
  let reason = '来件要求在 ' + display(due) + ' 前处理（' + settings.timezone + '）。';
  if (quote) {
    const advice =
      due <= now.getTime()
        ? '报价期限已过，请先核实是否仍有效。'
        : latest <= now.getTime()
          ? '已过预计最晚决定时间，请确认能否延期。'
          : '建议 ' + display(latest) + ' 前决定，之后可能错过报价。';
    reason =
      '报价在 ' +
      display(due) +
      ' 到期（' +
      settings.timezone +
      '）。按预留 ' +
      settings.leadMinutes +
      ' 分钟推算，' +
      advice;
  } else if (due <= now.getTime()) reason += '该时间已过，请核实最新进度。';
  return {
    dueAt,
    urgent: urgentAt <= now.getTime() && now.getTime() < due,
    ...(review !== undefined ? { reviewAt: new Date(review).toISOString() } : {}),
    reason
  };
}

export function requestWindow(
  settings: FeishuWorkSettings,
  record: FeishuWorkRecord,
  now: Date,
  gaps: string[]
) {
  const result = expiration(record, settings.timezone, false);
  if (result === undefined) return;
  if (!result || result.inferredDate) {
    gaps.push('来件中的日期、时间或时区不明确，请核实。');
    return;
  }
  return describeWindow(settings, result.dueAt, now, false);
}

/** Within a thread only an explicit revision can supersede earlier quotes. */
export function quoteWindow(
  settings: FeishuWorkSettings,
  records: FeishuWorkRecord[],
  now: Date,
  gaps: string[]
) {
  const times = new Set<string>();
  const updated = new Map<string, number>();
  let inferred = false;
  for (const record of records) {
    if (record.thread && (updated.get(record.thread) ?? 0) > Date.parse(record.at)) continue;
    const result = expiration(record, settings.timezone, true);
    if (result === undefined) continue;
    if (result === null) {
      gaps.push('报价到期时间或时区不明确，请核对原邮件。');
      return;
    }
    if (record.thread && /改为|更新|延期|延长|调整|延至|推迟/.test(record.text))
      updated.set(record.thread, Date.parse(record.at));
    times.add(result.dueAt);
    inferred ||= result.inferredDate;
  }
  if (times.size > 1) gaps.push('邮件中的报价截止时间不一致，请确认生效版本。');
  if (times.size !== 1) return;
  if (inferred) gaps.push('报价未写明日期，暂按邮件发送当日推算，请核实。');
  return describeWindow(settings, [...times][0]!, now, true);
}
