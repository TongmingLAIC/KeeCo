import { isDeepStrictEqual } from 'node:util';
import {
  dataDirectoryCompletion,
  type DataChatTool,
  type DataInvocation
} from '@keeco/plugins/data';
import {
  dataSourceEvidenceSchema,
  validateDataDirectoryEvidence,
  dataSourceScope,
  directorySources,
  dataMetadataOnly,
  dataMethodOwnerResult,
  type DataSourceSnapshot,
  type DataSourceEvidence
} from '../../../libraries/analysis/source-evidence.js';
export * from '../../../libraries/analysis/source-evidence.js';
const unsupported = new Set<DataChatTool>(['data.directory.sync']);
export function createDataSourceEvidence(
  tool: DataChatTool,
  invocation: DataInvocation,
  sources: readonly DataSourceSnapshot[],
  result: Record<string, unknown>
): DataSourceEvidence {
  if (tool === 'data.directory.sync') {
    const directory = dataDirectoryCompletion(result);
    if (directory) {
      const expected = directorySources(directory);
      if (sources.some((source) => !expected.some((row) => isDeepStrictEqual(row, source))))
        throw new Error('data_directory_evidence_invalid');
      const evidence = dataSourceEvidenceSchema.parse({
        version: 'keeco-data-source-evidence-v3',
        coverage: 'directory',
        invocation: dataSourceScope(invocation),
        sources: expected,
        directory
      });
      validateDataDirectoryEvidence(
        evidence,
        {
          projectPath: directory.projectPath,
          recursive: directory.recursive,
          dryRun: directory.dryRun,
          ...(directory.invocation.collectionId
            ? { collectionId: directory.invocation.collectionId }
            : {})
        },
        result
      );
      return evidence;
    }
  }
  if (dataMethodOwnerResult(tool))
    return dataSourceEvidenceSchema.parse({
      version: 'keeco-data-source-evidence-v2',
      coverage: 'owner-result',
      invocation: dataSourceScope(invocation),
      sources
    });
  const coverage =
    unsupported.has(tool) ||
    (tool === 'data.workspace.restore' &&
      !sources.some(
        ({ source }) => source.resource.kind === 'keeco' && source.resource.owner === 'data-archive'
      ))
      ? 'unsupported'
      : sources.length
        ? 'sources'
        : dataMetadataOnly(tool, result)
          ? 'metadata-only'
          : 'unsupported';
  return dataSourceEvidenceSchema.parse({
    version: 'keeco-data-source-evidence-v1',
    coverage,
    invocation: dataSourceScope(invocation),
    sources,
    ...(coverage === 'unsupported' ? { reason: 'original_source_coverage_unavailable' } : {})
  });
}
