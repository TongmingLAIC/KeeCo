const MAX_DATE_MS = 8.64e15;

/** Absolute refresh expiry. A missing or unusable lifetime stays unset.
 * A positive finite lifetime that does not fit in a Date is rejected: storing
 * Infinity would never compare as expired. */
export function githubRefreshExpiryMs(seconds: unknown, now: number): number | undefined {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  const at = now + seconds * 1000;
  if (!(at <= MAX_DATE_MS)) throw new Error('github 授权结果的刷新有效期无效');
  return at;
}
