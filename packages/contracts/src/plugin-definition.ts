import history from './plugin-history.json' with { type: 'json' };
import { z } from 'zod';
import {
  pluginCapabilityRequirementSchema,
  pluginClientRequirementsSchema,
  pluginPackageSelection
} from './plugin-requirements.js';
import {
  pluginDeclarationSchema,
  pluginClientMembers,
  pluginDirectoryMetadata,
  pluginPublicActions,
  type PluginDeclaration
} from './plugin-capability-declaration.js';
export * from './plugin-capability-declaration.js';
export {
  pluginClientRequirementsSchema,
  pluginCapabilityRequirementsSchema,
  type PluginClientRequirement,
  type PluginCapabilityRequirement
} from './plugin-requirements.js';

/** Existing materials must retain their original authorization boundary after uninstall. */
export function pluginMaterialDomain(key: string): string | undefined {
  if (key.startsWith('plugin-material:')) return key.split(':', 2)[1] ?? '';
  return Object.entries(history.materialPrefixes).find(([prefix]) => key.startsWith(prefix))?.[1];
}

export const pluginEntityIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

/**
 * The bootstrap tenant seeded by the config default (runtime.tenantId,
 * literal 'local') predates the UUIDv7 entity rule and is shared by the
 * personal-local desktop host and fresh web installs. Renaming it would have
 * to sweep every tenant_id column in the PostgreSQL ledger (300+ tables) and
 * the SQLite domain stores at once, so this one reserved literal stays the
 * only sanctioned non-UUID tenant owner id. Every other tenant, space,
 * account and binding id keeps the UUIDv7 invariant without exception.
 */
const reservedBootstrapTenantIdSchema = z.literal('local');
const enterpriseOwnerIdSchema = z.union([pluginEntityIdSchema, reservedBootstrapTenantIdSchema]);

/** Ownership is supplied by the authenticated host, never by a package. */
export const pluginOwnerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('local-owner'), id: pluginEntityIdSchema }),
  z.strictObject({ kind: z.literal('enterprise'), id: enterpriseOwnerIdSchema }),
  z.strictObject({ kind: z.literal('team'), id: pluginEntityIdSchema }),
  z.strictObject({ kind: z.literal('platform'), id: pluginEntityIdSchema }),
  z.strictObject({
    kind: z.literal('account'),
    id: z.union([pluginEntityIdSchema, z.string().regex(/^acct:[A-Za-z0-9_-]{1,200}$/)])
  })
]);
export type PluginOwner = z.infer<typeof pluginOwnerSchema>;

/** The tenant has no live owner an installation can be read for: disabled, closed or ambiguous. */
export class PluginOwnerUnavailableError extends Error {}

export function pluginOwnerKey(owner: PluginOwner): string {
  const parsed = pluginOwnerSchema.parse(owner);
  return `${parsed.kind}:${parsed.id}`;
}

export const pluginDigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const runtimeProvider = pluginCapabilityRequirementSchema.pick({ kind: true, id: true }).extend({
  version: z.string().min(1),
  packageKey: z.string().min(1),
  installationId: pluginEntityIdSchema,
  controlVersion: z.number().int().positive(),
  digest: pluginDigestSchema
});
export const pluginRuntimeCapabilitiesSchema = z.object({
  providers: z.array(runtimeProvider),
  dependencies: z.array(
    z.object({
      installationId: pluginEntityIdSchema,
      requires: pluginCapabilityRequirementSchema,
      provider: runtimeProvider.nullable(),
      issue: z
        .enum(['missing', 'incompatible', 'inactive', 'ambiguous', 'cycle', 'blocked'])
        .optional()
    })
  )
});
export type PluginRuntimeCapabilities = z.infer<typeof pluginRuntimeCapabilitiesSchema>;
/** A live contribution, sealed by the installation owner and never supplied by plugin arguments. */
export const pluginComponentBindingSchema = z.strictObject({
  installationId: pluginEntityIdSchema,
  packageId: pluginEntityIdSchema,
  packageKey: z.string().min(1).max(214),
  packageDigest: pluginDigestSchema,
  controlVersion: z.number().int().positive(),
  componentId: z.string().min(1).max(214),
  resourceId: pluginEntityIdSchema,
  /** A host-managed account grant may change independently of the installation. */
  connectionId: pluginEntityIdSchema.optional()
});
export type PluginComponentBinding = z.infer<typeof pluginComponentBindingSchema>;

