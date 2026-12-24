import { randomBytes } from 'node:crypto';

/**
 * Channel identity binding plane — a fidelity port of the
 * legacy identity module's channel_binding.go + channel_access.go. This is
 * the P01 surface the channel host has been failing bounded against: the
 * channel-only providers (WeChat Official Account, Telegram) bind an
 * external chat identity to a signed-in platform user through a short-lived
 * single-use code; the durable binding table is the single source of truth
 * and the only authority for resolving a channel sender to a platform actor.
 *
 * Legacy contract, ported verbatim:
 *  - binding codes are 10 lowercase hex characters from 5 bytes of
 *    crypto/rand (40 bits) and live for ten minutes; issuing replaces — and
 *    invalidates — the user's previous code for the provider;
 *  - only the channel-only providers (wechat/telegram) issue/bind through
 *    codes; enterprise providers (feishu/wecom/dingtalk) resolve through the
 *    enabled-provider corp tenant, never through codes;
 *  - Bind validates (provider, providerUserID ≤256, code ≤32, displayName
 *    ≤256), claims one code (single-use), confirms the issuing user is still
 *    active, upserts the durable binding, and audits success/failure —
 *    failures within a claimed owner keep the tenant/actor scope;
 *  - ResolveActor never provisions users from an inbound message: an
 *    unbound, suspended, or deactivated identity rejects with
 *    channel_identity_unbound.
 */

/** Provider policy is supplied by trusted application registration. Missing registrations fail closed. */
export type ChannelBindingProvider = string;
export type EnterpriseChannelProvider = string;
export type ChannelIdentityPolicy = (
  provider: string
) => 'binding-code' | 'enterprise' | 'enterprise-client' | null;
export function channelBindingProvider(value: string, policy: ChannelIdentityPolicy): boolean {
  return policy(value) === 'binding-code';
}
export function enterpriseChannelProvider(value: string, policy: ChannelIdentityPolicy): boolean {
  const mode = policy(value);
  return mode === 'binding-code' || mode === 'enterprise' || mode === 'enterprise-client';
}

/** Legacy service.Actor / ChannelActor. */
export interface ChannelActor {
  readonly tenantId: string;
  readonly userId: string;
}

export interface ChannelBindingCodeOwner extends ChannelActor {
  readonly authorizationKey?: string;
}

/** Legacy error taxonomy, kept as codes so callers stay decidable. */
export type ChannelBindingErrorCode = 'channel_binding_invalid' | 'channel_identity_unbound';

export class ChannelBindingError extends Error {
  constructor(readonly code: ChannelBindingErrorCode) {
    super(
      code === 'channel_binding_invalid'
        ? 'identity: channel binding request is invalid'
        : 'identity: channel identity is not bound'
    );
    this.name = 'ChannelBindingError';
  }
}

export const CHANNEL_BINDING_CODE_INVALID = new ChannelBindingError('channel_binding_invalid');
export const CHANNEL_IDENTITY_UNBOUND = new ChannelBindingError('channel_identity_unbound');

/** Legacy domain.ExternalIdentityBinding. */
export interface ExternalIdentityBinding {
  readonly tenantId: string;
  readonly userId: string;
  readonly provider: EnterpriseChannelProvider;
  readonly openId: string;
  readonly displayNameSnapshot: string;
  readonly boundAt: Date;
}

/**
 * Legacy ChannelBindingCodeStore: short-lived, single-use codes. Claim is
 * scoped to the claiming channel identity so the store can enforce the
 * failure lockout (the brute-force bound of record beside the 40-bit code).
 */
export interface ChannelBindingCodeStore {
  put(
    provider: ChannelBindingProvider,
    actor: ChannelBindingCodeOwner,
    code: string,
    ttlMs: number
  ): Promise<void>;
  /** Consumes one code on behalf of the claiming channel identity and
   *  returns the issuing platform actor. Throws CHANNEL_BINDING_CODE_INVALID. */
  claim(
    provider: ChannelBindingProvider,
    providerUserId: string,
    code: string
  ): Promise<ChannelBindingCodeOwner>;
}

/** Legacy ExternalIdentityBindingRepository (durable, single source of truth). */
export interface ExternalIdentityBindingRepository {
  findByOpenId(
    provider: EnterpriseChannelProvider,
    openId: string
  ): Promise<ExternalIdentityBinding | null>;
  /** Upserts the binding; one binding per (provider, openId), and a user
   *  holds at most one binding per provider (legacy Bind upsert). */
  bind(binding: ExternalIdentityBinding): Promise<ExternalIdentityBinding>;
}

