import { createHash } from 'node:crypto';
import {
  StorageEngineError,
  defineTable,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import {
  canonical,
  lockProfile,
  type CompositionArtifactPin,
  type LockedProfile,
  type PublishedCompositionRole
} from './bundle.js';

export type { LockedProfile } from './bundle.js';

export type CompositionArtifactVerifier = (pin: CompositionArtifactPin) => Promise<void>;

/** Hash the retained bytes at preparation/publish time, not just the metadata row. */
export function compositionArtifactVerifier(source: {
  open(
    tenantId: string,
    artifactId: string
  ): Promise<{
    record: { digest: string | null; sizeBytes: number };
    stream: AsyncIterable<Uint8Array>;
  }>;
}): CompositionArtifactVerifier {
  return async (pin) => {
    const { record, stream } = await source.open(pin.tenantId, pin.artifactId);
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.byteLength;
      hash.update(chunk);
    }
    if (record.digest !== pin.digest) throw new Error(`Executable artifact ${pin.name} drifted`);
    if (`sha256:${hash.digest('hex')}` !== pin.digest || size !== record.sizeBytes)
      throw new Error(`Executable artifact ${pin.name} bytes changed`);
  };
}

/** The durable admission pointer. Zero means no composition has been published. */
export interface CompositionPublicationHead {
  readonly scope: string;
  readonly generation: number;
  readonly publicationId: string | null;
}

export type CompositionOwnerRole = PublishedCompositionRole;

export interface CompositionOwnerClaim {
  readonly scope: string;
  readonly publicationId: string;
  readonly ownerId: string;
  readonly role: CompositionOwnerRole;
  readonly fence: number;
  readonly leaseExpiresAt: Date;
}

export interface UnconfirmedCompositionOwner extends CompositionOwnerClaim {
  readonly state: 'preparing' | 'active' | 'draining' | 'releasing' | 'release_failed';
}

export interface CompositionPublicationStore {
  /** Immutable insert. An existing ID must have identical bytes. */
  save(profile: LockedProfile): Promise<void>;
  get(publicationId: string): Promise<LockedProfile | null>;
  /** First-save wall-clock timestamp (ISO); null when the id is unknown. */
  savedAt(publicationId: string): Promise<string | null>;
  head(scope: string): Promise<CompositionPublicationHead>;
  /** Claim before preparation. A previous claim must be explicitly released. */
  claim(
    scope: string,
    publicationId: string,
    ownerId: string,
    now: Date,
    ttlMs: number,
    role?: CompositionOwnerRole
  ): Promise<CompositionOwnerClaim>;
  /** Call only after exact bytes and every enabled Cordis Fiber are verified. */
  ready(claim: CompositionOwnerClaim, now: Date): Promise<boolean>;
  /** Close new Run admission while keeping the owner available to finish bound Runs. */
  drain(claim: CompositionOwnerClaim, now: Date): Promise<boolean>;
  renew(claim: CompositionOwnerClaim, now: Date, ttlMs: number): Promise<boolean>;
  /** Atomically fence this owner before disposal; refuse the last owner while Runs need it. */
  beginRelease(claim: CompositionOwnerClaim, now: Date): Promise<boolean>;
  /** Call only after actual resource disposal and a successful beginRelease. */
  released(claim: CompositionOwnerClaim, now: Date): Promise<boolean>;
  releaseFailed(claim: CompositionOwnerClaim): Promise<boolean>;
  isReady(claim: CompositionOwnerClaim, now: Date): Promise<boolean>;
  /** Expired or failed owners whose resource disposal has not been confirmed. */
  unconfirmed(scope: string, now: Date): Promise<readonly UnconfirmedCompositionOwner[]>;
  /** Compare-and-swap: success includes the newly committed generation. */
  publish(
    scope: string,
    expectedGeneration: number,
    publicationId: string,
    verifyArtifact: CompositionArtifactVerifier,
    /** Exact API admission owner, checked beside a live Worker in the pointer transaction. */
    requiredOwner: CompositionOwnerClaim
  ): Promise<CompositionPublicationHead | null>;
}

function cloneProfile(profile: LockedProfile): LockedProfile {
  return structuredClone(profile);
}

