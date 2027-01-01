/**
 * M1 local drafts (A05 host side, design E/07).
 *
 * M1's local data is "local default + SQLite + drafts + authorization cache +
 * pending queue". The queue owns writes the user already made; a draft is the
 * opposite case — text the user has NOT submitted. Keeping the two apart is
 * the whole point of this module:
 *
 * - a draft never enters the pending queue by itself and never claims delivery;
 * - a saved draft is one row per target (composer/conversation), replaced by a
 *   version check so two windows cannot silently overwrite each other's text;
 * - drafts expire locally after a retention window; expiring is not a sync
 *   event and never deletes anything the server already has;
 * - the body is bounded, because a draft store that grows without limit turns
 *   a phone's private storage into an unbounded log.
 *
 * The durable store is injected (`drafts-sqlite.ts` is the SQLite one), so the
 * engine is browser-safe and testable without a device.
 */

export interface MobileDraft {
  /** Opaque host label (composer target); the engine never parses it. */
  target: string;
  body: string;
  createdAt: number;
  updatedAt: number;
  /** Monotonic per target; the compare-and-swap token for replaces. */
  version: number;
}

/**
 * What a write is allowed to overwrite:
 * - `create-only` — the target must have no draft (a second writer's row is a
 *   conflict, never a merge);
 * - `version` — compare-and-swap on the version the caller last saw;
 * - `unconditional` — last write wins (used when the caller deliberately did
 *   not read first).
 */
export type MobileDraftGuard =
  { kind: 'create-only' } | { kind: 'version'; version: number } | { kind: 'unconditional' };

/**
 * Durable storage for drafts. `put` reports the compare-and-swap outcome so
 * the engine can answer a conflict instead of throwing a driver taxonomy.
 */
export interface MobileDraftStore {
  list(): Promise<readonly MobileDraft[]>;
  read(target: string): Promise<MobileDraft | null>;
  put(draft: MobileDraft, guard: MobileDraftGuard): Promise<'created' | 'updated' | 'conflict'>;
  remove(target: string): Promise<void>;
  /** Removes drafts whose `updatedAt` is older than `before`; returns how many. */
  prune(before: number): Promise<number>;
}

export type MobileDraftRefusal =
  | 'mobile_draft_invalid_target'
  | 'mobile_draft_empty'
  | 'mobile_draft_too_large'
  | 'mobile_drafts_full'
  | 'mobile_draft_conflict';

export type MobileDraftSaveOutcome =
  | { ok: true; draft: MobileDraft }
  | { ok: false; reason: MobileDraftRefusal; detail: string; currentVersion?: number };

export interface MobileDraftLimits {
  /** Drafts held across all targets. Default 50. */
  maxDrafts?: number;
  /** One draft body. Default 256 KiB (UTF-8 bytes). */
  maxBodyBytes?: number;
  /** Retention after the last edit. Default 30 days. */
  retentionMs?: number;
}

export interface MobileDraftsOptions extends MobileDraftLimits {
  store: MobileDraftStore;
  now: () => number;
}

export interface MobileDrafts {
  /** Reads one draft; a target with no draft is `null`, not an empty string. */
  read(target: string): Promise<MobileDraft | null>;
  list(): Promise<readonly MobileDraft[]>;
  /**
   * Saves text for `target`. `expectedVersion` is the version the caller last
   * saw:
   * - omit it to overwrite unconditionally (a composer saving as the user
   *   types);
   * - pass a number to compare-and-swap — a stale version is a conflict, never
   *   a silent overwrite;
   * - pass `null` to require that no draft exists yet.
   */
  save(input: {
    target: string;
    body: string;
    expectedVersion?: number | null;
  }): Promise<MobileDraftSaveOutcome>;
  /** Removes one draft. An absent target is a no-op, not an error. */
  clear(target: string): Promise<boolean>;
  /** Drops drafts older than the retention window; returns how many went. */
  prune(): Promise<number>;
}

const DEFAULT_MAX_DRAFTS = 50;
const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TARGET_LENGTH = 200;

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