/** Legacy ExternalUserRepository.CredentialByID subset. */
export interface ChannelBindingUserReader {
  credentialById(
    tenantId: string,
    userId: string
  ): Promise<{
    readonly userId: string;
    readonly tenantId: string;
    readonly status: string;
  } | null>;
}

/** Legacy AuthenticationTenantReader.GetByID subset. */
export interface ChannelBindingTenantReader {
  getById(tenantId: string): Promise<{ readonly id: string; readonly status: string } | null>;
}

/** Legacy EnabledEnterpriseTenantReader: enabled provider corp → tenant. */
export interface ChannelEnterpriseTenantReader {
  clientMember?(
    provider: string,
    corpId: string,
    clientId: string,
    openId: string
  ): Promise<ChannelActor | null>;
  tenantByEnabledProviderCorpId(
    provider: EnterpriseChannelProvider,
    corpId: string
  ): Promise<{ readonly id: string; readonly status: string } | null>;
}

/** Legacy AuditRecord for the binding flow. */
export interface ChannelBindingAuditRecord {
  readonly action: 'identity.channel_binding.bind' | 'identity.channel_binding.fail';
  readonly resourceType: 'channel_binding';
  readonly resourceId: string;
  readonly tenantId?: string;
  readonly actorUserId?: string;
  readonly payload: { readonly provider: string; readonly externalUserId: string };
}

/** Legacy AuditWriter: failures are logged, never surfaced. */
export interface ChannelBindingAuditWriter {
  record(entry: ChannelBindingAuditRecord): Promise<void>;
}

export interface ChannelBindingServiceOptions {
  readonly captureInstallation?: (
    provider: string,
    tenantId: string
  ) => Promise<(() => Promise<void>) & { readonly key: string }>;
  readonly identityPolicy: ChannelIdentityPolicy;
  readonly codes: ChannelBindingCodeStore;
  readonly bindings: ExternalIdentityBindingRepository;
  readonly users: ChannelBindingUserReader;
  readonly audit?: ChannelBindingAuditWriter | null;
}

/** Legacy channelBindingCodeBytes: 5 bytes → 10 hex chars (40 bits). */
const CHANNEL_BINDING_CODE_BYTES = 5;
/** Legacy Issue TTL: ten minutes. */
export const CHANNEL_BINDING_CODE_TTL_MS = 10 * 60 * 1000;

/**
 * Legacy ChannelBindingService. The constructor validates the store,
 * bindings, and users ports exactly like NewChannelBindingService.
 */
export class ChannelBindingService {
  private readonly audit: ChannelBindingAuditWriter | null;

  constructor(private readonly options: ChannelBindingServiceOptions) {
    if (!options.codes || !options.bindings || !options.users) throw CHANNEL_BINDING_CODE_INVALID;
    this.audit = options.audit ?? null;
  }

  /**
   * Legacy Issue: one single-use code for the signed-in user; issuing
   * replaces — and explicitly invalidates — the previous code.
   */
  async issue(actor: ChannelActor, provider: string): Promise<string> {
    if (
      !channelBindingProvider(provider, this.options.identityPolicy) ||
      actor.tenantId.trim() === '' ||
      actor.userId.trim() === ''
    )
      throw CHANNEL_BINDING_CODE_INVALID;
    const code = randomBytes(CHANNEL_BINDING_CODE_BYTES).toString('hex');
    const check = await this.options.captureInstallation?.(provider, actor.tenantId);
    await check?.();
    await this.options.codes.put(
      provider,
      { ...actor, ...(check ? { authorizationKey: check.key } : {}) },
      code,
      CHANNEL_BINDING_CODE_TTL_MS
    );
    return code;
  }

  /**
   * Legacy Bind: consume one code and durably bind the channel identity to
   * the code's issuing user. Success and failure are audited.
   */
  async bind(
    provider: string,
    providerUserId: string,
    displayName: string,
    code: string,
    expectedTenantId?: string,
    assertActive?: () => Promise<void>
  ): Promise<void> {
    const openId = providerUserId.trim();
    const trimmedCode = code.trim();
    if (
      !channelBindingProvider(provider, this.options.identityPolicy) ||
      openId === '' ||
      openId.length > 256 ||
      trimmedCode === '' ||
      trimmedCode.length > 32 ||
      displayName.length > 256
    )
      throw CHANNEL_BINDING_CODE_INVALID;
    let owner: ChannelBindingCodeOwner;
    try {
      owner = await this.options.codes.claim(provider, openId, trimmedCode);
    } catch {
      await this.recordAudit(provider, openId, null, 'identity.channel_binding.fail');
      throw CHANNEL_BINDING_CODE_INVALID;
    }
    const credential = await this.options.users.credentialById(owner.tenantId, owner.userId);
    if (
      (expectedTenantId !== undefined &&
        expectedTenantId !== '' &&
        owner.tenantId !== expectedTenantId) ||
      credential === null ||
      credential.status !== 'active' ||
      credential.tenantId !== owner.tenantId ||
      credential.userId !== owner.userId
    ) {
      await this.recordAudit(provider, openId, owner, 'identity.channel_binding.fail');
      throw CHANNEL_BINDING_CODE_INVALID;
    }
    const now = new Date();
    try {
      const check = await this.options.captureInstallation?.(provider, owner.tenantId);
      if (check && owner.authorizationKey !== check.key) throw CHANNEL_BINDING_CODE_INVALID;
      await check?.();
      await assertActive?.();
    } catch {
      await this.recordAudit(provider, openId, owner, 'identity.channel_binding.fail');
      throw CHANNEL_BINDING_CODE_INVALID;
    }
    await this.options.bindings.bind({
      tenantId: owner.tenantId,
      userId: owner.userId,
      provider,
      openId,
      displayNameSnapshot: displayName.trim(),
      boundAt: now
    });
    await this.recordAudit(provider, openId, owner, 'identity.channel_binding.bind');
  }

