import type { Composition } from './mount.js';
import type { CompositionOwnerClaim, CompositionPublicationStore } from './publication.js';

/** Fence Run claims before disposing the official Cordis composition. */
export async function disposePublishedComposition(
  store: CompositionPublicationStore,
  claim: CompositionOwnerClaim,
  composition: Pick<Composition, 'dispose'>,
  afterFence?: () => Promise<void>
): Promise<boolean> {
  if (!(await store.beginRelease(claim, new Date()))) return false;
  try {
    await afterFence?.();
    await composition.dispose();
  } catch (cause) {
    try {
      if (!(await store.releaseFailed(claim)))
        throw new Error('Published composition release failure was not recorded', { cause });
    } catch (receiptError) {
      throw new AggregateError(
        [cause, receiptError],
        'Published composition disposal and failure receipt both failed',
        { cause: receiptError }
      );
    }
    throw cause;
  }
  if (!(await store.released(claim, new Date())))
    throw new Error('Published composition disposal completed without a release receipt');
  return true;
}
