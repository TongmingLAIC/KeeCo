/**
 * Native DSH Bundle/Profile compilation.
 *
 * KeeCo composes Cordis Loader entry lists with the SAME patch semantics the
 * upstream Include package applies at boot: `applyEntryPatches` over an empty
 * root, layers applied in order, `!!js` scalars kept as expression nodes the
 * Loader evaluates at activation. This module never evaluates expressions and
 * never imports plugin code — it produces immutable, source-attributed parse
 * results that a publication can lock and a later process can rebuild.
 */

import { sha256Hex, sha256BytesHex } from '@keeco/contracts/sha256';
import { applyEntryPatches, type PatchOptions } from '@keeco/cordis-plugin-include/portable';
import { cloneLoaderConfig, type EntryOptions } from '@keeco/cordis-plugin-loader/portable';
import { parseBundlePatch } from './bundle-patch.js';
import type { PluginDeclaration } from '@keeco/contracts';

/** Bumped whenever the compilation semantics below change; locked into digests. */
export const PROFILE_COMPILER_VERSION = 'keeco-harness-profile-2';

/** Author metadata accepted at the Bundle import boundary. */
export interface BundlePackageManifest {
  readonly name?: string;
  readonly version?: string;
  readonly keeco?: { readonly runtime: unknown };
  readonly dsh?: {
    readonly bundle?: {
      /** One patch file, or an ordered list applied in order. */
      readonly patch?: string | readonly string[];
      readonly platforms?: readonly string[];
    };
    readonly profile?: {
      readonly bundles?: readonly string[];
    };
  };
}

/** Where one patch layer came from; recorded per entry for diagnostics. */
export type ProfileLayerOrigin =
  | { readonly kind: 'bundle'; readonly packageName: string; readonly patchPath: string }
  | { readonly kind: 'deployment'; readonly label: string }
  | { readonly kind: 'installation'; readonly installationId: string };

/** One composed layer with its provenance and trust classification. */
export interface ProfileLayer {
  readonly origin: ProfileLayerOrigin;
  readonly declaration?: PluginDeclaration;
  /**
   * Whether this layer may carry `!!js` executable config expressions. Only
   * approved deployment config can; market-imported metadata cannot.
   */
  readonly expressionsApproved: boolean;
  readonly patches: readonly PatchOptions[];
  /** Digest of the raw asset this layer was parsed from, when file-backed. */
  readonly assetDigest?: string;
}

/** Explicit deployment policy over upstream-allowed patch features. */
export interface DeploymentPatchPolicy {
  /** Patch fields KeeCo refuses even though Include supports them. */
  readonly forbiddenPatchFields?: readonly string[];
  readonly hostPlatform?: string;
  /** Product hosts can advertise their role alongside the native OS. */
  readonly hostRole?: string;
}

export const defaultDeploymentPolicy: DeploymentPatchPolicy = {};

export type ProfileDiagnosticSeverity = 'info' | 'warning' | 'error';

export interface ProfileDiagnostic {
  readonly severity: ProfileDiagnosticSeverity;
  readonly code:
    | 'patch-skipped'
    | 'expression-rejected'
    | 'policy-rejected'
    | 'duplicate-id'
    | 'module-unresolvable'
    | 'role-unassigned'
    | 'required-service-missing'
    | 'invalid-patch';
  readonly message: string;
  readonly origin?: ProfileLayerOrigin;
  readonly entryId?: string;
}

/** Patch fields Include itself understands; anything else is already invalid upstream. */
const nativePatchFields = new Set([
  'id',
  'insert',
  'name',
  'config',
  'group',
  'disabled',
  'inject',
  'intercept',
  'isolate'
]);

/** Parse one YAML/JSON patch document into patch options. */
export function parsePatchDocument(
  text: string,
  sourceLabel: string,
  expressionsAllowed: boolean
): PatchOptions[] {
  return parseBundlePatch(text, sourceLabel, expressionsAllowed).patches;
}

/** Recursively refuse `!!js` expression nodes outside approved layers. */
function rejectExpressions(value: unknown, sourceLabel: string): void {
  if (value !== null && typeof value === 'object' && Object.hasOwn(value, '__jsExpr'))
    throw new Error(`${sourceLabel} 中包含可执行配置表达式：未获批准的部署配置不允许使用`);
  if (Array.isArray(value)) {
    for (const item of value) rejectExpressions(item, sourceLabel);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) rejectExpressions(item, sourceLabel);
  }
}

