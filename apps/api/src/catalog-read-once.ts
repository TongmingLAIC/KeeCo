/** Read an actor-scoped plugin catalog at most once per composition load.
 *
 * Every entry in one session composition resolves against the same
 * actor-scoped catalog projection, and that projection is a full directory
 * recompute per call. The memo returned here lives and dies with the
 * caller's composition scope (one run binding), so admission revalidation
 * on later runs still sees fresh install/config/version state. The first
 * call's arguments win; callers must not mix actors on one memoized reader.
 */
export function readCatalogOnce<TActor, TDocuments>(
  read: (actor: TActor) => Promise<TDocuments>
): (actor: TActor) => Promise<TDocuments> {
  let pending: Promise<TDocuments> | undefined;
  return (actor) => (pending ??= read(actor));
}
