/** The local database refuses a read once 128 are waiting, so a list reads its rows a few at a time. */
const CONCURRENCY = 8;

export async function boundedMap<T, R>(
  items: readonly T[],
  work: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (!failed && next < items.length) {
        const index = next++;
        try {
          results[index] = await work(items[index]!, index);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    })
  );
  return results;
}