/** Recompute the sealed publicationId. */
export function assertPublicationIntegrity(profile: LockedProfile): void {
  if (lockProfile(profile, profile.artifacts).publicationId !== profile.publicationId)
    throw new Error('Composition publication failed integrity validation');
}

function validateScope(scope: string): void {
  if (!scope.trim() || scope.length > 160) throw new Error('Composition scope is invalid');
}

function validateOwner(ownerId: string): void {
  if (!ownerId.trim() || ownerId.length > 160) throw new Error('Composition owner ID is invalid');
}

function validateTtl(ttlMs: number): void {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 300_000)
    throw new Error('Composition owner lease TTL is invalid');
}

type OwnerState = 'preparing' | 'active' | 'draining' | 'releasing' | 'released' | 'release_failed';

interface MemoryOwner {
  claim: CompositionOwnerClaim;
  state: OwnerState;
}

function ownerKey(scope: string, publicationId: string, ownerId: string): string {
  return JSON.stringify([scope, publicationId, ownerId]);
}

/** Same CAS semantics as PostgreSQL; useful for deterministic composition tests. */
export class InMemoryCompositionPublicationStore implements CompositionPublicationStore {
  private readonly profiles = new Map<string, LockedProfile>();
  private readonly firstSavedAt = new Map<string, string>();
  private readonly heads = new Map<string, CompositionPublicationHead>();
  private readonly owners = new Map<string, MemoryOwner>();

  async save(profile: LockedProfile): Promise<void> {
    assertPublicationIntegrity(profile);
    const existing = this.profiles.get(profile.publicationId);
    if (existing && JSON.stringify(existing) !== JSON.stringify(profile))
      throw new Error('Composition publication ID collision');
    // The timestamp of the FIRST save survives identical re-saves, matching
    // the PostgreSQL column whose ON CONFLICT update never touches created_at.
    if (!existing) this.firstSavedAt.set(profile.publicationId, new Date().toISOString());
    this.profiles.set(profile.publicationId, cloneProfile(profile));
  }

  async get(publicationId: string): Promise<LockedProfile | null> {
    const profile = this.profiles.get(publicationId);
    return profile ? cloneProfile(profile) : null;
  }

  async savedAt(publicationId: string): Promise<string | null> {
    return this.firstSavedAt.get(publicationId) ?? null;
  }

  async head(scope: string): Promise<CompositionPublicationHead> {
    validateScope(scope);
    return { ...(this.heads.get(scope) ?? { scope, generation: 0, publicationId: null }) };
  }

  async claim(
    scope: string,
    publicationId: string,
    ownerId: string,
    now: Date,
    ttlMs: number,
    role: CompositionOwnerRole = 'worker'
  ): Promise<CompositionOwnerClaim> {
    validateScope(scope);
    validateOwner(ownerId);
    validateTtl(ttlMs);
    if (!this.profiles.has(publicationId)) throw new Error('Unknown composition publication');
    const key = ownerKey(scope, publicationId, ownerId);
    const previous = this.owners.get(key);
    // A held identity refuses first because it holds resources; only a released one is judged by role.
    if (previous && previous.state !== 'released')
      throw new Error('Composition owner still holds resources');
    if (previous && previous.claim.role !== role)
      throw new Error('Composition owner role cannot change');
    const claim = {
      scope,
      publicationId,
      ownerId,
      role,
      fence: (previous?.claim.fence ?? 0) + 1,
      leaseExpiresAt: new Date(now.getTime() + ttlMs)
    };
    this.owners.set(key, { claim, state: 'preparing' });
    return { ...claim };
  }

  async ready(claim: CompositionOwnerClaim, now: Date): Promise<boolean> {
    const owner = this.owner(claim);
    if (!owner || owner.state !== 'preparing' || owner.claim.leaseExpiresAt <= now) return false;
    owner.state = 'active';
    return true;
  }

  async drain(claim: CompositionOwnerClaim, _now: Date): Promise<boolean> {
    const owner = this.owner(claim);
    if (!owner || owner.state !== 'active') return false;
    owner.state = 'draining';
    return true;
  }

