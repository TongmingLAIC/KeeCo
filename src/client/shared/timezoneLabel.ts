import { interfaceCopy } from './interfaceCopy';
import { interfaceLocale } from './interfaceLocale';

export const timezoneCityNames: Record<string, string> = {
  'Asia/Shanghai': '北京时间',
  'Asia/Hong_Kong': '香港',
  'Asia/Taipei': '台北',
  'Asia/Tokyo': '东京',
  'Asia/Seoul': '首尔',
  'Asia/Singapore': '新加坡',
  'Asia/Kolkata': '加尔各答',
  'Asia/Dubai': '迪拜',
  'Europe/London': '伦敦',
  'Europe/Paris': '巴黎',
  'Europe/Berlin': '柏林',
  'Europe/Moscow': '莫斯科',
  'America/New_York': '纽约',
  'America/Chicago': '芝加哥',
  'America/Denver': '丹佛',
  'America/Los_Angeles': '洛杉矶',
  'America/Sao_Paulo': '圣保罗',
  'Australia/Sydney': '悉尼',
  'Pacific/Auckland': '奥克兰',
  UTC: '协调世界时'
};

export interface TimezoneDetails {
  value: string;
  label: string;
  name: string;
  offset: string;
  search: string;
}

export function currentTimezone(): string {
  return globalThis.Intl?.DateTimeFormat?.().resolvedOptions().timeZone || 'UTC';
}

export function timezoneDetails(zone: string, language: string, at: Date): TimezoneDetails {
  let name = zone;
  let offset = '';
  try {
    const zoneName = (locale: string, timeZoneName: 'longGeneric' | 'longOffset') =>
      new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName })
        .formatToParts(at)
        .find((part) => part.type === 'timeZoneName')?.value;
    const city = timezoneCityNames[zone];
    name = city ? interfaceCopy(city, {}, language) : zoneName(language, 'longGeneric') || zone;
    const gmt = zoneName('en', 'longOffset');
    if (gmt) offset = gmt === 'GMT' ? 'UTC+00:00' : gmt.replace('GMT', 'UTC');
  } catch {
    // Keep even an unrecognized stored zone visible for correction.
  }
  const label = offset ? name + ' · ' + offset : name;
  return { value: zone, label, name, offset, search: zone.replaceAll('_', ' ') };
}

export function timezoneLabel(zone = currentTimezone(), at = new Date()): string {
  return timezoneDetails(zone, interfaceLocale(), at).label;
}
