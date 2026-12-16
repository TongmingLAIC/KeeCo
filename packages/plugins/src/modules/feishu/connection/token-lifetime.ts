const MAX_DATE_MS = 8.64e15;

/** Absolute expiry. A positive lifetime that does not fit in a Date is rejected
 * instead of being stored as Infinity, which never compares as expired. */
export function feishuTokenExpiryMs(seconds: number, now: number): number {
  const at = now + seconds * 1000;
  if (!(at <= MAX_DATE_MS)) throw new Error('飞书授权有效期无效，请重试');
  return at;
}
