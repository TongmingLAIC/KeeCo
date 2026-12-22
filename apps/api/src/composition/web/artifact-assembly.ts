import {
  ArtifactService,
  FsBlobStore,
  S3ArtifactBlobStore,
  SqlArtifactMetaStore,
  type ArtifactReferenceRetainer
} from '@keeco/artifacts';
import type { AppConfig } from '@keeco/config';
import { SqlVideoJobStore } from '@keeco/model-gateway';
import { pgPluginArtifactRetainer } from '@keeco/plugin-platform';
import { officeTemplateBytesRetained } from '@keeco/plugins/documents';
import { postgresEngine, postgresIsolatedEngine, type createPool } from '@keeco/storage';

type Pool = ReturnType<typeof createPool>;

export interface ArtifactAssemblyDeps {
  readonly pool: Pool | null;
  readonly config: AppConfig;
  /**
   * Late-bound: the external-publication retainer is mounted by the plugin
   * resource plane after artifact storage is assembled, so it resolves per
   * call rather than at assembly time.
   */
  readonly externalArtifactRetainer: () => ArtifactReferenceRetainer | null | undefined;
}

export interface ArtifactAssembly {
  readonly resourceCoordinator: ReturnType<typeof postgresIsolatedEngine> | null;
  readonly videoJobs: SqlVideoJobStore | null;
  readonly artifactMeta: SqlArtifactMetaStore | null;
  readonly blobStore: FsBlobStore | S3ArtifactBlobStore | null;
  readonly artifacts: ArtifactService | null;
}

/**
 * Artifact storage (P13): metadata rows in PostgreSQL plus content-addressed
 * blobs behind the BlobStore port — a confined filesystem directory or
 * S3-compatible object storage per config.artifacts; disabled without the
 * database — same honesty rule as the catalog and plugin surfaces. The blob
 * plane is shared by the artifact routes and the execution-binding skill
 * authority, which reads v2 entry bytes through the SAME authorized
 * content-addressed store.
 */
export function assembleArtifactStorage(deps: ArtifactAssemblyDeps): ArtifactAssembly {
  const { pool, config } = deps;
  // Peer reads can acquire plugin and artifact locks while holding a pairing lock and credential rows.
  // Share the advisory lock connection within this host, keeping each transaction independent.
  const resourceCoordinator = pool ? postgresIsolatedEngine(pool) : null;
  const videoJobs = pool
    ? new SqlVideoJobStore(postgresEngine(pool, { detached: true }), async (fact) =>
        artifactMeta ? artifactMeta.publicationOwners(fact) : []
      )
    : null;
  const artifactMeta =
    pool && config.artifacts && resourceCoordinator
      ? new SqlArtifactMetaStore(postgresEngine(pool), resourceCoordinator)
      : null;
  const blobStore =
    config.artifacts === null
      ? null
      : config.artifacts.s3 !== null
        ? new S3ArtifactBlobStore(config.artifacts.s3)
        : config.artifacts.directory !== null
          ? new FsBlobStore(config.artifacts.directory)
          : null;
  const artifacts =
    pool && artifactMeta !== null && blobStore !== null
      ? new ArtifactService(artifactMeta, blobStore, undefined, config.artifacts?.limits, {
          retained: async (fact) =>
            (await videoJobs!.retained(fact)) ||
            (await pgPluginArtifactRetainer(pool).retained(fact)) ||
            (await deps.externalArtifactRetainer()?.retained(fact)) === true ||
            officeTemplateBytesRetained(
              async (sql, params) => (await pool.query(sql, params as never[])).rows,
              fact
            )
        })
      : null;
  return { resourceCoordinator, videoJobs, artifactMeta, blobStore, artifacts };
}

/** Status-surface label for the configured artifact byte backend. */
export function artifactBackendDescription(artifacts: AppConfig['artifacts']): string {
  if (artifacts === null) return 'unconfigured';
  if (artifacts.s3 !== null) {
    return `s3 ${artifacts.s3.bucket}/${artifacts.s3.prefix} (${artifacts.s3.endpoint})`;
  }
  return artifacts.directory ?? 'unconfigured';
}
