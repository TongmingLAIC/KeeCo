import {
  PluginCapabilityMismatch,
  UnsupportedManifestPluginDeclaration,
  hasUnsupportedBundleDeclaration,
  parsePluginPackageMetadata,
  parseResourceIcon,
  releaseIconReferences,
  profileBundlePackageName,
  profileBundleManifestPath,
  bundleClosureSchema,
  storedBuiltinPackageName,
  withdrawalReason,
  isWithdrawnBuiltinPackage,
  isStandaloneSkillRevision,
  releasePluginDeclaration,
  canonicalPluginContract,
  pluginClientMembers,
  pluginAccessChangeSchema,
  pluginPointerValue,
  PluginOwnerUnavailableError,
  type PluginRuntimeCapabilities,
  type PluginCapabilityRequirement,
  type PluginAccessChange,
  type PluginAcquisition,
  type PluginPackageMetadata,
  type PluginPermissionChoice,
  type PluginOwner
} from '@keeco/contracts';
import { sha256Hex, sha256BytesHex } from '@keeco/contracts/sha256';
import { ArtifactUploadCapacityError } from '@keeco/artifacts/portable';
import { readBundleDeclaration } from '@keeco/harness/bundle-patch';
import {
  ensureManifestBinding,
  pinManifestRelease,
  recordManifestOrigin,
  restoreManifestIndex
} from './standard-manifest.js';
import {
  assertRuntimeDependencies,
  hasRequiredCapabilities,
  runtimeGraph,
  type RuntimeProvider
} from './runtime-capabilities.js';
import type { ManifestOrigin } from './standard-types.js';
import {
  assertPluginRequirementRanges,
  bundleStandardMembers,
  manifestPackageSupply,
  manifestInstallIndex,
  assembleManifestPackage
} from '@keeco/imports/local-preview';
import { newEntityId } from '@keeco/ids';
import type { PluginInstallationRecord, PluginScopeKind } from './types.js';
import type {
  StandardActor,
  StandardAuthorizationTarget,
  StandardAction,
  StandardAuthority,
  StandardArtifactPort,
  StandardPackageSupply,
  StandardPluginStore,
  StandardResourceSelection,
  StandardResourceView,
  StandardState,
  StandardRevision,
  StandardAssetRecord,
  StandardResourceOwner,
  StandardResourceContext,
  StandardAcquisition,
  StandardAudit,
  StandardControl
} from './standard-types.js';
import type { StandardComponent } from './standard-types.js';
import {
  standardInstallationInScope,
  readStandardState,
  StandardPluginError,
  StandardResourceDrainPending
} from './standard-types.js';

type ComponentKindFilter = StandardComponent['kind'] | readonly StandardComponent['kind'][];
function matchesComponent(revision: StandardRevision, filter?: ComponentKindFilter) {
  return (
    filter === undefined ||
    revision.components.some(({ kind }) =>
      typeof filter === 'string' ? kind === filter : filter.includes(kind)
    )
  );
}

const hash = (bytes: Uint8Array | string): string =>
  `sha256:${typeof bytes === 'string' ? sha256Hex(bytes) : sha256BytesHex(bytes)}`;
const fail = (code: StandardPluginError['code'], message: string): never => {
  throw new StandardPluginError(code, message);
};
function assertModelServiceScope(
  rev: StandardRevision,
  scope: PluginInstallationRecord['scopeKind']
) {
  if (scope !== 'tenant' && rev.components.some(({ kind }) => kind === 'model-service'))
    fail('invalid_package', 'Install a Model service for the organization');
}
function requiresBundleVerification(rev: StandardRevision, owner?: StandardResourceOwner): boolean {
  const contract = releasePluginDeclaration(rev);
  if (!contract) return false;
  // An independent browser contribution can activate on a client-only host when the
  // release promises no server operations, account providers, or resource permissions.
  return (
    !!owner ||
    contract.capabilities.length > 0 ||
    (contract.specVersion === '1.1' &&
      !!(contract.connections?.length || contract.permissions?.length)) ||
    !rev.components.some((component) => component.kind === 'client-module')
  );
}
function capabilityMismatch(cause: unknown): boolean {
  const seen = new Set<Error>();
  while (cause instanceof Error && !seen.has(cause)) {
    if (cause instanceof PluginCapabilityMismatch) return true;
    seen.add(cause);
    cause = cause.cause;
  }
  return false;
}
async function ownerOperation<T>(
  owner: StandardResourceOwner,
  phase: 'activation_failed' | 'release_failed',
  run: () => Promise<T>
): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    if (cause instanceof StandardPluginError || cause instanceof StandardResourceDrainPending)
      throw cause;
    throw new StandardPluginError(
      phase,
      'Plugin component operation failed',
      capabilityMismatch(cause)
        ? 'capability_contract_mismatch'
        : (owner.failureReason?.(cause) ?? 'component_failed')
    );
  }
}
function revision(state: StandardResourceView, packageId: string): StandardRevision {
  return (
    state.revisions.find((row) => row.packageId === packageId) ??
    fail('not_found', 'Standard revision not found')
  );
}
function codeDecision(
  state: StandardResourceView,
  rev: Pick<StandardRevision, 'packageId' | 'digest'>
) {
  return state.audits.findLast(
    (audit) =>
      ['code_approved', 'code_revoked'].includes(audit.action) &&
      audit.detail.packageId === rev.packageId &&
      audit.detail.digest === rev.digest
  )?.action;
}
function actorUpgrade(audit: StandardAudit) {
  return audit.action === 'upgrade_requested' && audit.detail.initiatedBy !== 'system';
}

function selectedRelease(
  control: StandardControl,
  installed: StandardRevision,
  upgrade: StandardAudit | undefined
) {
  if (control.releasePolicy === 'explicit') return true;
  // Only a system request for the installed builtin supersedes an older selection.
  return (
    !!upgrade &&
    (actorUpgrade(upgrade) ||
      upgrade.detail.targetPackageId !== installed.packageId ||
      installed.acquisition?.channel !== 'builtin')
  );
}

function latestUpgrade(state: StandardResourceView, id: string) {
  return state.audits.findLast(
    (audit) => audit.installationId === id && audit.action === 'upgrade_requested'
  );
}

function installation(
  state: StandardResourceView,
  id: string
): { row: StandardState['installations'][number]; control: StandardControl } {
  const row =
    state.installations.find((value) => value.id === id) ??
    fail('not_found', 'Standard installation not found');
  const control =
    state.controls.find((value) => value.installationId === id) ??
    fail('not_found', 'Standard control not found');
  return { row, control };
}
function cas(row: PluginInstallationRecord, expected: number): void {
  if (!Number.isSafeInteger(expected) || row.controlVersion !== expected)
    fail('cas_conflict', 'Installation control version changed');
}
export interface StandardPluginServiceOptions {
  workspaceId?: string;
  artifacts: StandardArtifactPort;
  deleteLocalFiles?(
    tenantId: string,
    revisions: StandardRevision[],
    artifactIds: string[]
  ): Promise<void>;
  authority: StandardAuthority;
  /** Explicit component owners; this service never evaluates package code or claims state-only activation. */
  owners?: Partial<Record<StandardComponent['kind'], StandardResourceOwner>>;
  now?: () => Date;
}
type StandardInstallInput = {
  packageId: string;
  idempotencyKey: string;
  hostSeedDigest?: string;
  scopeKind?: PluginScopeKind;
  scopeId?: string | null;
};

export class StandardPluginService {
  readonly durability: StandardPluginStore['standardDurability'];
  private readonly now: () => Date;
  private readonly builtinUploads = new Map<string, Promise<void>>();
  private standardTransitionCursor: { tenantId: string; installationId: string } | null = null;
  constructor(
    private readonly store: StandardPluginStore,
    private readonly options: StandardPluginServiceOptions
  ) {
    this.durability = store.standardDurability;
    this.now = options.now ?? (() => new Date());
  }
  private isWithdrawn(name: string) {
    return isWithdrawnBuiltinPackage(name, this.options.owners?.['bundle-host']?.hostFamily);
  }
  private assertCurrentPackageName(name: string) {
    const reason = withdrawalReason(name, this.options.owners?.['bundle-host']?.hostFamily);
    if (reason) fail('invalid_package', reason);
    const current = storedBuiltinPackageName(name);
    if (name !== current)
      fail('invalid_package', 'This builtin package was retired. Import ' + current);
  }
  private assertCurrentBundleFormat(rev: StandardRevision): void {
    if (rev.localFilesDeleted) fail('not_found', 'Local package files were deleted');
    this.assertCurrentPackageName(rev.packageKey);
    if (hasUnsupportedBundleDeclaration(rev)) {
      const error = new UnsupportedManifestPluginDeclaration();
      throw new StandardPluginError('invalid_package', error.message, error.reason);
    }
  }
  // Builtins acquired together share the same upload quota. Never hold a database
  // connection while waiting for a different bundle's uploads.
  private async queueBuiltinUploads(actor: StandardActor, work: () => Promise<void>) {
    const key = JSON.stringify([actor.tenantId, actor.subjectId]);
    const previous = this.builtinUploads.get(key) ?? Promise.resolve();
    const next = previous.then(work);
    const done = next.catch(() => {});
    this.builtinUploads.set(key, done);
    try {
      await next;
    } finally {
      if (this.builtinUploads.get(key) === done) this.builtinUploads.delete(key);
    }
  }

  private async authorize(
    actor: StandardActor,
    action: StandardAction,
    target: StandardAuthorizationTarget = {}
  ): Promise<void> {
    if (
      !actor.tenantId ||
      !actor.subjectId ||
      !['user', 'service'].includes(actor.subjectKind) ||
      !(await this.options.authority.authorize(actor, action, target))
    )
      fail('unauthorized', 'Current actor is not authorized');
  }
  /** Bulk form of {@link authorize}; authorities without a batch form keep the per-target path. */
  private async authorizeMany(
    actor: StandardActor,
    action: StandardAction,
    targets: readonly StandardAuthorizationTarget[]
  ): Promise<boolean[]> {
    if (!targets.length) return [];
    const authority = this.options.authority;
    if (authority.authorizeMany) return authority.authorizeMany(actor, action, targets);
    const decisions: boolean[] = [];
    for (const target of targets) decisions.push(await authority.authorize(actor, action, target));
    return decisions;
  }
  async assertAction(
    actor: StandardActor,
    action: StandardAction,
    target: StandardAuthorizationTarget = {}
  ): Promise<void> {
    return this.authorize(actor, action, target);
  }
  private read<T>(tenantId: string, select: (state: StandardState) => T): Promise<T> {
    return readStandardState(this.store, tenantId, select);
  }
  private readResources<T>(
    tenantId: string,
    selection: StandardResourceSelection,
    read: (state: StandardResourceView) => T
  ): Promise<T> {
    return this.store.readStandardResources
      ? this.store.readStandardResources(tenantId, selection, read)
      : this.readStandard(tenantId, read);
  }
  /** Trust is a digest-bound operator decision, independent of import/install/enable. */
  async setCodeApproval(
    actor: StandardActor,
    packageId: string,
    digest: string,
    approved: boolean
  ): Promise<void> {
    await this.authorize(actor, 'trust', { packageId });
    const affected = await this.store.transactStandard(actor.tenantId, (state) => {
      const rev = revision(state, packageId);
      if (rev.digest !== digest) fail('conflict', 'Package changed since code review');
      this.audit(state, actor, approved ? 'code_approved' : 'code_revoked', undefined, {
        packageId,
        digest
      });
      return state.installations
        .filter(
          (row) =>
            row.packageId === packageId &&
            ['active', 'partially_active', 'activating'].includes(row.observedState)
        )
        .map((row) => ({ id: row.id, version: row.controlVersion }));
    });
    if (!approved) for (const row of affected) await this.disable(actor, row.id, row.version);
  }
  async codeApproved(
    context: Pick<StandardResourceContext, 'actor' | 'packageId' | 'revisionDigest'>
  ): Promise<boolean> {
    return this.readResources(context.actor.tenantId, 'history', (state) => {
      return (
        codeDecision(state, { packageId: context.packageId, digest: context.revisionDigest }) ===
        'code_approved'
      );
    });
  }
  private audit(
    state: StandardState,
    actor: StandardActor,
    action: string,
    row?: PluginInstallationRecord,
    detail: Record<string, unknown> = {}
  ): void {
    state.audits.push({
      id: newEntityId(),
      tenantId: actor.tenantId,
      actorId: actor.subjectId,
      actorKind: actor.subjectKind,
      action,
      installationId: row?.id ?? null,
      packageId: row?.packageId ?? null,
      at: this.now().toISOString(),
      detail: { ...(row ? { controlVersion: row.controlVersion } : {}), ...detail }
    });
  }
  /** Revalidate exact persisted asset receipts, including optimized consumer projections. */
  async checkAssets(actor: StandardActor, assets: StandardAssetRecord[]): Promise<void> {
    if (assets.length === 0) return;
    const artifacts = this.options.artifacts;
    if (artifacts.getMany) {
      let found: Awaited<ReturnType<NonNullable<StandardArtifactPort['getMany']>>>;
      try {
        found = await artifacts.getMany(
          actor.tenantId,
          assets.map((asset) => asset.artifactId)
        );
      } catch {
        return fail('asset_unavailable', 'Bound artifact is unavailable');
      }
      const byId = new Map(found.map((record) => [record.id, record]));
      for (const asset of assets) {
        const record = byId.get(asset.artifactId);
        if (
          !record ||
          record.tenantId !== actor.tenantId ||
          record.status !== 'available' ||
          record.digest !== asset.digest ||
          record.sizeBytes !== asset.sizeBytes
        )
          fail('asset_unavailable', 'Bound artifact tenant, readiness or bytes changed');
      }
      return;
    }
    for (const asset of assets) {
      let found: Awaited<ReturnType<StandardArtifactPort['get']>>;
      try {
        found = await artifacts.get(actor.tenantId, asset.artifactId);
      } catch {
        return fail('asset_unavailable', 'Bound artifact is unavailable');
      }
      if (
        found.id !== asset.artifactId ||
        found.tenantId !== actor.tenantId ||
        found.status !== 'available' ||
        found.digest !== asset.digest ||
        found.sizeBytes !== asset.sizeBytes
      )
        fail('asset_unavailable', 'Bound artifact tenant, readiness or bytes changed');
    }
  }
  /** A private archive must go back to its authenticated owner’s catalog. */
  async isCatalogOwner(actor: StandardActor, expected: PluginOwner): Promise<boolean> {
    const owner = await this.store.ownerOf(actor.tenantId);
    return owner.kind === expected.kind && owner.id === expected.id;
  }

