/** Absolute expiry. A positive lifetime that does not fit in a Date is rejected
 * instead of being stored as Infinity, which never compares as expired. */
export function feishuTokenExpiryMs(seconds: unknown, now: number): number {
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds <= 0)
    throw new Error('飞书授权有效期无效，请重试');
  const at = now + seconds * 1000;
  if (!Number.isFinite(new Date(at).getTime())) throw new Error('飞书授权有效期无效，请重试');
  return at;
}
