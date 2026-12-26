import {
  currentTimezone,
  timezoneCityNames,
  timezoneDetails,
  timezoneLabel
} from '@keeco/shared/timezoneLabel';

export { currentTimezone, timezoneLabel };

export function defaultScheduleTimezone(
  language = globalThis.navigator?.language ||
    globalThis.Intl?.DateTimeFormat?.().resolvedOptions().locale ||
    ''
): string {
  return /^zh(?:-|$)/i.test(language) ? 'Asia/Shanghai' : currentTimezone();
}

export function timezoneOptions(selected: string, language: string, at: Date) {
  const zones = new Set([selected, currentTimezone(), ...Object.keys(timezoneCityNames)]);
  return Array.from(zones, (zone) => timezoneDetails(zone, language, at));
}
