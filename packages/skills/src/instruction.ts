import {
  MAX_SKILL_ENTRY_BYTES,
  MAX_SKILL_ASSET_BYTES,
  validAssetPath,
  SKILL_MANIFEST_SCHEMA_V2,
  canonicalSkillManifest,
  instructionAsset,
  sha256Digest,
  type CanonicalManifestResult,
  type SkillAssetEntry,
  type SkillManifest
} from './manifest.js';
import { SkillError } from './types.js';
import type { SkillRevisionRecord } from './types.js';

/**
 * E01 round-7 — the byte stream a skill read consumes. `next` pulls one
 * chunk; `close` is the CONFIRMED release of the underlying byte read: it
 * resolves only when the byte-IO owner has actually released its resource,
 * is repeat-safe, and REJECTS when the release itself fails (a release
 * failure is never reported as success). Cancellation is carried to the
 * owner through the open context's signal — a hung pull cannot outlive it.
 */
export interface SkillArtifactByteStream {
  next(): Promise<IteratorResult<Uint8Array>>;
  close(): Promise<void>;
}

/**
 * E01 round-8 — a cleanup responsibility that OUTLIVES the read's own
 * settlement. When the guard fires (cancel/deadline) while an owner is still
 * holding a resource — a late-opening reader, or a close that has not
 * confirmed within the read's bound — the read settles at once but NEVER
 * abandons the resource: the takeover keeps releasing it, and this watch
 * makes that ongoing responsibility observable instead of pretending the
 * timeout itself released anything. `settled` resolves exactly once and
 * never rejects.
 */
export interface SkillReadCleanupWatch {
  /** What resource is being released after the read settled. */
  readonly resource: string;
  /** The tracked release outcome — `released: false` keeps the failure visible. */
  readonly settled: Promise<{ released: boolean; failure?: string }>;
}

/**
 * E01 round-6 — the skills domain's NARROW byte-read port. A v2 revision's
 * entry document is content-addressed by digest, but a digest alone is not
 * authorization: bytes are only read through a resource PROOF — this
 * tenant's own live artifact record for that digest. The port never accepts
 * a caller-supplied blob key, and the artifacts plane keeps content-addressed
 * physical dedup ACROSS tenants while every logical reference is authorized
 * by its own tenant's row.
 */
export interface SkillArtifactAccess {
  /**
   * The tenant's own LIVE (available) artifact record proving the bytes for a
   * content digest, or null when this tenant holds no such proof — even if
   * identical bytes exist under another tenant.
   */
  liveArtifactByDigest(
    tenantId: string,
    contentDigest: string
  ): Promise<{
    artifactId: string;
    digest: string | null;
    sizeBytes: number;
    status: string;
  } | null>;
  /**
   * Open the bytes BY the tenant-scoped record id; never by raw blob key.
   * Round-7: the open carries the read's cancellation signal so the byte-IO
   * owner can interrupt a pending pull, and the returned stream's close()
   * confirms the release. The stream only listens to the signal — closing a
   * read never aborts the caller's (long-lived, run-scoped) signal.
   */
  openArtifact(
    tenantId: string,
    artifactId: string,
    context?: { signal?: AbortSignal }
  ): Promise<SkillArtifactByteStream>;
}

/** Everything a consumer needs from one verified entry-document read. */
export interface SkillInstructionDocument {
  /** The verified bytes, decoded; exactly what the digests cover. */
  text: string;
  entry: SkillAssetEntry;
  manifestDigest: string;
  schemaVersion: string;
  /** Ordinary tenant artifact proof, or null for inline/original external container reads. */
  artifactId: string | null;
}

const isTrustedRevision = (
  tenantId: string,
  revision: SkillRevisionRecord
): SkillRevisionRecord | null => (revision.tenantId === tenantId ? revision : null);

/**
 * E01 round-7 — wall-clock bound for one instruction read (proof + open +
 * byte pull). A read whose owner stops making progress is refused as
 * `skill_read_timeout` instead of hanging the consumer forever.
 */
export const SKILL_READ_DEADLINE_MS = 10_000;

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The read's OWN guard (E01 round-7, hardened in round-8). Resources are
 * split explicitly:
 * - BORROWED: the caller's signal — the guard only listens (never aborts it,
 *   so a read ending itself cannot fabricate a persistent Run cancel) and the
 *   listener is always removed;
 * - OWNED by this read: the composed controller, the deadline timer and the
 *   abort-race listener — every one of them is released exactly once in the
 *   read's finally, on every exit path.
 *
 * Round-8: the FIRST termination cause is LOCKED at the moment the guard
 * fires. A caller cancel followed by the deadline timer (or the reverse)
 * never rewrites history — later cleanup failures attach to the outcome
 * without replacing the primary cause.
 */