  async renew(claim: CompositionOwnerClaim, now: Date, ttlMs: number): Promise<boolean> {
    validateTtl(ttlMs);
    const owner = this.owner(claim);
    if (
      !owner ||
      !['preparing', 'active', 'draining'].includes(owner.state) ||
      owner.claim.leaseExpiresAt <= now
    )
      return false;
    owner.claim = { ...owner.claim, leaseExpiresAt: new Date(now.getTime() + ttlMs) };
    return true;
  }

  async beginRelease(claim: CompositionOwnerClaim, _now: Date): Promise<boolean> {
    const owner = this.owner(claim);
    if (!owner || !['preparing', 'active', 'draining', 'release_failed'].includes(owner.state))
      return false;
    owner.state = 'releasing';
    return true;
  }

  async released(claim: CompositionOwnerClaim, _now: Date): Promise<boolean> {
    const owner = this.owner(claim);
    if (!owner || owner.state !== 'releasing') return false;
    owner.state = 'released';
    return true;
  }

  async releaseFailed(claim: CompositionOwnerClaim): Promise<boolean> {
    const owner = this.owner(claim);
    if (!owner || !['preparing', 'active', 'draining', 'releasing'].includes(owner.state))
      return false;
    owner.state = 'release_failed';
    return true;
  }

  async isReady(claim: CompositionOwnerClaim, now: Date): Promise<boolean> {
    const owner = this.owner(claim);
    return owner?.state === 'active' && owner.claim.leaseExpiresAt > now;
  }

  async unconfirmed(scope: string, now: Date): Promise<readonly UnconfirmedCompositionOwner[]> {
    validateScope(scope);
    return [...this.owners.values()]
      .filter(
        (owner) =>
          owner.claim.scope === scope &&
          owner.state !== 'released' &&
          (owner.state === 'release_failed' || owner.claim.leaseExpiresAt <= now)
      )
      .map((owner) => ({
        ...owner.claim,
        leaseExpiresAt: new Date(owner.claim.leaseExpiresAt),
        state: owner.state as UnconfirmedCompositionOwner['state']
      }))
      .sort((a, b) => a.leaseExpiresAt.getTime() - b.leaseExpiresAt.getTime());
  }

  private owner(claim: CompositionOwnerClaim): MemoryOwner | undefined {
    const owner = this.owners.get(ownerKey(claim.scope, claim.publicationId, claim.ownerId));
    return owner?.claim.fence === claim.fence && owner.claim.role === claim.role
      ? owner
      : undefined;
  }

  async publish(
    scope: string,
    expectedGeneration: number,
    publicationId: string,
    verifyArtifact: CompositionArtifactVerifier,
    requiredOwner: CompositionOwnerClaim
  ): Promise<CompositionPublicationHead | null> {
    validateScope(scope);
    const profile = this.profiles.get(publicationId);
    if (!profile) throw new Error('Unknown composition publication');
    if (!profile.deployment)
      throw new Error('Published composition requires API and Worker deployment entries');
    for (const pin of profile.artifacts) await verifyArtifact(pin);
    if (
      requiredOwner.scope !== scope ||
      requiredOwner.publicationId !== publicationId ||
      requiredOwner.role !== 'api'
    )
      throw new Error('Published composition has no ready API admission owner');
    if (
      ![...this.owners.values()].some(
        (owner) =>
          owner.claim.scope === scope &&
          owner.claim.publicationId === publicationId &&
          owner.claim.role === 'worker' &&
          owner.state === 'active' &&
          owner.claim.leaseExpiresAt > new Date()
      )
    )
      throw new Error('Published composition has no ready execution owner');
    if (!(await this.isReady(requiredOwner, new Date())))
      throw new Error('Published composition has no ready API admission owner');
    const current = await this.head(scope);
    if (current.generation !== expectedGeneration) return null;
    const next = { scope, generation: expectedGeneration + 1, publicationId };
    this.heads.set(scope, next);
    return { ...next };
  }
}

export const compositionPublicationsTable = defineTable({
  name: 'plugin_composition_publications',
  columns: {
    publication_id: { type: 'text', primaryKey: true },
    profile: { type: 'json' },
    created_at: { type: 'timestamp' }
  }
});

