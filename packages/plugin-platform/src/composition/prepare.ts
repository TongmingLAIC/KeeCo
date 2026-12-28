import type { KernelPorts } from '@keeco/harness/kernel';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Context, Fiber, Plugin } from '@keeco/cordis';
import cordisManifest from '@keeco/cordis/package.json' with { type: 'json' };
import loaderManifest from '@keeco/cordis-plugin-loader/package.json' with { type: 'json' };
import {
  lockProfile,
  publishedEntriesForRole,
  type LockedProfile,
  type PublishedCompositionRole
} from './bundle.js';
import type { CompositionEntry } from './compose.js';
import { openComposition, type Composition, type ReleaseContract } from './mount.js';
import type { CompositionArtifactVerifier } from './publication.js';

/** Compiled first-party code registered by the application deployment. */
export interface TrustedPublishedCode {
  readonly name: string;
  readonly version: string;
  readonly digest: string;
  /** Exact local deployment package bytes behind this compiled registration. */
  readCode(): AsyncIterable<Uint8Array> | Promise<AsyncIterable<Uint8Array>>;
}

export interface TrustedPublishedModule extends TrustedPublishedCode {
  readonly plugin: Plugin;
  /** Optional mount-time config for the row (e.g. agent-context schema input). */
  readonly config?: unknown;
}

/** Candidate activation failed and Cordis did not confirm complete disposal. */
export class PublishedPreparationCleanupError extends AggregateError {
  constructor(cause: unknown, releaseError: unknown) {
    super([cause, releaseError], '已发布候选启动失败，且其资源未完全释放。', {
      cause: releaseError
    });
  }
}

/** Verify exact local and retained bytes without importing either artifact. */
async function verifyPublishedCode(
  profile: LockedProfile,
  modules: readonly TrustedPublishedCode[],
  verifyArtifact: CompositionArtifactVerifier,
  role: PublishedCompositionRole
): Promise<readonly CompositionEntry[]> {
  if (lockProfile(profile, profile.artifacts).publicationId !== profile.publicationId)
    throw new Error('组合发布完整性校验失败。');
  const actualHost: Readonly<Record<string, string>> = {
    '@keeco/cordis': cordisManifest.version,
    '@keeco/cordis-plugin-loader': loaderManifest.version
  };
  for (const [name, installed] of Object.entries(actualHost)) {
    if (profile.host[name] !== installed)
      throw new Error(
        `已发布的组合需要 ${name}@${profile.host[name] ?? '(缺失)'}，当前宿主为 ${installed}。`
      );
  }
  for (const bundle of profile.bundles) {
    for (const [name, required] of Object.entries(bundle.peers)) {
      if (actualHost[name] !== required)
        throw new Error(
          `已发布的 Bundle ${bundle.id} 需要 ${name}@${required}，当前宿主为 ${actualHost[name] ?? '(缺失)'}。`
        );
    }
  }
  for (const name of Object.keys(profile.host)) {
    if (!Object.hasOwn(actualHost, name))
      throw new Error(`已发布的组合宿主 ${name} 没有运行时校验器。`);
  }
  const registry = new Map<string, TrustedPublishedCode>();
  for (const module of modules) {
    if (registry.has(module.name)) throw new Error(`受信任模块 ${module.name} 重复。`);
    registry.set(module.name, module);
  }
  const roleEntries = publishedEntriesForRole(profile, role);
  const enabled = roleEntries.filter((entry) => !entry.disabled);
  if (!enabled.length) throw new Error(`已发布的组合没有 ${role} 条目。`);
  const pins = new Map(profile.artifacts.map((pin) => [pin.name, pin]));
  for (const entry of enabled) {
    const pin = pins.get(entry.name);
    const module = registry.get(entry.name);
    if (!pin || !module) throw new Error(`受信任模块 ${entry.name} 不可用。`);
    if (module.version !== pin.version || module.digest !== pin.digest)
      throw new Error(`受信任模块 ${entry.name} 与已发布的代码锁定信息不匹配。`);
  }
  const selectedNames = new Set(enabled.map((entry) => entry.name));
  for (const name of registry.keys()) {
    if (!selectedNames.has(name)) throw new Error(`受信任模块 ${name} 未被选入 ${role} 进程。`);
  }
  for (const [name, module] of registry) {
    const hash = createHash('sha256');
    for await (const chunk of await module.readCode()) hash.update(chunk);
    if (`sha256:${hash.digest('hex')}` !== pins.get(name)!.digest)
      throw new Error(`本地受信任模块 ${name} 的字节内容与发布不匹配。`);
  }
  for (const pin of profile.artifacts) {
    if (selectedNames.has(pin.name)) await verifyArtifact(pin);
  }
  return roleEntries;
}

