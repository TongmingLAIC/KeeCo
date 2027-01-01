/**
 * Mobile entry capabilities (A05, design E/07).
 *
 * Three implementation tiers exist in the delivery design; they are stages of
 * a host, not user-visible modes:
 *
 * - M0 — online companion entry: talks to a KeeCo backend over a secure
 *   context, may cache reads for display, holds no local authority and queues
 *   no writes. This is the only tier implementable in this workspace today.
 * - M1 — local persistent data: local default, SQLite, drafts, authorization
 *   cache and a pending queue, backed by native SQLite/private files/OS secure
 *   storage. M1 does not need a model or a Run.
 * - M2 — supported independent execution: the M1 host plus a device-local
 *   Run/call ledger adaptation. It does not promise background residency,
 *   Shell, every plugin or offline models.
 *
 * `resolveMobileTier` returns M1/M2 only when the host actually reports every
 * required capability (`verified_mobile_runtime` first of all). No build in
 * this workspace reports it, so both tiers stay refused with the real
 * external blocker instead of a simulated native host.
 *
 * The module is browser-safe (no node:*, Electron or DOM globals) so it can
 * be unit-tested in a plain Node process and bundled by whichever shell is
 * provisioned later.
 */

export const MOBILE_TIERS = ['M0', 'M1', 'M2'] as const;
export type MobileTier = (typeof MOBILE_TIERS)[number];

export type MobileShell = 'browser' | 'pwa' | 'webview' | 'native';

/** Host capabilities the tiers are built from; absent means unclaimed. */
export type MobileHostCapability =
  | 'secure_context'
  | 'verified_mobile_runtime'
  | 'local_sqlite'
  | 'private_files'
  | 'os_secure_storage'
  | 'offline_pending_queue'
  | 'local_execution';

const NATIVE_CAPABILITIES = [
  'verified_mobile_runtime',
  'local_sqlite',
  'private_files',
  'os_secure_storage',
  'offline_pending_queue',
  'local_execution'
] as const satisfies readonly Exclude<MobileHostCapability, 'secure_context'>[];

/** What each tier needs before it can be entered. Narrowing is not allowed. */
export const MOBILE_TIER_REQUIREMENTS: Record<MobileTier, readonly MobileHostCapability[]> = {
  M0: ['secure_context'],
  M1: ['secure_context', ...NATIVE_CAPABILITIES.slice(0, 5)],
  M2: ['secure_context', ...NATIVE_CAPABILITIES]
};

export interface MobileEnvironment {
  /** window.isSecureContext (HTTPS or localhost). */
  secureContext: boolean;
  /** navigator.onLine at entry time; the shell must re-check before writes. */
  online: boolean;
  shell: MobileShell;
  /** A native shell reporting an OS keychain; unverifiable without M1 build. */
  keychainAvailable?: boolean;
  /** Must stay false: a mobile client never runs a local backend. */
  localBackend?: boolean;
  /** Native capabilities the shell claims; anything absent stays unclaimed. */
  native?: Partial<Record<Exclude<MobileHostCapability, 'secure_context'>, boolean>>;
}

export interface MobileEntryCapabilities {
  tier: MobileTier;
  entry: 'online-only' | 'local-data' | 'local-execution';
  secureContext: boolean;
  localBackend: false;
  /** M1/M2: a local default and SQLite-backed data exist on the device. */
  localPersistentData: boolean;
  /** M2: the supported execution subset runs on the device. */
  offlineExecution: boolean;
  osKeychain: boolean;
  /** Only M1/M2 private app files; never arbitrary host filesystem access. */
  arbitraryFileSystem: false;
  backgroundService: false;
  secondCordisRuntime: false;
  /** Cached reads may be shown when offline, always marked stale. */
  cachedReads: true;
  /** M1/M2 keep writes in a local pending queue while offline. */
  queuedWrites: boolean;
}

export type MobileEntryRefusal =
  | 'mobile_insecure_context'
  | 'mobile_local_backend_forbidden'
  | 'mobile_tier_requirements_unmet'
  | 'mobile_native_claims_unverified';

/** Per-tier refusal reasons; the M0 resolver narrows these to its own set. */
export type MobileTierRefusal = Exclude<MobileEntryRefusal, 'mobile_native_claims_unverified'>;

export type MobileTierResolution =
  | { ok: true; capabilities: MobileEntryCapabilities }
  | {
      ok: false;
      reason: MobileTierRefusal;
      detail: string;
      missing: MobileHostCapability[];
    };

export type MobileEntryResult =
  | { ok: true; capabilities: MobileEntryCapabilities }
  | { ok: false; reason: MobileEntryRefusal; detail: string };

const M0: Omit<MobileEntryCapabilities, 'secureContext'> = {
  tier: 'M0',
  entry: 'online-only',
  localBackend: false,
  localPersistentData: false,
  offlineExecution: false,
  osKeychain: false,
  arbitraryFileSystem: false,
  backgroundService: false,
  secondCordisRuntime: false,
  cachedReads: true,
  queuedWrites: false
};

const M1: Omit<MobileEntryCapabilities, 'secureContext'> = {
  ...M0,
  tier: 'M1',
  entry: 'local-data',
  localPersistentData: true,
  osKeychain: true,
  queuedWrites: true
};

const M2: Omit<MobileEntryCapabilities, 'secureContext'> = {
  ...M1,
  tier: 'M2',
  entry: 'local-execution',
  offlineExecution: true
};

