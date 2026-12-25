import ICAL from 'ical.js';
import { z } from 'zod';
import { systemCalendarEvent } from '@keeco/contracts';

/** Parse server-expanded RFC 4791 results. Never execute alarms, attachments, or remote timezone URLs. */
export function parseCaldavEvents(documents: string[], now: string) {
  const events: z.infer<typeof systemCalendarEvent>[] = [],
    cancelledIds: string[] = [];
  const seen = new Set<string>();
  for (const source of documents) {
    if (source.length > 2 * 1024 * 1024 || (source.match(/^BEGIN:/gim)?.length ?? 0) > 10000)
      throw new Error('日历内容超过读取限制');
    let depth = 0;
    for (const line of source.split(/\r?\n/)) {
      if (/^BEGIN:/i.test(line)) depth++;
      if (/^END:/i.test(line)) depth--;
      if (depth < 0 || depth > 8) throw new Error('日历内容无效');
    }
    if (depth !== 0) throw new Error('日历内容无效');
    const calendar = new ICAL.Component(ICAL.parse(source));
    if (calendar.name !== 'vcalendar' || calendar.getFirstPropertyValue('version') !== '2.0')
      throw new Error('日历格式不支持');
    let resourceUid: string | undefined;
    for (const component of calendar.getAllSubcomponents('vevent')) {
      const property = (name: string) => {
        const props = component.getAllProperties(name);
        if (props.length > 1) throw new Error('日历字段重复');
        return props[0];
      };
      const uid = z.string().min(1).max(800).parse(property('uid')?.getFirstValue());
      if (resourceUid && resourceUid !== uid) throw new Error('日历资源标识不一致');
      resourceUid = uid;
      // Asking for expand is not proof the provider expanded the series.
      if (['rrule', 'rdate', 'exrule', 'exdate'].some((name) => component.hasProperty(name)))
        throw new Error('日历服务未展开循环日程');
      const time = (name: string) => {
        const prop = property(name);
        if (!prop) return undefined;
        const value = prop.getFirstValue();
        if (
          !(value instanceof ICAL.Time) ||
          prop.getParameter('tzid') ||
          (!value.isDate && value.zone !== ICAL.Timezone.utcTimezone)
        )
          throw new Error('日历服务未提供明确时区');
        const date = value.toString();
        if (value.isDate) z.iso.date().parse(date);
        else z.iso.datetime().parse(date);
        return value;
      };
      const recurrence = time('recurrence-id');
      if (property('recurrence-id')?.getParameter('range')) throw new Error('日历实例未完全展开');
      const externalId = z
        .string()
        .max(1024)
        .parse(
          JSON.stringify(recurrence ? ['occurrence', uid, recurrence.toString()] : ['event', uid])
        );
      if (seen.has(externalId) || seen.size >= 5000) throw new Error('日历实例重复或超过读取限制');
      seen.add(externalId);
      const status = property('status')?.getFirstValue() ?? 'CONFIRMED';
      if (status === 'CANCELLED') {
        cancelledIds.push(externalId);
        continue;
      }
      if (status !== 'CONFIRMED' && status !== 'TENTATIVE') throw new Error('日历状态无效');
      const start = time('dtstart');
      if (!start) throw new Error('日程缺少开始时间');
      let end = time('dtend');
      const durationProp = property('duration');
      if (end && durationProp) throw new Error('日程结束时间冲突');
      if (!end && durationProp) {
        const duration = durationProp.getFirstValue();
        if (!(duration instanceof ICAL.Duration)) throw new Error('日程缺少有效结束时间');
        end = start.clone();
        end.addDuration(duration);
      }
      if (!end && start.isDate) {
        end = start.clone();
        end.adjust(1, 0, 0, 0);
      }
      if (!end || end.isDate !== start.isDate) throw new Error('日程缺少有效结束时间');
      const string = (name: string) => {
        const value = property(name)?.getFirstValue();
        if (value !== undefined && typeof value !== 'string') throw new Error('日程文本无效');
        return value ?? '';
      };
      events.push(
        systemCalendarEvent.parse({
          externalId,
          title: (string('summary').trim() || '日程').slice(0, 500),
          text: [string('url'), string('location'), string('description')]
            .filter(Boolean)
            .join('\n')
            .slice(0, 4000),
          startsAt: start.isDate
            ? `${start.toString()}T00:00:00.000Z`
            : start.toJSDate().toISOString(),
          endsAt: end.isDate ? `${end.toString()}T00:00:00.000Z` : end.toJSDate().toISOString(),
          allDay: start.isDate,
          status: 'scheduled',
          revisionAt: now,
          ...(start.isDate
            ? { calendarDates: { start: start.toString(), end: end.toString() } }
            : {})
        })
      );
    }
    if (!resourceUid) throw new Error('日历资源没有日程');
  }
  return { events, cancelledIds };
}
