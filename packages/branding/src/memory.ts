import type {
  BrandingAuditEntry,
  BrandingAuditWriter,
  BrandingHostResolver,
  BrandingStore,
  BrandingTransactor,
  BrandingTx,
  UpdateProfileCommand
} from './ports.js';
import {
  BrandingError,
  defaultProfile,
  type Asset,
  type AssetMetadata,
  type AssetSlot,
  type Profile
} from './types.js';

/**
 * In-memory Branding persistence for tests and the no-database profile.
 * Semantics mirror the PostgreSQL store: per-host profile rows, per-host
 * (slot) asset rows, revision increments, and not-found for missing rows.
 * Known hosts model the login-host foreign key: assets may only land on a
 * host the login-host authority recognizes.
 *
 * Transactions are real copy-on-write scopes: writes passed a MemoryBrandingTx
 * are staged and only applied at commit, so a mid-transaction failure (for
 * example a throwing audit writer) leaves rows, revisions and audit entries
 * untouched, and no reader observes staged state before commit.
 */

interface HostRow {
  profile: Profile;
  assets: Map<AssetSlot, Asset>;
}

export interface InMemoryBrandingSeed {
  hostId: string;
  /** Fields layered over the built-in default profile (like a migration seed). */
  overrides?: Partial<Omit<Profile, 'assets'>>;
}

const cloneProfile = (profile: Profile): Profile => ({
  ...profile,
  loginStoryLines: [...profile.loginStoryLines],
  assets: Object.fromEntries(
    (Object.entries(profile.assets) as [AssetSlot, AssetMetadata][]).map(([slot, meta]) => [
      slot,
      { ...meta }
    ])
  )
});

const profileNotFound = (): BrandingError =>
  new BrandingError('not_found', 'branding_profile_not_found', '未找到品牌配置。');
const assetNotFound = (): BrandingError =>
  new BrandingError('not_found', 'branding_asset_not_found', '未找到该品牌资源。');
const hostConflict = (): BrandingError =>
  new BrandingError('conflict', 'branding_host_unavailable', '该品牌宿主不存在。');

/**
 * Staged transaction mirroring BEGIN/COMMIT/ROLLBACK: staged operations run
 * in order at commit and are dropped on discard. Using it after settlement
 * is a programming error, not a domain failure.
 */
export class MemoryBrandingTx implements BrandingTx {
  readonly brandingTx = 'branding-tx';
  private readonly ops: (() => void)[] = [];
  private settled = false;

  stage(op: () => void): void {
    if (this.settled) throw new Error('memory branding transaction already settled');
    this.ops.push(op);
  }

  commit(): void {
    if (this.settled) throw new Error('memory branding transaction already settled');
    this.settled = true;
    for (const op of this.ops) op();
  }

  discard(): void {
    if (this.settled) throw new Error('memory branding transaction already settled');
    this.settled = true;
    this.ops.length = 0;
  }
}

function requireMemoryTx(tx: BrandingTx): MemoryBrandingTx {
  if (!(tx instanceof MemoryBrandingTx)) {
    throw new Error('foreign transaction handle passed to the in-memory branding store');
  }
  return tx;
}

export class InMemoryBrandingStore implements BrandingStore {
  private readonly knownHosts = new Set<string>();
  private readonly profiles = new Map<string, HostRow>();
  private readonly now: () => Date;

  constructor(seeds: InMemoryBrandingSeed[] = [], now: () => Date = () => new Date()) {
    this.now = now;
    for (const seed of seeds) this.seedHost(seed);
  }

  /** Register a host without a stored profile row (login-host authority analog). */
  registerHost(hostId: string): void {
    this.knownHosts.add(hostId);
  }

  private seedHost(seed: InMemoryBrandingSeed): void {
    this.knownHosts.add(seed.hostId);
    this.profiles.set(seed.hostId, {
      profile: cloneProfile({ ...defaultProfile(this.now()), ...seed.overrides }),
      assets: new Map()
    });
  }

  async getProfile(hostId: string): Promise<Profile> {
    const row = this.profiles.get(hostId);
    if (!row) throw profileNotFound();
    return cloneProfile({ ...row.profile, assets: this.assetMetadata(row) });
  }

  async updateProfile(
    hostId: string,
    command: UpdateProfileCommand,
    _actorId: string,
    tx?: BrandingTx
  ): Promise<Profile> {
    const row = this.profiles.get(hostId);
    if (!row) throw profileNotFound();
    const next: Profile = {
      ...row.profile,
      ...command,
      revision: row.profile.revision + 1,
      updatedAt: this.now()
    };
    if (tx === undefined) {
      row.profile = next;
    } else {
      requireMemoryTx(tx).stage(() => {
        row.profile = next;
      });
    }
    return cloneProfile({ ...next, assets: this.assetMetadata(row) });
  }

