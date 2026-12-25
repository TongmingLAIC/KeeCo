import type { ArtifactReferenceRetainer } from '@keeco/artifacts';
import type { SqliteDatabase } from '@keeco/storage';
import { trustedServiceArtifactRetainer } from '@keeco/plugin-platform';
import {
  assertSessionEvidenceSourceScope,
  assertSessionMaintenanceEvidenceScope
} from '@keeco/execution-plane';
import type { AnalysisOptions } from '@keeco/plugins/composition/libraries/analysis/ports';
import { requirePersonalAnalysis } from './personal-analysis.js';
import {
  createDataHistorySourceAuthorizer,
  createDataMaintenanceSourceAuthorizer
} from './local-data-history-source.js';
import {
  createDataRunResultAuthorizer,
  createLocalDataModelSourceValidator,
  createNativeDataModelSourceValidator
} from './local-data-model-sources.js';
import { boundDataGenerationBody, localDataGateway } from './local-data-models.js';

/** Sealed queued runs retain their bytes before a runtime instance is allocated. */
export function localDataArtifactRetainer(db: SqliteDatabase): ArtifactReferenceRetainer {
  const owner = trustedServiceArtifactRetainer(db);
  return {
    retained: async (fact) => {
      if (await owner.retained(fact)) return true;
      if (
        (
          await db.query(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='data_publication_exports'"
          )
        ).rows.length &&
        (
          await db.query(
            'SELECT 1 FROM data_publication_exports WHERE artifact_id=? OR digest=? LIMIT 1',
            [fact.artifactId, fact.digest ?? '']
          )
        ).rows.length
      )
        return true;
      const rows = await db.query(
        `SELECT 1 FROM agent_runs r,json_each(r.binding,'$.pluginComposition') p,json_each(p.value,'$.entry.config.context.assets') a
      WHERE r.status NOT IN ('succeeded','failed','canceled') AND json_extract(p.value,'$.selection.cordis.sourceNamespace')='keeco-data'
      AND (json_extract(a.value,'$.artifactId')=? OR (? IS NOT NULL AND json_extract(a.value,'$.digest')=?)) LIMIT 1`,
        [fact.artifactId, fact.digest, fact.digest]
      );
      return rows.rows.length > 0;
    }
  };
}

export function mountLocalDataChat(options: AnalysisOptions) {
  return requirePersonalAnalysis().open(options, {
    localActor: (request) => request.localActor,
    assertSessionEvidenceSourceScope,
    assertSessionMaintenanceEvidenceScope,
    createDataHistorySourceAuthorizer,
    createDataMaintenanceSourceAuthorizer,
    createDataRunResultAuthorizer,
    createLocalDataModelSourceValidator,
    createNativeDataModelSourceValidator,
    boundDataGenerationBody,
    localDataGateway
  });
}
