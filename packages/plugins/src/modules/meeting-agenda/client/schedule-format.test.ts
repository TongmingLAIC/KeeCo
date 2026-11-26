import { afterEach, expect, it } from 'vitest';
import { i18n } from '@keeco/shared/i18n';
import {
  agendaDraftInstant,
  agendaSourceName,
  agendaZone,
  agendaZoneCaption,
  dayHeading,
  monthTitle,
  observedLabel
} from './schedule-format';

it('rejects a rolled-over date or 24:00 for an explicit fixed offset', () => {
  const local = agendaZone('UTC', new Date('2026-02-28T12:00:00Z'));
  expect(agendaDraftInstant('2026-02-30T09:00', '+08:00', local)).toBeNull();
  expect(agendaDraftInstant('2026-02-28T24:00', '+08:00', local)).toBeNull();
  expect(agendaDraftInstant('2026-02-28T09:00', '+08:00', local)).toBe('2026-02-28T09:00+08:00');
});

afterEach(() => i18n.changeLanguage('zh-CN'));
it('formats English calendar chrome without translating a user calendar name', async () => {
  await i18n.changeLanguage('en-US');
  expect(monthTitle('2026-11-17')).toBe('November 2026');
  expect(dayHeading('2026-11-17', '2026-11-17')).toBe('Today · Nov 17');
  expect(agendaSourceName({ provider: 'keeco', label: 'KeeCo 日程' })).toBe(
    'This device · My calendar'
  );
  expect(agendaSourceName({ provider: 'keeco', label: '我的中文项目' })).toBe(
    'This device · 我的中文项目'
  );
  expect(observedLabel('2026-11-17T10:00:27Z', 'Asia/Shanghai')).toBe('Nov 17 18:00');
});
it('keeps zone identity and instants stable across interface languages', async () => {
  const local = agendaZone('America/New_York', new Date('2026-11-17T12:00:00Z'));
  const instant = agendaDraftInstant('2026-07-17T18:00:00', local.zone, local);
  await i18n.changeLanguage('en-US');
  expect(agendaZoneCaption(local)).toBe('America/New_York · UTC-05:00');
  expect(agendaDraftInstant('2026-07-17T18:00:00', local.zone, local)).toBe(instant);
  expect(instant).toBe('2026-07-17T22:00:00.000Z');
});