/** Enforce deployment policy over fields Include would accept. */
export function validateLayerPatches(
  patches: readonly PatchOptions[],
  policy: DeploymentPatchPolicy
): void {
  const forbidden = new Set(policy.forbiddenPatchFields ?? []);
  for (const patch of patches) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch))
      throw new Error('Profile 的每个补丁必须是对象。');
    for (const key of Object.keys(patch)) {
      if (!nativePatchFields.has(key))
        throw new Error(`原生 Include 补丁不支持字段 ${JSON.stringify(key)}`);
      if (forbidden.has(key)) throw new Error(`部署策略拒绝补丁字段 ${JSON.stringify(key)}`);
    }
  }
}

function assertSerializable(value: unknown, ancestors = new Set<object>()): void {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  )
    return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (
    typeof value !== 'object' ||
    (!Array.isArray(value) &&
      Object.getPrototypeOf(value) !== null &&
      Object.getPrototypeOf(Object.getPrototypeOf(value)) !== null)
  )
    throw new Error('Profile 配置必须只包含可序列化的普通值。');
  if (ancestors.has(value)) throw new Error('Profile 配置不能包含循环引用。');
  ancestors.add(value);
  for (const child of Object.values(value)) assertSerializable(child, ancestors);
  ancestors.delete(value);
}

function flattenEntries(entries: readonly EntryOptions[]): EntryOptions[] {
  return entries.flatMap((entry) => [
    entry,
    ...(entry.group && Array.isArray(entry.config) ? flattenEntries(entry.config) : [])
  ]);
}

/** Hook contract the caller supplies to detect unresolvable rows. */
export type ModuleResolutionProbe = (entry: EntryOptions) => boolean | Promise<boolean>;

/** Options for {@link compileNativeProfile}. */
export interface CompileProfileOptions {
  readonly policy?: DeploymentPatchPolicy;
  /** Returns true when the module for an entry is resolvable in the package closure. */
  readonly resolveModule?: ModuleResolutionProbe;
  /** Returns the assigned role for an entry, or undefined when unassigned. */
  readonly assignRole?: (entry: EntryOptions) => string | undefined;
  /** Roles whose entries are required for the compilation to be usable. */
  readonly requiredRoles?: readonly string[];
}

/** Layered composition result with per-entry provenance and stable identity. */
export interface CompiledProfile {
  /** The composed entry list, exactly what a Loader would mount. */
  readonly entries: readonly EntryOptions[];
  readonly bundleContracts?: readonly {
    declaration: PluginDeclaration;
    entryIds: readonly string[];
  }[];
  readonly diagnostics: readonly ProfileDiagnostic[];
  /** Every layer that touched an entry, outermost last. */
  readonly origins: ReadonlyMap<string, readonly ProfileLayerOrigin[]>;
  /** Normalizable identity for this parse; changes whenever any input asset changes. */
  readonly identity: ProfileIdentity;
}

/** Immutable identity of one profile parse. */
export interface ProfileIdentity {
  readonly compilerVersion: string;
  /** Digest over layer order, sources, asset digests, and canonical patches. */
  readonly digest: string;
  readonly layers: readonly {
    readonly origin: ProfileLayerOrigin;
    readonly assetDigest?: string;
    readonly patchesDigest: string;
  }[];
}

/**
 * Compose layers into the effective entry list using the native Include
 * semantics. Bundle layers come first, then deployment, then installation
 * overlays — the caller encodes the order, this function applies it and
 * records where every entry and skip came from.
 */
