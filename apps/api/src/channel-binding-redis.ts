import { createHash } from 'node:crypto';
import {
  CHANNEL_BINDING_CODE_INVALID,
  type ChannelActor,
  type ChannelBindingCodeOwner,
  type ChannelBindingCodeStore,
  type ChannelBindingProvider
} from '@keeco/identity';
import { RedisError, type RedisConnection, type RedisNamespace } from '@keeco/redis';

/**
 * Redis-backed channel binding code store (P19 batch 41) — a fidelity port
 * of the legacy `repository/redis/channel_binding.go`: the issue/claim Lua
 * scripts are ported verbatim, and the brute-force bound of record is the
 * same per-identity failure counter (threshold 5, exponential lockout base
 * 10 min doubling per continued attempt, cap 24 h). While locked the code is
 * NOT consumed — the legitimate holder can still claim it after the lock
 * expires — and crossing the threshold locks on the NEXT claim, because the
 * counter is checked before the code is touched.
 *
 * Keys live under the tenant-scoped namespace (`<prefix>:identities:...`);
 * the legacy key strings differ but the value shapes and script semantics
 * are identical. A nil or not-ready store rejects every operation: binding
 * is a security write, so the degraded path fails closed.
 */

/** Legacy channelBindingFailureThreshold. */
const FAILURE_THRESHOLD = 5;
/** Legacy channelBindingLockBase (doubles per continued attempt). */
const LOCK_BASE_MS = 10 * 60 * 1000;
/** Legacy channelBindingLockCap. */
const LOCK_CAP_MS = 24 * 60 * 60 * 1000;

/**
 * Legacy channelBindingIssueScript: atomically replaces the caller's
 * previous in-flight code (deleted explicitly, never left to TTL expiry)
 * and updates the per-user active pointer.
 */
const ISSUE_SCRIPT = `local previous=redis.call('GET',KEYS[2])
if previous and previous ~= '' then redis.call('DEL',ARGV[3] .. previous) end
redis.call('SET',KEYS[1],ARGV[1],'PX',ARGV[2])
redis.call('SET',KEYS[2],ARGV[4],'PX',ARGV[2])
return 1`;

/**
 * Legacy channelBindingClaimScript: the failure counter is checked BEFORE
 * the code is touched, then the code is consumed atomically (GETDEL).
 * Returns {claimed, value, failures, retryAfterMillis}.
 */
const CLAIM_SCRIPT = `local threshold=tonumber(ARGV[1])
local base=tonumber(ARGV[2])
local cap=tonumber(ARGV[3])
local fails=tonumber(redis.call('GET',KEYS[2]) or '0')
if fails >= threshold then
  fails=redis.call('INCR',KEYS[2])
  local lock=base
  local steps=fails-threshold
  if steps > 16 then steps = 16 end
  for _=1,steps do
    lock=lock*2
    if lock >= cap then lock=cap break end
  end
  if lock > cap then lock=cap end
  redis.call('PEXPIRE',KEYS[2],lock)
  return {0,'',fails,redis.call('PTTL',KEYS[2])}
end
local value=redis.call('GETDEL',KEYS[1])
if not value or value == '' then
  fails=redis.call('INCR',KEYS[2])
  if fails == 1 then redis.call('PEXPIRE',KEYS[2],base) end
  return {0,'',fails,redis.call('PTTL',KEYS[2])}
end
redis.call('DEL',KEYS[2])
return {1,value,0,0}`;

export class RedisChannelBindingCodeStore implements ChannelBindingCodeStore {
  constructor(
    private readonly connection: RedisConnection,
    private readonly namespace: RedisNamespace
  ) {}

  private guard(): void {
    if (!this.connection.isReady())
      throw new RedisError(
        'redis_closed',
        'Redis connection is not ready (closed or reconnecting)'
      );
  }

  private codeKey(provider: ChannelBindingProvider, code: string): string {
    return this.namespace.key('identities', 'codes', provider, code);
  }

  private activeKey(provider: ChannelBindingProvider, actor: ChannelActor): string {
    return this.namespace.key('identities', 'active', provider, actor.tenantId, actor.userId);
  }

  /** Legacy hashes the provider identity for the failure counter key. */
  private failureKey(provider: ChannelBindingProvider, providerUserId: string): string {
    const sum = createHash('sha256').update(`${provider}\0${providerUserId}`, 'utf8').digest('hex');
    return this.namespace.key('identities', 'failures', sum);
  }

  async put(
    provider: ChannelBindingProvider,
    actor: ChannelBindingCodeOwner,
    code: string,
    ttlMs: number
  ): Promise<void> {
    this.guard();
    const ttl = ttlMs > 0 ? ttlMs : LOCK_BASE_MS;
    const codeKey = this.codeKey(provider, code);
    // The script needs the code-key prefix to delete the previous in-flight
    // code named by the active pointer.
    const codeKeyPrefix = codeKey.slice(0, codeKey.length - code.length);
    await this.connection.client.eval(ISSUE_SCRIPT, {
      keys: [codeKey, this.activeKey(provider, actor)],
      arguments: [
        [
          actor.tenantId,
          actor.userId,
          ...(actor.authorizationKey ? [actor.authorizationKey] : [])
        ].join('\0'),
        String(ttl),
        codeKeyPrefix,
        code
      ]
    });
  }

  async claim(
    provider: ChannelBindingProvider,
    providerUserId: string,
    code: string
  ): Promise<ChannelBindingCodeOwner> {
    this.guard();
    const result = (await this.connection.client.eval(CLAIM_SCRIPT, {
      keys: [this.codeKey(provider, code), this.failureKey(provider, providerUserId)],
      arguments: [String(FAILURE_THRESHOLD), String(LOCK_BASE_MS), String(LOCK_CAP_MS)]
    })) as [number, string, number, number] | null;
    const claimed = result?.[0] ?? 0;
    const value = result?.[1] ?? '';
    if (claimed !== 1 || value === '') throw CHANNEL_BINDING_CODE_INVALID;
    const parts = value.split('\0');
    if (parts.length < 2 || parts.length > 3 || parts.some((part) => !part))
      throw CHANNEL_BINDING_CODE_INVALID;
    return {
      tenantId: parts[0]!,
      userId: parts[1]!,
      ...(parts[2] ? { authorizationKey: parts[2] } : {})
    };
  }
}
