import { Button } from '@keeco/components/basic';
import type { ReactNode } from 'react';
import type { AgendaEvent } from '@keeco/contracts';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { dateKey } from '@keeco/shared/pluginUI/homeDashboard';
export function validHomeDate(value: string | null) {
  return value &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    dateKey(new Date(`${value}T12:00:00`)) === value
    ? value
    : undefined;
}
export function eventOnDate(event: AgendaEvent, day: string) {
  if (event.calendarDates) return event.calendarDates.start <= day && event.calendarDates.end > day;
  if (!event.startsAt) return false;
  const start = new Date(`${day}T00:00:00`),
    end = new Date(start);
  end.setDate(end.getDate() + 1);
  const eventStart = Date.parse(event.startsAt),
    eventEnd = event.endsAt ? Date.parse(event.endsAt) : eventStart + 1;
  return eventStart < end.getTime() && eventEnd > start.getTime();
}
export function weekDates(start: string, length = 7) {
  return Array.from({ length }, (_, index) => {
    const day = new Date(`${start}T12:00:00`);
    day.setDate(day.getDate() + index);
    return day;
  });
}
export function weekStart(day: string) {
  const date = new Date(`${day}T12:00:00`);
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return dateKey(date);
}
export function HomeCalendar({
  events,
  start,
  today,
  selected,
  onSelect,
  onStart,
  actions
}: {
  actions?: ReactNode;
  events: AgendaEvent[];
  start: string;
  today: string;
  selected?: string;
  onSelect: (day?: string) => void;
  onStart: (day: string) => void;
}) {
  useInterfaceLanguage();
  const days = weekDates(start);
  const move = (step: number) => {
    const next = new Date(`${start}T12:00:00`);
    next.setDate(next.getDate() + step * 7);
    onStart(dateKey(next));
  };
  const label = (day: Date) =>
    day.toLocaleDateString(interfaceLocale(), { month: 'long', day: 'numeric' });
  return (
    <section className="home-week" aria-label={interfaceCopy('日历')}>
      <header className="home-week-header">
        <span className="home-week-range">
          {days[0]!.toLocaleDateString(interfaceLocale(), { year: 'numeric', month: 'long' })}
        </span>
        <div className="home-week-actions">
          <Button
            aria-label={interfaceCopy('前7天')}
            icon={<ChevronLeft size={17} aria-hidden />}
            onClick={() => move(-1)}
          />
          <Button
            onClick={() => {
              onStart(weekStart(today));
            }}
          >
            {interfaceCopy('今天')}
          </Button>
          <Button
            aria-label={interfaceCopy('后7天')}
            icon={<ChevronRight size={17} aria-hidden />}
            onClick={() => move(1)}
          />
          {actions}
        </div>
      </header>
      <div className="home-week-strip">
        <div className="home-week-days">
          {days.map((day, index) => {
            const key = dateKey(day),
              count = events.filter((event) => eventOnDate(event, key)).length;
            return (
              <Button
                key={key}
                htmlType="button"
                type={selected === key || (!selected && key === today) ? 'primary' : 'text'}
                className={key === today ? 'is-today' : undefined}
                aria-pressed={selected === key}
                aria-current={key === today ? 'date' : undefined}
                aria-label={`${label(day)}${count ? interfaceCopy('，{{count}} 项日程', { count }) : ''}`}
                onClick={() => onSelect(selected === key ? undefined : key)}
                onKeyDown={(event) => {
                  const target =
                    event.key === 'ArrowRight'
                      ? index + 1
                      : event.key === 'ArrowLeft'
                        ? index - 1
                        : event.key === 'Home'
                          ? 0
                          : event.key === 'End'
                            ? 6
                            : -1;
                  if (target >= 0 && target < 7) {
                    event.preventDefault();
                    (
                      event.currentTarget.parentElement?.children[target] as HTMLButtonElement
                    )?.focus();
                  }
                }}
              >
                <span className="home-week-weekday">
                  {interfaceLocale() === 'zh-CN'
                    ? '一二三四五六日'[(day.getDay() + 6) % 7]
                    : day.toLocaleDateString(interfaceLocale(), { weekday: 'narrow' })}
                </span>
                <span className="home-week-number">{day.getDate()}</span>
                <span className={count ? 'home-week-dot is-marked' : 'home-week-dot'} />
              </Button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
