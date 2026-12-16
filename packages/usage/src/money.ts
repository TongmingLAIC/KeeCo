/** Fixed 12-decimal currency units, matching the production ledger exactly.
 * Inputs must be decimal strings: passing a JS number would lose precision
 * before validation. No truncation and no floating-point arithmetic.
 */
export function decimalToPicos(value: string): bigint {
  const match = /^(-?)(\d+)(?:\.(\d{1,12}))?$/.exec(value);
  if (!match) throw new Error('Amount must be a decimal string with at most 12 fractional digits');
  const amount = BigInt(match[2]!) * 1_000_000_000_000n + BigInt((match[3] ?? '').padEnd(12, '0'));
  return match[1] ? -amount : amount;
}

export function formatPicos(value: bigint): string {
  const magnitude = value < 0n ? -value : value;
  return `${value < 0n ? '-' : ''}${magnitude / 1_000_000_000_000n}.${(magnitude % 1_000_000_000_000n).toString().padStart(12, '0')}`;
}

/** Compatibility display projection only; do not use micros for settlement. */
export function picosToMicros(value: bigint): bigint {
  const magnitude = value < 0n ? -value : value;
  const rounded = (magnitude + 500_000n) / 1_000_000n;
  return value < 0n ? -rounded : rounded;
}

export function reportedCosts(rows: readonly { currency: string; costDecimal: string }[]) {
  const sums = new Map<string, bigint>();
  for (const { currency, costDecimal } of rows) {
    sums.set(currency, (sums.get(currency) ?? 0n) + decimalToPicos(costDecimal));
  }
  return [...sums].map(([currency, total]) => ({ currency, costDecimal: formatPicos(total) }));
}
