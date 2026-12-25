import type { SystemRecordInput } from '@keeco/contracts/desktop-host';

const escape = (value: string) =>
  value
    .replace(/\\/g, '\\\\')
    .replace(/\r\n?|\n/g, '\\n')
    .replace(/[;,]/g, '\\$&')
    .replace(/\p{Cc}/gu, ' ');
/** Lines are at most 75 octets, and a character is never split between two of them. */
function fold(line: string): string {
  let result = '';
  let length = 0;
  for (const character of line) {
    const size = Buffer.byteLength(character);
    if (length + size > 75) {
      result += '\r\n ';
      length = 1;
    }
    result += character;
    length += size;
  }
  return result;
}
const file = (lines: readonly (string | false | undefined)[]) =>
  lines
    .filter((line): line is string => !!line)
    .map((line) => fold(line) + '\r\n')
    .join('');
const utc = (value: Date) => value.toISOString().replace(/[-:]|\.\d{3}/g, '');
const civil = (value: string) => value.slice(0, 10).replaceAll('-', '');

/** One event as RFC 5545 states it. An all-day event keeps the dates it names. */
export function eventFile(
  event: SystemRecordInput<'events.open'>,
  identity: { uid: string; now: Date }
): string {
  const at = (name: string, value: string) =>
    event.allDay ? `${name};VALUE=DATE:${civil(value)}` : `${name}:${utc(new Date(value))}`;
  return file([
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//KeeCo//KeeCo//ZH',
    'BEGIN:VEVENT',
    `UID:${identity.uid}`,
    `DTSTAMP:${utc(identity.now)}`,
    at('DTSTART', event.startAt),
    at('DTEND', event.endAt),
    `SUMMARY:${escape(event.title)}`,
    !!event.location && `LOCATION:${escape(event.location)}`,
    !!event.notes && `DESCRIPTION:${escape(event.notes)}`,
    ...(event.alertMinutesBefore === undefined
      ? []
      : [
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          `DESCRIPTION:${escape(event.title)}`,
          `TRIGGER:-PT${event.alertMinutesBefore}M`,
          'END:VALARM'
        ]),
    'END:VEVENT',
    'END:VCALENDAR'
  ]);
}

/** One card as RFC 2426 states it, which every contacts application imports. */
export function contactFile(contact: SystemRecordInput<'contacts.open'>): string {
  return file([
    'BEGIN:VCARD',
    'VERSION:3.0',
    `N:;${escape(contact.name)};;;`,
    `FN:${escape(contact.name)}`,
    !!contact.organization && `ORG:${escape(contact.organization)}`,
    ...(contact.phoneNumbers ?? []).map((number) => `TEL;TYPE=CELL:${escape(number)}`),
    ...(contact.emailAddresses ?? []).map((email) => `EMAIL:${escape(email)}`),
    'END:VCARD'
  ]);
}