  private async recordAudit(
    provider: ChannelBindingProvider,
    providerUserId: string,
    owner: ChannelActor | null,
    action: ChannelBindingAuditRecord['action']
  ): Promise<void> {
    if (this.audit === null) return;
    try {
      await this.audit.record({
        action,
        resourceType: 'channel_binding',
        resourceId: `${provider}:${providerUserId}`,
        ...(owner !== null && owner.tenantId !== '' && owner.userId !== ''
          ? { tenantId: owner.tenantId, actorUserId: owner.userId }
          : {}),
        payload: { provider, externalUserId: providerUserId }
      });
    } catch {
      // Legacy: audit failures are logged, never surfaced.
    }
  }
}

export interface ChannelIdentityAccessOptions {
  readonly identityPolicy: ChannelIdentityPolicy;
  readonly bindings: ExternalIdentityBindingRepository;
  readonly users: ChannelBindingUserReader;
  readonly tenants: ChannelBindingTenantReader | null;
  readonly enterprise?: ChannelEnterpriseTenantReader | null;
}

/** Inbound messages never provision an account or membership. */
export async function resolveChannelActor(
  options: ChannelIdentityAccessOptions,
  provider: string,
  providerTenantId: string,
  providerUserId: string,
  providerAccountId?: string
): Promise<ChannelActor> {
  const openId = providerUserId.trim();
  if (!options.bindings || !options.users || openId === '') throw CHANNEL_IDENTITY_UNBOUND;
  const policy = options.identityPolicy(provider);
  if (policy === 'binding-code') {
    // Channel-only providers: the durable binding itself is authoritative
    // for tenant membership.
    if (options.tenants === null) throw CHANNEL_IDENTITY_UNBOUND;
    const binding = await options.bindings.findByOpenId(provider, openId);
    if (binding === null) throw CHANNEL_IDENTITY_UNBOUND;
    const tenant = await options.tenants.getById(binding.tenantId);
    if (tenant === null || tenant.status !== 'active') throw CHANNEL_IDENTITY_UNBOUND;
    const credential = await options.users.credentialById(tenant.id, binding.userId);
    if (credential === null || credential.status !== 'active') throw CHANNEL_IDENTITY_UNBOUND;
    return { tenantId: tenant.id, userId: binding.userId };
  }
  const corpId = providerTenantId.trim();
  if (options.enterprise == null || corpId === '') throw CHANNEL_IDENTITY_UNBOUND;
  if (policy === 'enterprise-client') {
    if (!providerAccountId?.trim()) throw CHANNEL_IDENTITY_UNBOUND;
    const member = await options.enterprise.clientMember?.(
      provider,
      corpId,
      providerAccountId,
      openId
    );
    if (!member) throw CHANNEL_IDENTITY_UNBOUND;
    return member;
  }
  if (policy !== 'enterprise') throw CHANNEL_IDENTITY_UNBOUND;
  const tenant = await options.enterprise.tenantByEnabledProviderCorpId(provider, corpId);
  if (tenant === null || tenant.status !== 'active') throw CHANNEL_IDENTITY_UNBOUND;
  const binding = await options.bindings.findByOpenId(provider, openId);
  if (binding === null || binding.tenantId !== tenant.id) throw CHANNEL_IDENTITY_UNBOUND;
  const credential = await options.users.credentialById(tenant.id, binding.userId);
  if (
    credential === null ||
    credential.userId !== binding.userId ||
    credential.tenantId !== tenant.id ||
    credential.status !== 'active'
  )
    throw CHANNEL_IDENTITY_UNBOUND;
  return { tenantId: tenant.id, userId: binding.userId };
}

