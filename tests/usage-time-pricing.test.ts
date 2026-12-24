import { describe, expect, it } from 'vitest';
import { computeCostPicos, resolvePricingAt } from '../packages/usage/src/pricing.js';
import { UsageMeter } from '../packages/usage/src/service.js';
import { InMemoryUsageStore } from '../packages/usage/src/memory.js';

const pricing = {
  currency: 'CNY',
  inputPer1k: '0.001',
  outputPer1k: '0.004',
  implicitCacheHitPer1k: '0.00002',
  timeOfDayPricing: {
    version: 1,
    timeZone: 'Asia/Shanghai',
    bands: [
      {
        start: '09:00',
        end: '12:00',
        prices: { inputPer1k: '0.002', outputPer1k: '0.008', implicitCacheHitPer1k: '0.00004' }
      },
      {
        start: '14:00',
        end: '18:00',
        prices: { inputPer1k: '0.002', outputPer1k: '0.008', implicitCacheHitPer1k: '0.00004' }
      }
    ]
  }
};
describe('admission-time pricing', () => {
  it.each([
    ['08:59:59', false],
    ['09:00:00', true],
    ['11:59:59', true],
    ['12:00:00', false],
    ['13:59:59', false],
    ['14:00:00', true],
    ['17:59:59', true],
    ['18:00:00', false],
    ['00:00:00', false],
    ['23:59:59', false]
  ])('selects Shanghai %s (peak=%s), including cache prices', (time, peak) => {
    const at = new Date(`2026-10-11T${time}+08:00`);
    const snapshot = resolvePricingAt(pricing, at)!;
    expect(snapshot.timeOfDayPricing).toBeUndefined();
    expect(snapshot.pricingResolvedAt).toBe(at.toISOString());
    expect(
      computeCostPicos(snapshot, {
        promptTokens: 1000,
        completionTokens: 1000,
        totalTokens: 2000,
        implicitCacheHitTokens: 500
      })
    ).toEqual({ currency: 'CNY', picos: peak ? 9_020_000_000n : 4_510_000_000n });
    expect(pricing.inputPer1k).toBe('0.001');
    expect(pricing.timeOfDayPricing.bands).toHaveLength(2);
  });
  it('rejects malformed, overlapping, or currency-changing bands even outside the band', () => {
    for (const schedule of [
      { ...pricing.timeOfDayPricing, version: 2 },
      { ...pricing.timeOfDayPricing, timeZone: 'Invalid/Zone' },
      { ...pricing.timeOfDayPricing, bands: [] },
      ...[
        { start: '18:00', end: '09:00', prices: { inputPer1k: '1' } },
        { start: '9:00', end: '12:00', prices: { inputPer1k: '1' } },
        { start: '10:00', end: '13:00', prices: { inputPer1k: '1' } },
        { start: '20:00', end: '21:00', prices: { currency: 'USD' } },
        { start: '20:00', end: '21:00', prices: { inputPer1k: '-1' } },
        { start: '20:00', end: '21:00', prices: { inputPer1k: null } }
      ].map((band) => ({
        ...pricing.timeOfDayPricing,
        bands: [...pricing.timeOfDayPricing.bands, band]
      }))
    ]) {
      expect(() =>
        resolvePricingAt(
          { ...pricing, timeOfDayPricing: schedule },
          new Date('2026-10-11T00:00:00Z')
        )
      ).toThrow();
    }
  });
  it('leaves fixed pricing unchanged and refuses unpinned scheduled settlement', async () => {
    const fixed = { currency: 'CNY', inputPer1k: '0.001', outputPer1k: '0.004' };
    expect(resolvePricingAt(fixed, new Date())).toBe(fixed);
    expect(
      computeCostPicos(fixed, { promptTokens: 1000, completionTokens: 1000, totalTokens: 2000 })
        ?.picos
    ).toBe(5_000_000_000n);
    expect(() =>
      computeCostPicos(pricing, { promptTokens: 1, completionTokens: 1, totalTokens: 2 })
    ).toThrow('admission-time snapshot');
    await expect(
      new UsageMeter(new InMemoryUsageStore()).reserve({
        tenantId: 'unused',
        subjectUserId: null,
        requestId: 'unused',
        modelCatalogId: 'unused',
        pricing,
        estimatedTokens: 1
      })
    ).rejects.toMatchObject({ code: 'billing_price_snapshot_required' });
  });
});

const calendarPricing = {
  ...pricing,
  timeOfDayPricing: {
    ...pricing.timeOfDayPricing,
    version: 2,
    calendar: {
      from: '2026-01-01',
      through: '2026-12-31',
      holidays: ['2026-10-01'],
      makeupWorkdays: ['2026-10-10']
    },
    bands: pricing.timeOfDayPricing.bands.map((band) => ({
      ...band,
      dayTypes: ['WEEKDAY', 'MAKEUP_WORKDAY']
    }))
  }
};

