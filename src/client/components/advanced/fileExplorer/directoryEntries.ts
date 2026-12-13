export interface ExplorerEntry {
  key: string;
  name: string;
  ariaLabel?: string;
  /** Human-readable location for truncated names; never an entity key. */
  pathLabel?: string;
  folder: boolean;
  sizeBytes?: number | null;
  mediaType?: string;
  badge?: string;
  badgeLabel?: string;
  /** Reference entries cannot participate in filesystem mutations or transfers. */
  readOnly?: boolean;
}
export interface ExplorerDirectory<T> {
  entries: T[];
  notice?: string;
  nextCursor?: string;
}
export type DirectoryLoader<T> = (
  parent: T | null,
  signal: AbortSignal,
  cursor?: string
) => Promise<ExplorerDirectory<T>>;

export function appendDirectoryPage<T extends ExplorerEntry>(
  current: ExplorerDirectory<T>,
  page: ExplorerDirectory<T>
): ExplorerDirectory<T> {
  const entries = new Map(current.entries.map((entry) => [entry.key, entry]));
  for (const entry of page.entries) entries.set(entry.key, entry);
  return { ...page, entries: [...entries.values()] };
}

export async function reloadDirectory<T extends ExplorerEntry>(
  load: DirectoryLoader<T>,
  parent: T | null,
  signal: AbortSignal,
  previousLength = 0
): Promise<ExplorerDirectory<T>> {
  let result = await load(parent, signal);
  while (!signal.aborted && result.nextCursor && result.entries.length < previousLength) {
    const next = await load(parent, signal, result.nextCursor);
    if (next.nextCursor === result.nextCursor) break;
    result = appendDirectoryPage(result, next);
  }
  return result;
}