export const compositionArtifactPinsTable = defineTable({
  name: 'plugin_composition_artifact_pins',
  columns: {
    publication_id: { type: 'text' },
    name: { type: 'text' },
    tenant_id: { type: 'text' },
    artifact_id: { type: 'text' },
    digest: { type: 'text' }
  },
  unique: [['publication_id', 'name']]
});

export const compositionHeadsTable = defineTable({
  name: 'plugin_composition_heads',
  columns: {
    scope: { type: 'text', primaryKey: true },
    generation: { type: 'integer' },
    publication_id: { type: 'text' },
    updated_at: { type: 'timestamp' }
  }
});

export const compositionOwnersTable = defineTable({
  name: 'plugin_composition_owners',
  columns: {
    scope: { type: 'text' },
    publication_id: { type: 'text' },
    owner_id: { type: 'text' },
    role: { type: 'text' },
    fence: { type: 'integer' },
    state: { type: 'text' },
    lease_expires_at: { type: 'timestamp' },
    acquired_at: { type: 'timestamp' },
    released_at: { type: 'timestamp', nullable: true }
  },
  unique: [['scope', 'publication_id', 'owner_id']]
});

/** The coordinate key that Run admission against a published composition also holds. */
export const compositionScopeKey = (scope: string): string => `composition-scope:${scope}`;

type Row = Record<string, EngineValue>;

const OWNER = 'scope = ? AND publication_id = ? AND owner_id = ? AND fence = ? AND role = ?';

const ownerParams = (claim: CompositionOwnerClaim): EngineValue[] => [
  claim.scope,
  claim.publicationId,
  claim.ownerId,
  claim.fence,
  claim.role
];

const claimOf = (row: Row): CompositionOwnerClaim => ({
  scope: String(row['scope']),
  publicationId: String(row['publication_id']),
  ownerId: String(row['owner_id']),
  role: String(row['role']) as CompositionOwnerRole,
  fence: Number(row['fence']),
  leaseExpiresAt: new Date(String(row['lease_expires_at']))
});

const after = (now: string, ms: number): string => new Date(Date.parse(now) + ms).toISOString();

/** An engine may normalize stored JSON and reorder its keys, so equality is judged on a canonical form. */
const canonicalProfile = (text: string): string => JSON.stringify(canonical(JSON.parse(text)));

const expectationFailed = (error: unknown): boolean =>
  error instanceof StorageEngineError && error.code === 'engine_expectation_failed';

/**
 * Holds one owner row matching `where` until the transaction ends. Every
 * lease comparison takes the database clock as a parameter, so no host's
 * wall clock expires or revives an owner.
 */
async function holdOwner(
  tx: StorageTransaction,
  where: string,
  params: readonly EngineValue[]
): Promise<boolean> {
  const candidates = await tx.query(
    `SELECT owner_id FROM plugin_composition_owners WHERE ${where}`,
    params
  );
  for (const candidate of candidates.rows) {
    try {
      await tx.guard([
        {
          sql: `SELECT owner_id FROM plugin_composition_owners WHERE ${where} AND owner_id = ?`,
          params: [...params, candidate['owner_id']!],
          expectRows: 1
        }
      ]);
      return true;
    } catch (error) {
      if (!expectationFailed(error)) throw error;
    }
  }
  return false;
}

/** The single published generation per scope, with fenced owner leases judged by the database clock. */
export class SqlCompositionPublicationStore implements CompositionPublicationStore {
  constructor(private readonly engine: StorageEngine) {}

