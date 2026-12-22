/** Preserve stream order up to the last preview that this page replaces.
 * Previews of subsequent messages still follow the events that introduce them. */
export function deliverSessionPoll<T extends { frame: { itemId: string } }>(
  events: readonly { itemId?: string | undefined }[],
  previews: readonly T[],
  preview: (entry: T) => void,
  page: () => void
) {
  const items = new Set(events.map((event) => event?.itemId).filter(Boolean));
  const last = previews.findLastIndex((entry) => items.has(entry?.frame?.itemId));
  let index = 0;
  while (index <= last) preview(previews[index++]!);
  page();
  while (index < previews.length) preview(previews[index++]!);
}
