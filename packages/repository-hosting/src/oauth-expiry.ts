const MAX_DATE_MS = 8.64e15;

export class UnrepresentableTokenLifetime extends Error {
  constructor() {
    super('repository token lifetime is not a valid date');
    this.name = 'UnrepresentableTokenLifetime';
  }
}

/** Absolute expiry for a positive safe-integer lifetime. Other values stay
 * unset, matching a response that omitted the field. A lifetime that does not
 * fit in a Date is rejected so it cannot be stored as Infinity. */
export function repositoryOAuthExpiryMs(seconds: unknown, now: number): number | undefined {
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds <= 0)
    return undefined;
  const at = now + seconds * 1000;
  if (!(at <= MAX_DATE_MS)) throw new UnrepresentableTokenLifetime();
  return at;
}