interface ReadGuard {
  readonly signal: AbortSignal;
  /** The locked FIRST cause; null while the guard has not fired. */
  readonly cause: () => 'canceled' | 'deadline' | null;
  readonly release: () => void;
}

function guardRead(signal: AbortSignal | undefined, deadlineMs: number): ReadGuard {
  const controller = new AbortController();
  let firstCause: 'canceled' | 'deadline' | null = null;
  const fire = (cause: 'canceled' | 'deadline') => {
    if (firstCause === null) firstCause = cause;
    controller.abort();
  };
  if (signal?.aborted) fire('canceled');
  const timer = setTimeout(() => fire('deadline'), deadlineMs);
  const onAbort = () => fire('canceled');
  if (signal && !signal.aborted) signal.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    cause: () => firstCause,
    release() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  };
}

const interruptCode = (guard: ReadGuard): 'skill_read_canceled' | 'skill_read_timeout' =>
  guard.cause() === 'deadline' ? 'skill_read_timeout' : 'skill_read_canceled';

const interruptWord = (guard: ReadGuard): string =>
  guard.cause() === 'deadline' ? 'cut off by its deadline' : 'canceled';

function interruptError(
  entry: SkillAssetEntry,
  revision: SkillRevisionRecord,
  guard: ReadGuard,
  where: string
): SkillError {
  return new SkillError(
    interruptCode(guard),
    `the read of ${entry.path} (revision ${revision.id}) was ${interruptWord(guard)} ${where}`
  );
}

/**
 * Round-8 — races one owner wait (proof/open/close) against the read's guard.
 * The loser is never silently discarded: `late` carries the work's own
 * settlement even after the guard won, so a resource the owner hands over
 * past the bound can be TAKEN OVER and released instead of abandoned.
 */
interface BoundedOutcome<T> {
  kind: 'value' | 'error' | 'guard';
  value?: T;
  error?: unknown;
  /** The work's own eventual settlement, observed on every path (never unhandled). */
  late: Promise<PromiseSettledResult<T>>;
}

async function awaitBounded<T>(work: Promise<T>, guard: ReadGuard): Promise<BoundedOutcome<T>> {
  const late = work.then(
    (value): PromiseSettledResult<T> => ({ status: 'fulfilled', value }),
    (error): PromiseSettledResult<T> => ({ status: 'rejected', reason: error })
  );
  let onGuardAbort: (() => void) | null = null;
  const guardFired = guard.signal.aborted
    ? Promise.resolve(true)
    : new Promise<boolean>((resolve) => {
        onGuardAbort = () => resolve(true);
        guard.signal.addEventListener('abort', onGuardAbort, { once: true });
      });
  try {
    const winner = await Promise.race([late, guardFired.then(() => null)]);
    if (winner !== null) {
      return winner.status === 'fulfilled'
        ? { kind: 'value', value: winner.value, late }
        : { kind: 'error', error: winner.reason, late };
    }
    return { kind: 'guard', late };
  } finally {
    if (onGuardAbort) guard.signal.removeEventListener('abort', onGuardAbort);
  }
}