  async save(profile: LockedProfile): Promise<void> {
    assertPublicationIntegrity(profile);
    const body = JSON.stringify(profile);
    await this.engine.transact(async (tx) => {
      for (const pin of profile.artifacts)
        try {
          await tx.guard([
            {
              sql: `SELECT id FROM artifacts
                WHERE id = ? AND tenant_id = ? AND digest = ? AND status = 'available'
                  AND blob_key IS NOT NULL`,
              params: [pin.artifactId, pin.tenantId, pin.digest],
              expectRows: 1
            }
          ]);
        } catch (error) {
          if (!expectationFailed(error)) throw error;
          throw new Error(`Executable artifact ${pin.name} is unavailable or has changed`, {
            cause: error
          });
        }
      await tx.query(
        `INSERT INTO plugin_composition_publications (publication_id, profile, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT (publication_id) DO NOTHING`,
        [profile.publicationId, body, await tx.now()]
      );
      const stored = (
        await tx.query(
          'SELECT profile FROM plugin_composition_publications WHERE publication_id = ?',
          [profile.publicationId]
        )
      ).rows[0];
      if (!stored || canonicalProfile(String(stored['profile'])) !== canonicalProfile(body))
        throw new Error('Composition publication ID collision');
      for (const pin of profile.artifacts)
        await tx.query(
          `INSERT INTO plugin_composition_artifact_pins
             (publication_id, name, tenant_id, artifact_id, digest)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (publication_id, name) DO NOTHING`,
          [profile.publicationId, pin.name, pin.tenantId, pin.artifactId, pin.digest]
        );
    });
  }

  async get(publicationId: string): Promise<LockedProfile | null> {
    const row = (
      await this.engine.query(
        'SELECT publication_id, profile FROM plugin_composition_publications WHERE publication_id = ?',
        [publicationId]
      )
    ).rows[0];
    if (!row) return null;
    const profile = JSON.parse(String(row['profile'])) as LockedProfile;
    if (profile.publicationId !== String(row['publication_id']))
      throw new Error('Stored composition publication ID drift');
    assertPublicationIntegrity(profile);
    const pins = (
      await this.engine.query(
        `SELECT name, tenant_id, artifact_id, digest FROM plugin_composition_artifact_pins
          WHERE publication_id = ? ORDER BY name`,
        [publicationId]
      )
    ).rows;
    const expectedPins = new Map(profile.artifacts.map((pin) => [pin.name, pin]));
    if (
      pins.length !== profile.artifacts.length ||
      pins.some((pin) => {
        const expected = expectedPins.get(String(pin['name']));
        return (
          !expected ||
          String(pin['name']) !== expected.name ||
          String(pin['tenant_id']) !== expected.tenantId ||
          String(pin['artifact_id']) !== expected.artifactId ||
          String(pin['digest']) !== expected.digest
        );
      })
    )
      throw new Error('Stored composition artifact pins drifted from the publication');
    return profile;
  }

  async savedAt(publicationId: string): Promise<string | null> {
    const row = (
      await this.engine.query(
        'SELECT created_at FROM plugin_composition_publications WHERE publication_id = ?',
        [publicationId]
      )
    ).rows[0];
    return row ? String(row['created_at']) : null;
  }

  async head(scope: string): Promise<CompositionPublicationHead> {
    validateScope(scope);
    const row = (
      await this.engine.query(
        'SELECT scope, generation, publication_id FROM plugin_composition_heads WHERE scope = ?',
        [scope]
      )
    ).rows[0];
    return row
      ? {
          scope: String(row['scope']),
          generation: Number(row['generation']),
          publicationId: String(row['publication_id'])
        }
      : { scope, generation: 0, publicationId: null };
  }

  async claim(
    scope: string,
    publicationId: string,
    ownerId: string,
    _now: Date,
    ttlMs: number,
    role: CompositionOwnerRole = 'worker'
  ): Promise<CompositionOwnerClaim> {
    validateScope(scope);
    validateOwner(ownerId);
    validateTtl(ttlMs);
    return this.engine.transact(async (tx) => {
      const known = await tx.query(
        'SELECT publication_id FROM plugin_composition_publications WHERE publication_id = ?',
        [publicationId]
      );
      if (known.rows.length !== 1) throw new Error('Unknown composition publication');
      const now = await tx.now();
      const row = (
        await tx.query(
          `INSERT INTO plugin_composition_owners
             (scope, publication_id, owner_id, role, fence, state, lease_expires_at, acquired_at)
           VALUES (?, ?, ?, ?, 1, 'preparing', ?, ?)
           ON CONFLICT (scope, publication_id, owner_id) DO UPDATE
             SET fence = plugin_composition_owners.fence + 1,
                 state = 'preparing',
                 lease_expires_at = excluded.lease_expires_at,
                 acquired_at = excluded.acquired_at,
                 released_at = NULL
           WHERE plugin_composition_owners.state = 'released'
             AND plugin_composition_owners.role = excluded.role
           RETURNING scope, publication_id, owner_id, role, fence, lease_expires_at`,
          [scope, publicationId, ownerId, role, after(now, ttlMs), now]
        )
      ).rows[0];
      if (row) return claimOf(row);
      const existing = (
        await tx.query(
          `SELECT role, state FROM plugin_composition_owners
            WHERE scope = ? AND publication_id = ? AND owner_id = ?`,
          [scope, publicationId, ownerId]
        )
      ).rows[0];
      if (existing && String(existing['state']) !== 'released')
        throw new Error('Composition owner still holds resources');
      if (existing && String(existing['role']) !== role)
        throw new Error('Composition owner role cannot change');
      throw new Error('Composition owner still holds resources');
    });
  }

