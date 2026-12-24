import { readStandardState, StandardPluginError } from '@keeco/plugin-platform';
import { Inject } from '@keeco/cordis';
import {
  createPluginTarget,
  executorSealFacts,
  type BoundSessionPlugin,
  type BoundTool,
  type ExecutionPrincipal,
  type PluginAuthority
} from '@keeco/agent-runtime';
import type { HarnessBootstrap } from '@keeco/execution-plane';
import {
  hasUnsupportedBundleDeclaration,
  parsePluginPackageMetadata,
  type SessionPluginSelection
} from '@keeco/contracts';
import type {
  StandardActor,
  StandardPluginService,
  StandardPluginStore,
  StandardRevision
} from '@keeco/plugin-platform';
import {
  governedNativeExecutorResolver,
  nativeCapability,
  nativePluginKey
} from './cordis-native-executor.js';
import { nativeSessionModule } from './cordis-session-binding.js';
import { standardPluginDisplay } from './standard-plugin-display.js';
import type { CordisPluginDocument } from './cordis-plugin-catalog.js';
import type { CatalogInstallations } from './session-catalog/installations.js';

/** Project installed Bundles into the existing Session binding and native dispatch ports. */
export class BundleSession {
  readonly target;
  constructor(
    readonly options: {
      service: StandardPluginService;
      store: StandardPluginStore;
      bootstrap: HarnessBootstrap;
      withWebsite?<T>(dispatch: () => Promise<T>): Promise<T>;
      browserStartUrl?(
        actor: StandardActor,
        installationId: string,
        digest: string
      ): Promise<string | undefined>;
      ready(installationId: string): boolean;
      hostBundle?(revision: StandardRevision): boolean;
    }
  ) {
    this.target = createPluginTarget([], 'bundle-plugins', [
      governedNativeExecutorResolver({
        bootstrap: options.bootstrap,
        ...(options.withWebsite ? { withWebsite: options.withWebsite } : {}),
        accepts: options.ready,
        owned: (actor, id) => this.owned(actor, id)
      })
    ]);
  }

  private installations(actor: StandardActor, metadataOnly: boolean, read?: CatalogInstallations) {
    return read
      ? read.read(this.options.service, actor, metadataOnly, 'bundle-host')
      : this.options.service[metadataOnly ? 'installationContext' : 'listInstallations'](
          actor,
          'bundle-host'
        );
  }

  owned(actor: StandardActor, id: string, metadataOnly = false) {
    return this.resolveOwned(actor, id, metadataOnly);
  }

  private async resolveOwned(
    actor: StandardActor,
    id: string,
    metadataOnly: boolean,
    listed?: Awaited<ReturnType<StandardPluginService['installationContext']>>[number]
  ) {
    try {
      // A listed row is sufficient for discovery only. Execution must inspect and authorize afresh.
      let snapshot: Awaited<ReturnType<StandardPluginService['inspect']>>;
      if (metadataOnly) {
        const entry =
          listed ??
          (await this.installations(actor, true)).find((row) => row.installation.id === id);
        if (!entry?.codeApproved || entry.installation.id !== id) return null;
        snapshot = entry;
      } else snapshot = await this.options.service.inspect(actor, id);
      const component = snapshot.revision.components.find((row) => row.kind === 'bundle-host');
      const generation = this.options.bootstrap.installationGeneration(id);
      const observation = generation?.snapshot(false);
      const acquisition = snapshot.control.acquisitions.find(
        (row) => row.componentId === component?.id && !row.released
      );
      if (
        !component ||
        !this.options.ready(id) ||
        !generation ||
        observation?.state !== 'active' ||
        observation.admissionClosed ||
        acquisition?.resourceId !== generation.id ||
        snapshot.control.phase !== 'idle'
      )
        return null;
      if (!metadataOnly) {
        const context = await this.options.service.authorizeComponent(
          actor,
          id,
          component.id,
          snapshot.installation.controlVersion,
          snapshot.revision.digest
        );
        if (!(await this.options.service.codeApproved(context))) return null;
      }
      const pkg = await readStandardState(this.options.store, actor.tenantId, (state) =>
        state.packages.find((row) => row.id === snapshot.installation.packageId)
      );
      if (!pkg || pkg.status !== 'available') return null;
      return { installation: snapshot.installation, pkg, generation, revision: snapshot.revision };
    } catch {
      return null;
    }
  }

