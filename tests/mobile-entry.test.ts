import { describe, expect, it } from 'vitest';

import {
  decideMobileWrite,
  missingMobileCapabilities,
  mobileStatusLabel,
  mobileTierBlocker,
  reportedMobileCapabilities,
  resolveMobileEntry,
  resolveMobileTier,
  MOBILE_TIERS,
  MOBILE_TIER_REQUIREMENTS,
  type MobileEnvironment,
  type MobileEntryCapabilities,
  type MobileHostCapability
} from '../apps/mobile/src/entry.js';

const environment = (overrides: Partial<MobileEnvironment> = {}): MobileEnvironment => ({
  secureContext: true,
  online: true,
  shell: 'pwa',
  ...overrides
});

const M1_CLAIMS: Partial<Record<Exclude<MobileHostCapability, 'secure_context'>, boolean>> = {
  verified_mobile_runtime: true,
  local_sqlite: true,
  private_files: true,
  os_secure_storage: true,
  offline_pending_queue: true
};

const capabilitiesOf = (
  environment: MobileEnvironment,
  tier: 'M0' | 'M1' | 'M2'
): MobileEntryCapabilities => {
  const result = resolveMobileTier(environment, tier);
  if (!result.ok) throw new Error(`expected ${tier}: ${result.detail}`);
  return result.capabilities;
};

describe('mobile M0 entry', () => {
  it('resolves an online-only M0 shell without any local authority', () => {
    const result = resolveMobileEntry(environment());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.capabilities).toMatchObject({
      tier: 'M0',
      entry: 'online-only',
      secureContext: true,
      localBackend: false,
      localPersistentData: false,
      offlineExecution: false,
      osKeychain: false,
      arbitraryFileSystem: false,
      backgroundService: false,
      secondCordisRuntime: false,
      cachedReads: true,
      queuedWrites: false
    });
  });

  it('treats browser and WebView containers as the same M0 level', () => {
    for (const shell of ['browser', 'pwa', 'webview'] as const) {
      const result = resolveMobileEntry(environment({ shell }));
      expect(result.ok).toBe(true);
    }
  });

  it('refuses an insecure context instead of degrading silently', () => {
    const result = resolveMobileEntry(environment({ secureContext: false }));
    expect(result).toMatchObject({ ok: false, reason: 'mobile_insecure_context' });
  });

  it('refuses any mobile-local backend', () => {
    const result = resolveMobileEntry(environment({ localBackend: true }));
    expect(result).toMatchObject({ ok: false, reason: 'mobile_local_backend_forbidden' });
  });

  it('refuses unverified native M1 claims', () => {
    expect(resolveMobileEntry(environment({ shell: 'native' }))).toMatchObject({
      ok: false,
      reason: 'mobile_native_claims_unverified'
    });
    expect(resolveMobileEntry(environment({ keychainAvailable: true }))).toMatchObject({
      ok: false,
      reason: 'mobile_native_claims_unverified'
    });
  });
});