// Retired identities must remain blocked even after removing their last provider.
// Keep existing private runtime data out of package discovery even after uninstall.
export const reservedPluginDirectories: readonly string[] = history.reservedDirectories;

const renamedBuiltins = new Set(history.renamed);
const withdrawn = new Map(
  history.withdrawn.flatMap((row) => row.packages.map((key) => [key, row] as const))
);

export function storedBuiltinPackageName(name: string): string {
  const match = /^@keeco\/(?:bundle-)?([a-z0-9-]+)$/.exec(name);
  return match && renamedBuiltins.has(match[1]!) ? '@keeco/plugins/' + match[1] : name;
}

export function withdrawalReason(name: string, hostFamily?: string) {
  const rule = withdrawn.get(storedBuiltinPackageName(name));
  if (rule?.hosts && (!hostFamily || !rule.hosts.includes(hostFamily))) return undefined;
  return rule?.message;
}
export function isWithdrawnBuiltinPackage(name: string, hostFamily?: string) {
  return withdrawalReason(name, hostFamily) !== undefined;
}

export const pluginPackageNameSchema = z
  .string()
  .min(1)
  .max(214)
  .regex(/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/);

/** Portable package paths are normalized without resolving against process cwd. */
export const pluginPackagePathSchema = z
  .string()
  .min(1)
  .max(1024)
  .transform((path) => (path.startsWith('./') ? path.slice(2) : path))
  .refine(
    (path) =>
      !/[\\:%]/u.test(path) &&
      [...path].every(
        (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127
      ) &&
      path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
    'Expected a contained package-relative path'
  );

const pluginExportSchema = z.string().regex(/^\.\/[a-z0-9][a-z0-9-]*$/);
export function profileBundlePackageName(selection: string): string {
  const match = pluginPackageSelection.exec(selection);
  if (!match) throw new Error('Invalid Profile Bundle selection');
  return match[1]!;
}

/** Return a contained manifest path inside the package pinned by the Profile lock. */
export function profileBundleManifestPath(selection: string, manifest: unknown): string {
  const metadata = parsePluginPackageMetadata(manifest);
  if (metadata.name !== profileBundlePackageName(selection))
    throw new Error('Profile selection does not belong to the pinned package');
  if (selection === metadata.packageKey || selection === metadata.name) return 'package.json';
  const exports = record(record(manifest, 'package.json').exports, 'package.json.exports');
  const key = '.' + selection.slice(metadata.name.length) + '/package.json';
  const path = pluginPackagePathSchema.parse(exports[key]);
  if (!path.endsWith('/package.json')) throw new Error('Expected an exported Bundle manifest');
  return path;
}
const bundleSchema = z.strictObject({
  /** Node export subpath for a standalone release from a shared npm package. */
  entry: pluginExportSchema.optional(),
  /** Sealed GET contracts executed on a browser resource selected in the current Session. */
  browserReads: pluginPackagePathSchema.optional(),
  browserPages: pluginPackagePathSchema.optional(),
  platforms: z.array(z.string().min(1)).min(1).optional(),
  patch: z.union([
    pluginPackagePathSchema.transform((path) => [path]),
    z.array(pluginPackagePathSchema).min(1).max(256)
  ])
});
const profileSchema = z.strictObject({
  bundles: z
    .array(z.string().min(1).max(214).regex(pluginPackageSelection))
    .max(1024)
    .refine((names) => new Set(names).size === names.length, 'Duplicate Bundle selection')
    .default([])
});
const clientSchema = z.strictObject({
  platform: z.string().min(1).max(80),
  requires: pluginClientRequirementsSchema.optional(),
  inject: z.array(pluginPackageNameSchema).max(256).optional(),
  immediately: z.boolean().optional(),
  external: z.array(z.string().min(1).max(214)).max(256).optional()
});

export const pluginRuntimeMetadataSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    bundle: bundleSchema.optional(),
    profile: profileSchema.optional(),
    client: clientSchema.optional()
  })
  .refine((value) => value.bundle !== undefined || value.profile !== undefined, {
    message: 'Runtime metadata requires a Bundle or Profile'
  });