  async handles(actor: StandardActor, selection: SessionPluginSelection, metadataOnly = false) {
    if ('cordis' in selection) return false;
    try {
      const revision = metadataOnly
        ? (await this.options.service.installationContext(actor, 'bundle-host')).find(
            (row) => row.installation.id === selection.installationId
          )?.revision
        : (await this.options.service.inspect(actor, selection.installationId)).revision;
      if (!revision) return false;
      return (
        !this.options.hostBundle?.(revision) &&
        revision.components.some((row) => row.kind === 'bundle-host')
      );
    } catch (error) {
      if (error instanceof StandardPluginError && error.code === 'not_found') return false;
      throw error;
    }
  }

  async catalog(
    actor: { tenantId: string; userId: string },
    metadataOnly = false,
    read?: CatalogInstallations
  ): Promise<CordisPluginDocument[]> {
    const principal: StandardActor = {
      tenantId: actor.tenantId,
      subjectId: actor.userId,
      subjectKind: 'user'
    };
    const rows = await this.installations(principal, metadataOnly, read);
    const result: CordisPluginDocument[] = [];
    for (const row of rows.filter((entry) => entry.installation.observedState !== 'tombstoned')) {
      if (this.options.hostBundle?.(row.revision) || hasUnsupportedBundleDeclaration(row.revision))
        continue;
      const owned = await this.resolveOwned(principal, row.installation.id, metadataOnly, row);
      const capability = owned && nativeCapability(this.options, row.installation.id);
      let hasSession = false;
      if (owned)
        for (const entry of owned.generation.mountedEntries().filter((entry) => !entry.disabled))
          hasSession ||= (await nativeSessionModule(owned.generation, entry.id, metadataOnly))
            .sessionFacet;
      const available = !!owned && (!!capability?.operations.length || hasSession);
      const browser = parsePluginPackageMetadata(row.revision.originalManifest).runtime?.bundle;
      const browserStartUrl =
        !metadataOnly && available && (browser?.browserPages || browser?.browserReads)
          ? await this.options.browserStartUrl?.(
              principal,
              row.installation.id,
              row.revision.digest
            )
          : undefined;
      const display = standardPluginDisplay(row.revision)
        .display as unknown as CordisPluginDocument;
      result.push({
        ...display,
        at: row.revision.manifestIndex?.at === true,
        actions: [],
        managedPackageId: row.revision.packageId,
        sessionInstallation: {
          id: row.installation.id,
          controlVersion: row.installation.controlVersion,
          scopeKind: row.installation.scopeKind,
          desiredState: row.installation.desiredState,
          observedState: row.installation.observedState
        },
        context: {
          ...display.context,
          kind: 'public',
          installation: 'installed',
          health: available ? 'available' : 'unavailable',
          admission: available ? 'session_available' : 'session_unavailable'
        },
        ...(available
          ? {
              sessionExecution: {
                ...(browserStartUrl ? { browserStartUrl } : {}),
                selection: {
                  installationId: row.installation.id,
                  controlVersion: row.installation.controlVersion,
                  operations: capability?.operations.map((operation) => operation.name) ?? []
                },
                version: owned!.generation.publicationId
              }
            }
          : {})
      });
    }
    return result;
  }