/**
 * In-memory code store for the no-database profile and behavior tests
 * (mirrors the package's InMemory* seam discipline). Semantics follow the
 * legacy Redis store (repository/redis/channel_binding.go): one active code
 * per (provider, actor), single-use GETDEL consumption, and a per-identity
 * failure counter with threshold 5 and an exponential lockout (base 10 min,
 * doubling per continued attempt, cap 24 h) — while locked the code is NOT
 * consumed, so the legitimate holder can still claim it after the lock
 * expires.
 */
export class InMemoryChannelBindingCodeStore implements ChannelBindingCodeStore {
  /** Legacy channelBindingFailureThreshold. */
  static readonly FAILURE_THRESHOLD = 5;
  /** Legacy channelBindingLockBase (doubles per continued attempt). */
  static readonly LOCK_BASE_MS = 10 * 60 * 1000;
  /** Legacy channelBindingLockCap. */
  static readonly LOCK_CAP_MS = 24 * 60 * 60 * 1000;
  /** Legacy clamp on the exponential steps. */
  static readonly LOCK_MAX_STEPS = 16;

  private readonly issued = new Map<
    string,
    { readonly actor: ChannelBindingCodeOwner; readonly expiresAt: number }
  >();
  private readonly active = new Map<string, string>();
  private readonly failures = new Map<
    string,
    { readonly count: number; readonly expiresAt: number }
  >();
  private now: () => number;

  constructor(now?: () => number) {
    this.now = now ?? Date.now;
  }

  private codeKey(provider: string, code: string): string {
    return `${provider}:${code}`;
  }

  private activeKey(provider: string, actor: ChannelActor): string {
    return `${provider}:${actor.tenantId}:${actor.userId}`;
  }

  private failureKey(provider: string, providerUserId: string): string {
    return `${provider}:${providerUserId}`;
  }

  private lockMs(failures: number): number {
    let lock = InMemoryChannelBindingCodeStore.LOCK_BASE_MS;
    const steps = Math.min(
      failures - InMemoryChannelBindingCodeStore.FAILURE_THRESHOLD,
      InMemoryChannelBindingCodeStore.LOCK_MAX_STEPS
    );
    for (let step = 0; step < Math.max(steps, 0); step += 1) {
      lock *= 2;
      if (lock >= InMemoryChannelBindingCodeStore.LOCK_CAP_MS)
        return InMemoryChannelBindingCodeStore.LOCK_CAP_MS;
    }
    return lock;
  }

  async put(
    provider: ChannelBindingProvider,
    actor: ChannelBindingCodeOwner,
    code: string,
    ttlMs: number
  ): Promise<void> {
    const ttl = ttlMs > 0 ? ttlMs : InMemoryChannelBindingCodeStore.LOCK_BASE_MS;
    // Legacy issueScript: the previous in-flight code is deleted explicitly
    // (never left to TTL expiry) and the per-user active pointer is updated.
    const previous = this.active.get(this.activeKey(provider, actor));
    if (previous !== undefined) this.issued.delete(this.codeKey(provider, previous));
    this.active.set(this.activeKey(provider, actor), code);
    this.issued.set(this.codeKey(provider, code), {
      actor,
      expiresAt: this.now() + ttl
    });
  }

  async claim(
    provider: ChannelBindingProvider,
    providerUserId: string,
    code: string
  ): Promise<ChannelBindingCodeOwner> {
    const failuresKey = this.failureKey(provider, providerUserId);
    const counter = this.failures.get(failuresKey);
    const live = counter !== undefined && counter.expiresAt >= this.now();
    // Legacy claimScript order: the failure counter is checked BEFORE the
    // code is touched, so crossing the threshold locks on the NEXT attempt
    // and a locked identity never consumes the code.
    if (live && counter!.count >= InMemoryChannelBindingCodeStore.FAILURE_THRESHOLD) {
      const count = counter!.count + 1;
      this.failures.set(failuresKey, { count, expiresAt: this.now() + this.lockMs(count) });
      throw CHANNEL_BINDING_CODE_INVALID;
    }
    const entry = this.issued.get(this.codeKey(provider, code));
    if (entry === undefined || entry.expiresAt < this.now()) {
      const count = live ? counter!.count + 1 : 1;
      this.failures.set(failuresKey, {
        count,
        expiresAt:
          count === 1
            ? this.now() + InMemoryChannelBindingCodeStore.LOCK_BASE_MS
            : counter!.expiresAt
      });
      throw CHANNEL_BINDING_CODE_INVALID;
    }
    this.issued.delete(this.codeKey(provider, code));
    this.failures.delete(failuresKey);
    return entry.actor;
  }
}