export type PluginRuntimeMetadata = z.infer<typeof pluginRuntimeMetadataSchema>;

/** A bounded, host-generated failure that lifecycle owners can report without exposing plugin errors. */
export class PluginCapabilityMismatch extends Error {}

function hasManifestPluginDeclaration(manifest: Record<string, unknown>): boolean {
  const keeco = manifest.keeco;
  return !!keeco && typeof keeco === 'object' && Object.hasOwn(keeco, 'plugin');
}

export class UnsupportedManifestPluginDeclaration extends PluginCapabilityMismatch {
  readonly reason = 'manifest_plugin_declaration_unsupported' as const;
  constructor() {
    super('Move package.json keeco.plugin to the keeco row in the Bundle Cordis patch');
  }
}

interface BundleRelease {
  originalManifest: Record<string, unknown>;
  components: readonly { kind: string; descriptor?: Record<string, unknown> }[];
}

export function hasUnsupportedBundleDeclaration(release: BundleRelease): boolean {
  return (
    hasManifestPluginDeclaration(release.originalManifest) &&
    release.components.some((part) => part.kind === 'bundle-host')
  );
}

function patchDeclarationValue(release: BundleRelease): unknown {
  const value = release.components.find((part) => part.kind === 'bundle-host')?.descriptor
    ?.declaration;
  // Archived releases of other plugins may still carry the retired catalog section.
  if (value && typeof value === 'object' && 'section' in value && value.section === 'lingji') {
    const { section: _section, ...declaration } = value;
    return declaration;
  }
  return value;
}

const tagListsSchema = z.record(z.string(), z.array(z.string()));

export function releasePluginDeclaration(release: BundleRelease): PluginDeclaration | undefined {
  if (hasUnsupportedBundleDeclaration(release)) throw new UnsupportedManifestPluginDeclaration();
  const value = patchDeclarationValue(release);
  return value === undefined ? undefined : pluginDeclarationSchema.parse(value);
}

export function releasePluginDirectoryMetadata(
  release: BundleRelease,
  declaration = releasePluginDeclaration(release)
) {
  const lists = release.components.find((part) => part.kind === 'bundle-host')?.descriptor
    ?.tagLists;
  return pluginDirectoryMetadata(
    declaration,
    lists === undefined ? undefined : tagListsSchema.safeParse(lists).data
  );
}

