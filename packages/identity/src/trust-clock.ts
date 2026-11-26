import type { SqliteOwnerDatabase, SqliteOwnerStatement } from './account-store-sqlite.js';

/**
 * The identity trust clock (H14). Each deadline decision uses the latest of
 * wall time, the floor persisted by trust writes, and this handle's previous
 * samples and observed expiries, even when a checkpoint failed to persist. A device
 * whose wall clock rolls back therefore cannot
 * un-expire a previously judged credential, revive an observed-expired
 * invitation, resurrect an observed-expired lease/route, or stretch a cached
 * authorization past its hard deadline.
 *
 * Pure steady-state polls remain `SELECT`-only. Ordinary trust writes advance
 * the floor via `trustFloorBump(effective)`, while authoritative expiry reads
 * ratchet only when a previously uncovered deadline `d` satisfies
 * `persistedFloor < d <= effective`, persisting `max(d)` atomically. Wholly unobserved
 * elapsed intervals still require re-verification or trusted time.
 */

export interface EffectiveTrustTime {
  now: string;
  floor: string;
  /** May lag floor after an expiry checkpoint failed to persist. */
  persistedFloor?: string;
  /** The monotonic time to use for deadline comparisons. */
  effective: string;
}

const sampledHighWater = new WeakMap<SqliteOwnerDatabase, string>();
const observedExpiryFloor = new WeakMap<SqliteOwnerDatabase, string>();
const lastKnownPersistedFloor = new WeakMap<SqliteOwnerDatabase, string>();

function rememberPersistedFloor(db: SqliteOwnerDatabase, floor: string): string {
  const known = lastKnownPersistedFloor.get(db) ?? '';
  if (floor <= known) return known;
  lastKnownPersistedFloor.set(db, floor);
  return floor;
}

export function observedFloorMs(db: SqliteOwnerDatabase): number {
  return Math.max(
    ...[lastKnownPersistedFloor, observedExpiryFloor, sampledHighWater].map((floors) => {
      const ms = Date.parse(floors.get(db) ?? '');
      return Number.isFinite(ms) ? ms : -Infinity;
    })
  );
}

/** Sample the wall clock without querying SQLite or advancing the persisted floor. */
export function sampleTrustNowMs(db: SqliteOwnerDatabase, wallMs: number): number {
  const iso = new Date(wallMs).toISOString();
  if (iso > (sampledHighWater.get(db) ?? '')) sampledHighWater.set(db, iso);
  return Math.max(wallMs, observedFloorMs(db));
}

export function hasPendingFloorCheckpoint(db: SqliteOwnerDatabase): boolean {
  return (observedExpiryFloor.get(db) ?? '') > (lastKnownPersistedFloor.get(db) ?? '');
}

export async function effectiveTrustNow(
  db: SqliteOwnerDatabase,
  now: () => Date
): Promise<EffectiveTrustTime> {
  const wall = now().toISOString();
  const row = (await db.query('SELECT floor FROM identity_trust_clock WHERE singleton=1')).rows[0];
  const persisted = rememberPersistedFloor(db, row ? String(row['floor']) : '');
  const observed = observedExpiryFloor.get(db) ?? '';
  const floor = persisted > observed ? persisted : observed;
  const previousSample = sampledHighWater.get(db) ?? '';
  const current = floor > wall ? floor : wall;
  const effective = previousSample > current ? previousSample : current;
  sampledHighWater.set(db, effective);
  return { now: wall, floor, persistedFloor: persisted, effective };
}

/** Statement that ratchets the floor upward only when `effective` exceeds `floor`. */
export function trustFloorBump(effective: string): SqliteOwnerStatement {
  return {
    sql: 'INSERT INTO identity_trust_clock(singleton,floor) VALUES (1,?) ON CONFLICT(singleton) DO UPDATE SET floor=excluded.floor WHERE excluded.floor>identity_trust_clock.floor',
    params: [effective]
  };
}

/**
 * Commit at most one conditional floor bump for the largest observed expired
 * deadline, including any observation whose earlier checkpoint failed.
 * Returns the affected row count (`0` or `1`).
 */
export async function checkpointObservedExpiries(
  db: SqliteOwnerDatabase,
  trustTime: Pick<EffectiveTrustTime, 'floor' | 'persistedFloor' | 'effective'>,
  deadlines: readonly (string | null | undefined)[]
): Promise<number> {
  let targetFloor = observedExpiryFloor.get(db) ?? '';
  for (const value of deadlines) {
    if (typeof value !== 'string') continue;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) continue;
    const iso = new Date(ms).toISOString();
    if (iso <= trustTime.effective && iso > targetFloor) targetFloor = iso;
  }
  if (targetFloor) observedExpiryFloor.set(db, targetFloor);
  const known = lastKnownPersistedFloor.get(db) ?? '';
  const sampledFloor = trustTime.persistedFloor ?? trustTime.floor;
  if (targetFloor <= known || targetFloor <= sampledFloor) return 0;
  const results = await db.transaction([trustFloorBump(targetFloor)]);
  rememberPersistedFloor(db, targetFloor);
  return Number(results[0]?.changes ?? 0);
}