const TIER_BASE: Record<MobileTier, Omit<MobileEntryCapabilities, 'secureContext'>> = {
  M0,
  M1,
  M2
};

/**
 * Capabilities a host actually reports. Native claims are trusted only from a
 * native shell; a browser/PWA/WebView never gains them by claiming them.
 */
export function reportedMobileCapabilities(
  environment: MobileEnvironment
): Set<MobileHostCapability> {
  const reported = new Set<MobileHostCapability>();
  if (environment.secureContext) reported.add('secure_context');
  if (environment.shell !== 'native') return reported;
  for (const capability of NATIVE_CAPABILITIES) {
    if (environment.native?.[capability] === true) reported.add(capability);
  }
  if (environment.keychainAvailable === true) reported.add('os_secure_storage');
  return reported;
}

/** The capabilities a tier still needs from this host (empty = enterable). */
export function missingMobileCapabilities(
  environment: MobileEnvironment,
  tier: MobileTier
): MobileHostCapability[] {
  const reported = reportedMobileCapabilities(environment);
  return MOBILE_TIER_REQUIREMENTS[tier].filter((capability) => !reported.has(capability));
}

/**
 * Resolves one tier. M1/M2 are refused with every missing capability listed;
 * they are never silently downgraded to M0.
 */
export function resolveMobileTier(
  environment: MobileEnvironment,
  tier: MobileTier
): MobileTierResolution {
  if (environment.localBackend === true) {
    return {
      ok: false,
      reason: 'mobile_local_backend_forbidden',
      detail: '移动客户端绝不托管本地 KeeCo 后端或 Cordis 运行时。',
      missing: []
    };
  }
  if (!environment.secureContext) {
    return {
      ok: false,
      reason: 'mobile_insecure_context',
      detail: '移动外壳需要安全上下文（HTTPS）；拒绝明文 HTTP。',
      missing: ['secure_context']
    };
  }
  const missing = missingMobileCapabilities(environment, tier);
  if (missing.length > 0) {
    return {
      ok: false,
      reason: 'mobile_tier_requirements_unmet',
      detail: `${tier} 需要 ${missing.join(', ')}；当前宿主未报告这些能力。`,
      missing
    };
  }
  return { ok: true, capabilities: { ...TIER_BASE[tier], secureContext: true } };
}

/**
 * Resolves the M0 companion entry. A native shell must resolve its tier with
 * `resolveMobileTier`; presenting it as M0 would hide capabilities it claims,
 * so it is refused here until it proves the full M1 requirement set.
 */
export function resolveMobileEntry(environment: MobileEnvironment): MobileEntryResult {
  const result = resolveMobileTier(environment, 'M0');
  if (!result.ok) return result;
  if (environment.shell === 'native' || environment.keychainAvailable === true) {
    return {
      ok: false,
      reason: 'mobile_native_claims_unverified',
      detail:
        '原生外壳必须满足 M1 要求（已验证的移动运行时、本地 SQLite、' +
        '私有文件、系统安全存储、待同步队列）；目前均未实现或配置。'
    };
  }
  return result;
}

/** Honest blocker text for the tiers no host in this workspace can enter. */
export function mobileTierBlocker(tier: Exclude<MobileTier, 'M0'>): {
  tier: MobileTier;
  blocker: string;
} {
  if (tier === 'M1') {
    return {
      tier,
      blocker:
        'M1（本地持久数据）需要真实的移动工具链、已签名/已配置的原生运行时，' +
        '以及原生 SQLite、私有文件和系统安全存储桥接；当前工作区没有注册此类构建。'
    };
  }
  return {
    tier,
    blocker:
      'M2（已支持的独立执行）需要 M1 宿主，以及经真实硬件验证的设备本地 Run/call 账本适配；' +
      '在该运行时存在之前一律拒绝，且绝不承诺后台驻留、Shell、全部插件或离线模型。'
  };
}

export type MobileWriteDecision =
  | { allowed: true; queued: boolean }
  | { allowed: false; reason: 'mobile_offline_write_forbidden'; detail: string };

/**
 * Writes need a live connection unless the host is M1/M2, where they enter a
 * local pending queue. Authorization, conflict and commit rules still apply
 * when the queue drains; this function only decides transport availability.
 */
export function decideMobileWrite(
  environment: Pick<MobileEnvironment, 'online'>,
  capabilities?: Pick<MobileEntryCapabilities, 'queuedWrites'>
): MobileWriteDecision {
  if (environment.online) return { allowed: true, queued: false };
  if (capabilities?.queuedWrites === true) return { allowed: true, queued: true };
  return {
    allowed: false,
    reason: 'mobile_offline_write_forbidden',
    detail: '缓存内容离线仍可读，但 M0 没有离线队列；新的写入需要实时连接。'
  };
}

/** Presentation state for the mobile status row; no secrets or paths. */
export function mobileStatusLabel(
  environment: Pick<MobileEnvironment, 'online'>,
  capabilities: MobileEntryCapabilities
): { label: string; tone: 'ready' | 'pending' | 'offline' } {
  if (!environment.online) {
    return capabilities.localPersistentData
      ? { label: `离线 · ${capabilities.tier} 本机数据可用`, tone: 'pending' }
      : { label: '离线 · 仅显示缓存', tone: 'offline' };
  }
  const execution = capabilities.offlineExecution ? '本机执行（已支持子集）' : '无本机执行';
  return { label: `在线 · ${capabilities.tier} ${execution}`, tone: 'ready' };
}