const boundedPositive = (value: number, name: string): number => {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} 必须是正安全整数。`);
  }
  return value;
};

export function createMobileDrafts(options: MobileDraftsOptions): MobileDrafts {
  const { store, now } = options;
  const maxDrafts = boundedPositive(options.maxDrafts ?? DEFAULT_MAX_DRAFTS, 'maxDrafts');
  const maxBodyBytes = boundedPositive(
    options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    'maxBodyBytes'
  );
  const retentionMs = boundedPositive(options.retentionMs ?? DEFAULT_RETENTION_MS, 'retentionMs');

  const write = async (input: {
    target: string;
    body: string;
    expectedVersion?: number | null;
  }): Promise<MobileDraftSaveOutcome> => {
    if (
      typeof input.target !== 'string' ||
      input.target.length === 0 ||
      input.target.length > MAX_TARGET_LENGTH
    ) {
      return {
        ok: false,
        reason: 'mobile_draft_invalid_target',
        detail: `target must be a non-empty string of at most ${MAX_TARGET_LENGTH} characters`
      };
    }
    if (typeof input.body !== 'string' || input.body.length === 0) {
      return {
        ok: false,
        reason: 'mobile_draft_empty',
        detail: 'an empty body is a clear, not a draft; call clear(target)'
      };
    }
    const bytes = utf8Bytes(input.body);
    if (bytes > maxBodyBytes) {
      return {
        ok: false,
        reason: 'mobile_draft_too_large',
        detail: `one draft of ${bytes} bytes exceeds the ${maxBodyBytes}-byte limit`
      };
    }
    const existing = await store.read(input.target);
    const wanted = input.expectedVersion;
    if (existing === null && typeof wanted === 'number') {
      return {
        ok: false,
        reason: 'mobile_draft_conflict',
        detail: `${input.target} has no draft at version ${wanted}`
      };
    }
    if (existing !== null && wanted === null) {
      return {
        ok: false,
        reason: 'mobile_draft_conflict',
        detail: `${input.target} already has a draft at version ${existing.version}`,
        currentVersion: existing.version
      };
    }
    if (existing !== null && typeof wanted === 'number' && existing.version !== wanted) {
      return {
        ok: false,
        reason: 'mobile_draft_conflict',
        detail: `${input.target} moved to version ${existing.version} while editing`,
        currentVersion: existing.version
      };
    }
    if (existing === null) {
      const all = await store.list();
      if (all.length >= maxDrafts) {
        return {
          ok: false,
          reason: 'mobile_drafts_full',
          detail: `drafts hold ${all.length} of ${maxDrafts} targets; clear one before adding another`
        };
      }
    }
    const at = now();
    const draft: MobileDraft = {
      target: input.target,
      body: input.body,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
      version: (existing?.version ?? 0) + 1
    };
    const guard: MobileDraftGuard =
      existing === null
        ? { kind: 'create-only' }
        : typeof wanted === 'number'
          ? { kind: 'version', version: wanted }
          : { kind: 'unconditional' };
    const outcome = await store.put(draft, guard);
    if (outcome === 'conflict') {
      const current = await store.read(input.target);
      return {
        ok: false,
        reason: 'mobile_draft_conflict',
        detail: `${input.target} changed while saving; reload the draft and retry`,
        ...(current === null ? {} : { currentVersion: current.version })
      };
    }
    return { ok: true, draft };
  };

  return {
    read(target) {
      return store.read(target);
    },
    list() {
      return store.list();
    },
    save: write,
    async clear(target) {
      const existing = await store.read(target);
      if (existing === null) return false;
      await store.remove(target);
      return true;
    },
    prune() {
      return store.prune(now() - retentionMs);
    }
  };
}

/**
 * One-line state for a draft row. A draft is local text: it is never labelled
 * "sending"/"sent", because nothing in this module talks to a server.
 */
export function mobileDraftLabel(_draft: MobileDraft): { label: string; tone: 'pending' } {
  return { label: '草稿（未提交）', tone: 'pending' };
}
