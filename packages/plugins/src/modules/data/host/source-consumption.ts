import {
  DataPublications,
  selectDataGraphSources,
  withDataCollectionScope,
  versionRefSchema,
  type DataInvocation,
  type DataChatTool,
  type DataResourceOwner,
  type VersionRef
} from '@keeco/plugins/data';
import type { SqliteDatabase } from '@keeco/storage';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { dataSourceScope, type DataSourceSnapshot } from './source-evidence.js';
import { dataArchiveSource } from './archives.js';

const preparationEvidenceSchema = z.object({
  generationIds: z.array(z.string().min(1)).max(1000),
  revisionId: z.string().min(1).nullable(),
  epoch: z.number().int().min(0),
  changes: z.object({
    added: z.array(z.string().min(1)).max(1000),
    modified: z.array(z.string().min(1)).max(1000),
    unchanged: z.array(z.string().min(1)).max(1000),
    removed: z.array(z.string().min(1)).max(1000)
  })
});

export type DataSourceRetention =
  | { readId: string; revisionId?: string }
  | {
      buildId: string;
      digest?: string;
      revisionId?: string;
      preparation?: z.infer<typeof preparationEvidenceSchema>;
    }
  | { revisionId: string }
  | { revisionIds: readonly string[] }
  | { graphGenerationId: string };

/** Only call after the original run ledger has authenticated args and output. */
export function recordedDataSourceRetention(
  tool: DataChatTool,
  args: Record<string, unknown>,
  output: Record<string, unknown>,
  source: VersionRef
): DataSourceRetention | undefined {
  const invalid = () => new Error('data_model_evidence_invalid');
  const field = (record: Record<string, unknown>, name: string): string => {
    const value = record[name];
    if (typeof value !== 'string' || !value) throw invalid();
    return value;
  };
  if (typeof args.readId === 'string') {
    if (output.readId !== undefined && output.readId !== args.readId) throw invalid();
    return {
      readId: args.readId,
      ...(output.revisionId !== undefined ? { revisionId: field(output, 'revisionId') } : {})
    };
  }
  if (tool === 'data.read.begin')
    return { readId: field(output, 'readId'), revisionId: field(output, 'revisionId') };
  if (tool === 'data.workspace.prepare') {
    const proof = preparationEvidenceSchema.safeParse({
      generationIds: args.generationIds,
      revisionId: output.revisionId,
      epoch: output.epoch,
      changes: output.changes
    });
    if (
      !proof.success ||
      new Set(proof.data.generationIds).size !== proof.data.generationIds.length
    )
      throw invalid();
    return { buildId: field(output, 'buildId'), preparation: proof.data };
  }
  if (tool === 'data.graph.forget') {
    const graphGenerationId = field(args, 'generationId');
    if (
      output.generationId !== graphGenerationId ||
      output.retracted !== true ||
      output.originalDeleted !== false ||
      output.publishedRevisionsChanged !== false
    )
      throw invalid();
    return { graphGenerationId };
  }
  if (tool === 'data.build.freeze' || tool === 'data.build.verify') {
    const buildId = field(args, 'buildId');
    if (
      output.buildId !== buildId ||
      output.verified !== true ||
      (output.state !== 'prepared' && output.state !== 'frozen') ||
      (tool === 'data.build.freeze' && output.state !== 'frozen')
    )
      throw invalid();
    return { buildId, ...(output.state === 'frozen' ? { digest: field(output, 'digest') } : {}) };
  }
  if (tool === 'data.workspace.publish')
    return {
      buildId: field(args, 'buildId'),
      revisionId: field(output, 'id')
    };
  if (tool === 'data.workspace.history') {
    const revisions = z
      .array(
        z.object({
          id: z.string().min(1),
          state: z.enum(['published', 'pruned'])
        })
      )
      .max(100)
      .safeParse(output.revisions);
    if (
      !revisions.success ||
      new Set(revisions.data.map((row) => row.id)).size !== revisions.data.length
    )
      throw invalid();
    const revisionIds = revisions.data
      .filter((row) => row.state === 'published')
      .map((row) => row.id);
    if (!revisionIds.length) throw invalid();
    return { revisionIds };
  }
  if (
    tool === 'data.workspace.export' ||
    tool === 'data.workspace.protect' ||
    tool === 'data.workspace.rollback'
  ) {
    const revisionId = field(args, 'revisionId');
    if (output.revisionId !== revisionId) throw invalid();
    return { revisionId };
  }
  if (tool === 'data.workspace.restore') {
    if (source.resource.kind === 'keeco' && source.resource.owner === 'data-archive') {
      if (
        !isDeepStrictEqual(
          source,
          dataArchiveSource(field(args, 'artifactId'), field(args, 'digest'))
        )
      )
        throw invalid();
      return undefined; // The original immutable artifact still needs a full owner read.
    }
    if (output.state !== 'frozen') throw invalid();
    return { buildId: field(output, 'buildId'), digest: field(output, 'digest') };
  }
  return undefined;
}

