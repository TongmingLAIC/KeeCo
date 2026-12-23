import type { RunToolEvidence } from '@keeco/agent-runtime';
import { permissionDigest } from '@keeco/plugin-permissions';
import {
  DataPublications,
  dataChatSchemas,
  type DataChatTool,
  type DataInvocation
} from '@keeco/plugins/data';
import { recordedDataSourceRetention } from './source-consumption.js';
import { dataSourceEvidenceSchema, dataSourceScope } from './source-evidence.js';
import type { SqliteDatabase } from '@keeco/storage';

export const hasRecordedDataSourceSelection = (tool: string) =>
  ['data.workspace.prepare', 'data.read.begin', 'data.workspace.history'].includes(tool);

/** Called only after the original Call, successful receipt and declaration authenticate.
 * Original publication owners prove retained references; this never grants resource access. */
export async function selectRecordedDataSources(
  db: SqliteDatabase,
  invocation: DataInvocation,
  tool: DataChatTool,
  args: Record<string, unknown>,
  evidence: RunToolEvidence
) {
  if (!hasRecordedDataSourceSelection(tool)) return null;
  if (
    evidence.tool !== tool ||
    !evidence.arguments ||
    permissionDigest(dataChatSchemas[tool].parse(JSON.parse(evidence.arguments.content))) !==
      permissionDigest(args)
  )
    throw new Error('application_dependency_source_unavailable');
  const output = JSON.parse(evidence.result.content) as Record<string, unknown>;
  const facts = dataSourceEvidenceSchema.parse(output.dataSourceEvidence);
  const sourceScope = dataSourceScope(invocation);
  const baseScope = { ...sourceScope };
  delete baseScope.collectionId;
  const scopeDigest = permissionDigest(sourceScope);
  if (
    facts.coverage !== 'sources' ||
    permissionDigest(facts.invocation) !== permissionDigest(baseScope) ||
    facts.sources.some((row) => permissionDigest(row.invocation) !== scopeDigest)
  )
    throw new Error('application_dependency_source_unavailable');
  // Empty receipts do not consume original resources through this historical branch.
  if (!facts.sources.length) return null;
  const retention = recordedDataSourceRetention(tool, args, output, facts.sources[0]!.source);
  if (!retention) throw new Error('application_dependency_source_unavailable');
  const selected =
    'readId' in retention
      ? await DataPublications.selectReadSources(db, invocation, retention.readId)
      : 'buildId' in retention
        ? retention.preparation
          ? await DataPublications.selectPreparationSources(db, invocation, retention.buildId)
          : await DataPublications.selectBuildSources(db, invocation, retention.buildId)
        : 'revisionIds' in retention
          ? await DataPublications.selectRevisionSetSources(db, invocation, retention.revisionIds)
          : 'revisionId' in retention
            ? await DataPublications.selectRevisionSources(db, invocation, retention.revisionId)
            : null;
  if (!selected) throw new Error('application_dependency_source_unavailable');
  if ('buildId' in retention && retention.preparation) {
    const proof = retention.preparation;
    if (
      !('parentRevisionId' in selected) ||
      !('parentEpoch' in selected) ||
      !('changes' in selected) ||
      selected.parentRevisionId !== proof.revisionId ||
      selected.parentEpoch !== proof.epoch ||
      permissionDigest(selected.catalog.map((row) => row.id)) !==
        permissionDigest(proof.generationIds) ||
      permissionDigest(selected.changes) !== permissionDigest(proof.changes)
    )
      throw new Error('data_preparation_changed');
  }
  if (
    'revisionId' in retention &&
    retention.revisionId !== undefined &&
    (!('revisionId' in selected) || selected.revisionId !== retention.revisionId)
  )
    throw new Error('data_source_retention_changed');
  if (
    'digest' in retention &&
    retention.digest !== undefined &&
    (!('digest' in selected) || selected.digest !== retention.digest)
  )
    throw new Error('data_build_digest_mismatch');
  const sources = new Set(facts.sources.map((row) => permissionDigest(row.source)));
  if (
    [...sources].some(
      (digest) => !selected.catalog.some((row) => permissionDigest(row.source) === digest)
    )
  )
    throw new Error('data_source_outside_revision');
  return {
    catalog: selected.catalog.filter((row) => sources.has(permissionDigest(row.source))),
    withRead: selected.withRead,
    identity: { callId: evidence.callId, retention, evidenceDigest: permissionDigest(evidence) }
  };
}