export function composeProfileLayers(
  layers: readonly ProfileLayer[],
  policy: DeploymentPatchPolicy = defaultDeploymentPolicy
): CompiledProfile {
  const diagnostics: ProfileDiagnostic[] = [];
  const origins = new Map<string, ProfileLayerOrigin[]>();
  const layerIdentities: {
    origin: ProfileLayerOrigin;
    assetDigest?: string;
    patchesDigest: string;
  }[] = [];
  let entries: EntryOptions[] = [];
  for (const layer of layers) {
    assertSerializable(layer.patches);
    validateLayerPatches(layer.patches, policy);
    if (!layer.expressionsApproved) {
      for (const patch of layer.patches)
        rejectExpressions(patch, `layer ${JSON.stringify(layer.origin)}`);
    }
    for (const patch of layer.patches) {
      const target = patch.id
        ? flattenEntries(entries).find((entry) => entry.id === patch.id)
        : undefined;
      const warns: string[] = [];
      entries = applyEntryPatches(entries, cloneLoaderConfig([patch]), (message, ...args) => {
        let index = 0;
        warns.push(message.replace(/%C/g, () => JSON.stringify(args[index++])));
      });
      for (const message of warns)
        diagnostics.push({
          severity: 'warning',
          code: 'patch-skipped',
          message,
          origin: layer.origin
        });
      if (!warns.length) {
        const touched = new Set<string>([
          ...(target ? [target.id] : []),
          ...flattenEntries(patch.insert ?? []).map((entry) => entry.id),
          ...((patch.group ?? target?.group) && Array.isArray(patch.config)
            ? flattenEntries(patch.config).map((entry) => entry.id)
            : [])
        ]);
        for (const id of touched) {
          const chain = origins.get(id) ?? [];
          if (chain.at(-1) !== layer.origin) chain.push(layer.origin);
          origins.set(id, chain);
        }
      }
    }
    layerIdentities.push({
      origin: layer.origin,
      ...(layer.assetDigest !== undefined ? { assetDigest: layer.assetDigest } : {}),
      patchesDigest: digestCanonical(
        layer.declaration
          ? { patches: layer.patches, declaration: layer.declaration }
          : layer.patches
      )
    });
  }
  const seen = new Set<string>();
  const allEntries = flattenEntries(entries);
  for (const entry of allEntries) {
    if (seen.has(entry.id)) {
      diagnostics.push({
        severity: 'error',
        code: 'duplicate-id',
        message: `条目 id 重复：${entry.id}`,
        entryId: entry.id
      });
      continue;
    }
    seen.add(entry.id);
    if (!origins.has(entry.id)) origins.set(entry.id, []);
  }
  const identity: ProfileIdentity = {
    compilerVersion: PROFILE_COMPILER_VERSION,
    digest: digestCanonical({ layers: layerIdentities }),
    layers: layerIdentities
  };
  const bundleContracts = layers.flatMap((layer) =>
    layer.declaration
      ? [
          {
            declaration: layer.declaration,
            entryIds: entries
              .filter((entry) => origins.get(entry.id)?.[0] === layer.origin)
              .map((entry) => entry.id)
          }
        ]
      : []
  );
  return {
    entries,
    diagnostics,
    origins,
    identity,
    ...(bundleContracts.length ? { bundleContracts } : {})
  };
}

/** Module/role probes enrich the same synchronous compilation used by Composition. */
export async function compileNativeProfile(
  layers: readonly ProfileLayer[],
  options: CompileProfileOptions = {}
): Promise<CompiledProfile> {
  const compiled = composeProfileLayers(layers, options.policy);
  const diagnostics = [...compiled.diagnostics];
  const allEntries = flattenEntries(compiled.entries);
  if (options.resolveModule) {
    for (const entry of allEntries) {
      if (entry.disabled) continue;
      const ok = await options.resolveModule(entry);
      if (!ok)
        diagnostics.push({
          severity: 'error',
          code: 'module-unresolvable',
          message: `条目 ${entry.id} 的模块 ${entry.name} 无法在包闭包中解析`,
          entryId: entry.id
        });
    }
  }
  if (options.assignRole) {
    const assigned = new Map<string, number>();
    for (const entry of allEntries) {
      if (entry.disabled) continue;
      const role = options.assignRole(entry);
      if (role === undefined) {
        diagnostics.push({
          severity: 'error',
          code: 'role-unassigned',
          message: `条目 ${entry.id}（${entry.name}）未分配任何运行时角色`,
          entryId: entry.id
        });
      } else {
        assigned.set(role, (assigned.get(role) ?? 0) + 1);
      }
    }
    for (const role of options.requiredRoles ?? []) {
      if (!assigned.has(role)) {
        diagnostics.push({
          severity: 'error',
          code: 'required-service-missing',
          message: `必需角色 ${role} 在组合后没有任何条目`
        });
      }
    }
  }
  return { ...compiled, diagnostics };
}

/** sha256 over raw asset bytes. */
export function digestAsset(bytes: Uint8Array | string): string {
  return typeof bytes === 'string' ? sha256Hex(bytes) : sha256BytesHex(bytes);
}

/**
 * Deterministic canonical serialization for parse identity. Expression nodes
 * are `{ __jsExpr }` plain objects, so they serialize as data here — the
 * original expression text becomes part of the identity without ever being
 * evaluated.
 */
function digestCanonical(value: unknown): string {
  return sha256Hex(stableStringify(value));
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const body = keys
    .map(
      (key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`
    )
    .join(',');
  return `{${body}}`;
}

/**
 * Resolved configuration revision facts persisted beside installations
 * (C02.9): desired (saved), validated (checked), and effective (running)
 * revisions are distinct; a volatile candidate that never took effect stays
 * visible as a desired≠effective difference.
 */
export interface ConfigurationRevisionRecord {
  readonly revisionId: string;
  readonly assetDigest: string;
  readonly layerIdentities: ProfileIdentity['layers'];
  readonly compilerVersion: string;
}

export function configurationRevision(
  identity: ProfileIdentity,
  assetDigest: string
): ConfigurationRevisionRecord {
  return {
    revisionId: digestCanonical({ identity: identity.digest, assetDigest }),
    assetDigest,
    layerIdentities: identity.layers,
    compilerVersion: identity.compilerVersion
  };
}