  async ready(claim: CompositionOwnerClaim, _now: Date): Promise<boolean> {
    return this.engine.transact(
      async (tx) =>
        (
          await tx.query(
            `UPDATE plugin_composition_owners SET state = 'active'
              WHERE ${OWNER} AND state = 'preparing' AND lease_expires_at > ?`,
            [...ownerParams(claim), await tx.now()]
          )
        ).changes === 1
    );
  }

  async drain(claim: CompositionOwnerClaim, _now: Date): Promise<boolean> {
    const result = await this.engine.query(
      `UPDATE plugin_composition_owners SET state = 'draining' WHERE ${OWNER} AND state = 'active'`,
      ownerParams(claim)
    );
    return result.changes === 1;
  }

  async renew(claim: CompositionOwnerClaim, _now: Date, ttlMs: number): Promise<boolean> {
    validateTtl(ttlMs);
    return this.engine.transact(async (tx) => {
      const now = await tx.now();
      const result = await tx.query(
        `UPDATE plugin_composition_owners SET lease_expires_at = ?
          WHERE ${OWNER} AND state IN ('preparing', 'active', 'draining')
            AND lease_expires_at > ?`,
        [after(now, ttlMs), ...ownerParams(claim), now]
      );
      return result.changes === 1;
    });
  }

  async beginRelease(claim: CompositionOwnerClaim, _now: Date): Promise<boolean> {
    return this.engine.coordinate(compositionScopeKey(claim.scope), () =>
      this.engine.transact(async (tx) => {
        // Run admission and publication hold this lock, so no Run binds to
        // the publication while the decision below is made.
        await tx.lock(claim.scope);
        const held = await tx.query(
          `UPDATE plugin_composition_owners SET state = state
            WHERE ${OWNER} AND state IN ('preparing', 'active', 'draining', 'release_failed')`,
          ownerParams(claim)
        );
        if (held.changes !== 1) return false;
        const state = (
          await tx.query(
            `SELECT state FROM plugin_composition_owners WHERE ${OWNER}`,
            ownerParams(claim)
          )
        ).rows[0]?.['state'];
        // API owns admission, not execution of a bound Run. A preparing owner
        // never served one; both may release after local requests quiesce.
        if (claim.role !== 'api' && state !== 'preparing') {
          const bound = await tx.query(
            `SELECT id FROM agent_runs
              WHERE composition_publication_id = ?
                AND (composition_scope = ? OR composition_scope IS NULL)
                AND status IN ('pending', 'running', 'canceling')
              LIMIT 1`,
            [claim.publicationId, claim.scope]
          );
          if (
            bound.rows.length > 0 &&
            !(await holdOwner(
              tx,
              `scope = ? AND publication_id = ? AND role = ? AND state = 'active'
                AND lease_expires_at > ? AND (owner_id <> ? OR fence <> ?)`,
              [
                claim.scope,
                claim.publicationId,
                claim.role,
                await tx.now(),
                claim.ownerId,
                claim.fence
              ]
            ))
          )
            return false;
        }
        const result = await tx.query(
          `UPDATE plugin_composition_owners SET state = 'releasing' WHERE ${OWNER}`,
          ownerParams(claim)
        );
        return result.changes === 1;
      })
    );
  }

  async released(claim: CompositionOwnerClaim, _now: Date): Promise<boolean> {
    const result = await this.engine.query(
      `UPDATE plugin_composition_owners SET state = 'released', released_at = ?
        WHERE ${OWNER} AND state = 'releasing'`,
      [await this.engine.now(), ...ownerParams(claim)]
    );
    return result.changes === 1;
  }