/**
 * Reads a revision's entry instruction document through the domain's
 * authorization rule (E01 round-6, cancellation hardened in rounds 7–8):
 *
 * 1. the revision must belong to THIS tenant, be ready and unrevoked, and its
 *    stored manifest must re-canonicalize to the sealed digest;
 * 2. v1 renders the inline template and digest-matches it;
 * 3. v2 resolves the entry digest to THIS tenant's live artifact record
 *    (tenant + record status + declared size all verified), then reads the
 *    bytes with BOTH limits enforced IN FLIGHT — the manifest's declared
 *    sizeBytes and MAX_SKILL_ENTRY_BYTES: exceeding either ends the pull at
 *    once instead of buffering it whole;
 * 4. the collected bytes must match the declared size AND their sha256 must
 *    equal the sealed entry digest before anything is returned;
 * 5. cancellation and the deadline are REAL and bound the WHOLE read
 *    (round-8): the proof, the open, every pending pull AND the confirmed
 *    release all race the guard — a slow or faulting owner cannot hold the
 *    read past its bound on any path. A resource the owner resolves after
 *    the bound is taken over and released (observable through the error's
 *    cleanup watch), never race-and-discarded;
 * 6. once a reader is obtained the read OWNS it: every exit — including the
 *    open-returns-while-aborted race — awaits or explicitly tracks its
 *    release; a close that cannot confirm within the bound is reported
 *    UNCONFIRMED (the bytes are refused, the release stays tracked) instead
 *    of timing out and then claiming success;
 * 7. the FIRST termination cause is locked (caller cancel vs deadline);
 *    later cleanup failures attach without replacing it;
 * 8. a canceled / deadline-cut read propagates to the consumer as a
 *    first-class error (skill_read_canceled / skill_read_timeout).
 *
 * Missing proof, drifted declarations, or failing bytes refuse with
 * skill_bytes_missing — 'ready' metadata never substitutes for authorized,
 * verified bytes.
 */
/**
 * B07/V92: a pinned read must return exactly the SEALED bytes. The domain
 * re-verified the manifest against its own sealed digest and the entry bytes
 * against the manifest's content digest above; this final check ties both to
 * the pin the caller sealed — any drift refuses instead of serving content
 * the run never accepted.
 */
function verifyPinnedInstruction(
  pinned: { manifestDigest: string; entryContentDigest: string } | null,
  document: SkillInstructionDocument,
  revision: SkillRevisionRecord
): SkillInstructionDocument {
  if (!pinned) return document;
  if (
    document.manifestDigest !== pinned.manifestDigest ||
    document.entry.contentDigest !== pinned.entryContentDigest
  )
    throw new SkillError(
      'skill_bytes_missing',
      `skill revision ${revision.id} bytes no longer match the sealed pin digests; refusing instead of serving drifted content`
    );
  return document;
}