  async getAsset(hostId: string, slot: AssetSlot): Promise<Asset> {
    const asset = this.profiles.get(hostId)?.assets.get(slot);
    if (!asset) throw assetNotFound();
    return { ...asset, content: asset.content.slice() };
  }

  async putAsset(
    hostId: string,
    asset: Asset,
    _actorId: string,
    tx?: BrandingTx
  ): Promise<AssetMetadata> {
    if (!this.knownHosts.has(hostId)) throw hostConflict();
    const existingRow = this.profiles.get(hostId);
    const row: HostRow = existingRow ?? {
      profile: cloneProfile(defaultProfile(this.now())),
      assets: new Map()
    };
    const revision = (row.assets.get(asset.slot)?.revision ?? 0) + 1;
    const updatedAt = this.now();
    const stored: Asset = {
      ...asset,
      content: asset.content.slice(),
      revision,
      updatedAt
    };
    const apply = () => {
      if (existingRow === undefined) this.profiles.set(hostId, row);
      row.assets.set(asset.slot, stored);
    };
    if (tx === undefined) {
      apply();
    } else {
      requireMemoryTx(tx).stage(apply);
    }
    return {
      slot: asset.slot,
      contentType: asset.contentType,
      byteSize: asset.byteSize,
      revision,
      updatedAt
    };
  }

  async deleteAsset(hostId: string, slot: AssetSlot, tx?: BrandingTx): Promise<void> {
    const row = this.profiles.get(hostId);
    if (!row?.assets.has(slot)) throw assetNotFound();
    const apply = () => {
      row.assets.delete(slot);
    };
    if (tx === undefined) {
      apply();
    } else {
      requireMemoryTx(tx).stage(apply);
    }
  }

  private assetMetadata(row: HostRow): Partial<Record<AssetSlot, AssetMetadata>> {
    const assets: Partial<Record<AssetSlot, AssetMetadata>> = {};
    for (const [slot, asset] of row.assets) {
      assets[slot] = {
        slot: asset.slot,
        contentType: asset.contentType,
        byteSize: asset.byteSize,
        revision: asset.revision,
        updatedAt: asset.updatedAt
      };
    }
    return assets;
  }
}

/**
 * In-memory transaction: work runs serialized (later transactions observe
 * earlier commits), staged writes apply only when the work resolves, and a
 * rejection discards them — the same commit/rollback boundary as PostgreSQL.
 */
export class MemoryBrandingTransactor implements BrandingTransactor {
  private tail: Promise<unknown> = Promise.resolve();

  within<T>(work: (tx: BrandingTx) => Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      const scope = new MemoryBrandingTx();
      try {
        const result = await work(scope);
        scope.commit();
        return result;
      } catch (error) {
        scope.discard();
        throw error;
      }
    });
    this.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}

/** In-memory audit sink; staged on a transaction, applied at commit. */
export class InMemoryBrandingAuditLog implements BrandingAuditWriter {
  readonly entries: BrandingAuditEntry[] = [];

  async record(entry: BrandingAuditEntry, tx?: BrandingTx): Promise<void> {
    const copy: BrandingAuditEntry = { ...entry, payload: { ...entry.payload } };
    if (tx === undefined) {
      this.entries.push(copy);
      return;
    }
    requireMemoryTx(tx).stage(() => {
      this.entries.push(copy);
    });
  }
}

/**
 * Deterministic host-resolution fixture for tests and for early bootstrap
 * before the identity-owned login-host store is injectable. NOT a login-host
 * authority: it holds no login configuration and creates no hosts; the
 * identity authority replaces it at composition time.
 */
export class StaticBrandingHostResolver implements BrandingHostResolver {
  private readonly hostnames = new Map<string, string>();

  constructor(
    private readonly defaultHostId: string,
    hostnames: Record<string, string> = {}
  ) {
    for (const [hostname, hostId] of Object.entries(hostnames)) {
      this.hostnames.set(normalizeHostname(hostname), hostId);
    }
  }

  async resolveHost(hostname: string): Promise<{ hostId: string }> {
    const normalized = normalizeHostname(hostname);
    if (normalized !== '') {
      const hostId = this.hostnames.get(normalized);
      if (hostId !== undefined) return { hostId };
    }
    return { hostId: this.defaultHostId };
  }
}

export function normalizeHostname(value: string): string {
  let host = value.trim();
  if (host === '') return '';
  const firstComma = host.indexOf(',');
  if (firstComma !== -1) host = host.slice(0, firstComma).trim();
  // IPv6 literals keep their brackets but lose the port; bare hosts cut at
  // the first colon (which can only be the port separator there).
  const closeBracket = host.indexOf(']');
  if (closeBracket !== -1) {
    host = host.slice(0, closeBracket + 1);
  } else {
    const colon = host.indexOf(':');
    if (colon !== -1) host = host.slice(0, colon);
  }
  return host.toLowerCase();
}