describe('calendar-aware admission pricing', () => {
  it.each([
    ['2026-11-05T08:59:59+08:00', 'WEEKDAY', false],
    ['2026-11-05T09:00:00+08:00', 'WEEKDAY', true],
    ['2026-11-05T12:00:00+08:00', 'WEEKDAY', false],
    ['2026-11-05T14:00:00+08:00', 'WEEKDAY', true],
    ['2026-11-05T18:00:00+08:00', 'WEEKDAY', false],
    ['2026-11-07T09:30:00+08:00', 'WEEKEND', false],
    ['2026-11-08T09:30:00+08:00', 'WEEKEND', false],
    ['2026-10-01T09:30:00+08:00', 'HOLIDAY', false],
    ['2026-10-10T09:30:00+08:00', 'MAKEUP_WORKDAY', true],
    ['2026-11-06T16:30:00Z', 'WEEKEND', false]
  ])('prices %s using the declared local calendar', (at, dayType, peak) => {
    const snapshot = resolvePricingAt(calendarPricing, new Date(at))!;
    expect(snapshot.pricingDayType).toBe(dayType);
    expect(snapshot.inputPer1k).toBe(peak ? '0.002' : '0.001');
    expect(snapshot.outputPer1k).toBe(peak ? '0.008' : '0.004');
    expect(snapshot.timeOfDayPricing).toBeUndefined();
    expect(
      computeCostPicos(snapshot, {
        promptTokens: 1000,
        completionTokens: 1000,
        totalTokens: 2000,
        implicitCacheHitTokens: 500
      })?.picos
    ).toBe(peak ? 9_020_000_000n : 4_510_000_000n);
    expect(calendarPricing.timeOfDayPricing.version).toBe(2);
  });

  it('refuses dates outside the verified calendar instead of guessing holidays', () => {
    for (const at of ['2025-12-31T23:59:59+08:00', '2027-01-01T00:00:00+08:00'])
      expect(() => resolvePricingAt(calendarPricing, new Date(at))).toThrow('calendar');
  });

  it('rejects inconsistent calendars and unsupported day rules even off-peak', () => {
    const schedule = calendarPricing.timeOfDayPricing;
    for (const calendar of [
      undefined,
      { ...schedule.calendar, from: '2026-02-30' },
      { ...schedule.calendar, through: '2025-12-31' },
      { ...schedule.calendar, holidays: ['2027-01-01'] },
      { ...schedule.calendar, holidays: ['2026-10-10'] },
      { ...schedule.calendar, makeupWorkdays: ['bad-date'] }
    ])
      expect(() =>
        resolvePricingAt(
          { ...calendarPricing, timeOfDayPricing: { ...schedule, calendar } },
          new Date('2026-11-05T00:00:00+08:00')
        )
      ).toThrow();
    for (const dayTypes of [[], ['UNKNOWN'], ['WEEKDAY', 'UNKNOWN'], 'WEEKDAY'])
      expect(() =>
        resolvePricingAt(
          {
            ...calendarPricing,
            timeOfDayPricing: { ...schedule, bands: [{ ...schedule.bands[0], dayTypes }] }
          },
          new Date('2026-11-05T00:00:00+08:00')
        )
      ).toThrow();
  });

  it('never silently ignores day restrictions in a version 1 schedule', () => {
    expect(() =>
      resolvePricingAt(
        {
          ...calendarPricing,
          timeOfDayPricing: { ...calendarPricing.timeOfDayPricing, version: 1 }
        },
        new Date('2026-11-07T09:30:00+08:00')
      )
    ).toThrow();
  });

  it('allows same-hour bands for disjoint dayTypes while still rejecting overlaps on a shared dayType', () => {
    const multiDayTypePricing = {
      ...calendarPricing,
      timeOfDayPricing: {
        ...calendarPricing.timeOfDayPricing,
        bands: [
          {
            dayTypes: ['WEEKDAY', 'MAKEUP_WORKDAY'],
            start: '09:00',
            end: '12:00',
            prices: { inputPer1k: '0.002', outputPer1k: '0.008' }
          },
          {
            dayTypes: ['WEEKEND', 'HOLIDAY'],
            start: '09:00',
            end: '12:00',
            prices: { inputPer1k: '0.0005', outputPer1k: '0.002' }
          }
        ]
      }
    };
    const weekday = resolvePricingAt(multiDayTypePricing, new Date('2026-11-05T10:00:00+08:00'))!;
    expect(weekday.pricingDayType).toBe('WEEKDAY');
    expect(weekday.inputPer1k).toBe('0.002');

    const weekend = resolvePricingAt(multiDayTypePricing, new Date('2026-11-07T10:00:00+08:00'))!;
    expect(weekend.pricingDayType).toBe('WEEKEND');
    expect(weekend.inputPer1k).toBe('0.0005');

    const holiday = resolvePricingAt(multiDayTypePricing, new Date('2026-10-01T10:00:00+08:00'))!;
    expect(holiday.pricingDayType).toBe('HOLIDAY');
    expect(holiday.inputPer1k).toBe('0.0005');

    const overlappingSharedDayType = {
      ...calendarPricing,
      timeOfDayPricing: {
        ...calendarPricing.timeOfDayPricing,
        bands: [
          {
            dayTypes: ['WEEKDAY'],
            start: '09:00',
            end: '12:00',
            prices: { inputPer1k: '0.002' }
          },
          {
            dayTypes: ['WEEKEND'],
            start: '10:00',
            end: '10:30',
            prices: { inputPer1k: '0.0005' }
          },
          {
            dayTypes: ['WEEKDAY'],
            start: '11:00',
            end: '13:00',
            prices: { inputPer1k: '0.003' }
          }
        ]
      }
    };
    expect(() =>
      resolvePricingAt(overlappingSharedDayType, new Date('2026-11-07T10:00:00+08:00'))
    ).toThrow('Invalid time-of-day pricing');
  });
});
