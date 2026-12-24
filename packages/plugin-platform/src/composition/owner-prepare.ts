import type { KernelPorts } from '@keeco/harness/kernel';
import type { Context } from '@keeco/cordis';
import type { Composition, ReleaseContract } from './mount.js';
import { disposePublishedComposition } from './owner-release.js';
import {
  PublishedPreparationCleanupError,
  preparePublishedComposition,
  type TrustedPublishedModule
} from './prepare.js';
import type {
  CompositionArtifactVerifier,
  CompositionOwnerClaim,
  CompositionOwnerRole,
  CompositionPublicationStore
} from './publication.js';

export interface PreparedCompositionOwner {
  readonly claim: CompositionOwnerClaim;
  readonly composition: Composition;
  /** Mounted fibers by entry id — the single instances consumers read services from. */
  readonly fibers: ReadonlyMap<string, import('@keeco/cordis').Fiber>;
  /** A lost lease is fenced by the store and cannot be revived in this session. */
  readonly leaseLost: boolean;
  /** Call only after the entire execution service using this composition is ready. */
  acknowledgeReady(): Promise<boolean>;
  /** False leaves the composition mounted while its bound Runs still need it. */
  dispose(afterFence?: () => Promise<void>): Promise<boolean>;
}

/** Claim and activate exact compiled code; the caller owns final readiness. */
export async function prepareOwnedPublishedComposition(options: {
  store: CompositionPublicationStore;
  context: Context;
  scope: string;
  publicationId: string;
  ownerId: string;
  role?: CompositionOwnerRole;
  leaseTtlMs: number;
  modules: readonly TrustedPublishedModule[];
  verifyArtifact: CompositionArtifactVerifier;
  bundles?: readonly ReleaseContract[];
  ports?: KernelPorts;
  onLeaseLost?: () => void;
}): Promise<PreparedCompositionOwner> {
  const { store } = options;
  const profile = await store.get(options.publicationId);
  if (!profile) throw new Error('Unknown composition publication');
  const claim = await store.claim(
    options.scope,
    profile.publicationId,
    options.ownerId,
    new Date(),
    options.leaseTtlMs,
    options.role ?? 'worker'
  );
  let leaseLost = false;
  let lastRenewedAt = Date.now();
  const loseLease = () => {
    if (leaseLost) return;
    leaseLost = true;
    options.onLeaseLost?.();
  };
  let stopped = false;
  let renewal: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const intervalMs = Math.max(250, Math.floor(options.leaseTtlMs / 3));
  const schedule = () => {
    if (stopped || leaseLost) return;
    timer = setTimeout(() => {
      renewal = (async () => {
        try {
          if (!(await store.renew(claim, new Date(), options.leaseTtlMs))) {
            loseLease();
          } else lastRenewedAt = Date.now();
        } catch {
          if (Date.now() - lastRenewedAt >= options.leaseTtlMs) loseLease();
          // Transient storage failure is retried. Dispatch still checks the
          // owner row in PostgreSQL, so an uncertain lease grants no work.
        } finally {
          renewal = null;
          schedule();
        }
      })();
    }, intervalMs);
    timer.unref?.();
  };
  const stopRenewal = async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    await renewal;
  };
  schedule();

  let candidate: Awaited<ReturnType<typeof preparePublishedComposition>>;
  try {
    candidate = await preparePublishedComposition(
      options.context,
      profile,
      options.modules,
      options.verifyArtifact,
      options.role ?? 'worker',
      options.bundles,
      options.ports
    );
  } catch (cause) {
    await stopRenewal();
    try {
      if (cause instanceof PublishedPreparationCleanupError) {
        if (!(await store.releaseFailed(claim)))
          throw new Error('Failed composition cleanup was not recorded', { cause });
      } else {
        if (!(await store.beginRelease(claim, new Date())))
          throw new Error('Failed composition claim could not be fenced', { cause });
        if (!(await store.released(claim, new Date())))
          throw new Error('Failed composition claim was not released', { cause });
      }
    } catch (receiptError) {
      throw new AggregateError(
        [cause, receiptError],
        'Published composition preparation and owner recovery both failed',
        { cause: receiptError }
      );
    }
    throw cause;
  }

  let acknowledged = false;
  let acknowledging: Promise<boolean> | null = null;
  let released = false;
  let closing: Promise<boolean> | null = null;
  return {
    claim,
    composition: candidate.composition,
    fibers: candidate.fibers,
    get leaseLost() {
      return leaseLost;
    },
    async acknowledgeReady() {
      if (leaseLost || closing) return false;
      if (acknowledged) return store.isReady(claim, new Date());
      if (acknowledging) return acknowledging;
      acknowledging = store
        .ready(claim, new Date())
        .then((ready) => {
          if (ready) acknowledged = true;
          return ready;
        })
        .finally(() => {
          acknowledging = null;
        });
      return acknowledging;
    },
    dispose(afterFence) {
      if (released) return Promise.resolve(true);
      if (closing) return closing;
      const attempt = (async () => {
        // Once beginRelease fences this owner, renew intentionally returns
        // false. Quiesce the renewer first so slow cleanup cannot look like
        // accidental lease loss and trigger a supervisor restart.
        await stopRenewal();
        const confirmed = await disposePublishedComposition(
          store,
          claim,
          candidate.composition,
          afterFence
        );
        if (confirmed) released = true;
        else {
          // Bound Runs still need the draining owner; keep its lease live
          // until a later disposal attempt can acquire the release fence.
          stopped = false;
          schedule();
        }
        return confirmed;
      })();
      closing = attempt.finally(() => {
        closing = null;
      });
      return closing;
    }
  };
}
