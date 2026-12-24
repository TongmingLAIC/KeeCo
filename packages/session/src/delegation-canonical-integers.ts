/**
 * R22 (EC-06a): sequence/revision values beyond the JS safe-integer range
 * must never silently lose precision through encode, compare or storage.
 *
 * The discipline is enforced at the WRITE boundary of the delegation domain:
 * every seq / epoch-ms / cents value that enters a store method is validated
 * here first, so (a) the watermark comparison (`initiatorSeq <= closed`),
 * the renewal prior-row comparison and the usage amount equality all compare
 * exact integers, and (b) every stored value is within ±2^53−1, which SQLite
 * INTEGER stores exactly and pg's BIGINT round-trips through the safe-read
 * helper below without loss. A non-canonical value is DETERMINISTIC garbage,
 * never a transient failure: the caller surfaces the typed error and re-sends
 * with a canonical value — it is never clamped, rounded or truncated into a
 * row key or watermark.
 *
 * Read side: hand-corrupted rows above the safe range would come back lossy
 * through Number(); readCanonicalInteger refuses them instead of guessing
 * (the pg twins route their BIGINT string parsing through it).
 */

/** Deterministic refusal of a non-canonical integer. */
export class DelegationNonCanonicalIntegerError extends Error {
  constructor(
    message: string,
    readonly field: string,
    readonly detail: string
  ) {
    super(message);
    this.name = 'DelegationNonCanonicalIntegerError';
  }
}

const describeValue = (value: unknown): string => {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'string') return `string ${JSON.stringify(value.slice(0, 40))}`;
  return `${typeof value}`;
};

/**
 * Validate one inbound integer. Accepts ONLY safe integers (no NaN,
 * Infinity, fractional values, numeric strings or values beyond
 * Number.MAX_SAFE_INTEGER) at or above `min`. Returns the value unchanged —
 * the point is the refusal, never a coercion.
 */
export function canonicalInteger(value: unknown, field: string, min: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw new DelegationNonCanonicalIntegerError(
      `delegation integer field ${field} is not a canonical integer >= ${min}`,
      field,
      describeValue(value)
    );
  }
  if (!Number.isSafeInteger(value)) {
    // The R22 case proper: an exactly-representable double (2**60, 2**53)
    // whose storage/comparison would silently lose precision — refuse it,
    // never clamp or round it into a key or watermark.
    throw new DelegationNonCanonicalIntegerError(
      `delegation integer field ${field} exceeds the safe integer range`,
      field,
      describeValue(value)
    );
  }
  return value;
}

/** Lossless-read predicate for callers that refuse rather than throw on the
 *  spot (the authority fence folds it into its 'unreadable' verdict). */
export const isCanonicalInteger = (value: unknown): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Monotonic sequence numbers (initiatorSeq, renewalSeq): non-negative. */
export const canonicalSeq = (value: unknown, field: string): number =>
  canonicalInteger(value, field, 0);

/** Epoch-milliseconds deadlines/timestamps: non-negative, safe. */
export const canonicalEpochMs = (value: unknown, field: string): number =>
  canonicalInteger(value, field, 0);

/** Money in cents: non-negative, safe (BIGINT columns stay within ±2^53−1). */
export const canonicalAmountCents = (value: unknown, field: string): number =>
  canonicalInteger(value, field, 0);

/**
 * Lossless read of a persisted integer (pg returns BIGINT as string, NULL as
 * null). A row whose value cannot round-trip as a safe integer is corrupt —
 * refuse it instead of returning a silently rounded comparison key.
 */
export function readCanonicalInteger(value: unknown, field: string): number {
  if (value === null || value === undefined) return 0;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new DelegationNonCanonicalIntegerError(
      `persisted delegation integer ${field} is outside the lossless read range`,
      field,
      describeValue(value)
    );
  }
  return parsed;
}