describe('mobile M1/M2 tier requirements', () => {
  it('defines the tier ladder from the delivery design', () => {
    expect(MOBILE_TIERS).toEqual(['M0', 'M1', 'M2']);
    expect(MOBILE_TIER_REQUIREMENTS.M0).toEqual(['secure_context']);
    expect(MOBILE_TIER_REQUIREMENTS.M1).toContain('local_sqlite');
    expect(MOBILE_TIER_REQUIREMENTS.M1).not.toContain('local_execution');
    expect(MOBILE_TIER_REQUIREMENTS.M2).toContain('local_execution');
  });

  it('does not trust native capability claims from a browser container', () => {
    const reported = reportedMobileCapabilities(environment({ native: M1_CLAIMS }));
    expect([...reported]).toEqual(['secure_context']);
    const result = resolveMobileTier(environment({ native: M1_CLAIMS }), 'M1');
    expect(result).toMatchObject({ ok: false, reason: 'mobile_tier_requirements_unmet' });
    if (result.ok) return;
    expect(result.missing).toContain('verified_mobile_runtime');
  });

  it('refuses M1 until a verified mobile runtime reports every requirement', () => {
    const partial = resolveMobileTier(
      environment({ shell: 'native', native: { ...M1_CLAIMS, local_sqlite: false } }),
      'M1'
    );
    expect(partial).toMatchObject({ ok: false, reason: 'mobile_tier_requirements_unmet' });
    if (partial.ok) return;
    expect(partial.missing).toEqual(['local_sqlite']);

    const bare = resolveMobileTier(environment({ shell: 'native' }), 'M1');
    expect(bare.ok).toBe(false);
    if (bare.ok) return;
    expect(bare.missing).toEqual(missingMobileCapabilities(environment({ shell: 'native' }), 'M1'));
    expect(bare.detail).toMatch(/verified_mobile_runtime/u);
  });

  it('enters M1 with local persistent data but no local execution', () => {
    const capabilities = capabilitiesOf(environment({ shell: 'native', native: M1_CLAIMS }), 'M1');
    expect(capabilities).toMatchObject({
      tier: 'M1',
      entry: 'local-data',
      localPersistentData: true,
      offlineExecution: false,
      osKeychain: true,
      queuedWrites: true,
      localBackend: false,
      arbitraryFileSystem: false,
      secondCordisRuntime: false
    });
  });

  it('requires the M1 host plus local execution for M2', () => {
    const withoutExecution = resolveMobileTier(
      environment({ shell: 'native', native: M1_CLAIMS }),
      'M2'
    );
    expect(withoutExecution.ok).toBe(false);
    if (withoutExecution.ok) return;
    expect(withoutExecution.missing).toEqual(['local_execution']);

    const capabilities = capabilitiesOf(
      environment({ shell: 'native', native: { ...M1_CLAIMS, local_execution: true } }),
      'M2'
    );
    expect(capabilities).toMatchObject({
      tier: 'M2',
      entry: 'local-execution',
      localPersistentData: true,
      offlineExecution: true
    });
  });

  it('refuses a local backend even when native capabilities are claimed', () => {
    const result = resolveMobileTier(
      environment({
        shell: 'native',
        localBackend: true,
        native: { ...M1_CLAIMS, local_execution: true }
      }),
      'M2'
    );
    expect(result).toMatchObject({ ok: false, reason: 'mobile_local_backend_forbidden' });
  });

  it('names the real external blocker for each unimplemented tier', () => {
    expect(mobileTierBlocker('M1').blocker).toMatch(/工具链/u);
    expect(mobileTierBlocker('M1').blocker).toMatch(/本地持久数据/u);
    expect(mobileTierBlocker('M2').blocker).toMatch(/已支持的独立执行/u);
    expect(mobileTierBlocker('M2').blocker).toMatch(/设备本地 Run/u);
  });
});

describe('mobile offline policy', () => {
  it('allows writes only while online unless the host has a pending queue', () => {
    expect(decideMobileWrite({ online: true })).toEqual({ allowed: true, queued: false });
    expect(decideMobileWrite({ online: false })).toMatchObject({
      allowed: false,
      reason: 'mobile_offline_write_forbidden'
    });
    expect(decideMobileWrite({ online: false }, { queuedWrites: true })).toEqual({
      allowed: true,
      queued: true
    });
  });

  it('shows cached content offline and never claims local execution', () => {
    const capabilities = capabilitiesOf(environment(), 'M0');
    expect(mobileStatusLabel({ online: false }, capabilities)).toEqual({
      label: '离线 · 仅显示缓存',
      tone: 'offline'
    });
    expect(mobileStatusLabel({ online: true }, capabilities)).toEqual({
      label: '在线 · M0 无本机执行',
      tone: 'ready'
    });
  });

  it('marks local data offline and local execution as a supported subset', () => {
    const m1 = capabilitiesOf(environment({ shell: 'native', native: M1_CLAIMS }), 'M1');
    expect(mobileStatusLabel({ online: false }, m1)).toEqual({
      label: '离线 · M1 本机数据可用',
      tone: 'pending'
    });
    const m2 = capabilitiesOf(
      environment({ shell: 'native', native: { ...M1_CLAIMS, local_execution: true } }),
      'M2'
    );
    expect(mobileStatusLabel({ online: true }, m2)).toEqual({
      label: '在线 · M2 本机执行（已支持子集）',
      tone: 'ready'
    });
  });
});