/** Historical releases remain browsable without presenting obsolete cached declarations. */
export function pluginDeclarationDisplay(release: BundleRelease) {
  if (hasUnsupportedBundleDeclaration(release)) return undefined;
  const value = patchDeclarationValue(release);
  if (value === undefined) return undefined;
  const result = pluginDeclarationSchema.safeParse(value);
  if (!result.success) return undefined;
  const translations = result.data.specVersion === '1.1' ? result.data.translations : undefined;
  const members = result.data.specVersion === '1.1' ? pluginClientMembers(result.data) : [];
  // Catalog fields use scalar source text plus i18n, including declarations
  // whose translations use locale tags such as zh-CN rather than legacy zh.
  const translatedFields = {
    displayName: 'name',
    summary: 'summary',
    developer: 'developer',
    source: 'source'
  } as const;
  return {
    name: result.data.displayName,
    summary: result.data.summary,
    ...(translations
      ? {
          i18n: {
            defaultLocale: 'zh-CN',
            translations: Object.fromEntries(
              Object.entries(translations).map(([locale, copy]) => [
                locale,
                Object.fromEntries(
                  Object.entries(translatedFields).flatMap(([field, target]) => {
                    const value = copy[field as keyof typeof translatedFields];
                    return value ? [[target, value]] : [];
                  })
                )
              ])
            )
          }
        }
      : {}),
    ...(result.data.specVersion === '1.1' && result.data.developer
      ? { developer: result.data.developer }
      : {}),
    ...(result.data.specVersion === '1.1' && result.data.source
      ? { source: result.data.source }
      : {}),
    purpose: result.data.purpose,
    declaredCapabilities: result.data.capabilities,
    publicActions: pluginPublicActions(
      result.data.capabilities,
      result.data.specVersion === '1.1' ? result.data.publicActions : undefined
    ),
    ...(result.data.specVersion === '1.1'
      ? {
          ...(members.length ? { clientMembers: members } : {}),
          ...releasePluginDirectoryMetadata(release, result.data),
          ...(result.data.skills || result.data.mcps || result.data.agents || result.data.workflows
            ? { declaredSkills: result.data.skills ?? [] }
            : {}),
          declaredConnections: result.data.connections ?? [],
          ...(result.data.capabilityGroups?.length
            ? { capabilityGroups: result.data.capabilityGroups }
            : {}),
          declaredPermissions: result.data.permissions ?? []
        }
      : {})
  };
}