  /** Supply must be produced by the imports parser/reader adapter, never request-body descriptors.
   * The caller states how the bytes reached the host; a replay only fills a channel never recorded. */
  async importPackage(
    actor: StandardActor,
    supplied: StandardPackageSupply,
    idempotencyKey: string,
    expectedHeadDigest: string | null = null,
    expectedOwner?: PluginOwner,
    acquisition?: PluginAcquisition
  ): Promise<StandardRevision> {
    // Copy before the first await: a caller cannot mutate uploaded bytes/descriptors mid-import.
    const supply = structuredClone(supplied);
    this.assertCurrentPackageName(supply.packageKey);
    const manifestIndex = this.validateSupply(supply);
    if (!idempotencyKey || idempotencyKey.length > 200)
      fail('invalid_package', 'Invalid idempotency key');
    await this.authorize(actor, 'import', { packageKey: supply.packageKey });
    const owner = await this.store.ownerOf(actor.tenantId);
    if (expectedOwner && (owner.kind !== expectedOwner.kind || owner.id !== expectedOwner.id))
      fail('unauthorized', 'Personal catalog is required for this import');
    const job = await this.store.transactStandard(actor.tenantId, (state) => {
      const old = state.imports.find((value) => value.idempotencyKey === idempotencyKey);
      if (old) {
        if (
          old.digest !== supply.digest ||
          old.packageKey !== supply.packageKey ||
          old.expectedHeadDigest !== expectedHeadDigest
        )
          fail('conflict', 'Import key refers to another request');
        return old;
      }
      const created = {
        id: newEntityId(),
        tenantId: actor.tenantId,
        idempotencyKey,
        digest: supply.digest,
        packageKey: supply.packageKey,
        expectedHeadDigest,
        status: 'uploading' as const,
        assets: [],
        packageId: null,
        error: null,
        createdAt: this.now().toISOString(),
        updatedAt: this.now().toISOString()
      };
      state.imports.push(created);
      return created;
    });
    if (job.status === 'completed' && job.packageId) {
      const existing = await this.readStandard(actor.tenantId, (state) =>
        revision(state, job.packageId!)
      );
      if (existing.localFilesDeleted) fail('not_found', 'Local package files were deleted');
      await this.checkAssets(actor, existing.assets);
      await this.authorize(actor, 'import', { packageKey: supply.packageKey });
      if (manifestIndex && !existing.manifestIndex)
        return this.store.transactStandard(actor.tenantId, (state) =>
          restoreManifestIndex(state, revision(state, existing.packageId), manifestIndex)
        );
      return existing;
    }
    try {
      const existing = await this.readStandard(actor.tenantId, (state) =>
        state.revisions.find(
          (row) =>
            !row.localFilesDeleted &&
            row.packageKey === supply.packageKey &&
            row.digest === supply.digest
        )
      );
      const assets: StandardAssetRecord[] = [];
      if (existing) {
        await this.checkAssets(actor, existing.assets);
        assets.push(...existing.assets);
      } else {
        const upload = async (file: StandardPackageSupply['files'][number]) => {
          const uploaded = await this.options.artifacts.put({
            tenantId: actor.tenantId,
            name: file.path.length <= 500 ? file.path : `standard-${hash(file.path).slice(7)}`,
            mediaType: file.mediaType,
            createdBy: actor.subjectId,
            idempotencyKey: `standard:${job.id}:${hash(file.path)}`,
            expectedDigest: file.digest,
            content: (async function* () {
              yield file.content;
            })()
          });
          const asset = {
            path: file.path,
            artifactId: uploaded.record.id,
            digest: file.digest,
            sizeBytes: file.content.byteLength
          };
          await this.checkAssets(actor, [asset]);
          await this.store.transactStandard(
            actor.tenantId,
            (state) => {
              const current = state.imports.find((row) => row.id === job.id)!;
              if (!current.assets.some((row) => row.path === asset.path))
                current.assets.push(asset);
              current.updatedAt = this.now().toISOString();
            },
            { importId: job.id }
          );
          return asset;
        };
        const uploadFiles = async (batchSize: number) => {
          for (let offset = 0; offset < supply.files.length; offset += batchSize) {
            const files = supply.files.slice(offset, offset + batchSize);
            const writes = await Promise.allSettled(files.map(upload));
            for (const [index, write] of writes.entries()) {
              if (write.status === 'fulfilled') assets.push(write.value);
              // The other uploads have released their slots. A tight quota can still import serially.
              else if (files.length > 1 && write.reason instanceof ArtifactUploadCapacityError)
                assets.push(await upload(files[index]!));
              else throw write.reason;
            }
          }
        };
        if (acquisition?.channel === 'builtin') {
          await this.queueBuiltinUploads(actor, async () => {
            await this.authorize(actor, 'import', { packageKey: supply.packageKey });
            await uploadFiles(3);
          });
        } else await uploadFiles(1);
      }
      await this.checkAssets(actor, assets);
      await this.authorize(actor, 'import', { packageKey: supply.packageKey });
      return await this.store.transactStandard(actor.tenantId, (state) => {
        const current = state.imports.find((row) => row.id === job.id)!;
        const same = state.revisions.find(
          (row) =>
            !row.localFilesDeleted &&
            row.packageKey === supply.packageKey &&
            row.digest === supply.digest
        );
        if (existing && revision(state, existing.packageId).localFilesDeleted)
          fail('conflict', 'Package files were deleted during import; start a new import');
        let result = same && restoreManifestIndex(state, same, manifestIndex);
        if (result) {
          // Authoring names what the host's user developed: it claims a plain local import and nothing else.
          if (
            acquisition &&
            (!result.acquisition ||
              (acquisition.channel === 'authored' && result.acquisition.channel === 'local'))
          )
            result.acquisition = acquisition;
        } else {
          const releases = state.revisions
            .filter((row) => row.packageKey === supply.packageKey)
            .sort((a, b) => b.sequence - a.sequence);
          const head = releases.find((row) => !row.localFilesDeleted);
          if ((head?.digest ?? null) !== expectedHeadDigest)
            fail('conflict', 'Package head changed; review and supply its explicit digest');
          const packageId = newEntityId();
          const sequence = (releases[0]?.sequence ?? 0) + 1;
          // A package whose local files were deleted keeps its row; a re-import is a new release.
          const contentVersion = `content:${supply.digest}`;
          const version = state.packages.some(
            (row) =>
              row.sourceNamespace === supply.format &&
              row.packageKey === supply.packageKey &&
              row.version === contentVersion
          )
            ? `${contentVersion}~${sequence}`
            : contentVersion;
          result = {
            owner,
            packageId,
            tenantId: actor.tenantId,
            packageKey: supply.packageKey,
            digest: supply.digest,
            sequence,
            format: supply.format,
            ...(manifestIndex ? { manifestIndex } : {}),
            originalVersion: supply.originalVersion,
            originalManifest: supply.originalManifest,
            directories: supply.directories,
            components: supply.components,
            assets,
            ...(acquisition ? { acquisition } : {}),
            createdAt: this.now().toISOString()
          };
          state.revisions.push(result);
          state.packages.push({
            owner,
            id: packageId,
            tenantId: actor.tenantId,
            sourceNamespace: supply.format,
            packageKey: supply.packageKey,
            version,
            digest: supply.digest,
            kind: supply.format,
            trust: 'untrusted',
            manifest: {
              originalVersion: supply.originalVersion,
              originalManifest: supply.originalManifest,
              diagnostics: supply.diagnostics
            },
            dependencies: [],
            status: 'available',
            createdAt: result.createdAt
          });
          this.audit(state, actor, 'import', undefined, { packageId, digest: supply.digest });
        }
        current.status = 'completed';
        current.packageId = result.packageId;
        current.assets = result.assets;
        current.error = null;
        current.updatedAt = this.now().toISOString();
        return result;
      });
    } catch (error) {
      // Keep inert upload checkpoints for deterministic retry; never delete shared artifact bytes.
      await this.store
        .transactStandard(actor.tenantId, (state) => {
          const current = state.imports.find((row) => row.id === job.id)!;
          if (current.status !== 'completed') {
            current.status = 'failed';
            current.error = error instanceof StandardPluginError ? error.code : 'import_failed';
            current.updatedAt = this.now().toISOString();
          }
        })
        .catch(() => {});
      throw error;
    }
  }
  private validateSupply(supply: StandardPackageSupply) {
    let manifestIndex: StandardRevision['manifestIndex'];
    const pathOk = (path: string): boolean =>
      path.length > 0 &&
      path.length <= 1024 &&
      !path.includes('\\') &&
      ![...path].some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
      ) &&
      !path.startsWith('/') &&
      !/^[A-Za-z]:/.test(path) &&
      path.split('/').length <= 16 &&
      path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
    if (
      !supply.packageKey ||
      !['bundle', 'agent-plugins', 'keeco-manifest'].includes(supply.format) ||
      supply.files.length > 4096 ||
      supply.directories.length > 4096
    )
      fail('invalid_package', 'Invalid package inventory');
    let total = 0;
    const paths = new Set<string>();
    for (const file of supply.files) {
      total += file.content.byteLength;
      if (
        !pathOk(file.path) ||
        paths.has(file.path) ||
        file.content.byteLength > 8 * 1024 * 1024 ||
        hash(file.content) !== file.digest ||
        file.mediaType.length > 200
      )
        fail('invalid_package', 'Invalid package bytes');
      paths.add(file.path);
    }
    if (
      total > 64 * 1024 * 1024 ||
      !paths.has(
        supply.format === 'keeco-manifest'
          ? 'keeco.yaml'
          : supply.format === 'bundle'
            ? 'package.json'
            : 'plugin.json'
      )
    )
      fail('invalid_package', 'Invalid package size or manifest');
    if (
      supply.directories.some((path) => !pathOk(path) || paths.has(path)) ||
      new Set(supply.directories).size !== supply.directories.length
    )
      fail('invalid_package', 'Invalid directories');
    const digest = hash(
      JSON.stringify({
        files: [...supply.files]
          .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
          .map((file) => [file.path, file.digest]),
        directories: [...supply.directories].sort()
      })
    );
    if (digest !== supply.digest) fail('invalid_package', 'Package digest mismatch');
    if (
      supply.format !== 'keeco-manifest' &&
      (supply.manifestIndex || (supply.format === 'bundle' && paths.has('keeco.yaml')))
    ) {
      const assembly = assembleManifestPackage(supply.files, { directories: supply.directories });
      const verified = manifestPackageSupply(supply.files, assembly, supply.directories);
      if (
        verified.format !== supply.format ||
        verified.digest !== supply.digest ||
        verified.packageKey !== supply.packageKey ||
        verified.originalVersion !== supply.originalVersion
      )
        throw new StandardPluginError(
          'invalid_package',
          'Package projection differs from keeco.yaml'
        );
      manifestIndex = manifestInstallIndex(assembly);
    }
    if (supply.format === 'keeco-manifest') {
      const assembly = assembleManifestPackage(supply.files, { directories: supply.directories });
      const verified = manifestPackageSupply(supply.files, assembly, supply.directories);
      if (
        verified.format !== 'keeco-manifest' ||
        supply.digest !== verified.digest ||
        supply.packageKey !== verified.packageKey ||
        supply.originalVersion !== verified.originalVersion
      )
        throw new StandardPluginError(
          'invalid_package',
          'Manifest release does not match its files'
        );
      supply.components = verified.components;
      supply.originalManifest = verified.originalManifest;
      manifestIndex = verified.manifestIndex;
    }
    if (supply.format === 'bundle') {
      const manifest = supply.files.find((file) => file.path === 'package.json')!;
      try {
        const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifest.content));
        const metadata = parsePluginPackageMetadata(raw);
        if (
          !metadata.runtime ||
          metadata.format !== 'keeco' ||
          metadata.packageKey !== supply.packageKey ||
          metadata.version !== supply.originalVersion
        )
          throw new Error('Expected matching KeeCo Bundle or Profile metadata');
        const files = new Map(supply.files.map((file) => [file.path, file.content]));
        const readContract = (pkg: PluginPackageMetadata, prefix: string) => {
          if (pkg.packageKey) this.assertCurrentPackageName(pkg.packageKey);
          const contract = readBundleDeclaration(pkg, (path) => files.get(prefix + path));
          if (pkg.runtime?.bundle && contract?.specVersion !== '1.1')
            throw new StandardPluginError(
              'invalid_package',
              'New Bundle releases require a 1.1 keeco declaration in their Cordis patch',
              'bundle_contract_required'
            );
          assertPluginRequirementRanges(contract, pkg.runtime?.client);
          return contract;
        };
        const declaration = readContract(metadata, '');
        if (declaration?.specVersion === '1.1') {
          const members = supply.components.filter(
            (part) => part.kind === 'agent-skill' || part.kind === 'mcp-server'
          );
          if (declaration.skills?.length || declaration.mcps?.length || members.length) {
            const expected = bundleStandardMembers(
              declaration,
              raw,
              files,
              new Set(supply.directories)
            );
            const byId = new Map(members.map((member) => [member.id, member]));
            if (
              members.length !== expected.length ||
              expected.some(
                (part) =>
                  canonicalPluginContract(part) !== canonicalPluginContract(byId.get(part.id))
              )
            )
              throw new Error('Bundle skill or MCP inventory differs from sealed files');
          }
          const views = pluginClientMembers(declaration).map(({ id, kind }) => ({ id, kind }));
          const clients = supply.components.filter((part) => part.kind === 'client-module');
          if (
            views.length &&
            (clients.length !== 1 ||
              clients[0]!.descriptor.format !== 'keeco-client-v1' ||
              !metadata.runtime?.client ||
              raw.keecoTarget?.clientFormat === 'dsh-client-v1')
          )
            throw new Error('Declared client members require their native client module');
          for (const client of clients) {
            const metadataClient = metadata.runtime.client;
            if (
              client.descriptor.moduleId !== metadata.packageKey ||
              client.descriptor.version !== metadata.version ||
              client.descriptor.immediately !== metadataClient?.immediately ||
              canonicalPluginContract(client.descriptor.external ?? []) !==
                canonicalPluginContract(metadataClient?.external ?? []) ||
              canonicalPluginContract(client.descriptor.dependencies ?? []) !==
                canonicalPluginContract(metadataClient?.inject ?? []) ||
              canonicalPluginContract(client.descriptor.requires ?? []) !==
                canonicalPluginContract(metadataClient?.requires ?? [])
            )
              throw new Error(
                'Bundle client dependency declarations differ from their sealed metadata'
              );
            if (declaration.mcps && client.assetPaths.includes('mcp.json'))
              throw new Error('Declared MCP configuration belongs to its server');
            if (
              canonicalPluginContract(client.descriptor.members ?? []) !==
              canonicalPluginContract(views)
            )
              throw new Error('Bundle client members differ from their patch');
          }
        }
        const selected = metadata.runtime.profile?.bundles ?? [];
        if (selected.length) {
          const decode = (path: string) =>
            JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files.get(path)));
          const lock = bundleClosureSchema.parse(decode('keeco.lock.json'));
          for (const name of selected) {
            const pinned = lock.packages.find((pkg) => pkg.name === profileBundlePackageName(name));
            if (!pinned) throw new Error('Profile Bundle is outside the sealed release');
            const parent = decode(pinned.prefix + 'package.json');
            if (parsePluginPackageMetadata(parent).version !== pinned.version)
              throw new Error('Invalid pinned package version');
            const path = profileBundleManifestPath(name, parent);
            const child = parsePluginPackageMetadata(
              path === 'package.json' ? parent : decode(pinned.prefix + path)
            );
            if (!child.runtime?.bundle || child.packageKey !== name)
              throw new Error('Invalid Profile Bundle identity');
            readContract(child, pinned.prefix + path.slice(0, -'package.json'.length));
          }
        }
        if (
          declaration &&
          supply.components.filter((part) => part.kind === 'bundle-host').length !== 1
        )
          throw new Error('Declared capabilities require their matching Bundle host');
        // The catalog and activation must both use the manifest from the immutable release.
        supply.originalManifest = raw;
        for (const host of supply.components.filter((part) => part.kind === 'bundle-host')) {
          delete host.descriptor.declaration;
          if (declaration) host.descriptor.declaration = declaration;
        }
      } catch (cause) {
        if (cause instanceof StandardPluginError) throw cause;
        if (cause instanceof UnsupportedManifestPluginDeclaration)
          throw new StandardPluginError('invalid_package', cause.message, cause.reason);
        fail('invalid_package', 'Invalid Bundle package manifest or capability declaration');
      }
    }
    const ids = new Set<string>();
    for (const component of supply.components) {
      if (
        !component.id ||
        ids.has(component.id) ||
        ![
          'agent-skill',
          'mcp-server',
          'trusted-service',
          'session-command',
          'client-module',
          'bundle-host',
          ...(supply.format === 'keeco-manifest' ? ['manifest-member', 'model-service'] : [])
        ].includes(component.kind) ||
        component.assetPaths.some((path) => !paths.has(path))
      )
        fail('invalid_package', 'Invalid component mapping');
      ids.add(component.id);
    }
    return manifestIndex;
  }
  private async visibleManifestProviders(actor: StandardActor, target: StandardRevision) {
    const visible = new Map<string, string>();
    if (target.manifestIndex && Object.keys(target.manifestIndex.dependencies).length) {
      for (const { installation } of await this.listInstallations(actor))
        visible.set(installation.id, installation.packageId);
    }
    return visible;
  }
  async install(
    actor: StandardActor,
    input: StandardInstallInput,
    verifiedOrigin?: ManifestOrigin
  ): Promise<PluginInstallationRecord> {
    return (await this.installWithRevision(actor, input, verifiedOrigin)).installation;
  }
  async installWithRevision(
    actor: StandardActor,
    input: StandardInstallInput,
    verifiedOrigin?: ManifestOrigin
  ) {
    const scopeKind = input.scopeKind ?? 'tenant';
    const scopeId = scopeKind === 'tenant' ? null : (input.scopeId ?? null);
    if (
      !input.idempotencyKey ||
      !['tenant', 'workspace', 'user'].includes(scopeKind) ||
      (scopeKind !== 'tenant' && !scopeId)
    )
      fail('invalid_package', 'Invalid installation request');
    const target = await this.readStandard(actor.tenantId, (state) =>
      revision(state, input.packageId)
    );
    const authorizationTarget = {
      packageId: target.packageId,
      packageKey: target.packageKey,
      scopeKind,
      scopeId
    };
    await this.authorize(actor, 'install', authorizationTarget);
    assertModelServiceScope(target, scopeKind);
    this.assertCurrentBundleFormat(target);
    await this.checkAssets(actor, target.assets);
    await this.authorize(actor, 'install', authorizationTarget);
    const visible = await this.visibleManifestProviders(actor, target);
    const record = await this.store.transactStandard(actor.tenantId, (state) => {
      this.assertCurrentBundleFormat(revision(state, target.packageId));
      const old = state.installations.find((row) => row.idempotencyKey === input.idempotencyKey);
      if (old) {
        if (
          old.packageId !== target.packageId ||
          old.scopeKind !== scopeKind ||
          old.scopeId !== scopeId
        )
          fail('conflict', 'Installation key belongs to a different request');
        ensureManifestBinding(state, target, old, visible);
        recordManifestOrigin(state, old, verifiedOrigin);
        return old;
      }
      const sibling = state.installations.find(
        (row) =>
          row.observedState !== 'tombstoned' &&
          row.scopeKind === scopeKind &&
          row.scopeId === scopeId &&
          storedBuiltinPackageName(revision(state, row.packageId).packageKey) === target.packageKey
      );
      if (sibling) {
        if (sibling.packageId === target.packageId) {
          ensureManifestBinding(state, target, sibling, visible);
          recordManifestOrigin(state, sibling, verifiedOrigin);
          return sibling;
        }
        fail('conflict', 'Explicit upgrade required');
      }
      const now = this.now().toISOString();
      const row: PluginInstallationRecord = {
        owner: target.owner,
        id: newEntityId(),
        tenantId: actor.tenantId,
        packageId: target.packageId,
        scopeKind,
        scopeId,
        desiredState: 'disabled',
        observedState: 'installed_disabled',
        controlVersion: 1,
        idempotencyKey: input.idempotencyKey,
        activatedAt: null,
        revokedAt: null,
        revokeReason: null,
        lastError: null,
        createdAt: now,
        updatedAt: now
      };
      state.installations.push(row);
      state.controls.push({
        releasePolicy:
          input.hostSeedDigest === target.digest && target.acquisition?.channel === 'builtin'
            ? 'host'
            : 'explicit',
        installationId: row.id,
        tenantId: actor.tenantId,
        phase: 'idle',
        operation: null,
        operationId: null,
        targetPackageId: null,
        acquisitions: [],
        reason: null
      });
      ensureManifestBinding(state, target, row, visible);
      recordManifestOrigin(state, row, verifiedOrigin);
      this.audit(state, actor, 'install', row);
      return row;
    });
    return { installation: record, revision: target };
  }
  async inspect(
    actor: StandardActor,
    id: string
  ): Promise<{
    installation: PluginInstallationRecord;
    control: StandardControl;
    revision: StandardRevision;
  }> {
    await this.authorize(actor, 'read', { installationId: id });
    return this.readResources(actor.tenantId, { installationId: id }, (state) => {
      const { row, control } = installation(state, id);
      return { installation: row, control, revision: revision(state, row.packageId) };
    });
  }
  async admitBundle(context: StandardResourceContext) {
    const { actor, installationId } = context;
    await this.authorize(actor, 'read', { installationId });
    return this.readResources(actor.tenantId, { installationId }, (state) => {
      const { row, control } = installation(state, installationId);
      const installed = revision(state, row.packageId);
      if (codeDecision(state, installed) !== 'code_approved')
        fail('unauthorized', 'Bundle code approval is absent or withdrawn');
      if (
        row.desiredState !== 'enabled' ||
        !['activating', 'active', 'partially_active'].includes(row.observedState) ||
        row.controlVersion !== context.controlVersion ||
        installed.packageId !== context.packageId ||
        installed.digest !== context.revisionDigest ||
        !installed.components.some(
          (part) => part.kind === 'bundle-host' && part.id === context.component.id
        ) ||
        !control.acquisitions.some(
          (acquisition) =>
            acquisition.key === context.acquisitionKey &&
            acquisition.packageId === context.packageId &&
            acquisition.controlVersion === context.controlVersion &&
            acquisition.componentId === context.component.id &&
            !acquisition.released &&
            !acquisition.failure
        )
      )
        fail('cas_conflict', 'Bundle activation was superseded');
      return { control, revision: installed };
    });
  }

  private dependencyGraph(state: StandardResourceView, visible?: ReadonlyMap<string, string>) {
    const revisions = new Map(state.revisions.map((item) => [item.packageId, item]));
    const controls = new Map(state.controls.map((item) => [item.installationId, item]));
    return runtimeGraph(
      state.installations.flatMap((installation) => {
        if (visible && visible.get(installation.id) !== installation.packageId) return [];
        const revision = revisions.get(installation.packageId);
        const control = controls.get(installation.id);
        if (!revision || !control) return [];
        return [
          {
            installation,
            revision,
            control,
            codeApproved: codeDecision(state, revision) === 'code_approved'
          }
        ];
      }),
      this.options.owners?.['bundle-host']
    );
  }
  private async runtimeVisibility(actor: StandardActor, workspaceId = this.options.workspaceId) {
    await this.authorize(actor, 'read');
    const candidates = await this.readResources(actor.tenantId, 'installations', (state) =>
      state.installations
        .filter(
          (row) =>
            row.desiredState !== 'uninstalled' &&
            standardInstallationInScope(row, actor, workspaceId)
        )
        .map(({ id, packageId, scopeKind, scopeId }) => ({
          installationId: id,
          packageId,
          scopeKind,
          scopeId
        }))
    );
    const allowed = await this.authorizeMany(actor, 'read', candidates);
    return new Map(
      candidates
        .filter((_, index) => allowed[index])
        .map((row) => [row.installationId, row.packageId])
    );
  }

  async runtimeCapabilities(
    actor: StandardActor,
    workspaceId = this.options.workspaceId
  ): Promise<PluginRuntimeCapabilities> {
    const visible = await this.runtimeVisibility(actor, workspaceId);
    return this.readResources(actor.tenantId, 'installations', (state) => {
      const { providers, dependencies } = this.dependencyGraph(state, visible);
      return { providers, dependencies };
    });
  }

  /** Discovery only. The selected operation still needs its own grants and an admitted invocation. */
  async resolveRuntimeCapability(
    actor: StandardActor,
    binding: { installationId: string; controlVersion: number; digest: string },
    kind: PluginCapabilityRequirement['kind'],
    id: string,
    workspaceId = this.options.workspaceId
  ): Promise<RuntimeProvider | null> {
    const { installationId, controlVersion, digest } = binding;
    await this.authorizeComponent(
      actor,
      installationId,
      'host',
      controlVersion,
      digest,
      workspaceId
    );
    const read = async () => {
      const visible = await this.runtimeVisibility(actor, workspaceId);
      return this.readResources(actor.tenantId, 'installations', (state) => {
        const { row } = installation(state, installationId);
        const graph = this.dependencyGraph(state, visible);
        if (
          !graph.live.has(installationId) ||
          row.controlVersion !== controlVersion ||
          revision(state, row.packageId).digest !== digest
        )
          fail('conflict', 'Plugin consumer changed');
        assertRuntimeDependencies(graph, installationId);
        const edge = graph.dependencies.find(
          (value) =>
            value.installationId === installationId &&
            value.requires.kind === kind &&
            value.requires.id === id
        );
        return (edge ?? fail('unauthorized', 'Undeclared capability requirement')).provider;
      });
    };
    const provider = await read();
    if (provider) {
      await this.authorizeComponent(
        actor,
        provider.installationId,
        'host',
        provider.controlVersion,
        provider.digest,
        workspaceId
      );
      const latest = await read();
      if (
        latest?.installationId !== provider.installationId ||
        latest.controlVersion !== provider.controlVersion ||
        latest.digest !== provider.digest
      )
        fail('conflict', 'Plugin provider changed');
    }
    return provider;
  }

  /** A permission decision belongs to one authenticated subject and a sealed operation contract. */
  async capabilityAccess(
    actor: StandardActor,
    id: string,
    operation: string,
    expectedDigest: string,
    change?: PluginAccessChange,
    workspaceId = this.options.workspaceId
  ) {
    await this.authorize(actor, change ? 'invoke' : 'read', {
      installationId: id,
      componentId: 'host'
    });
    if (change) change = pluginAccessChangeSchema.parse(change);
    const access = (state: StandardState) => {
      const { row } = installation(state, id);
      if (!standardInstallationInScope(row, actor, workspaceId))
        fail('unauthorized', 'Installation outside subject scope');
      if (
        change?.allowed &&
        (row.desiredState !== 'enabled' ||
          !['active', 'partially_active'].includes(row.observedState))
      )
        fail('conflict', 'Enable the installation before granting access');
      const rev = revision(state, row.packageId);
      if (rev.digest !== expectedDigest)
        fail('conflict', 'Package changed since permission review');
      const declaration = releasePluginDeclaration(rev);
      const cap =
        declaration?.specVersion === '1.1'
          ? declaration.capabilities.find((c) => c.id === operation && c.kind === 'tool')
          : undefined;
      if (!cap || cap.kind !== 'tool')
        throw new StandardPluginError('not_found', 'Unknown declared tool');
      const contract = hash(
        canonicalPluginContract([
          cap,
          cap.permissions.map(
            (p) =>
              declaration?.specVersion === '1.1' &&
              declaration.connections?.find((c) => c.id === p.connection)
          )
        ])
      );
      let record: StandardState['audits'][number] | undefined;
      // Tenant writes are serialized. The sequence also orders decisions from different processes in one millisecond.
      for (const candidate of state.audits) {
        if (
          candidate.installationId === id &&
          candidate.actorId === actor.subjectId &&
          candidate.actorKind === actor.subjectKind &&
          candidate.detail.operation === operation &&
          (candidate.action === 'capability_granted' ||
            candidate.action === 'capability_withdrawn') &&
          (!record || Number(candidate.detail.sequence ?? 0) >= Number(record.detail.sequence ?? 0))
        )
          record = candidate;
      }
      if (change) {
        if (
          change.capability !== operation ||
          change.digest !== expectedDigest ||
          actor.subjectKind !== 'user'
        )
          fail('unauthorized', 'Invalid permission subject');
        if (
          change.allowed &&
          (change.choices.length !== cap.permissions.length ||
            change.choices.some((choice, i) => {
              const permission = cap.permissions[i]!;
              return (
                Boolean(choice.connectionId) !== Boolean(permission.connection) ||
                Boolean(choice.resourceId) !== Boolean(permission.target)
              );
            }) ||
            (change.expiresAt && Date.parse(change.expiresAt) <= this.now().getTime()))
        )
          fail('invalid_package', 'Invalid permission choices');
        this.audit(
          state,
          actor,
          change.allowed ? 'capability_granted' : 'capability_withdrawn',
          row,
          {
            operation,
            contract,
            sequence: Number(record?.detail.sequence ?? 0) + 1,
            choices: change.allowed ? change.choices : [],
            expiresAt: change.expiresAt ?? null
          }
        );
        record = state.audits.at(-1);
      }
      const grant =
        record?.action === 'capability_granted' && record.detail.contract === contract
          ? record
          : undefined;
      const expiry = grant?.detail.expiresAt;
      const allowed = !!grant && (!expiry || Date.parse(String(expiry)) > this.now().getTime());
      return {
        allowed,
        choices:
          allowed && grant ? structuredClone(grant.detail.choices as PluginPermissionChoice[]) : [],
        expiresAt: typeof expiry === 'string' ? expiry : null
      };
    };
    return change
      ? this.store.transactStandard(actor.tenantId, access)
      : this.readStandard(actor.tenantId, access);
  }
  async authorizeCapabilityCall(
    actor: StandardActor,
    binding: { installationId: string; controlVersion: number; digest: string },
    operation: string,
    args: unknown,
    workspaceId = this.options.workspaceId
  ) {
    const resource = await this.authorizeComponent(
      actor,
      binding.installationId,
      'host',
      binding.controlVersion,
      binding.digest,
      workspaceId
    );
    const parsed = releasePluginDeclaration({
      originalManifest: {},
      components: [resource.component]
    });
    const cap =
      parsed?.specVersion === '1.1'
        ? parsed.capabilities.find((c) => c.id === operation && c.kind === 'tool')
        : undefined;
    if (!cap || cap.kind !== 'tool')
      throw new StandardPluginError('not_found', 'Unknown declared tool');
    const decision = await this.capabilityAccess(
      actor,
      binding.installationId,
      operation,
      binding.digest,
      undefined,
      workspaceId
    );
    if (
      !decision.allowed ||
      cap.permissions.some(
        (p, i) =>
          p.target && pluginPointerValue(args, p.target.input) !== decision.choices[i]?.resourceId
      )
    )
      throw new StandardPluginError(
        'unauthorized',
        'Operation is outside the approved resource scope',
        'permission_denied'
      );
    return { capability: cap, choices: decision.choices };
  }
  /** Catalog documentation is bound to a declared skill component, not an arbitrary artifact ID. */
  async skillDocumentAsset(actor: StandardActor, packageId: string, componentId: string) {
    const target = { packageId, componentId };
    await this.authorize(actor, 'read', target);
    const { packageKey, asset } = await this.readStandard(actor.tenantId, (state) => {
      const release = revision(state, packageId);
      const skill = release.components.find(
        (c) => c.kind === 'agent-skill' && c.id === componentId
      );
      const path = skill && `skills/${skill.name}/SKILL.md`;
      const asset =
        path && skill.assetPaths.includes(path) && release.assets.find((a) => a.path === path);
      if (!asset) return fail('not_found', 'Skill document not found');
      return { packageKey: release.packageKey, asset: structuredClone(asset) };
    });
    await this.authorize(actor, 'read', { ...target, packageKey });
    return asset;
  }
  async iconAsset(actor: StandardActor, packageId: string, artifactId: string) {
    await this.authorize(actor, 'read', { packageId });
    const { packageKey, asset, mediaType } = await this.readStandard(actor.tenantId, (state) => {
      const release = revision(state, packageId);
      const asset = release.assets.find((file) => file.artifactId === artifactId);
      if (!asset) return fail('not_found', 'Package icon not found');
      for (const ref of Object.values(releaseIconReferences(release))) {
        const icon = parseResourceIcon(ref);
        if (icon && 'path' in icon && icon.path === asset.path)
          return {
            packageKey: release.packageKey,
            asset: structuredClone(asset),
            mediaType: icon.mediaType
          };
      }
      return fail('not_found', 'Package icon not found');
    });
    await this.authorize(actor, 'read', { packageId, packageKey });
    return { asset, mediaType };
  }
  async listRevisions(actor: StandardActor, packageKey?: string): Promise<StandardRevision[]> {
    await this.authorize(actor, 'read');
    return this.readResources(actor.tenantId, 'history', (state) =>
      state.revisions
        .filter(
          (rev) =>
            (packageKey === undefined || rev.packageKey === packageKey) &&
            !rev.localFilesDeleted &&
            !this.isWithdrawn(rev.packageKey)
        )
        .sort((a, b) =>
          a.packageKey === b.packageKey
            ? b.sequence - a.sequence
            : a.packageKey.localeCompare(b.packageKey)
        )
    );
  }
  /** Return only packages the caller can update to a revision exposed by the catalog. */
  async updatablePackages(actor: StandardActor) {
    await this.authorize(actor, 'read');
    const candidates = await this.readResources(actor.tenantId, 'installations', (state) => {
      const heads = new Map<string, StandardRevision>();
      for (const revision of state.revisions) {
        if (revision.localFilesDeleted || this.isWithdrawn(revision.packageKey)) continue;
        if (revision.sequence > (heads.get(revision.packageKey)?.sequence ?? 0))
          heads.set(revision.packageKey, revision);
      }
      const revisions = new Map(state.revisions.map((rev) => [rev.packageId, rev]));
      return state.installations.flatMap((row) => {
        const current = revisions.get(row.packageId);
        const head =
          current &&
          (heads.get(storedBuiltinPackageName(current.packageKey)) ??
            heads.get(current.packageKey));
        if (
          !current ||
          !head ||
          (head.packageKey === current.packageKey && head.sequence <= current.sequence) ||
          row.observedState === 'tombstoned'
        )
          return [];
        return [
          {
            packageKey: head.packageKey,
            installationId: row.id,
            scopeKind: row.scopeKind,
            scopeId: row.scopeId,
            targetPackageId: head.packageId
          }
        ];
      });
    });
    const readable = await this.authorizeMany(actor, 'read', candidates);
    const upgradable = await this.authorizeMany(actor, 'upgrade', candidates);
    const packages = new Set<string>();
    candidates.forEach((target, index) => {
      if (readable[index] && upgradable[index]) packages.add(target.packageKey);
    });
    return [...packages].sort();
  }
  /** Scoped discovery facts only: no permission decision, resource acquisition or execution grant. */
  async installationContext(actor: StandardActor, componentKind?: ComponentKindFilter) {
    return await this.readStandard(actor.tenantId, (state) => {
      let graph: ReturnType<typeof runtimeGraph> | undefined;
      return state.installations.flatMap((row) => {
        const installed = revision(state, row.packageId);
        if (
          this.isWithdrawn(installed.packageKey) ||
          !standardInstallationInScope(row, actor, this.options.workspaceId)
        )
          return [];
        if (!matchesComponent(installed, componentKind)) return [];
        if (
          hasRequiredCapabilities(installed) &&
          (graph ??= this.dependencyGraph(state)).blocked.has(row.id)
        )
          return [];
        const control =
          state.controls.find((value) => value.installationId === row.id) ??
          fail('not_found', 'Standard control not found');
        return [
          structuredClone({
            installation: row,
            control,
            revision: installed,
            codeApproved: codeDecision(state, installed) === 'code_approved'
          })
        ];
      });
    });
  }
  /** A replacement must not reopen a stopped or untrusted host service on first provisioning. */
  async hasStoppedPredecessor(
    actor: StandardActor,
    scopeKind: 'user' | 'tenant',
    packageKeys: readonly string[]
  ): Promise<boolean> {
    await this.authorize(actor, 'read');
    return this.readStandard(actor.tenantId, (state) => {
      const choices = new Map<string, boolean>();
      for (const row of state.installations) {
        if (row.scopeKind !== scopeKind || !standardInstallationInScope(row, actor)) continue;
        const installed = revision(state, row.packageId);
        const name = storedBuiltinPackageName(installed.packageKey);
        if (
          !packageKeys.includes(name) ||
          !this.isWithdrawn(name) ||
          !installed.components.some((part) => part.kind === 'bundle-host') ||
          !row.idempotencyKey.startsWith('host:')
        )
          continue;
        if (row.observedState === 'tombstoned' && choices.has(name)) continue;
        choices.set(
          name,
          row.desiredState !== 'enabled' || codeDecision(state, installed) !== 'code_approved'
        );
      }
      return [...choices.values()].includes(true);
    });
  }
  async listInstallations(
    actor: StandardActor,
    componentKind?: ComponentKindFilter,
    builtinPackageKey?: string
  ): Promise<
    {
      installation: PluginInstallationRecord;
      control: StandardControl;
      revision: StandardRevision;
      codeApproved: boolean;
    }[]
  > {
    await this.authorize(actor, 'read');
    const rows = await this.readResources(actor.tenantId, 'installations', (state) => {
      const upgrades = new Map<string, StandardAudit>();
      for (const audit of state.audits)
        if (audit.installationId && audit.action === 'upgrade_requested')
          upgrades.set(audit.installationId, audit);
      return state.installations.flatMap((row) => {
        const installed = revision(state, row.packageId);
        if (this.isWithdrawn(installed.packageKey)) return [];
        if (
          builtinPackageKey !== undefined &&
          storedBuiltinPackageName(installed.packageKey) !== builtinPackageKey
        )
          return [];
        if (!matchesComponent(installed, componentKind)) return [];
        const control =
          state.controls.find((value) => value.installationId === row.id) ??
          fail('not_found', 'Standard control not found');
        // The store hands back a fresh clone of this callback's result, so the
        // rows and their companion records are already isolated per read.
        return [
          {
            installation: row,
            control: selectedRelease(control, installed, upgrades.get(row.id))
              ? { ...control, releasePolicy: 'explicit' as const }
              : control,
            revision: installed,
            codeApproved: codeDecision(state, installed) === 'code_approved'
          }
        ];
      });
    });
    const decisions = await this.authorizeMany(
      actor,
      'read',
      rows.map((row) => ({
        installationId: row.installation.id,
        scopeKind: row.installation.scopeKind,
        scopeId: row.installation.scopeId
      }))
    );
    return rows.filter((_, index) => decisions[index]);
  }
  private owner(kind: StandardComponent['kind']): StandardResourceOwner {
    return (
      this.options.owners?.[kind] ??
      fail('owner_unavailable', `External ${kind} owner is not configured`)
    );
  }
  /** The exclusive personal host calls this before serving requests. It restores process resources
   * with the initiating actor's current authority and the already approved immutable revision. */
  /**
   * The components of one kind a tenant has active now: the state a process converges to when
   * another process enabled or disabled them.
   */
  async activeComponents(tenantId: string, kind: StandardComponent['kind']) {
    return this.readStandard(tenantId, (state) => {
      let graph: ReturnType<typeof runtimeGraph> | undefined;
      return state.installations.flatMap((row) => {
        const control = state.controls.find((value) => value.installationId === row.id);
        if (
          !control ||
          (kind === 'model-service' && row.scopeKind !== 'tenant') ||
          row.desiredState !== 'enabled' ||
          !['active', 'partially_active'].includes(row.observedState)
        )
          return [];
        const installed = revision(state, row.packageId);
        if (this.isWithdrawn(installed.packageKey)) return [];
        if (
          hasRequiredCapabilities(installed) &&
          (graph ??= this.dependencyGraph(state)).blocked.has(row.id)
        )
          return [];
        return control.acquisitions.flatMap((acquisition) => {
          const component = installed.components.find(
            (value) => value.id === acquisition.componentId
          );
          return !acquisition.released &&
            !acquisition.failure &&
            component?.kind === kind &&
            (kind !== 'model-service' || codeDecision(state, installed) === 'code_approved')
            ? [{ installationId: row.id, acquisitionKey: acquisition.key, component }]
            : [];
        });
      });
    });
  }

  async restoreProcessResources(
    kinds: readonly StandardComponent['kind'][],
    shouldRestore?: (
      row: PluginInstallationRecord,
      revision: StandardRevision,
      releaseSelected: boolean
    ) => boolean,
    builtinPackageKey?: string
  ) {
    const result = { restored: 0, failed: 0 };
    const packageKeys = builtinPackageKey === undefined ? undefined : [builtinPackageKey];
    if (builtinPackageKey?.startsWith('@keeco/plugins/')) {
      const name = builtinPackageKey.slice('@keeco/plugins/'.length);
      for (const previous of [`@keeco/${name}`, `@keeco/bundle-${name}`])
        if (storedBuiltinPackageName(previous) === builtinPackageKey) packageKeys!.push(previous);
    }
    let after: { tenantId: string; installationId: string } | undefined;
    for (;;) {
      const targets = await this.store.activeStandardInstallations(100, after, packageKeys);
      if (!targets.length) return result;
      for (const target of targets) {
        after = target;
        await this.store.withStandardTransitionLock(
          target.tenantId,
          target.installationId,
          async () => {
            const snapshot = await this.readResources(target.tenantId, target, (state) => {
              const { row, control } = installation(state, target.installationId);
              if (control.phase !== 'idle' || row.desiredState !== 'enabled') return null;
              const installed = revision(state, row.packageId);
              if (this.isWithdrawn(installed.packageKey)) return null;
              if (
                builtinPackageKey !== undefined &&
                storedBuiltinPackageName(installed.packageKey) !== builtinPackageKey
              )
                return null;
              if (
                shouldRestore &&
                !shouldRestore(
                  row,
                  installed,
                  selectedRelease(control, installed, latestUpgrade(state, row.id))
                )
              )
                return null;
              if (!installed.components.some((component) => kinds.includes(component.kind)))
                return null;
              const audit =
                state.audits.findLast(
                  (entry) => entry.installationId === row.id && entry.action === 'enable_requested'
                ) ?? fail('conflict', 'Enabled installation has no initiating actor');
              return {
                row,
                control,
                revision: installed,
                activationId: audit.detail.operationId,
                actor: {
                  tenantId: target.tenantId,
                  subjectId: audit.actorId,
                  subjectKind: audit.actorKind
                }
              };
            }).catch((error: unknown) => {
              // An installation whose owner is disabled, closed or ambiguous waits for that
              // owner; it must not keep the host from restoring every other one.
              if (!(error instanceof PluginOwnerUnavailableError)) throw error;
              result.failed++;
              return null;
            });
            if (!snapshot) return;
            const unsupported = hasUnsupportedBundleDeclaration(snapshot.revision);
            for (const acquisition of snapshot.control.acquisitions.filter(
              (row) => !row.released
            )) {
              const ctx = this.context(
                snapshot.actor,
                target.installationId,
                acquisition,
                snapshot.revision
              );
              if (!kinds.includes(ctx.component.kind)) continue;
              const owner = this.owner(ctx.component.kind);
              let receipt: { resourceId: string; acquisitionKey: string } | undefined;
              let failure: StandardAcquisition['failure'];
              try {
                await this.authorize(snapshot.actor, 'enable', {
                  installationId: target.installationId,
                  componentId: ctx.component.id
                });
                this.assertCurrentBundleFormat(snapshot.revision);
                assertModelServiceScope(snapshot.revision, snapshot.row.scopeKind);
                if (ctx.component.kind === 'model-service' && !(await this.codeApproved(ctx)))
                  fail('conflict', 'Model service approval is no longer current');
                await this.checkAssets(snapshot.actor, ctx.assets);
                receipt = await owner.acquire(ctx);
                if (!receipt.resourceId || receipt.acquisitionKey !== acquisition.key)
                  throw new Error('Invalid restoration receipt');
                await this.authorize(snapshot.actor, 'enable', {
                  installationId: target.installationId,
                  componentId: ctx.component.id
                });
              } catch (cause) {
                // A failed release keeps its receipt and blocks startup: no orphan can be reported as stopped.
                await owner.release(ctx);
                failure =
                  cause instanceof StandardPluginError &&
                  cause.reason === 'manifest_plugin_declaration_unsupported'
                    ? cause.reason
                    : cause instanceof StandardPluginError && cause.code === 'unauthorized'
                      ? 'permission_denied'
                      : capabilityMismatch(cause)
                        ? 'capability_contract_mismatch'
                        : 'host_unavailable';
              }
              const requiredHostFailed =
                !!failure &&
                (unsupported ||
                  (ctx.component.kind === 'bundle-host' &&
                    requiresBundleVerification(snapshot.revision, owner)));
              // Recheck the live version after owner IO. An identical, audited receipt
              // on a healthy installation requires no mutation.
              const receiptState =
                !failure && receipt
                  ? await this.readResources(target.tenantId, target, (state) => {
                      const { row, control } = installation(state, target.installationId);
                      cas(row, snapshot.row.controlVersion);
                      const known = state.audits.findLast(
                        (entry) =>
                          entry.installationId === snapshot.row.id &&
                          entry.packageId === snapshot.row.packageId &&
                          (entry.action === 'component_acquired' ||
                            entry.action === 'component_restored') &&
                          entry.detail.componentId === acquisition.componentId &&
                          entry.detail.controlVersion === snapshot.row.controlVersion &&
                          entry.detail.resourceId === receipt.resourceId &&
                          entry.detail.packageDigest === snapshot.revision.digest
                      );
                      if (!known) return 'missing';
                      const current = control.acquisitions.find(
                        (entry) => entry.key === acquisition.key
                      );
                      return row.packageId === snapshot.row.packageId &&
                        row.desiredState === 'enabled' &&
                        row.observedState === 'active' &&
                        row.lastError === null &&
                        control.phase === 'idle' &&
                        current &&
                        !current.released &&
                        current.resourceId === receipt.resourceId &&
                        !control.acquisitions.some((entry) => entry.failure)
                        ? 'unchanged'
                        : 'recorded';
                    })
                  : 'missing';
              if (receiptState === 'unchanged') {
                result.restored++;
                continue;
              }
              await this.transition(target.tenantId, (state) => {
                const { row, control } = installation(state, target.installationId);
                cas(row, snapshot.row.controlVersion);
                const current = control.acquisitions.find(
                  (entry) => entry.key === acquisition.key
                )!;
                if (failure) {
                  current.released = true;
                  current.failure = failure;
                  result.failed++;
                } else {
                  current.resourceId = receipt!.resourceId;
                  result.restored++;
                }
                const failures = control.acquisitions.filter((entry) => entry.failure).length;
                row.observedState = failures
                  ? failures === control.acquisitions.length
                    ? 'failed'
                    : 'partially_active'
                  : 'active';
                row.lastError = failures ? 'component_failed' : null;
                if (requiredHostFailed) {
                  // Fence the entire installation and leave its other receipts to the
                  // existing interrupted-activation cleanup under the initiating actor.
                  row.observedState = 'failed';
                  row.lastError = failure!;
                  control.phase = 'activation_failed';
                  control.operation = 'enable';
                  control.operationId =
                    typeof snapshot.activationId === 'string'
                      ? snapshot.activationId
                      : newEntityId();
                  if (typeof snapshot.activationId !== 'string')
                    this.audit(state, snapshot.actor, 'enable_requested', row, {
                      operationId: control.operationId
                    });
                }
                if (receiptState === 'missing')
                  this.audit(
                    state,
                    snapshot.actor,
                    failure ? 'component_restore_failed' : 'component_restored',
                    row,
                    {
                      componentId: current.componentId,
                      ...(failure
                        ? { reason: failure }
                        : {
                            resourceId: current.resourceId,
                            packageDigest: snapshot.revision.digest
                          })
                    }
                  );
              });
              if (requiredHostFailed) break;
            }
          }
        );
      }
    }
  }
  private context(
    actor: StandardActor,
    id: string,
    acquisition: StandardAcquisition,
    rev: StandardRevision
  ): StandardResourceContext {
    const component =
      rev.components.find((row) => row.id === acquisition.componentId) ??
      fail('not_found', 'Component not found');
    return {
      actor,
      installationId: id,
      packageId: rev.packageId,
      revisionDigest: rev.digest,
      controlVersion: acquisition.controlVersion,
      acquisitionKey: acquisition.key,
      component,
      assets: rev.assets.filter((asset) => component.assetPaths.includes(asset.path))
    };
  }
  async enable(
    actor: StandardActor,
    id: string,
    expectedControlVersion: number,
    approvedDigest?: string
  ): Promise<PluginInstallationRecord> {
    return this.activate(actor, id, expectedControlVersion, approvedDigest);
  }
  private readonly installationListeners = new Set<{
    tenantId: string;
    packageKey: string;
    refresh(): Promise<void>;
  }>();
  onInstallationChange(tenantId: string, packageKey: string, refresh: () => Promise<void>) {
    const listener = { tenantId, packageKey, refresh };
    this.installationListeners.add(listener);
    return () => {
      this.installationListeners.delete(listener);
    };
  }
  private async transition<T>(tenantId: string, mutate: (state: StandardState) => T) {
    if (!this.installationListeners.size)
      return this.store.transactStandard(tenantId, mutate, 'lifecycle');
    const changed = new Set<string>();
    const result = await this.store.transactStandard(
      tenantId,
      (state) => {
        const previous = new Map(state.installations.map((row) => [row.id, row.observedState]));
        const value = mutate(state);
        for (const row of state.installations)
          if (previous.get(row.id) !== row.observedState)
            changed.add(revision(state, row.packageId).packageKey);
        return value;
      },
      'lifecycle'
    );
    // A projection failure cannot undo a committed transition or confer invocation rights.
    if (changed.size)
      await Promise.allSettled(
        [...this.installationListeners]
          .filter((entry) => entry.tenantId === tenantId && changed.has(entry.packageKey))
          .map(async (entry) => entry.refresh())
      );
    return result;
  }
  private async activate(
    actor: StandardActor,
    id: string,
    expectedControlVersion: number,
    approvedDigest: string | undefined,
    restoreOperationId?: string
  ): Promise<PluginInstallationRecord> {
    await this.authorize(actor, 'enable', { installationId: id });
    await this.authorize(actor, 'read', { installationId: id });
    const snapshot = await this.readStandard(actor.tenantId, (state) => {
      const { row, control } = installation(state, id);
      return { installation: row, control, revision: revision(state, row.packageId) };
    });
    cas(snapshot.installation, expectedControlVersion);
    this.assertCurrentBundleFormat(snapshot.revision);
    if (approvedDigest !== undefined) {
      if (snapshot.revision.digest !== approvedDigest)
        fail('conflict', 'Package changed since enable was requested');
      await this.authorize(actor, 'trust', { packageId: snapshot.installation.packageId });
    }
    await this.checkAssets(
      actor,
      snapshot.revision.assets.filter((asset) =>
        ['plugin.json', 'package.json', 'keeco.yaml'].includes(asset.path)
      )
    );
    // An unavailable owner affects its contributions, not other independent components.
    if (
      snapshot.revision.components.length &&
      snapshot.revision.components.every((component) => !this.options.owners?.[component.kind])
    )
      this.owner(snapshot.revision.components[0]!.kind);
    const visible = hasRequiredCapabilities(snapshot.revision)
      ? await this.runtimeVisibility(actor)
      : undefined;
    const operationId = restoreOperationId ?? newEntityId();
    return this.store.withStandardTransitionLock(actor.tenantId, id, async () => {
      await this.transition(actor.tenantId, (state) => {
        const { row, control } = installation(state, id);
        cas(row, expectedControlVersion);
        if (row.observedState === 'tombstoned') fail('conflict', 'Installation revoked');
        if (
          restoreOperationId &&
          !this.systemStop(state, row, control, row.observedState === 'failed')
        )
          fail('conflict', 'Automatic restore superseded');
        if (
          control.phase !== 'idle' ||
          ['active', 'partially_active'].includes(row.observedState) ||
          control.acquisitions.some((value) => !value.released)
        )
          fail('operation_pending', 'Release existing resources before enabling');
        // A Model service decides where members' credentials are sent: enable only reviewed bytes.
        const current = revision(state, row.packageId);
        if (
          approvedDigest === undefined &&
          current.components.some(({ kind }) => kind === 'model-service') &&
          codeDecision(state, current) !== 'code_approved'
        )
          fail('conflict', 'Review the Model service endpoints before enabling it');
        if (approvedDigest !== undefined) {
          const rev = revision(state, row.packageId);
          if (rev.digest !== approvedDigest)
            fail('conflict', 'Package changed since enable was requested');
          this.audit(state, actor, 'code_approved', undefined, {
            packageId: row.packageId,
            digest: approvedDigest
          });
        }
        this.beginActivation(state, actor, row, control, operationId, visible);
      });
      return this.finishEnable(actor, id, operationId);
    });
  }
  private beginActivation(
    state: StandardState,
    actor: StandardActor,
    row: StandardState['installations'][number],
    control: StandardControl,
    operationId: string,
    visible: ReadonlyMap<string, string> | undefined
  ) {
    const rev = revision(state, row.packageId);
    this.assertCurrentBundleFormat(rev);
    assertModelServiceScope(rev, row.scopeKind);
    if (hasRequiredCapabilities(rev)) {
      if (visible?.get(row.id) !== row.packageId)
        fail('unauthorized', 'Consumer outside visible scope');
      assertRuntimeDependencies(this.dependencyGraph(state, visible), row.id);
    }
    row.controlVersion++;
    row.desiredState = 'enabled';
    row.observedState = 'activating';
    row.lastError = null;
    row.updatedAt = this.now().toISOString();
    control.phase = 'activating';
    control.operation = 'enable';
    control.operationId = operationId;
    const components = [...rev.components];
    // Validate the declaring Bundle before admitting its client module or other components.
    if (components.some((c) => c.kind === 'bundle-host') && releasePluginDeclaration(rev))
      components.sort(
        (a, b) => Number(b.kind === 'bundle-host') - Number(a.kind === 'bundle-host')
      );
    control.acquisitions = components.map((component) => ({
      key: `${row.id}:${row.controlVersion}:${component.id}`,
      componentId: component.id,
      packageId: row.packageId,
      controlVersion: row.controlVersion,
      resourceId: null,
      released: false
    }));
    this.audit(state, actor, 'enable_requested', row, { operationId });
  }
  private async finishEnable(
    actor: StandardActor,
    id: string,
    operationId: string
  ): Promise<PluginInstallationRecord> {
    try {
      const snapshot = await this.inspect(actor, id);
      for (const acquisition of snapshot.control.acquisitions) {
        await this.authorize(actor, 'enable', {
          installationId: id,
          componentId: acquisition.componentId
        });
        const rev = await this.readStandard(actor.tenantId, (state) => {
          const { row, control } = installation(state, id);
          if (
            control.operationId !== operationId ||
            control.phase !== 'activating' ||
            row.desiredState !== 'enabled'
          )
            fail('cas_conflict', 'Activation superseded');
          return revision(state, acquisition.packageId);
        });
        const ctx = this.context(actor, id, acquisition, rev);
        const owner = this.options.owners?.[ctx.component.kind];
        let receipt: { resourceId: string; acquisitionKey: string } | undefined;
        let failure: StandardAcquisition['failure'];
        try {
          await this.checkAssets(actor, ctx.assets);
          if (!owner) fail('owner_unavailable', 'Component owner is not configured');
          receipt = await ownerOperation(owner!, 'activation_failed', () => owner!.acquire(ctx));
          await this.checkAssets(actor, ctx.assets);
          if (receipt.acquisitionKey !== acquisition.key || !receipt.resourceId)
            fail('activation_failed', 'Invalid owner receipt');
        } catch (error) {
          // CAS and authority failures affect the operation as a whole. Resource
          // failures can be isolated only after fencing a possibly late acquire.
          if (
            error instanceof StandardPluginError &&
            ['cas_conflict', 'unauthorized'].includes(error.code)
          )
            throw error;
          if (owner) await ownerOperation(owner, 'release_failed', () => owner.release(ctx));
          if (ctx.component.kind === 'bundle-host' && requiresBundleVerification(rev, owner)) {
            // No sibling has been acquired. Fence the unstarted receipts so recovery never
            // calls a missing optional owner to release an acquisition that did not happen.
            await this.transition(actor.tenantId, (state) => {
              const { control } = installation(state, id);
              if (control.operationId !== operationId)
                fail('cas_conflict', 'Activation superseded');
              for (const entry of control.acquisitions)
                if (!entry.resourceId) entry.released = true;
            });
            throw error;
          }
          failure =
            error instanceof StandardPluginError
              ? (error.reason ??
                (error.code === 'owner_unavailable' ? 'host_unavailable' : 'component_failed'))
              : 'component_failed';
        }
        await this.transition(actor.tenantId, (state) => {
          const { row, control } = installation(state, id);
          if (control.operationId !== operationId || control.phase !== 'activating')
            fail(
              'cas_conflict',
              'Activation superseded; releasing operation owns the durable acquisition key'
            );
          const current = control.acquisitions.find((row) => row.key === acquisition.key)!;
          if (failure) {
            current.failure = failure;
            current.released = true;
            this.audit(state, actor, 'component_failed', row, {
              componentId: current.componentId,
              reason: failure
            });
          } else {
            current.resourceId = receipt!.resourceId;
            this.audit(state, actor, 'component_acquired', row, {
              componentId: current.componentId,
              resourceId: current.resourceId,
              packageDigest: snapshot.revision.digest
            });
          }
        });
      }
      await this.checkAssets(
        actor,
        snapshot.revision.assets.filter((asset) =>
          ['plugin.json', 'package.json', 'keeco.yaml'].includes(asset.path)
        )
      );
      await this.authorize(actor, 'enable', { installationId: id });
      const visible = hasRequiredCapabilities(snapshot.revision)
        ? await this.runtimeVisibility(actor)
        : undefined;
      return await this.transition(actor.tenantId, (state) => {
        const { row, control } = installation(state, id);
        if (
          control.operationId !== operationId ||
          control.phase !== 'activating' ||
          control.acquisitions.some((value) =>
            value.failure ? !value.released : !value.resourceId || value.released
          )
        )
          fail('cas_conflict', 'Activation superseded');
        control.phase = 'idle';
        control.operation = null;
        control.operationId = null;
        const failures = control.acquisitions.filter((value) => value.failure);
        row.observedState = failures.length
          ? failures.length === control.acquisitions.length
            ? 'failed'
            : 'partially_active'
          : 'active';
        row.lastError = failures.length ? 'component_failed' : null;
        row.activatedAt = this.now().toISOString();
        row.updatedAt = this.now().toISOString();
        if (visible) {
          if (visible.get(id) !== row.packageId)
            fail('unauthorized', 'Consumer outside visible scope');
          assertRuntimeDependencies(this.dependencyGraph(state, visible), id);
        }
        this.audit(state, actor, 'enabled', row);
        return row;
      });
    } catch (error) {
      await this.transition(actor.tenantId, (state) => {
        const { row, control } = installation(state, id);
        if (control.operationId === operationId) {
          control.phase = 'activation_failed';
          row.observedState = 'failed';
          row.lastError =
            error instanceof StandardPluginError
              ? (error.reason ?? error.code)
              : 'activation_failed';
          this.audit(state, actor, 'activation_failed', row, { reason: row.lastError });
        }
      }).catch(() => {});
      throw error;
    }
  }
  async disable(
    actor: StandardActor,
    id: string,
    expected: number,
    reason: string | null = null
  ): Promise<PluginInstallationRecord> {
    return this.release(actor, id, expected, 'disable', null, reason);
  }
  async revoke(
    actor: StandardActor,
    id: string,
    expected: number,
    reason: string,
    removeLocalFiles = false
  ): Promise<PluginInstallationRecord> {
    return this.release(actor, id, expected, 'revoke', null, reason, undefined, removeLocalFiles);
  }
  canRemoveLocalFiles(
    actor: StandardActor,
    row: PluginInstallationRecord,
    rev: StandardRevision
  ): boolean {
    return Boolean(
      this.options.deleteLocalFiles &&
      actor.subjectKind === 'user' &&
      row.scopeKind === 'user' &&
      row.scopeId === actor.subjectId &&
      rev.acquisition?.channel === 'local' &&
      !rev.components.some((component) => component.kind === 'session-command')
    );
  }
  private checkLocalFileRemoval(state: StandardState, id: string, packageKey: string) {
    const localIds = new Set(
      state.revisions
        .filter((rev) => rev.packageKey === packageKey && rev.acquisition?.channel === 'local')
        .map((rev) => rev.packageId)
    );
    const live = state.installations.filter(
      (row) => row.id !== id && row.observedState !== 'tombstoned'
    );
    const liveIds = new Set(live.map((row) => row.id));
    if (
      live.some((row) => localIds.has(row.packageId)) ||
      state.controls.some(
        (control) =>
          liveIds.has(control.installationId) &&
          (localIds.has(control.targetPackageId ?? '') ||
            [...(control.manifestBindings ?? []), control.pendingManifestBinding].some(
              (binding) =>
                binding &&
                Object.values(binding.providers).some((provider) =>
                  localIds.has(provider.packageId)
                )
            ))
      )
    )
      throw new StandardPluginError(
        'conflict',
        'Another installation uses this package',
        'local_files_in_use'
      );
    return localIds;
  }
  private async removeLocalPackageFiles(actor: StandardActor, id: string, operationId: string) {
    const cleanup = this.options.deleteLocalFiles;
    if (!cleanup) return fail('owner_unavailable', 'Local package file cleanup is unavailable');
    const plan = await this.store.transactStandard(actor.tenantId, (state) => {
      const { row, control } = installation(state, id);
      const pending = control.localFileRemoval;
      if (!pending || control.operationId !== operationId)
        return fail('cas_conflict', 'Removal superseded');
      if (pending.packageIds && pending.artifactIds)
        return {
          revisions: pending.packageIds.map((packageId) => revision(state, packageId)),
          artifactIds: pending.artifactIds
        };
      const current = revision(state, row.packageId);
      const ids = this.checkLocalFileRemoval(state, id, current.packageKey);
      const revisions = state.revisions.filter(
        (rev) => ids.has(rev.packageId) && !rev.localFilesDeleted
      );
      const artifactIds = new Set<string>();
      for (const rev of revisions) {
        for (const asset of rev.assets) artifactIds.add(asset.artifactId);
        rev.localFilesDeleted = true;
        rev.assets = [];
      }
      state.packages = state.packages.map((record) =>
        ids.has(record.id) ? { ...record, status: 'withdrawn' } : record
      );
      for (const job of state.imports) {
        if (job.packageId && ids.has(job.packageId)) job.assets = [];
      }
      for (const ref of [...state.revisions, ...state.imports])
        for (const asset of ref.assets) artifactIds.delete(asset.artifactId);
      control.localFileRemoval = {
        packageIds: revisions.map((rev) => rev.packageId),
        artifactIds: [...artifactIds]
      };
      return { revisions, artifactIds: [...artifactIds] };
    });
    try {
      await cleanup(actor.tenantId, plan.revisions, plan.artifactIds);
    } catch {
      throw new StandardPluginError(
        'release_failed',
        'Could not delete local package files',
        'cleanup_unconfirmed'
      );
    }
  }
  async upgrade(
    actor: StandardActor,
    id: string,
    expected: number,
    targetPackageId: string,
    migration?: { approvedDigest: string }
  ): Promise<PluginInstallationRecord> {
    return this.release(
      actor,
      id,
      expected,
      'upgrade',
      targetPackageId,
      null,
      migration?.approvedDigest
    );
  }
  private async release(
    actor: StandardActor,
    id: string,
    expected: number,
    operation: 'disable' | 'revoke' | 'upgrade',
    targetPackageId: string | null = null,
    reason: string | null = null,
    approvedDigest?: string,
    removeLocalFiles = false
  ): Promise<PluginInstallationRecord> {
    await this.authorize(actor, operation, { installationId: id });
    let visible = new Map<string, string>();
    if (targetPackageId) {
      const rev = await this.readStandard(actor.tenantId, (state) =>
        revision(state, targetPackageId)
      );
      this.assertCurrentBundleFormat(rev);
      visible = await this.visibleManifestProviders(actor, rev);
      if (approvedDigest !== undefined) {
        if (
          rev.digest !== approvedDigest ||
          !rev.components.some((component) => component.kind === 'bundle-host')
        )
          fail('conflict', 'Native migration target changed');
        await this.authorize(actor, 'trust', { packageId: targetPackageId });
      }
      await this.checkAssets(actor, rev.assets);
    }
    await this.authorize(actor, operation, {
      installationId: id,
      ...(targetPackageId ? { targetPackageId } : {})
    });
    const operationId = newEntityId();
    await this.transition(actor.tenantId, (state) => {
      const { row, control } = installation(state, id);
      cas(row, expected);
      if (row.observedState === 'tombstoned') fail('conflict', 'Installation revoked');
      if (
        approvedDigest !== undefined &&
        selectedRelease(control, revision(state, row.packageId), latestUpgrade(state, id))
      )
        fail('conflict', 'The installed release requires an explicit upgrade');
      if (removeLocalFiles) {
        const current = revision(state, row.packageId);
        if (!this.canRemoveLocalFiles(actor, row, current))
          fail('unauthorized', 'Local package file cleanup is unavailable for this installation');
        this.checkLocalFileRemoval(state, id, current.packageKey);
      }
      if (control.phase === 'releasing' || control.phase === 'release_failed')
        fail('operation_pending', 'Recover the pending release first');
      if (targetPackageId) {
        const previous = revision(state, row.packageId).packageKey;
        const target = revision(state, targetPackageId);
        this.assertCurrentBundleFormat(target);
        assertModelServiceScope(target, row.scopeKind);
        const next = target.packageKey;
        const renamed =
          storedBuiltinPackageName(previous) === next &&
          revision(state, row.packageId).components.some((part) => part.kind === 'bundle-host') &&
          revision(state, targetPackageId).components.some((part) => part.kind === 'bundle-host');
        if (previous !== next && !renamed)
          fail('conflict', 'Upgrade must preserve package identity');
        const historical = control.manifestBindings?.find((b) => b.packageId === targetPackageId);
        const permitted = historical
          ? new Map(
              Object.values(historical.providers)
                .filter((p) => visible.get(p.installationId) === p.packageId)
                .map((p) => [p.installationId, p.packageId])
            )
          : visible;
        const bound = pinManifestRelease(state, revision(state, targetPackageId), row, permitted);
        if (bound) control.pendingManifestBinding = bound;
      }
      const keepEnabled =
        targetPackageId !== null &&
        (approvedDigest !== undefined ||
          codeDecision(state, revision(state, targetPackageId)) === 'code_approved') &&
        row.desiredState === 'enabled' &&
        codeDecision(state, revision(state, row.packageId)) === 'code_approved';
      if (keepEnabled && approvedDigest !== undefined) {
        const target = revision(state, targetPackageId!);
        if (!codeDecision(state, target)) {
          this.audit(state, actor, 'code_approved', undefined, {
            packageId: target.packageId,
            digest: target.digest
          });
        }
      }
      row.controlVersion++;
      row.desiredState =
        operation === 'revoke' ? 'uninstalled' : keepEnabled ? 'enabled' : 'disabled';
      row.observedState = 'releasing';
      row.updatedAt = this.now().toISOString();
      control.phase = 'releasing';
      control.operation = operation;
      if (operation === 'upgrade')
        control.releasePolicy = approvedDigest === undefined ? 'explicit' : 'host';
      control.operationId = operationId;
      control.targetPackageId = targetPackageId;
      control.reason = reason;
      if (removeLocalFiles) control.localFileRemoval = {};
      this.audit(state, actor, `${operation}_requested`, row, {
        operationId,
        targetPackageId,
        ...(approvedDigest !== undefined ? { initiatedBy: 'system' } : {}),
        reason
      });
    });
    return this.finishRelease(actor, id, operationId);
  }
  private async finishRelease(
    actor: StandardActor,
    id: string,
    operationId: string
  ): Promise<PluginInstallationRecord> {
    try {
      return await this.store.withStandardTransitionLock(actor.tenantId, id, () =>
        this.finishReleaseLocked(actor, id, operationId, false)
      );
    } catch (error) {
      if (
        error instanceof StandardPluginError &&
        error.code === 'operation_pending' &&
        error.message === 'Transition is owned by another process'
      )
        return this.readStandard(actor.tenantId, (state) => {
          const { row, control } = installation(state, id);
          if (control.operationId !== operationId) fail('cas_conflict', 'Release superseded');
          return row;
        });
      throw error;
    }
  }
  private async finishReleaseLocked(
    actor: StandardActor,
    id: string,
    operationId: string,
    trustedCleanup: boolean
  ): Promise<PluginInstallationRecord> {
    try {
      const snapshot = trustedCleanup
        ? await this.readStandard(actor.tenantId, (state) => {
            const { row, control } = installation(state, id);
            return { installation: row, control, revision: revision(state, row.packageId) };
          })
        : await this.inspect(actor, id);
      // A second process may have completed the operation while waiting for the lock.
      if (snapshot.control.phase === 'idle' && snapshot.control.operationId === null)
        return snapshot.installation;
      if (snapshot.control.operationId !== operationId) fail('cas_conflict', 'Release superseded');
      const pending = [];
      for (const acquisition of snapshot.control.acquisitions.filter((row) => !row.released)) {
        if (!trustedCleanup)
          await this.authorize(
            actor,
            snapshot.control.operation as 'disable' | 'revoke' | 'upgrade',
            { installationId: id }
          );
        const rev = await this.readStandard(actor.tenantId, (state) =>
          revision(state, acquisition.packageId)
        );
        const ctx = this.context(actor, id, acquisition, rev);
        pending.push({ acquisition, ctx, owner: this.owner(ctx.component.kind) });
      }
      // A pinned Skill can keep an entire package in use. Ask every owner
      // before releasing the first component, so a later drain refusal does
      // not strand an earlier component of that same package.
      for (const item of pending)
        await ownerOperation(item.owner, 'release_failed', async () =>
          item.owner.prepareRelease?.(item.ctx)
        );
      for (const { acquisition, ctx, owner } of pending) {
        // Release does not need available bytes; revoked/deleted assets must not prevent cleanup.
        await ownerOperation(owner, 'release_failed', () => owner.release(ctx));
        await this.transition(actor.tenantId, (state) => {
          const { control } = installation(state, id);
          if (control.operationId !== operationId) fail('cas_conflict', 'Release superseded');
          control.acquisitions.find((row) => row.key === acquisition.key)!.released = true;
        });
      }
      if (!trustedCleanup)
        await this.authorize(
          actor,
          snapshot.control.operation as 'disable' | 'revoke' | 'upgrade',
          {
            installationId: id
          }
        );
      if (snapshot.control.targetPackageId) {
        const rev = await this.readStandard(actor.tenantId, (state) =>
          revision(state, snapshot.control.targetPackageId!)
        );
        await this.checkAssets(actor, rev.assets);
      }
      if (!trustedCleanup)
        await this.authorize(
          actor,
          snapshot.control.operation as 'disable' | 'revoke' | 'upgrade',
          {
            installationId: id,
            ...(snapshot.control.targetPackageId
              ? { targetPackageId: snapshot.control.targetPackageId }
              : {})
          }
        );
      if (snapshot.control.localFileRemoval)
        await this.removeLocalPackageFiles(actor, id, operationId);
      const target =
        snapshot.installation.desiredState === 'enabled' && snapshot.control.targetPackageId;
      const visible =
        target &&
        (await this.readResources(actor.tenantId, 'history', (state) =>
          hasRequiredCapabilities(revision(state, target))
        ))
          ? await this.runtimeVisibility(actor)
          : undefined;
      if (target && visible?.has(id)) visible.set(id, target);
      const activationId = newEntityId();
      const updated = await this.transition(actor.tenantId, (state) => {
        const { row, control } = installation(state, id);
        if (
          control.operationId !== operationId ||
          control.acquisitions.some((value) => !value.released)
        )
          fail('cas_conflict', 'Release not confirmed');
        if (control.operation === 'upgrade') {
          row.packageId = control.targetPackageId!;
          const binding = control.pendingManifestBinding;
          if (
            binding &&
            !(control.manifestBindings ??= []).some((b) => b.packageId === binding.packageId)
          )
            control.manifestBindings.push(binding);
          delete control.pendingManifestBinding;
        }
        if (control.operation === 'revoke') {
          row.observedState = 'tombstoned';
          row.revokedAt = this.now().toISOString();
          row.revokeReason = control.reason;
          delete control.localFileRemoval;
        } else row.observedState = 'installed_disabled';
        row.activatedAt = null;
        row.lastError = null;
        row.updatedAt = this.now().toISOString();
        this.audit(state, actor, `${control.operation}_completed`, row);
        control.phase = 'idle';
        control.operation = null;
        control.operationId = null;
        control.targetPackageId = null;
        if (row.desiredState === 'enabled') {
          if (
            visible &&
            (visible.get(id) !== row.packageId ||
              this.dependencyGraph(state, visible).blocked.has(id))
          ) {
            row.desiredState = 'disabled';
            row.lastError = 'manifest_dependency_unresolved';
          } else if (codeDecision(state, revision(state, row.packageId)) === 'code_approved') {
            this.beginActivation(state, actor, row, control, activationId, visible);
          } else {
            row.desiredState = 'disabled';
          }
        }
        return row;
      });
      return updated.observedState === 'activating'
        ? this.finishEnable(actor, id, activationId)
        : updated;
    } catch (error) {
      if (error instanceof StandardResourceDrainPending) {
        // The owner still serves sealed work. Keep the durable release target
        // and let recovery retry after the remaining work reaches a terminal state.
        return this.transition(actor.tenantId, (state) => {
          const { row, control } = installation(state, id);
          if (control.operationId !== operationId) fail('cas_conflict', 'Release superseded');
          control.phase = 'releasing';
          row.observedState = 'releasing';
          row.lastError = null;
          row.updatedAt = this.now().toISOString();
          if (
            !state.audits.some(
              (audit) =>
                audit.installationId === id &&
                audit.action === 'release_draining' &&
                audit.detail.controlVersion === row.controlVersion
            )
          )
            this.audit(state, actor, 'release_draining', row, { operationId });
          return row;
        });
      }
      await this.transition(actor.tenantId, (state) => {
        const { row, control } = installation(state, id);
        if (control.operationId === operationId) {
          control.phase = 'release_failed';
          row.observedState = 'failed';
          row.lastError =
            error instanceof StandardPluginError ? (error.reason ?? error.code) : 'release_failed';
          this.audit(state, actor, 'release_failed', row, { reason: row.lastError });
        }
      }).catch(() => {});
      throw error;
    }
  }
  async recover(
    actor: StandardActor,
    id: string,
    expected: number
  ): Promise<PluginInstallationRecord> {
    await this.authorize(actor, 'recover', { installationId: id });
    const current = await this.inspect(actor, id);
    cas(current.installation, expected);
    // Failed activation is cleaned up, never blindly re-enabled after a crash or lost authority.
    if (current.control.phase === 'activating' || current.control.phase === 'activation_failed')
      return this.disable(actor, id, expected);
    if (current.control.phase === 'releasing' || current.control.phase === 'release_failed')
      return this.finishRelease(actor, id, current.control.operationId!);
    if (current.installation.observedState === 'failed') return this.disable(actor, id, expected);
    return current.installation;
  }
  /** Whether a disabled installation was last stopped by the system's cleanup of an interrupted
   * activation, which no actor chose. */
  async stoppedByActivationCleanup(actor: StandardActor, id: string): Promise<boolean> {
    await this.authorize(actor, 'read', { installationId: id });
    return this.readStandard(actor.tenantId, (state) => {
      const { row, control } = installation(state, id);
      return row.desiredState === 'disabled' && !!this.systemStop(state, row, control, false);
    });
  }
  /** The actor that last enabled an installation which is not running although no actor stopped
   * it: the system's cleanup disabled it, or its own restore then failed to activate it. An actor's
   * disable, revoke or failed enable stands on its own, and so does a trust withdrawal for the
   * package since that enable request. */
  private systemStop(
    state: StandardState,
    row: StandardState['installations'][number],
    control: StandardControl,
    unrestored: boolean
  ): StandardActor | null {
    if (control.phase !== 'idle') return null;
    if (
      unrestored
        ? row.desiredState !== 'enabled' || row.observedState !== 'failed'
        : row.desiredState !== 'disabled' || row.observedState !== 'installed_disabled'
    )
      return null;
    const own = state.audits.filter((audit: StandardAudit) => audit.installationId === row.id);
    const enabled = own.findLastIndex((audit) => audit.action === 'enable_requested');
    if (enabled < 0) return null;
    if (unrestored) {
      // Only the system's own restore is retried; an actor's failed enable is theirs to retry.
      const restore = own[enabled - 1];
      if (
        restore?.action !== 'system_restore_requested' ||
        (restore.detail.operationId !== undefined &&
          restore.detail.operationId !== own[enabled]!.detail.operationId)
      )
        return null;
    } else {
      const stop = own.findLast(
        (audit) =>
          ['disable_requested', 'revoke_requested', 'activation_cleanup_requested'].includes(
            audit.action
          ) || actorUpgrade(audit)
      );
      if (stop?.action !== 'activation_cleanup_requested' || stop.detail.initiatedBy !== 'system')
        return null;
    }
    const key = storedBuiltinPackageName(revision(state, row.packageId).packageKey);
    const lineage = new Set(
      state.revisions
        .filter((rev) => storedBuiltinPackageName(rev.packageKey) === key)
        .map((rev) => rev.packageId)
    );
    const enabledAt = state.audits.findLastIndex(
      (audit) => audit.installationId === row.id && audit.action === 'enable_requested'
    );
    if (
      state.audits.some(
        (audit, index) =>
          index > enabledAt &&
          audit.action === 'code_revoked' &&
          lineage.has(String(audit.detail.packageId))
      )
    )
      return null;
    const requested = state.audits[enabledAt]!;
    return {
      tenantId: requested.tenantId,
      subjectId: requested.actorId,
      subjectKind: requested.actorKind
    };
  }
  /** One automatic restore per process and installation. A component that cannot be acquired
   * now is left to the next start instead of being retried in this one. */
  private readonly restores = new Set<string>();
  private async restoreStopped(
    tenantId: string,
    id: string,
    source: 'cleanup' | { approvedDigest: string | undefined }
  ): Promise<PluginInstallationRecord | null> {
    const key = JSON.stringify([tenantId, id]);
    if (this.restores.has(key)) return null;
    const stop = await this.readStandard(tenantId, (state) => {
      const { row, control } = installation(state, id);
      if (
        source === 'cleanup' &&
        revision(state, row.packageId).components.some(
          (component) => component.kind === 'bundle-host'
        )
      )
        return null;
      const actor = this.systemStop(state, row, control, row.observedState === 'failed');
      return actor && { actor, version: row.controlVersion };
    });
    if (!stop) return null;
    await this.authorize(stop.actor, 'read', { installationId: id });
    if (this.restores.has(key)) return null;
    const operationId = newEntityId();
    this.restores.add(key);
    try {
      await this.store.transactStandard(tenantId, (state) => {
        const { row } = installation(state, id);
        cas(row, stop.version);
        this.audit(state, stop.actor, 'system_restore_requested', row, {
          initiatedBy: 'system',
          operationId
        });
      });
    } catch (error) {
      // A rolled-back request never reached the component owner.
      this.restores.delete(key);
      throw error;
    }
    const approvedDigest = source === 'cleanup' ? undefined : source.approvedDigest;
    return this.activate(stop.actor, id, stop.version, approvedDigest, operationId);
  }
  /** Re-enable what the system stopped, under the actor that last enabled it. Only a Bundle's
   * shipped digest may be approved here; nothing else about trust changes. */
  async restoreSystemStop(
    actor: StandardActor,
    id: string,
    approvedDigest?: string
  ): Promise<PluginInstallationRecord | null> {
    await this.authorize(actor, 'read', { installationId: id });
    return this.restoreStopped(actor.tenantId, id, { approvedDigest });
  }
  /** Restore, once per process, every installation in the actor's tenant that the system stopped
   * and no actor keeps stopped. A host calls this once its owners have resumed. */
  async recoverSystemStopped(actor: StandardActor): Promise<void> {
    await this.authorize(actor, 'read');
    const stopped = await this.readStandard(actor.tenantId, (state) => {
      const candidates = new Set<string>();
      for (const audit of state.audits) {
        if (!audit.installationId) continue;
        if (
          audit.action === 'activation_cleanup_requested' ||
          audit.action === 'system_restore_requested'
        )
          candidates.add(audit.installationId);
        else if (audit.action === 'disable_requested' || audit.action === 'revoke_requested')
          candidates.delete(audit.installationId);
      }
      return state.installations.flatMap((row) =>
        candidates.has(row.id) &&
        (row.observedState === 'installed_disabled' || row.observedState === 'failed')
          ? [row.id]
          : []
      );
    });
    for (const id of stopped) {
      try {
        await this.restoreStopped(actor.tenantId, id, { approvedDigest: undefined });
      } catch {
        // A failed restore leaves the durable stop in place for the next startup.
      }
    }
  }
  /** A Bundle returns through provisioning, which knows its shipped digest. */
  private async restoreCleaned(tenantId: string, id: string): Promise<void> {
    try {
      await this.restoreStopped(tenantId, id, 'cleanup');
    } catch {
      // The durable system stop stands, and the next start tries again.
    }
  }
  /** Internal recovery only: clean interrupted activation or finish a durable release. An
   * activation the system cleaned up is then restored once. */
  async reconcileTransitions(limit = 50): Promise<{
    completed: number;
    draining: number;
    failed: { tenantId: string; installationId: string; message: string }[];
  }> {
    const result = {
      completed: 0,
      draining: 0,
      failed: [] as { tenantId: string; installationId: string; message: string }[]
    };
    const cleaned: { tenantId: string; installationId: string }[] = [];
    const targets = await this.store.pendingStandardTransitions(
      limit,
      this.standardTransitionCursor ?? undefined
    );
    for (const target of targets) {
      this.standardTransitionCursor = target;
      try {
        const settled = await this.store.withStandardTransitionLock(
          target.tenantId,
          target.installationId,
          async () => {
            // Interrupted activation records its cleanup here: this must commit, not read a snapshot.
            const pending = await this.store.transactStandard(target.tenantId, (state) => {
              const { row, control } = installation(state, target.installationId);
              if (!control.operationId || !control.operation) return null;
              const interrupted =
                control.phase === 'activating' || control.phase === 'activation_failed';
              const initiatingAction = interrupted
                ? 'enable_requested'
                : control.phase === 'releasing'
                  ? `${control.operation}_requested`
                  : null;
              if (!initiatingAction) return null;
              const requested = state.audits.findLast(
                (audit) =>
                  audit.installationId === row.id &&
                  (audit.action === initiatingAction ||
                    (control.phase === 'releasing' &&
                      audit.action === 'activation_cleanup_requested')) &&
                  audit.detail.controlVersion === row.controlVersion &&
                  (audit.detail.operationId === undefined ||
                    audit.detail.operationId === control.operationId)
              );
              if (!requested)
                return fail('operation_pending', 'Transition has no initiating audit');
              // Older API processes did not hold this lock during activation.
              // Their in-flight work cannot be distinguished from a crash here.
              if (interrupted && requested.detail.operationId !== control.operationId) return null;
              const actor: StandardActor = {
                tenantId: target.tenantId,
                subjectId: requested.actorId,
                subjectKind: requested.actorKind
              };
              if (interrupted) {
                const failedOperationId = control.operationId;
                const operationId = newEntityId();
                row.controlVersion++;
                row.desiredState = 'disabled';
                row.observedState = 'releasing';
                row.lastError = null;
                row.updatedAt = this.now().toISOString();
                control.phase = 'releasing';
                control.operation = 'disable';
                control.operationId = operationId;
                control.targetPackageId = null;
                control.reason = 'Interrupted activation cleanup';
                this.audit(state, actor, 'activation_cleanup_requested', row, {
                  operationId,
                  failedOperationId,
                  initiatedBy: 'system'
                });
                return { actor, operationId, cleanedUp: true };
              }
              return {
                actor,
                operationId: control.operationId,
                cleanedUp: requested.action === 'activation_cleanup_requested'
              };
            });
            if (!pending) return null;
            const row = await this.finishReleaseLocked(
              pending.actor,
              target.installationId,
              pending.operationId,
              true
            );
            return { row, cleanedUp: pending.cleanedUp };
          }
        );
        if (!settled) continue;
        const { row, cleanedUp } = settled;
        if (row.observedState === 'releasing') result.draining++;
        else {
          result.completed++;
          if (cleanedUp) cleaned.push(target);
        }
      } catch (error) {
        if (
          error instanceof StandardPluginError &&
          error.code === 'operation_pending' &&
          error.message === 'Transition is owned by another process'
        )
          continue;
        result.failed.push({
          ...target,
          message: error instanceof Error ? error.message : 'unknown release failure'
        });
      }
    }
    for (const { tenantId, installationId } of cleaned)
      await this.restoreCleaned(tenantId, installationId);
    return result;
  }
  /** Read-only snapshot under the same partition invariants as a transaction. */
  private async readStandard<T>(tenantId: string, read: (state: StandardState) => T): Promise<T> {
    return this.store.readStandard
      ? this.store.readStandard(tenantId, read)
      : this.store.transactStandard(tenantId, read);
  }
  /** Consumer fence: call immediately before each invocation, not merely once at activation. */
  async authorizeComponent(
    actor: StandardActor,
    id: string,
    componentId: string,
    expected: number,
    digest: string,
    workspaceId = this.options.workspaceId
  ): Promise<StandardResourceContext> {
    await this.authorize(actor, 'invoke', { installationId: id, componentId });
    const read = (visible?: ReadonlyMap<string, string>) =>
      this.readResources(actor.tenantId, 'installations', (state) => {
        const { row, control } = installation(state, id);
        cas(row, expected);
        const rev = revision(state, row.packageId);
        if (
          row.desiredState !== 'enabled' ||
          !['active', 'partially_active'].includes(row.observedState) ||
          control.phase !== 'idle' ||
          rev.digest !== digest
        )
          fail('conflict', 'Component is not executable at this revision');
        this.assertCurrentBundleFormat(rev);
        if (visible) {
          if (visible.get(id) !== row.packageId)
            fail('unauthorized', 'Consumer outside visible scope');
          assertRuntimeDependencies(this.dependencyGraph(state, visible), id);
        }
        const acquisition =
          control.acquisitions.find(
            (value) => value.componentId === componentId && !value.released && value.resourceId
          ) ?? fail('not_found', 'Active component not found');
        return {
          context: this.context(actor, id, acquisition, rev),
          dependent: hasRequiredCapabilities(rev)
        };
      });
    const { context, dependent } = await read();
    await this.checkAssets(actor, context.assets);
    await this.authorize(actor, 'invoke', { installationId: id, componentId });
    if (dependent) return (await read(await this.runtimeVisibility(actor, workspaceId))).context;
    return context;
  }

  /** Resolve a skill owner receipt from trusted storage even when Session holds only its revision ID. */
  async authorizeSkillRevision(actor: StandardActor, workspaceId: string, revisionId: string) {
    const receipt = await this.readStandard(actor.tenantId, (state) => {
      for (const control of state.controls) {
        const acquisition = control.acquisitions.find(
          (entry) => !entry.released && entry.resourceId === revisionId
        );
        if (!acquisition) continue;
        const { row } = installation(state, control.installationId);
        const rev = revision(state, row.packageId);
        if (
          standardInstallationInScope(row, actor, workspaceId) &&
          acquisition.packageId === rev.packageId &&
          rev.components.some(
            (part) => part.id === acquisition.componentId && part.kind === 'agent-skill'
          )
        )
          return {
            id: row.id,
            version: row.controlVersion,
            digest: rev.digest,
            acquisition,
            standalone: isStandaloneSkillRevision(rev)
          };
      }
      return fail('unauthorized', 'No admitted skill installation in this scope');
    });
    const current = await this.authorizeComponent(
      actor,
      receipt.id,
      receipt.acquisition.componentId,
      receipt.version,
      receipt.digest
    );
    if (current.acquisitionKey !== receipt.acquisition.key)
      fail('conflict', 'The skill installation changed');
    return {
      installationId: receipt.id,
      controlVersion: receipt.version,
      packageDigest: receipt.digest,
      standalone: receipt.standalone
    };
  }

  async componentBinding(
    actor: StandardActor,
    id: string,
    componentId: string
  ): Promise<import('./standard-types.js').PluginComponentBinding> {
    const snapshot = await this.inspect(actor, id);
    await this.authorizeComponent(
      actor,
      id,
      componentId,
      snapshot.installation.controlVersion,
      snapshot.revision.digest
    );
    const acquisition = snapshot.control.acquisitions.find(
      (row) => row.componentId === componentId && !row.released && row.resourceId
    );
    if (!acquisition?.resourceId) fail('conflict', 'Plugin contribution is unavailable');
    return {
      installationId: id,
      packageId: snapshot.revision.packageId,
      packageKey: snapshot.revision.packageKey,
      packageDigest: snapshot.revision.digest,
      controlVersion: snapshot.installation.controlVersion,
      componentId,
      resourceId: acquisition!.resourceId!
    };
  }
}