  async compose(
    principal: ExecutionPrincipal,
    selection: SessionPluginSelection,
    metadataOnly = false
  ) {
    if (principal.subject.kind !== 'user' || 'cordis' in selection)
      throw new Error('Bundle selection requires a user and installation');
    const owned = await this.owned(
      { tenantId: principal.tenantId, subjectId: principal.subject.id, subjectKind: 'user' },
      selection.installationId,
      metadataOnly
    );
    if (
      !owned ||
      (selection.versionPolicy === 'pinned' &&
        selection.controlVersion !== owned.installation.controlVersion)
    )
      throw new Error('Bundle installation changed');
    const native = nativeCapability(this.options, owned.installation.id);
    if (
      new Set(selection.operations).size !== selection.operations.length ||
      selection.operations.some(
        (operation) => !native?.operations.some((row) => row.name === operation)
      )
    )
      throw new Error('Bundle operation unavailable');
    const pinned = {
      ...selection,
      controlVersion: owned.installation.controlVersion,
      versionPolicy: 'pinned' as const
    };
    const tools: BoundTool[] = [];
    if (selection.operations.length) {
      const capabilityId = `plugin.${nativePluginKey(owned.installation.id)}`;
      const capability = this.target.describeCapability(capabilityId);
      if (!capability) throw new Error('Bundle executor unavailable');
      tools.push({
        sessionPlugin: pinned,
        capability: capabilityId,
        capabilityVersion: capability.version,
        operations: [...selection.operations],
        publicationId: owned.generation.publicationId,
        ...executorSealFacts([this.target], capability),
        plugin: {
          installationId: owned.installation.id,
          installationControlVersion: owned.installation.controlVersion,
          packageKey: owned.pkg.packageKey,
          packageVersion: owned.pkg.version,
          packageDigest: owned.pkg.digest
        }
      });
    }
    const composition: BoundSessionPlugin[] = [];
    for (const entry of owned.generation.mountedEntries().filter((entry) => !entry.disabled)) {
      const registration = await nativeSessionModule(owned.generation, entry.id, metadataOnly);
      if (!registration.sessionFacet) continue;
      composition.push({
        selection: pinned,
        version: owned.generation.publicationId,
        native: {
          installationId: owned.installation.id,
          generationId: owned.generation.id,
          entryId: entry.id
        },
        entry: { id: `installed-${owned.installation.id}-${entry.id}`, name: registration.name },
        inject: Object.keys(Inject.resolve(registration.plugin.inject)),
        provide:
          typeof registration.plugin.provide === 'string'
            ? [registration.plugin.provide]
            : [...(registration.plugin.provide ?? [])]
      });
    }
    const product = hasUnsupportedBundleDeclaration(owned.revision)
      ? undefined
      : (standardPluginDisplay(owned.revision).display as unknown as CordisPluginDocument).product;
    return { tools, composition, product };
  }

  authority(base: PluginAuthority): PluginAuthority {
    return {
      listInstallations: async (tenant) => {
        const current = await readStandardState(this.options.store, tenant, (state) =>
          state.installations.map(
            ({ id, packageId, controlVersion, desiredState, observedState, revokedAt }) => ({
              id,
              packageId,
              controlVersion,
              desiredState,
              observedState,
              revokedAt
            })
          )
        );
        return [
          ...new Map(
            [...(await base.listInstallations(tenant)), ...current].map((row) => [row.id, row])
          ).values()
        ];
      },
      listPackages: async (tenant) => {
        const current = await readStandardState(this.options.store, tenant, (state) =>
          state.packages.map(({ id, packageKey, version, digest, status }) => ({
            id,
            packageKey,
            version,
            digest,
            status
          }))
        );
        return [
          ...new Map(
            [...(await base.listPackages(tenant)), ...current].map((row) => [row.id, row])
          ).values()
        ];
      },
      validateTool: async (principal, tool) => {
        if (!tool.capability.startsWith('plugin.native-'))
          return base.validateTool?.(principal, tool) ?? true;
        const pin = tool.plugin;
        if (!pin) return false;
        const standard = await readStandardState(this.options.store, principal.tenantId, (state) =>
          state.installations.some((row) => row.id === pin.installationId)
        );
        if (!standard) return base.validateTool?.(principal, tool) ?? true;
        const owned = await this.owned(
          {
            tenantId: principal.tenantId,
            subjectId: principal.subject.id,
            subjectKind: principal.subject.kind
          },
          pin.installationId
        );
        const native = nativeCapability(this.options, pin.installationId);
        return (
          !!owned &&
          !!native &&
          owned.pkg.digest === pin.packageDigest &&
          owned.installation.controlVersion === pin.installationControlVersion &&
          owned.generation.publicationId === tool.publicationId &&
          native.version === tool.capabilityVersion &&
          tool.operations.every((operation) =>
            native.operations.some((row) => row.name === operation)
          )
        );
      }
    };
  }
}