/**
 * Verify an already mounted API or Worker composition against the immutable
 * release. This observes actual Fiber state and does not mount a second copy.
 */
export async function verifyMountedPublishedComposition(
  profile: LockedProfile,
  mountedEntries: readonly CompositionEntry[],
  composition: Pick<Composition, 'snapshot'>,
  modules: readonly TrustedPublishedCode[],
  verifyArtifact: CompositionArtifactVerifier,
  role: PublishedCompositionRole
): Promise<void> {
  const selected = await verifyPublishedCode(profile, modules, verifyArtifact, role);
  if (
    !isDeepStrictEqual(
      selected.filter((entry) => !entry.disabled),
      mountedEntries.filter((entry) => !entry.disabled)
    )
  )
    throw new Error(`已挂载的 ${role} 组合与已发布条目不匹配。`);
  const rows = composition.snapshot('publication');
  const divergent = rows
    .map((row, index) => {
      const expected = mountedEntries[index];
      if (
        !expected ||
        row.id !== expected.id ||
        row.name !== expected.name ||
        row.active !== !expected.disabled
      )
        return `${row.id}(${row.name}) active=${row.active}, expected ${
          expected ? `${expected.id} enabled=${!expected.disabled}` : 'no row'
        }`;
      return null;
    })
    .filter((line): line is string => line !== null);
  if (divergent.length || rows.length !== mountedEntries.length)
    throw new Error(`已挂载的 ${role} 组合存在未激活或意外的 Fiber：${divergent.join('; ')}`);
}

/** Prepare and mount a separate candidate in a fresh Cordis Loader scope. */
export async function preparePublishedComposition(
  ctx: Context,
  profile: LockedProfile,
  modules: readonly TrustedPublishedModule[],
  verifyArtifact: CompositionArtifactVerifier,
  role: PublishedCompositionRole = 'worker',
  bundles?: readonly ReleaseContract[],
  ports?: KernelPorts
): Promise<{
  publicationId: string;
  composition: Composition;
  /** Mounted fibers by entry id — the single instances consumers read services from. */
  fibers: ReadonlyMap<string, Fiber>;
}> {
  const roleEntries = await verifyPublishedCode(profile, modules, verifyArtifact, role);
  const registry = new Map(modules.map((module) => [module.name, module]));
  const enabled = roleEntries.filter((entry) => !entry.disabled);

  const composition = openComposition(ctx, roleEntries, bundles, ports);
  try {
    const fibers = await composition.mountAll(
      enabled.map((entry) => ({
        id: entry.id,
        name: entry.name,
        plugin: registry.get(entry.name)!.plugin,
        ...(registry.get(entry.name)!.config !== undefined
          ? { config: structuredClone(registry.get(entry.name)!.config) }
          : {})
      }))
    );
    if (
      composition
        .snapshot()
        .some((entry) => !roleEntries.find((row) => row.id === entry.id)?.disabled && !entry.active)
    )
      throw new Error('已发布的组合存在未激活条目。');
    return { publicationId: profile.publicationId, composition, fibers };
  } catch (cause) {
    try {
      await composition.dispose();
    } catch (releaseError) {
      throw new PublishedPreparationCleanupError(cause, releaseError);
    }
    throw cause;
  }
}
