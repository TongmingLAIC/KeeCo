import { assetLocalization } from '@keeco/contracts';
import type { Pool } from 'pg';
import type { SessionPluginSelection, PluginDocumentationFile } from '@keeco/contracts';
import type { HarnessBootstrap } from '@keeco/execution-plane';
import type { PluginInstallationRecord, PluginPlatformStore } from '@keeco/plugin-platform';
import type { BundledPluginDocument } from './bundled-plugin-catalog.js';
import {
  TEXT_CONTENT_DIGEST,
  TEXT_PACKAGE_DIGEST,
  TEXT_PACKAGE_NAME,
  TEXT_PACKAGE_VERSION
} from './first-party-text-package.js';
import { bundledPluginDocumentation } from './bundled-plugin-documentation.js';
import { moduleCatalog } from '@keeco/plugins/composition/catalog-metadata';

export interface CordisPluginDocument {
  /** Owning protocol adapter for this product projection. */
  catalogKind?: 'mcp';
  /** Internal package identity already represented by this native product. Not public metadata. */
  managedPackageId?: string;
  lifecycle?: {
    packageKey: string;
    action: 'install' | 'enable' | 'disable';
    controlVersion: number | null;
  };
  documentationFiles?: PluginDocumentationFile[];
  sessionModule?: BundledPluginDocument['sessionModule'];
  schemaVersion:
    | 'tlaic.plugin.display/v1'
    | 'keeco.plugin.display/v2'
    | 'keeco.plugin.display/v3'
    | 'keeco.plugin.display/v4';
  product: Omit<
    BundledPluginDocument['product'],
    'sourceNamespace' | 'publisher' | 'publisherOrigin' | 'distributionSource'
  > & {
    sourceNamespace: string;
    publisher: string;
    publisherOrigin: 'first-party' | 'third-party';
    distributionSource: 'bundled' | 'enterprise' | 'community';
  };
  release:
    | null
    | (Omit<NonNullable<BundledPluginDocument['release']>, 'sourceNamespace'> & {
        sourceNamespace: string;
      });
  context: Omit<BundledPluginDocument['context'], 'kind'> & {
    kind: 'enterprise' | 'public';
    configuration?: 'required' | 'optional';
    admission?: 'session_available' | 'session_unavailable' | 'platform_service';
    admissionReason?: 'enterprise_grant_required';
  };
  native?: {
    installationId: string;
    packageId: string;
    controlVersion: number;
    effectiveVersion?: number;
    desiredState: string;
    /** Scoped lifecycle facts for the management adapter, never part of a display document. */
    observedState?: string;
    moduleName?: string;
    singleRoot?: boolean;
    trusted?: boolean;
    textConfiguration?: boolean;
    entryId: string;
  };
  /** Server-owned executable projection; never part of the public display schema. */
  sessionExecution?:
    | {
        selection: SessionPluginSelection;
        version?: string;
        defaultForSession?: boolean;
        browserStartUrl?: string;
      }
    | undefined;
  /** Standard installations retain their identity without claiming a Cordis module. */
  sessionInstallation?: {
    id: string;
    controlVersion: number;
    scopeKind: 'tenant' | 'workspace' | 'user';
    desiredState?: PluginInstallationRecord['desiredState'];
    observedState?: PluginInstallationRecord['observedState'];
  };
  actions: [];
}

/** The services of the execution core are declared in the platform manifest as
 * `harness.core.<service>`. A service is named in camelCase, its document in kebab case. */
function coreService(name: string) {
  return moduleCatalog.get(
    `harness.core.${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`
  );
}

/** Real Cordis entries and Fibers, never inferred from a protocol connection
 * or an Agent Plugins manifest. Durable associations alone prove no liveness. */