export async function readInstructionDocument(input: {
  path?: string;
  tenantId: string;
  revision: SkillRevisionRecord;
  /** Required for v2 (asset closure) reads; v1 renders from the manifest. */
  artifacts?: SkillArtifactAccess;
  signal?: AbortSignal;
  /** Per-read deadline override; defaults to SKILL_READ_DEADLINE_MS. */
  deadlineMs?: number;
  /**
   * B07/V92 freeze-the-pin: a SEALED pin's expected digests. When present
   * the read serves the FROZEN bytes of a since-revoked revision —
   * revocation is a flag flip, the bytes are immutable, and the final
   * digest equality IS the freeze proof. Drifted bytes still refuse; a
   * non-pinned read keeps refusing revoked revisions outright.
   */
  pinned?: { manifestDigest: string; entryContentDigest: string };
}): Promise<SkillInstructionDocument> {
  const { tenantId, revision } = input;
  if (revision.externalSource != null)
    throw new SkillError(
      'skill_bytes_missing',
      'External revision requires its original encrypted source reader'
    );
  const artifacts = input.artifacts ?? null;
  const pinned = input.pinned ?? null;
  if (revision.tenantId !== tenantId || !isTrustedRevision(tenantId, revision))
    throw new SkillError(
      'revision_not_found',
      `skill revision ${revision.id} does not belong to tenant ${tenantId}`
    );
  if (revision.revoked && !pinned)
    throw new SkillError(
      'skill_revoked',
      `skill revision ${revision.id} is revoked; its instruction bytes are not readable`
    );
  if (revision.manifest === null || revision.manifestDigest === null)
    throw new SkillError(
      'skill_bytes_missing',
      `skill revision ${revision.id} stores no canonical manifest to verify instruction bytes against`
    );
  // A pinned read proves the freeze by digests alone; metadata status is a
  // seal-time concern, not a byte-availability fact.
  if (!pinned && revision.status !== 'ready')
    throw new SkillError(
      'skill_bytes_missing',
      `skill revision ${revision.id} is not resolved to verifiable bytes`
    );
  let canonical: CanonicalManifestResult;
  try {
    canonical = canonicalSkillManifest(revision.manifest as SkillManifest);
  } catch {
    throw new SkillError(
      'skill_bytes_missing',
      `skill revision ${revision.id} stores a non-canonical manifest; refusing unverifiable instruction bytes`
    );
  }
  if (canonical.digest !== revision.manifestDigest)
    throw new SkillError(
      'skill_bytes_missing',
      `skill revision ${revision.id} manifest no longer matches its sealed digest`
    );
  const entry = instructionAsset(canonical.manifest);
  if (!entry)
    throw new SkillError(
      'skill_bytes_missing',
      `skill revision ${revision.id} manifest carries no entry instruction asset`
    );

  if (input.path && input.path !== entry.path) {
    if (!validAssetPath(input.path) || !/^(references|scripts)\//.test(input.path))
      throw new SkillError(
        'skill_bytes_missing',
        'Only manifest references/ or scripts/ assets may be read.'
      );
    if (
      pinned &&
      (canonical.digest !== pinned.manifestDigest ||
        entry.contentDigest !== pinned.entryContentDigest)
    )
      throw new SkillError(
        'skill_bytes_missing',
        'Skill asset closure differs from the sealed pin.'
      );
    const asset = canonical.manifest.assets?.find(
      (item) => item.path === input.path && item.kind !== 'instruction'
    );
    if (!asset || !artifacts)
      throw new SkillError('skill_bytes_missing', 'The pinned asset is unavailable.');
    const guard = guardRead(input.signal, input.deadlineMs ?? SKILL_READ_DEADLINE_MS);
    try {
      return await readEntryBytes(
        tenantId,
        revision,
        asset,
        artifacts,
        canonical.digest,
        guard,
        MAX_SKILL_ASSET_BYTES
      );
    } finally {
      guard.release();
    }
  }

  // E01 round-7: from here on the read owns its guard — the caller's signal
  // is only listened to, and every owned resource (timer, listeners) is
  // released exactly once on every exit below.
  const guard = guardRead(input.signal, input.deadlineMs ?? SKILL_READ_DEADLINE_MS);
  try {
    if (guard.signal.aborted)
      throw interruptError(entry, revision, guard, 'before any byte was read');
    if (canonical.manifest.instructionTemplate !== undefined) {
      const text = canonical.manifest.instructionTemplate ?? '';
      if (sha256Digest(text) !== entry.contentDigest)
        throw new SkillError(
          'skill_bytes_missing',
          `skill revision ${revision.id} inline template does not match its sealed digest`
        );
      return verifyPinnedInstruction(
        pinned,
        {
          text,
          entry,
          manifestDigest: canonical.digest,
          schemaVersion: canonical.schemaVersion,
          artifactId: null
        },
        revision
      );
    }
    // v2 needs the byte port: without it the read fails closed (legacy
    // assemblies keep the v1 template path above).
    if (!artifacts)
      throw new SkillError(
        'skill_bytes_missing',
        `the skills service has no artifact byte port assembled; v2 instruction bytes of revision ${revision.id} cannot be read — a content digest alone authorizes nothing`
      );
    return verifyPinnedInstruction(
      pinned,
      await readEntryBytes(tenantId, revision, entry, artifacts, canonical.digest, guard),
      revision
    );
  } finally {
    guard.release();
  }
}

/**
 * The v2 byte phase (E01 round-7, bounded end-to-end in round-8). The
 * proof, the open and the close are each raced against the guard — no owner
 * wait is exempt from the read's overall bound. The pull loop races every
 * pending `next()` the same way. When the guard fires mid-wait the read
 * settles at once; resources the owner still owes (a late-opening reader, an
 * unconfirmed close) are TAKEN OVER, not abandoned, and their release stays
 * observable on the thrown error's cleanup watch. Once the open hands over a
 * reader this function owns it on every exit path — including the
 * open-returns-while-aborted race, which enters the same confirmed-release
 * block instead of throwing past it.
 */
async function readEntryBytes(
  tenantId: string,
  revision: SkillRevisionRecord,
  entry: SkillAssetEntry,
  artifacts: SkillArtifactAccess,
  manifestDigest: string,
  guard: ReadGuard,
  byteLimit = MAX_SKILL_ENTRY_BYTES
): Promise<SkillInstructionDocument> {
  // ---- proof, bounded by the overall deadline (round-8) ----
  // The proof query is an in-process metadata lookup: its result has no byte
  // resource to release, but a slow authority still cannot stretch the read
  // past its bound — the race refuses the read the moment the guard fires.
  const proofBounded = await awaitBounded(
    artifacts.liveArtifactByDigest(tenantId, entry.contentDigest),
    guard
  );
  if (proofBounded.kind === 'guard')
    throw interruptError(entry, revision, guard, 'while proving the entry bytes');
  if (proofBounded.kind === 'error')
    throw new SkillError(
      'skill_bytes_missing',
      `artifact authority failed while proving entry bytes of revision ${revision.id}: ${describeError(proofBounded.error)}`
    );
  const proof = proofBounded.value!;
  if (!proof)
    throw new SkillError(
      'skill_bytes_missing',
      `entry bytes ${entry.path} of revision ${revision.id} have no available artifact record in this tenant; a content digest alone authorizes nothing`
    );
  if (proof.digest !== entry.contentDigest || proof.status !== 'available')
    throw new SkillError(
      'skill_bytes_missing',
      `the artifact record proving ${entry.path} of revision ${revision.id} no longer matches its digest/status`
    );
  if (proof.sizeBytes !== entry.sizeBytes)
    throw new SkillError(
      'skill_bytes_missing',
      `entry ${entry.path} of revision ${revision.id} declares ${entry.sizeBytes} bytes but the proven artifact holds ${proof.sizeBytes}; refusing declared/actual drift`
    );

  // ---- open, bounded and taken over when late (round-8) ----
  // The open carries the guard's signal to the byte-IO owner. If the guard
  // fires first, the read settles at once; an owner that STILL hands over a
  // reader afterwards is not raced-and-discarded — the takeover closes it
  // and keeps that release observable.
  const openBounded = await awaitBounded(
    artifacts.openArtifact(tenantId, proof.artifactId, { signal: guard.signal }),
    guard
  );
  if (openBounded.kind === 'guard') {
    const refused = interruptError(entry, revision, guard, 'while opening the entry bytes');
    refused.cleanup = {
      resource: `late-opened byte reader of ${entry.path} (revision ${revision.id}, artifact ${proof.artifactId})`,
      settled: openBounded.late.then((result) => {
        if (result.status === 'rejected') {
          // The owner refused the open past the bound: its own rejection is
          // the recovery evidence — nothing was handed over.
          return { released: true, failure: describeError(result.reason) };
        }
        return result.value.close().then(
          () => ({ released: true }) as { released: boolean; failure?: string },
          (failure) => ({ released: false, failure: describeError(failure) })
        );
      })
    };
    throw refused;
  }
  if (openBounded.kind === 'error') {
    // An open that fails BECAUSE the read was canceled keeps the locked
    // cause (round-8); only a genuine owner failure is a bytes refusal.
    if (guard.cause() !== null)
      throw interruptError(entry, revision, guard, 'while opening the entry bytes');
    throw new SkillError(
      'skill_bytes_missing',
      `entry bytes ${entry.path} of revision ${revision.id} could not be opened through the tenant's artifact record: ${describeError(openBounded.error)}`
    );
  }
  const stream = openBounded.value!;

  // In-flight limits: the declared size and the domain cap BOTH bound the
  // read; crossing either ends the pull at once (no buffering the whole blob
  // first).
  const limit = Math.min(entry.sizeBytes, byteLimit);
  const parts: Uint8Array[] = [];
  let sizeBytes = 0;
  let exceeded = false;
  let interrupted = false;
  // The abort race: resolves the moment the guard fires. It exists so a
  // blocked owner cannot outlive the cancel — the read settles here, then the
  // release handling below CONFIRMS or explicitly tracks the close (this is
  // not a race-and-abandon: the abandoned pull's settlement is consumed by
  // the release handling, never by the read's outcome).
  let settleAbort: ((outcome: 'aborted') => void) | null = null;
  const aborted = new Promise<'aborted'>((resolve) => {
    settleAbort = resolve;
  });
  const onGuardAbort = () => settleAbort?.('aborted');
  if (guard.signal.aborted) onGuardAbort();
  else guard.signal.addEventListener('abort', onGuardAbort, { once: true });
  type PullOutcome =
    { kind: 'chunk'; result: IteratorResult<Uint8Array> } | { kind: 'error'; error: unknown };
  const wrapPull = (pull: Promise<IteratorResult<Uint8Array>>): Promise<PullOutcome> =>
    pull.then(
      (result): PullOutcome => ({ kind: 'chunk', result }),
      (error): PullOutcome => ({ kind: 'error', error })
    );
  let failure: unknown = null;
  try {
    while (true) {
      if (guard.signal.aborted) {
        interrupted = true;
        break;
      }
      const outcome = await Promise.race([wrapPull(stream.next()), aborted]);
      if (outcome === 'aborted') {
        interrupted = true;
        break;
      }
      if (outcome.kind === 'error') {
        failure = new SkillError(
          'skill_bytes_missing',
          `reading entry bytes ${entry.path} of revision ${revision.id} failed: ${describeError(outcome.error)}`
        );
        break;
      }
      if (outcome.result.done) break;
      // A byte delivered after the guard fired is late: dropped unread,
      // never accumulated.
      if (guard.signal.aborted) {
        interrupted = true;
        break;
      }
      parts.push(outcome.result.value);
      sizeBytes += outcome.result.value.byteLength;
      if (sizeBytes > limit) {
        exceeded = true;
        break;
      }
    }
  } catch (error) {
    failure = error;
  } finally {
    guard.signal.removeEventListener('abort', onGuardAbort);
    settleAbort = null;
  }

  // ---- release: confirmed, bounded, never faked (round-8) ----
  // The reader is owned from the moment the open handed it over: EVERY exit
  // path below either confirms the close or explicitly reports it
  // unconfirmed while keeping the release tracked. A close that lands after
  // the guard fired can never turn the read back into a success — the bytes
  // are refused and the (still pending) release stays observable.
  let closeFailure: unknown = null;
  let closeUnconfirmed = false;
  let closeWatch: SkillReadCleanupWatch | null = null;
  const closeBounded = await awaitBounded(stream.close(), guard);
  if (closeBounded.kind === 'guard') {
    closeUnconfirmed = true;
    closeWatch = {
      resource: `byte source of ${entry.path} (revision ${revision.id})`,
      settled: closeBounded.late.then((result): { released: boolean; failure?: string } =>
        result.status === 'rejected'
          ? { released: false, failure: describeError(result.reason) }
          : { released: true }
      )
    };
  } else if (closeBounded.kind === 'error') {
    closeFailure = closeBounded.error;
  }
  if (closeUnconfirmed) {
    // Locked first cause stays primary (round-8); the unconfirmed release is
    // attached, never swallowed and never faked as released.
    const unconfirmed =
      '; its byte source release did not confirm within the read bound and stays tracked';
    const refused =
      failure instanceof SkillError
        ? new SkillError(failure.code, `${failure.message}${unconfirmed}`)
        : new SkillError(
            interruptCode(guard),
            `the read of ${entry.path} (revision ${revision.id}) was ${interruptWord(guard)} before completion${unconfirmed}`
          );
    refused.cleanup = closeWatch!;
    throw refused;
  }
  if (closeFailure !== null) {
    const code =
      failure instanceof SkillError
        ? failure.code
        : interrupted
          ? interruptCode(guard)
          : 'skill_bytes_missing';
    const base =
      failure !== null
        ? describeError(failure)
        : interrupted
          ? `the read of ${entry.path} (revision ${revision.id}) was ${interruptWord(guard)}, and releasing its byte source failed`
          : `the byte read of ${entry.path} (revision ${revision.id}) succeeded but its release failed`;
    throw new SkillError(code, `${base}: ${describeError(closeFailure)}`);
  }
  if (failure !== null) throw failure;
  if (interrupted)
    throw new SkillError(
      interruptCode(guard),
      `the read of ${entry.path} (revision ${revision.id}) was ${interruptWord(guard)} before completion; the byte source was released`
    );
  if (exceeded)
    throw new SkillError(
      'skill_bytes_missing',
      `entry bytes ${entry.path} of revision ${revision.id} exceed the declared size ${entry.sizeBytes} / domain cap ${byteLimit}; stream aborted at ${sizeBytes} bytes`
    );
  if (sizeBytes !== entry.sizeBytes)
    throw new SkillError(
      'skill_bytes_missing',
      `entry bytes ${entry.path} of revision ${revision.id} ended at ${sizeBytes} bytes, not the declared ${entry.sizeBytes}`
    );
  const bytes = new Uint8Array(sizeBytes);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  if (sha256Digest(bytes) !== entry.contentDigest)
    throw new SkillError(
      'skill_bytes_missing',
      `entry bytes ${entry.path} of revision ${revision.id} do not match the sealed digest`
    );
  return {
    text: new TextDecoder().decode(bytes),
    entry,
    manifestDigest,
    schemaVersion: SKILL_MANIFEST_SCHEMA_V2,
    artifactId: proof.artifactId
  };
}