  async releaseFailed(claim: CompositionOwnerClaim): Promise<boolean> {
    const result = await this.engine.query(
      `UPDATE plugin_composition_owners SET state = 'release_failed'
        WHERE ${OWNER} AND state IN ('preparing', 'active', 'draining', 'releasing')`,
      ownerParams(claim)
    );
    return result.changes === 1;
  }

  async isReady(claim: CompositionOwnerClaim, _now: Date): Promise<boolean> {
    const now = await this.engine.now();
    const result = await this.engine.query(
      `SELECT owner_id FROM plugin_composition_owners
        WHERE ${OWNER} AND state = 'active' AND lease_expires_at > ?`,
      [...ownerParams(claim), now]
    );
    return result.rows.length === 1;
  }

  async unconfirmed(scope: string, _now: Date): Promise<readonly UnconfirmedCompositionOwner[]> {
    validateScope(scope);
    const now = await this.engine.now();
    const rows = (
      await this.engine.query(
        `SELECT scope, publication_id, owner_id, role, fence, lease_expires_at, state
           FROM plugin_composition_owners
          WHERE scope = ?
            AND state IN ('preparing', 'active', 'draining', 'releasing', 'release_failed')
            AND (state = 'release_failed' OR lease_expires_at <= ?)
          ORDER BY lease_expires_at, owner_id`,
        [scope, now]
      )
    ).rows;
    return rows.map((row) => ({
      ...claimOf(row),
      state: String(row['state']) as UnconfirmedCompositionOwner['state']
    }));
  }

  async publish(
    scope: string,
    expectedGeneration: number,
    publicationId: string,
    verifyArtifact: CompositionArtifactVerifier,
    requiredOwner: CompositionOwnerClaim
  ): Promise<CompositionPublicationHead | null> {
    validateScope(scope);
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0)
      throw new Error('Expected composition generation is invalid');
    const profile = await this.get(publicationId);
    if (!profile) throw new Error('Unknown composition publication');
    if (!profile.deployment)
      throw new Error('Published composition requires API and Worker deployment entries');
    if (
      requiredOwner.scope !== scope ||
      requiredOwner.publicationId !== publicationId ||
      requiredOwner.role !== 'api'
    )
      throw new Error('Published composition has no ready API admission owner');
    for (const pin of profile.artifacts) await verifyArtifact(pin);
    return this.engine.coordinate(compositionScopeKey(scope), () =>
      this.engine.transact(async (tx) => {
        // Run admission takes this lock in its insert transaction; it also
        // fences the absent head row on first publication.
        await tx.lock(scope);
        const now = await tx.now();
        if (
          !(await holdOwner(
            tx,
            `scope = ? AND publication_id = ? AND role = 'worker' AND state = 'active'
              AND lease_expires_at > ?`,
            [scope, publicationId, now]
          ))
        )
          throw new Error('Published composition has no ready execution owner');
        if (
          !(await holdOwner(
            tx,
            `scope = ? AND publication_id = ? AND owner_id = ? AND fence = ? AND role = 'api'
              AND state = 'active' AND lease_expires_at > ?`,
            [scope, publicationId, requiredOwner.ownerId, requiredOwner.fence, now]
          ))
        )
          throw new Error('Published composition has no ready API admission owner');
        if (expectedGeneration === 0) {
          const inserted = await tx.query(
            `INSERT INTO plugin_composition_heads (scope, generation, publication_id, updated_at)
             VALUES (?, 1, ?, ?)
             ON CONFLICT (scope) DO NOTHING`,
            [scope, publicationId, now]
          );
          return inserted.changes === 1 ? { scope, generation: 1, publicationId } : null;
        }
        const updated = await tx.query(
          `UPDATE plugin_composition_heads
              SET generation = generation + 1, publication_id = ?, updated_at = ?
            WHERE scope = ? AND generation = ?`,
          [publicationId, now, scope, expectedGeneration]
        );
        return updated.changes === 1
          ? { scope, generation: expectedGeneration + 1, publicationId }
          : null;
      })
    );
  }
}
