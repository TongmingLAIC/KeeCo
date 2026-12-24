/** PG JSONB equality ignores object key order; the memory twin must too. */
export function canonicalJson(value: unknown): string {
  const normalize = (input: unknown): unknown =>
    Array.isArray(input)
      ? input.map(normalize)
      : input !== null && typeof input === 'object'
        ? Object.fromEntries(
            Object.entries(input)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, entry]) => [key, normalize(entry)])
          )
        : input;
  return JSON.stringify(normalize(value)) ?? 'null';
}