export interface PluginPackageMetadata {
  readonly name?: string;
  /** Original publisher version; Agent Plugins versions need not be SemVer. */
  readonly version?: string;
  /** Identity of the independently installable release. */
  readonly packageKey?: string;
  readonly runtime?: PluginRuntimeMetadata;
  readonly format: 'keeco' | 'dsh' | 'package';
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${path} must be an object`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    throw new Error(`${path} must be a plain object`);
  return value as Record<string, unknown>;
}

/** Read metadata only. This does not load code, trust publishers or grant permissions. */
export function parsePluginPackageMetadata(value: unknown): PluginPackageMetadata {
  const manifest = record(value, 'package.json');
  if (hasManifestPluginDeclaration(manifest)) throw new UnsupportedManifestPluginDeclaration();
  const name =
    manifest.name === undefined ? undefined : pluginPackageNameSchema.parse(manifest.name);
  const version =
    manifest.version === undefined ? undefined : z.string().min(1).max(512).parse(manifest.version);
  const own = manifest.keeco === undefined ? undefined : record(manifest.keeco, 'keeco').runtime;
  const native = own === undefined ? undefined : pluginRuntimeMetadataSchema.parse(own);
  let upstream: PluginRuntimeMetadata | undefined;
  if (manifest.dsh !== undefined) {
    const dsh = record(manifest.dsh, 'dsh');
    if (dsh.manifestVersion !== undefined && dsh.manifestVersion !== 1)
      throw new Error('Unsupported dsh.manifestVersion');
    if (dsh.bundle !== undefined || dsh.profile !== undefined) {
      // DSH owns its other metadata fields. Only the assembly fields are normalized here.
      const bundle = dsh.bundle === undefined ? undefined : record(dsh.bundle, 'dsh.bundle');
      const profile = dsh.profile === undefined ? undefined : record(dsh.profile, 'dsh.profile');
      upstream = pluginRuntimeMetadataSchema.parse({
        schemaVersion: 1,
        ...(bundle
          ? {
              bundle: {
                patch: bundle.patch,
                ...(bundle.platforms === undefined ? {} : { platforms: bundle.platforms })
              }
            }
          : {}),
        ...(profile ? { profile: { bundles: profile.bundles } } : {}),
        ...(dsh.client === undefined ? {} : { client: dsh.client })
      });
    }
  }
  if (native && upstream) {
    for (const field of ['bundle', 'profile', 'client'] as const) {
      if (
        native[field] !== undefined &&
        upstream[field] !== undefined &&
        JSON.stringify(native[field]) !== JSON.stringify(upstream[field])
      )
        throw new Error(`Conflicting keeco.runtime.${field} and dsh.${field}`);
    }
  }
  const runtime = native && upstream ? { ...upstream, ...native } : (native ?? upstream);
  const entry = runtime?.bundle?.entry;
  if (entry && (!name || !Object.hasOwn(record(manifest.exports, 'package.json.exports'), entry)))
    throw new Error('Bundle entry must be an export of the named npm package');
  return {
    ...(name === undefined ? {} : { name }),
    ...(name && runtime ? { packageKey: entry ? name + entry.slice(1) : name } : {}),
    ...(version === undefined ? {} : { version }),
    ...(runtime === undefined ? {} : { runtime }),
    format: native ? 'keeco' : upstream ? 'dsh' : 'package'
  };
}

export type PluginFormat = 'bundle' | 'agent-plugins';
export type PluginTargetHost = 'keeco' | 'dsh';

export type PluginAcquisitionSource =
  | { readonly type: 'npm'; readonly registry?: string }
  | { readonly type: 'git'; readonly url: string; readonly commit: string; readonly path?: string };

export interface PluginPackageRequest {
  readonly name: string;
  readonly version: string;
  readonly source: PluginAcquisitionSource;
}

/** Source identity and target code identity are intentionally separate. */
export interface PluginTargetArtifact {
  readonly sourceDigest: string;
  readonly targetDigest: string;
  readonly target: PluginTargetHost;
  readonly adapterVersion: string;
  readonly contractVersions: Readonly<Record<string, string>>;
  readonly dependencyLockDigest: string;
}

export interface PluginCompatibilityFinding {
  readonly path: string;
  readonly code: string;
  readonly message: string;
  readonly severity: 'warning' | 'error';
}

export type PluginContributionStatus = 'disabled' | 'preparing' | 'active' | 'failed' | 'releasing';

/** Authenticated projection of an approved, immutable browser artifact. */
export const pluginClientModuleSchema = z
  .object({
    installationId: pluginEntityIdSchema,
    members: z
      .array(
        z.strictObject({ id: z.string().min(1).max(128), kind: z.enum(['agent', 'workflow']) })
      )
      .min(1)
      .max(256)
      .optional(),
    moduleId: z.string().min(1).max(214),
    version: z.string().min(1).max(512),
    generation: z.string().min(1).max(512),
    format: z.enum(['keeco-client-v1', 'dsh-client-v1']),
    entry: pluginPackagePathSchema,
    assets: z
      .array(
        z
          .object({
            path: pluginPackagePathSchema,
            url: z.string().startsWith('/api/v1/plugins/client-assets/'),
            integrity: z.string().regex(/^sha256-[A-Za-z0-9+/]{43}=$/),
            kind: z.enum(['script', 'resource'])
          })
          .strict()
      )
      .min(1)
      .max(1024),
    dependencies: z.array(z.string().min(1)).max(128),
    requires: pluginClientRequirementsSchema.optional(),
    immediately: z.boolean().optional(),
    external: z.array(z.string().min(1)).max(128)
  })
  .strict();
export type PluginClientModule = z.infer<typeof pluginClientModuleSchema>;

const bundleLockPackageSchema = z.strictObject({
  name: pluginPackageNameSchema,
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/),
  contentDigest: z.string().regex(/^[a-f0-9]{64}$/),
  dependencies: z.record(pluginPackageNameSchema, z.string().min(1))
});
/** A portable, immutable package closure. This inventory is part of the approved revision digest. */
export const bundleClosureSchema = z.strictObject({
  version: z.literal(1),
  root: bundleLockPackageSchema,
  packages: z
    .array(
      bundleLockPackageSchema.extend({ prefix: z.string().regex(/^\.keeco-packages\/p\d+\/$/) })
    )
    .max(128)
});
export type BundleClosure = z.infer<typeof bundleClosureSchema>;
