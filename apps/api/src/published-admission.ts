import type {
  Composition,
  CompositionArtifactVerifier,
  CompositionEntry,
  CompositionOwnerClaim,
  CompositionPublicationStore,
  LockedProfile,
  TrustedPublishedCode
} from '@keeco/plugins';
import { verifyMountedPublishedComposition } from '@keeco/plugins';

export interface MountedPublishedApiAdmission {
  readonly claim: CompositionOwnerClaim;
  ownerFor(scope: string, publicationId: string): Promise<CompositionOwnerClaim | null>;
  /** Fastify has stopped HTTP admission before this fences the owner. */
  beginClose(): Promise<void>;
  /** Write the receipt only after the app's actual resources have settled. */
  confirmClose(released: boolean): Promise<void>;
}

/** The already mounted API Loader is the candidate; no second Fiber is created. */
export async function prepareMountedPublishedApiAdmission(options: {
  store: CompositionPublicationStore;
  profile: LockedProfile;
  mountedEntries: readonly CompositionEntry[];
  composition: Pick<Composition, 'snapshot'>;
  modules: readonly TrustedPublishedCode[];
  verifyArtifact: CompositionArtifactVerifier;
  scope: string;
  ownerId: string;
  leaseTtlMs: number;
  onLeaseLost?: () => void;
}): Promise<MountedPublishedApiAdmission> {
  await verifyMountedPublishedComposition(
    options.profile,
    options.mountedEntries,
    options.composition,
    options.modules,
    options.verifyArtifact,
    'api'
  );
  const claim = await options.store.claim(
    options.scope,
    options.profile.publicationId,
    options.ownerId,
    new Date(),
    options.leaseTtlMs,
    'api'
  );
  try {
    if (!(await options.store.ready(claim, new Date())))
      throw new Error('Published API owner lost its lease before readiness');
  } catch (cause) {
    try {
      if (!(await options.store.beginRelease(claim, new Date())))
        throw new Error('Failed API claim could not be fenced', { cause });
      if (!(await options.store.released(claim, new Date())))
        throw new Error('Failed API claim was not released', { cause });
    } catch (cleanupError) {
      throw new AggregateError([cause, cleanupError], 'Published API preparation cleanup failed', {
        cause: cleanupError
      });
    }
    throw cause;
  }

  let leaseLost = false;
  let lastRenewedAt = Date.now();
  const loseLease = () => {
    if (leaseLost) return;
    leaseLost = true;
    options.onLeaseLost?.();
  };
  let closing = false;
  let draining = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let renewal: Promise<void> | null = null;
  let beginClose: Promise<void> | null = null;
  let receipt: Promise<void> | null = null;
  const intervalMs = Math.max(250, Math.floor(options.leaseTtlMs / 3));
  const healthy = () => {
    const rows = options.composition.snapshot('publication');
    return (
      rows.length === options.mountedEntries.length &&
      rows.every((row, index) => {
        const entry = options.mountedEntries[index];
        return (
          entry && row.id === entry.id && row.name === entry.name && row.active === !entry.disabled
        );
      })
    );
  };
  const schedule = () => {
    if (closing || leaseLost) return;
    timer = setTimeout(() => {
      renewal = (async () => {
        try {
          if (!healthy() && !draining) {
            if (await options.store.drain(claim, new Date())) draining = true;
          }
          if (!(await options.store.renew(claim, new Date(), options.leaseTtlMs))) loseLease();
          else lastRenewedAt = Date.now();
        } catch {
          if (Date.now() - lastRenewedAt >= options.leaseTtlMs) loseLease();
          // A transient read does not authorize admission; RunStore still
          // checks the persisted owner inside each submission transaction.
        } finally {
          renewal = null;
          schedule();
        }
      })();
    }, intervalMs);
    timer.unref?.();
  };
  schedule();

  return {
    claim,
    async ownerFor(scope, publicationId) {
      if (
        closing ||
        draining ||
        leaseLost ||
        !healthy() ||
        scope !== claim.scope ||
        publicationId !== claim.publicationId
      )
        return null;
      return (await options.store.isReady(claim, new Date())) ? claim : null;
    },
    beginClose() {
      if (beginClose) return beginClose;
      closing = true;
      if (timer) clearTimeout(timer);
      beginClose = (async () => {
        await renewal;
        if (!draining) await options.store.drain(claim, new Date());
        if (!(await options.store.beginRelease(claim, new Date())))
          throw new Error('Published API owner could not enter release');
      })();
      return beginClose;
    },
    confirmClose(released) {
      if (receipt) return receipt;
      receipt = (async () => {
        if (released) {
          await beginClose;
          if (!(await options.store.released(claim, new Date())))
            throw new Error('Published API owner cleanup receipt was not accepted');
        } else if (!(await options.store.releaseFailed(claim))) {
          throw new Error('Published API owner cleanup failure was not recorded');
        }
      })();
      return receipt;
    }
  };
}
