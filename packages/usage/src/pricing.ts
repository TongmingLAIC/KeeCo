import type { TokenUsage } from './types.js';
import { decimalToPicos, picosToMicros } from './money.js';
import { MonthlyBudgetError } from './budget-error.js';

/**
 * Exact price arithmetic. Prices arrive as strings or numbers in the catalog
 * pricing jsonb (`inputPer1k` / `outputPer1k`, currency units per 1k tokens).
 * They are parsed to nano-units (1e-9) as bigint; costs come out in
 * micro-units (1e-6). No float ever participates.
 */

const NANO = 1_000_000_000n;

function decimalPriceText(value: string | number): string {
  if (typeof value === 'string') return value.trim();
  const text = String(value);
  const marker = text.indexOf('e');
  if (marker < 0) return text;
  const sign = text.startsWith('-') ? '-' : '';
  const [whole = '', fraction = ''] = text.slice(sign.length, marker).split('.');
  const digits = whole + fraction;
  const point = whole.length + Number(text.slice(marker + 1));
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return sign + digits + '0'.repeat(point - digits.length);
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/**
 * Parse a price (string or number) into nano-units. Returns null for absent
 * or malformed values — a price that cannot be parsed must not silently
 * become zero. Numbers are stringified first, so binary float representation
 * error never enters (the catalog writes decimal literals).
 */
export function parsePriceToNanos(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  const text =
    typeof value === 'number' || typeof value === 'string' ? decimalPriceText(value) : '';
  const match = /^([0-9]+)(?:\.([0-9]{1,9}))?$/.exec(text);
  if (!match) return null;
  const whole = BigInt(match[1]!);
  const frac = (match[2] ?? '').padEnd(9, '0').slice(0, 9);
  return whole * NANO + BigInt(frac === '' ? '0' : frac);
}

export function parsePriceToPicos(value: unknown): bigint | null {
  if (value == null) return null;
  if (typeof value !== 'string' && typeof value !== 'number')
    throw new Error('Invalid price for settlement');
  const price = decimalToPicos(decimalPriceText(value));
  if (price < 0n) throw new Error('Invalid price for settlement');
  return price;
}

const scheduledPriceFields = new Set([
  'inputPer1k',
  'outputPer1k',
  'implicitCacheHitPer1k',
  'explicitCacheReadPer1k',
  'cacheCreationPer1k',
  'reasoningOutputPer1k',
  'imageOutputPer1k'
]);

const pricingDayTypes = new Set(['WEEKDAY', 'WEEKEND', 'HOLIDAY', 'MAKEUP_WORKDAY']);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The catalog supplies a bounded, verified calendar; runtime never guesses future holidays. */
function pricingCalendarDay(calendar: unknown, date: string): string {
  const invalid = (): never => {
    throw new Error('Invalid pricing calendar');
  };
  const day = (value: unknown): string => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return invalid();
    const parsed = new Date(`${value}T00:00:00Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value)
      return invalid();
    return value;
  };
  if (!record(calendar)) return invalid();
  const from = day(calendar.from),
    through = day(calendar.through);
  if (from > through) return invalid();
  const dates = (value: unknown) => {
    if (!Array.isArray(value)) return invalid();
    const result = new Set(value.map(day));
    if (result.size !== value.length || [...result].some((d) => d < from || d > through))
      return invalid();
    return result;
  };
  const holidays = dates(calendar.holidays),
    makeup = dates(calendar.makeupWorkdays);
  if ([...holidays].some((d) => makeup.has(d))) return invalid();
  if (date < from || date > through)
    throw new MonthlyBudgetError('billing_calendar_unavailable', 503);
  if (holidays.has(date)) return 'HOLIDAY';
  if (makeup.has(date)) return 'MAKEUP_WORKDAY';
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return weekday === 0 || weekday === 6 ? 'WEEKEND' : 'WEEKDAY';
}

/** Resolve daily price bands once, before dispatch; persist the returned snapshot. */
export function resolvePricingAt(
  pricing: Record<string, unknown> | null,
  at: Date
): Record<string, unknown> | null {
  if (!pricing || pricing.timeOfDayPricing === undefined) return pricing;
  const invalid = (): never => {
    throw new Error('Invalid time-of-day pricing');
  };
  const schedule = pricing.timeOfDayPricing;
  if (
    !record(schedule) ||
    (schedule.version !== 1 && schedule.version !== 2) ||
    typeof schedule.timeZone !== 'string' ||
    !Array.isArray(schedule.bands) ||
    schedule.bands.length === 0 ||
    !Number.isFinite(at.getTime())
  )
    return invalid();
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: schedule.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(at);
  } catch {
    return invalid();
  }
  const minute =
    Number(parts.find((p) => p.type === 'hour')!.value) * 60 +
    Number(parts.find((p) => p.type === 'minute')!.value);
  const date = ['year', 'month', 'day']
    .map((key) => parts.find((p) => p.type === key)!.value)
    .join('-');
  const dayType = schedule.version === 2 ? pricingCalendarDay(schedule.calendar, date) : null;
  if (schedule.version === 1 && schedule.calendar !== undefined) return invalid();
  const boundary = (value: unknown, end: boolean): number => {
    if (end && value === '24:00') return 1440;
    if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return invalid();
    return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
  };
  const bands = schedule.bands
    .map((raw) => {
      if (!record(raw) || !record(raw.prices) || Object.keys(raw.prices).length === 0)
        return invalid();
      let applies = true;
      let dayTypes: readonly string[] = ['*'];
      if (schedule.version === 2) {
        if (
          !Array.isArray(raw.dayTypes) ||
          raw.dayTypes.length === 0 ||
          raw.dayTypes.some((type) => typeof type !== 'string' || !pricingDayTypes.has(type))
        )
          return invalid();
        dayTypes = [...new Set(raw.dayTypes as string[])];
        applies = dayTypes.includes(dayType!);
      } else if (raw.dayTypes !== undefined) return invalid();
      const start = boundary(raw.start, false),
        end = boundary(raw.end, true);
      if (start >= end) return invalid(); // Overnight bands must be split at midnight.
      for (const [field, value] of Object.entries(raw.prices)) {
        if (!scheduledPriceFields.has(field) || parsePriceToPicos(value) === null) return invalid();
      }
      return { start, end, applies, dayTypes, prices: raw.prices };
    })
    .sort((a, b) => a.start - b.start);
  const lastEndByDayType = new Map<string, number>();
  for (const band of bands) {
    for (const type of band.dayTypes) {
      if (band.start < (lastEndByDayType.get(type) ?? -1)) return invalid();
      lastEndByDayType.set(type, band.end);
    }
  }
  const { timeOfDayPricing: _schedule, ...base } = pricing;
  return {
    ...base,
    ...bands.find((band) => band.applies && minute >= band.start && minute < band.end)?.prices,
    pricingResolvedAt: at.toISOString(),
    pricingTimeZone: schedule.timeZone,
    ...(dayType ? { pricingCalendarDate: date, pricingDayType: dayType } : {})
  };
}

/**
 * Cost of one call from the folded pricing jsonb (P03 foldPricing shape).
 * Mirrors legacy cache, creation, reasoning and image settlement. Returns null
 * when no usable price or currency exists: the call is still metered.
 */
export function computeCostMicros(
  pricing: Record<string, unknown> | null | undefined,
  usage: TokenUsage
): { currency: string; micros: bigint } | null {
  const cost = computeCostPicos(pricing, usage);
  return cost ? { currency: cost.currency, micros: picosToMicros(cost.picos) } : null;
}

/** Twelve-place prices, rounded once after summing all token classes. */
export function computeCostPicos(
  pricing: Record<string, unknown> | null | undefined,
  usage: TokenUsage,
  context: { protocol?: string; providerKey?: string } = {}
): { currency: string; picos: bigint } | null {
  if (!pricing) return null;
  if (pricing.timeOfDayPricing !== undefined)
    throw new Error('Time-of-day pricing requires an admission-time snapshot');
  const input = parsePriceToPicos(pricing['inputPer1k']);
  const output = parsePriceToPicos(pricing['outputPer1k']);
  if (input === null && output === null) return null;
  const currency =
    typeof pricing['currency'] === 'string' && pricing['currency']
      ? pricing['currency']
      : typeof pricing['inputCurrency'] === 'string' && pricing['inputCurrency']
        ? pricing['inputCurrency']
        : null;
  if (!currency) return null;
  if (
    ['inputCurrency', 'outputCurrency', 'cacheCurrency'].some(
      (field) =>
        typeof pricing[field] === 'string' && pricing[field] !== '' && pricing[field] !== currency
    )
  )
    throw new Error('Mixed currencies require explicit model pricing conversion');
  const optionalCounts = [
    usage.cacheReadTokens,
    usage.cacheWriteTokens,
    usage.implicitCacheHitTokens,
    usage.explicitCacheReadTokens,
    usage.reasoningTokens,
    usage.outputImageTokens
  ];
  if (
    ![
      usage.promptTokens,
      usage.completionTokens,
      usage.totalTokens,
      ...optionalCounts.filter((n) => n !== undefined)
    ].every((n) => Number.isSafeInteger(n) && n! >= 0)
  ) {
    throw new Error('Invalid token counts for settlement');
  }
  const price = (field: string, fallback = 0n): bigint => {
    const raw = pricing[field];
    if (raw == null) return fallback;
    const parsed = parsePriceToPicos(raw);
    if (parsed === null) throw new Error('Invalid price for settlement');
    return parsed === 0n ? fallback : parsed;
  };
  const inputRate = input ?? 0n;
  const implicitRate = price('implicitCacheHitPer1k', inputRate);
  const explicitRate = price('explicitCacheReadPer1k', implicitRate);
  const creationRate = price('cacheCreationPer1k', inputRate);
  const genericRead = usage.cacheReadTokens ?? 0;
  let implicit = BigInt(
    usage.implicitCacheHitTokens ?? (context.protocol?.startsWith('anthropic.') ? 0 : genericRead)
  );
  let explicit = BigInt(
    usage.explicitCacheReadTokens ?? (context.protocol?.startsWith('anthropic.') ? genericRead : 0)
  );
  const creation = BigInt(usage.cacheWriteTokens ?? 0);
  const prompt = BigInt(usage.promptTokens);
  if (creation === 0n && implicit + explicit > prompt) {
    explicit = (explicit * prompt) / (implicit + explicit);
    implicit = prompt - explicit;
  }
  const uncached =
    prompt > implicit + explicit + creation ? prompt - implicit - explicit - creation : 0n;
  const reasoningRate = price('reasoningOutputPer1k');
  const outputRate =
    context.providerKey?.startsWith('bailian') &&
    (usage.reasoningTokens ?? 0) > 0 &&
    reasoningRate > 0n
      ? reasoningRate
      : (output ?? 0n);
  const picos =
    inputRate * uncached +
    implicitRate * implicit +
    explicitRate * explicit +
    creationRate * creation +
    outputRate * BigInt(usage.completionTokens) +
    price('imageOutputPer1k') * BigInt(usage.outputImageTokens ?? 0);
  return { currency, picos: (picos + 500n) / 1000n };
}

/** Format micro-units as a plain decimal string (e.g. 1234567n → "1.234567"). */
export function formatMicros(micros: bigint): string {
  const negative = micros < 0n;
  const abs = negative ? -micros : micros;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole.toString()}${frac ? `.${frac}` : ''}`;
}
/** Unit prices are authored catalog data, never supplied by the inference caller. */
export function computeUnitCostPicos(
  pricing: Record<string, unknown> | null | undefined,
  measurements: readonly import('@keeco/contracts/model-usage').ModelUnitUsage[],
  protocol?: string
): { currency: string; picos: bigint } | null {
  const seen = new Set<string>();
  for (const measurement of measurements) {
    if (seen.has(measurement.unit)) throw new Error('Duplicate model usage unit');
    seen.add(measurement.unit);
  }
  // Reuse the management page's existing per-protocol pricing contract.
  const inference = pricing?.inferencePricing;
  const configured =
    protocol &&
    inference &&
    typeof inference === 'object' &&
    !Array.isArray(inference) &&
    Object.hasOwn(inference, protocol)
      ? (inference as Record<string, unknown>)[protocol]
      : undefined;
  if (configured && typeof configured === 'object' && !Array.isArray(configured)) {
    const entry = configured as Record<string, unknown>;
    const mapping: Record<string, string> = {
      request: 'request',
      image: 'image',
      input_character: 'character',
      audio_second: 'audio-second',
      video_second: 'video-second',
      search_unit: 'search-unit'
    };
    const unitKey = typeof entry.unit === 'string' ? entry.unit : '';
    const unit = Object.hasOwn(mapping, unitKey) ? mapping[unitKey] : undefined;
    const measured = unit ? measurements.find((value) => value.unit === unit) : undefined;
    const quantity = measured ? parsePriceToPicos(measured.quantity) : null;
    const rate = parsePriceToPicos(entry.pricePerUnit);
    const currency = pricing?.currency ?? pricing?.inputCurrency;
    if (
      !measured ||
      quantity === null ||
      rate === null ||
      typeof currency !== 'string' ||
      !currency
    )
      return null;
    return { currency, picos: (quantity * rate + 500_000_000_000n) / 1_000_000_000_000n };
  }
  if (
    !pricing ||
    typeof pricing.currency !== 'string' ||
    !pricing.currency ||
    !measurements.length ||
    !pricing.units ||
    typeof pricing.units !== 'object' ||
    Array.isArray(pricing.units)
  )
    return null;
  const rates = pricing.units as Record<string, unknown>;
  let numerator = 0n;
  for (const measurement of measurements) {
    const quantity = parsePriceToPicos(measurement.quantity),
      rate = Object.hasOwn(rates, measurement.unit)
        ? parsePriceToPicos(rates[measurement.unit])
        : null;
    if (quantity === null || rate === null) return null;
    numerator += quantity * rate;
  }
  return { currency: pricing.currency, picos: (numerator + 500_000_000_000n) / 1_000_000_000_000n };
}