/** Caller has verified the original ledger receipt and bound invocation. */
export async function validateRecordedDataSource(
  db: SqliteDatabase,
  resources: DataResourceOwner,
  invocation: DataInvocation,
  source: VersionRef,
  retention?: DataSourceRetention
): Promise<void> {
  invocation.signal.throwIfAborted();
  if (!retention) {
    await withDataCollectionScope(db, invocation, () => resources.read(invocation, source));
  } else {
    const selected =
      'readId' in retention
        ? await DataPublications.selectReadSources(db, invocation, retention.readId)
        : 'buildId' in retention
          ? retention.preparation
            ? await DataPublications.selectPreparationSources(db, invocation, retention.buildId)
            : await DataPublications.selectBuildSources(db, invocation, retention.buildId)
          : 'revisionIds' in retention
            ? await DataPublications.selectRevisionSetSources(db, invocation, retention.revisionIds)
            : 'graphGenerationId' in retention
              ? await selectDataGraphSources(db, invocation, retention.graphGenerationId)
              : await DataPublications.selectRevisionSources(db, invocation, retention.revisionId);
    if ('buildId' in retention && retention.preparation) {
      const proof = retention.preparation;
      if (
        !('parentRevisionId' in selected) ||
        !('parentEpoch' in selected) ||
        !('changes' in selected) ||
        selected.parentRevisionId !== proof.revisionId ||
        selected.parentEpoch !== proof.epoch ||
        !isDeepStrictEqual(
          selected.catalog.map((entry) => entry.id),
          proof.generationIds
        ) ||
        !isDeepStrictEqual(selected.changes, proof.changes)
      )
        throw new Error('data_preparation_changed');
    }
    if (
      'buildId' in retention &&
      retention.digest !== undefined &&
      (!('digest' in selected) || selected.digest !== retention.digest)
    )
      throw new Error('data_build_digest_mismatch');
    if (
      'revisionId' in retention &&
      retention.revisionId !== undefined &&
      (!('revisionId' in selected) || selected.revisionId !== retention.revisionId)
    )
      throw new Error('data_source_retention_changed');
    const original = selected.catalog.find((entry) => isDeepStrictEqual(entry.source, source));
    if (!original) throw new Error('data_source_outside_revision');
    await selected.withRead(async () => {
      if ('graphGenerationId' in retention || ('frozen' in selected && !selected.frozen))
        await resources.read(invocation, original.source);
      else if (resources.authorizeRead) await resources.authorizeRead(invocation, original.source);
      else await resources.read(invocation, original.source);
    });
  }
  invocation.signal.throwIfAborted();
}

/** Retains actual source consumption for later owner revalidation. */
export class DataSourceConsumption {
  private readonly consumed = new Map<
    string,
    { invocation: DataInvocation; source: VersionRef; live: boolean }
  >();
  readonly resources: DataResourceOwner;
  constructor(private readonly owner: DataResourceOwner) {
    const remember = (invocation: DataInvocation, source: VersionRef, live: boolean) => {
      const snapshot = structuredClone(source);
      // Schema projection fixes field order while retaining the complete authority scope.
      const key = JSON.stringify([dataSourceScope(invocation), versionRefSchema.parse(snapshot)]);
      this.consumed.set(key, {
        invocation: { ...invocation },
        source: snapshot,
        live: live || this.consumed.get(key)?.live === true
      });
    };
    this.resources = {
      ...(owner.visible ? { visible: owner.visible.bind(owner) } : {}),
      authorizeRead: async (invocation, source) => {
        invocation = { ...invocation };
        source = structuredClone(source);
        invocation.signal.throwIfAborted();
        if (owner.authorizeRead) await owner.authorizeRead(invocation, source);
        else await owner.read(invocation, source);
        invocation.signal.throwIfAborted();
        remember(invocation, source, false);
      },
      validateRead: async (invocation, source) => {
        invocation = { ...invocation };
        source = structuredClone(source);
        invocation.signal.throwIfAborted();
        await this.validateLive(invocation, source);
        invocation.signal.throwIfAborted();
        remember(invocation, source, true);
      },
      read: async (invocation, source) => {
        invocation = { ...invocation };
        source = structuredClone(source);
        invocation.signal.throwIfAborted();
        const content = await owner.read(invocation, source);
        invocation.signal.throwIfAborted();
        remember(invocation, source, true);
        return content;
      }
    };
  }
  snapshot(): readonly DataSourceSnapshot[] {
    // Detached serializable facts only. Later caller mutation cannot alter the
    // retained revalidation inputs or an already issued receipt snapshot.
    return Object.freeze(
      [...this.consumed.values()].map(({ invocation, source }) => {
        const version = structuredClone(source);
        Object.freeze(version.resource);
        if (version.extraction) Object.freeze(version.extraction);
        Object.freeze(version);
        return Object.freeze({
          invocation: Object.freeze(dataSourceScope(invocation)),
          source: version
        });
      })
    );
  }
  private async validateLive(invocation: DataInvocation, source: VersionRef): Promise<void> {
    if (this.owner.validateRead) await this.owner.validateRead(invocation, source);
    else {
      // Older owners may expose authorization separately; it cannot replace
      // precise live version validation at their original reader.
      if (this.owner.authorizeRead) await this.owner.authorizeRead(invocation, source);
      await this.owner.read(invocation, source);
    }
  }
  async validate(): Promise<void> {
    for (const { invocation, source, live } of this.consumed.values()) {
      invocation.signal.throwIfAborted();
      if (live) await this.validateLive(invocation, source);
      else if (this.owner.authorizeRead) await this.owner.authorizeRead(invocation, source);
      else await this.owner.read(invocation, source);
      invocation.signal.throwIfAborted();
    }
  }
}
