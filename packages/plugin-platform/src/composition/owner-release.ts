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
        throw new Error('已发布组合的释放失败未被记录。', { cause });
    } catch (receiptError) {
      throw new AggregateError([cause, receiptError], '已发布组合的销毁与失败回执均失败。', {
        cause: receiptError
      });
    }
    throw cause;
  }
  if (!(await store.released(claim, new Date())))
    throw new Error('已发布组合的销毁完成但没有释放回执。');
  return true;
}
