import {
  DATA_APPLICATION_PERMISSIONS,
  type DataApplicationPermission as DataChatTool
} from './application.js';
import { versionRefSchema, type VersionRef } from './contracts.js';
const dataOperations = new Set<string>(DATA_APPLICATION_PERMISSIONS);
import {
  dataMetadataOnly,
  dataMethodOwnerResult,
  dataSourceEvidenceSchema,
  validateDataDirectoryEvidence
} from './source-evidence.js';
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const unavailable = () => new Error('data_model_source_provenance_unavailable');
function historicalSources(tool: DataChatTool, output: Record<string, unknown>): VersionRef[] {
  const result =
    record(output.result) && typeof output.readId === 'string' ? output.result : output;
  let candidates: unknown[];
  if (tool === 'data.query' || tool === 'data.graph.schema' || tool === 'data.graph.entities') {
    if (!Array.isArray(result.sources)) throw unavailable();
    candidates = result.sources.map((item) => (record(item) ? item.version : undefined));
  } else if (tool === 'data.sources' || tool === 'data.search') {
    if (!Array.isArray(result.items)) throw unavailable();
    candidates = result.items.map((item) => (record(item) ? item.version : undefined));
  } else if (['data.read', 'data.table.describe', 'data.table.rows'].includes(tool))
    candidates = [result.version];
  else throw unavailable();
  // Legacy empty arrays cannot attest that there were no omitted dependencies.
  if (!candidates.length) throw unavailable();
  return candidates.map((value) => {
    const parsed = versionRefSchema.safeParse(value);
    if (!parsed.success) throw unavailable();
    return parsed.data;
  });
}
/** Decode only an authenticated original receipt. Current and historical inputs
 * share these coverage rules; the returned sources still require owner authorization. */
export function recordedDataResultSources(
  toolName: string,
  args: Record<string, unknown>,
  output: Record<string, unknown>
) {
  if (!dataOperations.has(toolName)) throw unavailable();
  const tool = toolName as DataChatTool;
  if (Object.hasOwn(output, 'dataSourceEvidence')) {
    const parsed = dataSourceEvidenceSchema.safeParse(output.dataSourceEvidence);
    if (
      !parsed.success ||
      parsed.data.coverage === 'unsupported' ||
      (tool === 'data.directory.sync' && parsed.data.coverage !== 'directory') ||
      (parsed.data.coverage === 'directory' && tool !== 'data.directory.sync') ||
      (tool === 'data.workspace.restore' &&
        !(
          parsed.data.coverage === 'sources' &&
          parsed.data.sources.some(
            ({ source }) =>
              source.resource.kind === 'keeco' &&
              source.resource.owner === 'data-archive' &&
              source.resource.entityId === args.artifactId &&
              source.digest === args.digest &&
              source.revision === args.digest &&
              source.readMode === 'immutable' &&
              !source.extraction
          )
        )) ||
      (parsed.data.coverage === 'owner-result' && !dataMethodOwnerResult(tool)) ||
      (parsed.data.coverage === 'sources' && !parsed.data.sources.length) ||
      (parsed.data.coverage === 'metadata-only' &&
        (parsed.data.sources.length > 0 || !dataMetadataOnly(tool, output)))
    )
      throw unavailable();
    if (parsed.data.coverage === 'directory')
      validateDataDirectoryEvidence(parsed.data, args, output);
    return {
      tool,
      args,
      sources: parsed.data.sources.map((item) => item.source),
      evidence: parsed.data
    };
  } else return { tool, args, sources: historicalSources(tool, output), evidence: undefined };
}