export async function cordisPluginCatalog(options: {
  tenantId: string;
  processTenantId: string;
  platform: readonly BundledPluginDocument[];
  bootstrap: HarnessBootstrap;
  store: PluginPlatformStore;
  pool: Pool;
  configurationRequired?: ReadonlySet<string>;
}): Promise<readonly CordisPluginDocument[]> {
  const enterpriseProvided =
    (
      await options.pool.query(
        "SELECT 1 FROM identity_tenants WHERE id=$1 AND kind='organization'",
        [options.tenantId]
      )
    ).rows.length > 0;
  const documents: CordisPluginDocument[] = options.platform.map((document) => ({
    ...document,
    documentationFiles: bundledPluginDocumentation(document.product.packageKey),
    product: {
      ...document.product,
      sceneTags: [...new Set(['Cordis', ...document.product.sceneTags])]
    },
    context: {
      ...document.context,
      configuration: options.configurationRequired?.has(document.product.packageKey)
        ? 'required'
        : 'optional'
    }
  }));
  const [installations, packages] = await Promise.all([
    options.store.listInstallations(options.tenantId),
    options.store.listPackages(options.tenantId)
  ]);
  const byPackage = new Map(packages.map((pkg) => [pkg.id, pkg]));
  const visibleGenerations = new Set<string>();
  for (const installation of installations) {
    if (installation.revokedAt || installation.scopeKind !== 'tenant') continue;
    const pkg = byPackage.get(installation.packageId);
    if (!pkg?.contentDigest || pkg.status !== 'available') continue;
    const declarations = pkg.manifest?.['entries'];
    if (!Array.isArray(declarations) || declarations.length === 0) continue;
    const generation = options.bootstrap.installationGeneration(installation.id);
    const snapshot = generation?.snapshot(false);
    let owned = false;
    if (
      generation &&
      snapshot?.state === 'active' &&
      !snapshot.admissionClosed &&
      installation.desiredState === 'enabled'
    ) {
      const association = await options.pool.query(
        `SELECT 1 FROM plugin_instance_associations a
         JOIN plugin_installations i ON i.id=a.installation_id
         WHERE a.installation_id=$1 AND i.tenant_id=$2 AND i.effective_version=$3 AND a.effective_version=i.effective_version
           AND a.owner_id=$4 AND a.generation_id=$5 AND a.publication_id=$6 AND a.state='active'
           AND EXISTS (SELECT 1 FROM plugin_management_operations op
             WHERE op.installation_id=i.id AND op.result_kind='applied' AND op.settled_at IS NOT NULL
               AND op.outcome->>'effectivePublicationId'=$6)`,
        [
          installation.id,
          options.tenantId,
          installation.effectiveVersion ?? installation.controlVersion,
          options.bootstrap.ownerId,
          generation.id,
          generation.publicationId
        ]
      );
      owned = !!association.rowCount;
      if (owned) visibleGenerations.add(generation.id);
    }
    // Dependency entries also run as real Cordis plugins. Their live Loader
    // facts remain visible even when the root package does not declare them.
    const rows = [...declarations];
    if (owned)
      for (const row of snapshot?.entries ?? []) {
        if (!rows.some((d) => d && typeof d === 'object' && d.id === row.id && d.name === row.name))
          rows.push({ id: row.id, name: row.name });
      }
    for (const declaration of rows) {
      if (!declaration || typeof declaration !== 'object') continue;
      const entry = declaration as { id?: unknown; name?: unknown };
      if (
        typeof entry.id !== 'string' ||
        !entry.id ||
        typeof entry.name !== 'string' ||
        !entry.name
      )
        continue;
      const loaded = !!(
        owned &&
        snapshot?.entries.some(
          (row) => row.id === entry.id && row.name === entry.name && row.active
        )
      );
      const declaredByRoot = declarations.some(
        (d) => d && typeof d === 'object' && d.id === entry.id && d.name === entry.name
      );
      const packageKey =
        declarations.length === 1 && declaredByRoot
          ? pkg.packageKey
          : `${pkg.packageKey}.${entry.id}`;
      const firstPartyText =
        pkg.sourceNamespace === 'keeco' &&
        pkg.packageKey === 'text-tools' &&
        pkg.digest === TEXT_PACKAGE_DIGEST &&
        pkg.contentDigest === TEXT_CONTENT_DIGEST &&
        pkg.version === TEXT_PACKAGE_VERSION &&
        entry.name === TEXT_PACKAGE_NAME;
      const product = assetLocalization(pkg.manifest['product'] ?? pkg.manifest);
      // The first-party text tools package carries no manifest; its name lives in the platform's.
      const textTools =
        entry.name === TEXT_PACKAGE_NAME ? moduleCatalog.get('text-tools') : undefined;
      const native: CordisPluginDocument = {
        ...(firstPartyText ? { documentationFiles: bundledPluginDocumentation('text-tools') } : {}),
        native: {
          installationId: installation.id,
          packageId: pkg.id,
          controlVersion: installation.controlVersion,
          effectiveVersion: installation.effectiveVersion ?? installation.controlVersion,
          desiredState: installation.desiredState,
          observedState: installation.observedState,
          moduleName: entry.name,
          singleRoot: declaredByRoot && declarations.length === 1,
          trusted: pkg.trust === 'trusted',
          textConfiguration:
            firstPartyText && entry.id === 'keeco-text-tools' && declarations.length === 1,
          entryId: entry.id
        },
        schemaVersion: 'keeco.plugin.display/v4',
        product: {
          ...product,
          sourceNamespace: pkg.sourceNamespace,
          packageKey,
          name: product.name ?? textTools?.name ?? entry.name,
          summary: product.summary ?? textTools?.summary ?? '',
          documentation: firstPartyText
            ? bundledPluginDocumentation('text-tools')[0]!.content
            : typeof pkg.manifest['documentation'] === 'string'
              ? pkg.manifest['documentation'].slice(0, 128 * 1024)
              : '发布者尚未提供用途、配置、依赖和权限说明。',
          publisher: firstPartyText ? 'KeeCo' : pkg.sourceNamespace,
          publisherOrigin: firstPartyText ? 'first-party' : 'third-party',
          distributionSource: enterpriseProvided ? 'enterprise' : 'community',
          delivery: 'builtin-static',
          sceneTags: ['Cordis', '原生插件'],
          contracts: ['cordis.service']
        },
        // Informational inventory grants no Agent binding or unload right.
        release: declaredByRoot
          ? {
              sourceNamespace: pkg.sourceNamespace,
              releaseId: owned ? generation!.publicationId : pkg.digest,
              releaseDigest: `sha256:${pkg.contentDigest}`,
              version: pkg.version,
              protocol: 'builtin',
              delivery: 'builtin-static',
              compatibility: {},
              permissionSummary: [],
              publishedAt: pkg.createdAt,
              catalogOnly: true
            }
          : null,
        context: {
          kind: enterpriseProvided ? 'enterprise' : 'public',
          installation: 'installed',
          health: loaded ? 'available' : 'unavailable',
          configuration: 'optional'
        },
        actions: []
      };
      const index = documents.findIndex(
        (d) => d.native?.installationId === installation.id && d.native.entryId === entry.id
      );
      if (index < 0) documents.push(native);
      else if (loaded) documents[index] = native;
    }
  }
  const core = new Map<string, { active: boolean; name: string }>();
  for (const snapshot of options.bootstrap.snapshot()) {
    const visible =
      snapshot.slot?.kind === 'default'
        ? options.tenantId === options.processTenantId
        : visibleGenerations.has(snapshot.id);
    if (!visible || snapshot.state !== 'active' || snapshot.admissionClosed) continue;
    for (const row of snapshot.corePlugins ?? []) {
      const prior = core.get(row.id);
      core.set(row.id, { name: row.name, active: row.active || (prior?.active ?? false) });
    }
  }
  for (const [id, row] of core) {
    const service = coreService(row.name);
    const name = service?.name ?? row.name;
    const summary = service?.summary ?? '实际装载的 Cordis 核心插件。';
    documents.push({
      documentationFiles: bundledPluginDocumentation(`harness.${id}`),
      schemaVersion: 'keeco.plugin.display/v4',
      product: {
        sourceNamespace: 'bundled',
        packageKey: `harness.${id}`,
        ...assetLocalization({
          name: row.name,
          summary,
          i18n: {
            defaultLocale: 'zh-CN',
            translations: {
              'zh-CN': { name, summary },
              ...(service?.english
                ? { en: { name: service.english[0], summary: service.english[1] } }
                : {})
            }
          }
        }),
        documentation:
          bundledPluginDocumentation(`harness.${id}`)[0]?.content ??
          `## ${name}\n\n${summary}\n\n当前运行条目尚未提供独立的配置说明，请核对其所属插件的随包文档。`,
        publisher: 'KeeCo',
        publisherOrigin: 'first-party',
        distributionSource: 'bundled',
        delivery: 'builtin-static',
        sceneTags: ['Cordis', '运行时'],
        contracts: ['cordis.service']
      },
      release: null,
      context: {
        kind: 'enterprise',
        installation: row.active ? 'installed' : 'not-installed',
        health: row.active ? 'available' : 'unavailable'
      },
      actions: []
    });
  }
  return documents;
}

/** Strip management metadata at the strict display-document transport boundary. */
export function cordisDisplayDocument(document: CordisPluginDocument) {
  return {
    schemaVersion: document.schemaVersion,
    product: document.product,
    release: document.release,
    context: document.context,
    ...(document.lifecycle ? { lifecycle: document.lifecycle } : {}),
    actions: document.actions
  };
}
