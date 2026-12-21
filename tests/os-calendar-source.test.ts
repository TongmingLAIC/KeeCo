import { expect, it } from 'vitest';
import type { SystemCalendarPort, SystemCalendarRequest } from '@keeco/contracts';
import { createSystemCalendarSource } from '../packages/plugins/src/modules/system/macos/calendar/calendar-source.js';

const firstCursor = 'a'.repeat(48);
const request = {
  calendarId: 'device-calendar-A',
  from: '2026-11-01T00:00:00.000Z',
  to: '2026-11-02T00:00:00.000Z'
};
const event = {
  externalId: 'native-instance-A',
  title: 'Native event',
  text: '',
  startsAt: '2026-11-01T01:00:00.000Z',
  endsAt: '2026-11-01T02:00:00.000Z',
  revisionAt: '2026-11-01T00:00:00.000Z',
  status: 'scheduled' as const,
  allDay: false
};

it('combines native pages without turning external event references into KeeCo entities', async () => {
  const calls: SystemCalendarRequest[] = [];
  const port: SystemCalendarPort = async (input) => {
    calls.push(input);
    if (input.action === 'status') return { permission: 'granted' };
    if (input.action !== 'read') throw new Error('Unexpected action');
    return input.cursor
      ? { permission: 'granted', events: [{ ...event, externalId: 'native-instance-B' }] }
      : { permission: 'granted', events: [event], cursor: firstCursor };
  };
  const scopes: unknown[] = [];
  const source = createSystemCalendarSource({
    host: port,
    revalidate: async (scope) => {
      scopes.push(scope);
    }
  });
  expect(await source.read(request)).toEqual([
    event,
    { ...event, externalId: 'native-instance-B' }
  ]);
  expect(calls.filter((call) => call.action === 'read')).toEqual([
    { action: 'read', ...request },
    { action: 'read', ...request, cursor: firstCursor }
  ]);
  expect(
    scopes.every(
      (scope) => JSON.stringify(scope) === JSON.stringify({ action: 'read', ...request })
    )
  ).toBe(true);
  expect(scopes.length).toBeGreaterThanOrEqual(4);
});

it('discards a complete snapshot when installation or domain permission is revoked during reading', async () => {
  let revoked = false;
  const source = createSystemCalendarSource({
    host: async () => {
      revoked = true;
      return { permission: 'granted', events: [event] };
    },
    revalidate: async () => {
      if (revoked) throw new Error('authorization_revoked');
    }
  });
  await expect(source.read(request)).rejects.toThrow('authorization_revoked');
});

it('does not expose cached native events after OS permission changes', async () => {
  const source = createSystemCalendarSource({
    host: async (input) =>
      input.action === 'status'
        ? { permission: 'denied' }
        : { permission: 'granted', events: [event] },
    revalidate: async () => {}
  });
  await expect(source.read(request)).rejects.toThrow('system_calendar_denied');
});

it('refuses repeated native cursors instead of silently publishing an incomplete snapshot', async () => {
  const source = createSystemCalendarSource({
    host: async () => ({ permission: 'granted', events: [event], cursor: firstCursor }),
    revalidate: async () => {}
  });
  await expect(source.read(request)).rejects.toThrow();
});

it('requires a separate authorized action before invoking the OS permission prompt', async () => {
  const calls: SystemCalendarRequest[] = [];
  const scopes: unknown[] = [];
  const source = createSystemCalendarSource({
    host: async (input) => {
      calls.push(input);
      return { permission: 'not-determined' };
    },
    revalidate: async (scope) => {
      scopes.push(scope);
    }
  });
  expect(await source.status()).toBe('not-determined');
  expect(calls).toEqual([{ action: 'status' }]);
  expect(await source.requestAccess()).toBe('not-determined');
  expect(calls).toEqual([{ action: 'status' }, { action: 'authorize' }]);
  expect(scopes).toContainEqual({ action: 'authorize' });
});

it('keeps unavailable hosts unavailable without inventing calendars or requesting OS access', async () => {
  const calls: SystemCalendarRequest[] = [];
  const source = createSystemCalendarSource({
    host: async (input) => {
      calls.push(input);
      return { permission: 'unavailable' };
    },
    revalidate: async () => {}
  });
  expect(await source.status()).toBe('unavailable');
  await expect(source.list()).rejects.toThrow('system_calendar_unavailable');
  expect(calls.some((input) => input.action === 'authorize')).toBe(false);
});
