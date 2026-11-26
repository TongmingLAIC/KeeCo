import { isDeepStrictEqual } from 'node:util';
import { PersonalSkillOwner, type SkillService } from '@keeco/skills';
import { newEntityId } from '@keeco/ids';
import type { ArtifactService } from '@keeco/artifacts';
import type { DocumentActor, DocumentAttachments, DocumentStore } from '@keeco/document';
import type { RunRecord } from '@keeco/agent-runtime';
import type { DataToolStorage } from './storage.js';
import type { StandardActor } from '@keeco/plugin-platform';
import {
  UnifiedDataStore,
  analyzeData,
  exploreData,
  queryDataSql,
  dataGraphSchemas,
  mutateDataGraph,
  dataMethods,
  dataMethodSchemas,
  dataCollectionSchemas,
  dataPublicationSchemas,
  textDigest,
  parseTable,
  dataChatSchemas,
  withDataRead,
  type DataInvocation,
  type DataChatTool,
  type DataMethodTool,
  type DataCollectionTool,
  type DataGraphTool,
  type DataPublicationTool,
  type DataExplorationTool
} from '@keeco/plugins/data';
import { localDataResources } from './resources.js';
import type { DataProjectFilesPort } from './project-files.js';
import { DataSourceConsumption } from './source-consumption.js';
import { createDataSourceEvidence, type DataSourceEvidence } from './source-evidence.js';
import { dataArchiveSource } from './archives.js';
import { validateDataMethodResult } from './method-sources.js';

export interface DataToolCall {
  runId: string;
  callId: string;
  validateResult?: () => Promise<void>;
  sourceEvidence?: (result: Record<string, unknown>) => DataSourceEvidence;
  directory?: { complete(result: object): void };
}
export interface DataToolExecution {
  input: { tool: DataChatTool };
  args: Record<string, unknown>;
  options: {
    skills?: SkillService;
    attachments: DocumentAttachments;
    artifacts: Pick<ArtifactService, 'put'>;
    projectFiles?: Pick<DataProjectFilesPort, 'hasProject'>;
  };
  pin: {
    actor: StandardActor;
    runId: string;
    context: { installationId: string; revisionDigest: string };
  };
  inv: DataInvocation;
  publicationInvocation: DataInvocation;
  storage: DataToolStorage;
  data: UnifiedDataStore;
  sourceConsumption: DataSourceConsumption;
  activeCall: DataToolCall | undefined;
  projectFiles: ReturnType<typeof localDataResources>['projectFiles'];
  attachments: ReturnType<typeof localDataResources>['attachments'];
  guardedDocuments: DocumentStore;
  actor: DocumentActor;
  projectSessionId: string;
  callId: string | undefined;
  validate(): Promise<void>;
  validateModelInput(): Promise<void>;
  validActor(actor: StandardActor): Promise<{ ownerId: string; tenantId: string } | null>;
  resolveActor(): Promise<DocumentActor>;
  runFor(actor: StandardActor, runId: string): Promise<RunRecord>;
  withSourceAccess<T>(task: () => Promise<T>): Promise<T>;
  onExecuted(): void;
}

/** Product operations run only with the resource readers and call scope admitted by the host. */
export async function executeDataTool(context: DataToolExecution) {
  const {
    input,
    args,
    options,
    pin,
    inv,
    publicationInvocation,
    storage,
    data,
    sourceConsumption,
    activeCall,
    projectFiles,
    attachments,
    guardedDocuments,
    actor,
    projectSessionId,
    callId,
    validate,
    validateModelInput,
    validActor,
    resolveActor,
    runFor,
    withSourceAccess,
    onExecuted
  } = context;
  if (Object.hasOwn(dataMethodSchemas, input.tool)) {
    if (!options.skills) throw new Error('data_skill_owner_unavailable');
    const owner = new PersonalSkillOwner<DataInvocation>(options.skills, async () => {
      await validate();
      const current = await validActor(pin.actor);
      return current && current.ownerId === inv.subjectId
        ? { subjectId: current.ownerId, tenantId: current.tenantId }
        : null;
    });
    const result = await dataMethods(owner, inv, input.tool as DataMethodTool, args);
    if (!activeCall || activeCall.runId !== pin.runId)
      throw new Error('data_call_authority_missing');
    // The source is the original personal skill owner, not an invented data generation.
    const original: unknown = JSON.parse(JSON.stringify(result));
    activeCall.validateResult = async () => {
      await validateModelInput();
      await validateDataMethodResult(owner, inv, input.tool as DataMethodTool, args, original);
      await validateModelInput();
    };
    return result;
  }
  if (Object.hasOwn(dataCollectionSchemas, input.tool))
    return storage.collections(inv, input.tool as DataCollectionTool, args);
  if (input.tool === 'data.directory.sync') {
    if (!projectFiles) throw new Error('data_project_files_unavailable');
    const result = await storage.syncDirectory(publicationInvocation, args);
    // The owner has completed its operation even if a later writer check is canceled.
    onExecuted();
    if (!activeCall?.directory) throw new Error('data_call_authority_missing');
    activeCall.directory.complete(result);
    activeCall.sourceEvidence = (body) => {
      if (!isDeepStrictEqual(body, result)) throw new Error('data_directory_evidence_invalid');
      return createDataSourceEvidence(input.tool, inv, sourceConsumption.snapshot(), result);
    };
    return result;
  }
  if (input.tool === 'data.status') {
    return withDataRead(data.authority, inv, async () => {
      const rows = await data.catalog(inv);
      // Reauthorize original resources before revealing their metadata.
      const sources = [];
      for (const row of rows) {
        await data.resources.read(inv, row.source);
        const resource = row.source.resource;
        const name =
          resource.kind === 'keeco' && resource.owner === 'project-file'
            ? (await projectFiles!.fromSource(row.source)).name
            : resource.kind === 'keeco' && resource.owner === 'artifact'
              ? (await options.attachments.read(await resolveActor(), resource.entityId)).name
              : resource.kind === 'keeco' && resource.owner === 'document'
                ? (
                    await guardedDocuments.readDocument(
                      await resolveActor(),
                      resource.entityId,
                      Number(row.source.revision)
                    )
                  ).sourceName
                : undefined;
        sources.push({ name, surface: row.kind, generationId: row.id, source: row.source });
      }
      return {
        installationId: pin.context.installationId,
        releaseDigest: pin.context.revisionDigest,
        sources
      };
    });
  }
  if (input.tool === 'data.addText' || input.tool === 'data.import.records') {
    const value = dataChatSchemas[input.tool].parse(args);
    const structured = input.tool === 'data.import.records';
    const name = value.name.replace(/[\\/]/g, '_') + (structured ? '.json' : '.md');
    const text = 'text' in value ? value.text : JSON.stringify(value.records);
    const sourceActor = await resolveActor();
    const file = await withSourceAccess(() =>
      options.attachments.publish(sourceActor, {
        id: newEntityId(),
        importKey: textDigest(
          JSON.stringify([
            'data-source',
            inv.subjectId,
            inv.operationId,
            callId,
            input.tool,
            textDigest(text)
          ])
        ),
        name,
        mediaType: structured ? 'application/json' : 'text/markdown',
        content: Buffer.from(text)
      })
    );
    const original = await attachments.read(file.artifactId ?? file.id);
    const current = await data.originalForResource(inv, original.source);
    if (current && isDeepStrictEqual(current.source, original.source))
      return { generationId: current.id, source: original.source, replayed: true };
    const saved = structured
      ? await data.storeStructured(inv, original.source, original.name, null)
      : await data.store(inv, original.source, 'document', null, original.name);
    return { ...saved, replayed: false, attachmentId: file.id };
  }
  if (input.tool === 'data.ingest') {
    const value = dataChatSchemas['data.ingest'].parse(args);
    if ([value.projectPath, value.filename, value.documentId].filter(Boolean).length > 1)
      throw new Error('data_source_ambiguous');
    if (value.projectPath) {
      if (!projectFiles) throw new Error('data_project_files_unavailable');
      const file = await projectFiles.read(value.projectPath);
      const header = /\.csv$/i.test(file.name) ? parseTable(file.text).columns : [];
      const surface =
        value.surface ??
        (/\.csv$/i.test(file.name)
          ? ['subject', 'relation', 'object'].every((c) => header.includes(c))
            ? 'graph'
            : 'table'
          : 'document');
      const current = await data.originalForResource(inv, file.source);
      const replayed =
        !!current && current.kind === surface && isDeepStrictEqual(current.source, file.source);
      const stored = replayed
        ? { generationId: current.id, source: current.source }
        : /\.(json|jsonl|ndjson|xlsx)$/i.test(file.name) && !value.surface
          ? await data.storeStructured(
              inv,
              file.source,
              file.name,
              value.expectedGeneration === undefined
                ? (current?.id ?? null)
                : value.expectedGeneration
            )
          : await data.store(
              inv,
              file.source,
              surface,
              value.expectedGeneration === undefined
                ? (current?.id ?? null)
                : value.expectedGeneration,
              file.name
            );
      return { status: 'ready', files: [{ name: file.name, surface, ...stored, replayed }] };
    }
    if (!value.documentId) {
      const run = await runFor(pin.actor, pin.runId);
      // Only host-prepared attachment source metadata conveys authority. Never parse IDs
      // from prose, model arguments, filenames or arbitrary tool output.
      const groups = new Map<string, Map<string, string>>();
      for (const section of run.input.sessionContext?.sections ?? []) {
        if (section.role !== 'input' || !section.inputId) continue;
        for (const part of section.contentParts ?? []) {
          if (!('source' in part) || part.source?.kind !== 'attachment') continue;
          if (!part.source.digest) throw new Error('data_attachment_version_missing');
          const group = groups.get(section.inputId) ?? new Map<string, string>();
          group.set(part.source.attachmentId, part.source.digest);
          groups.set(section.inputId, group);
        }
      }
      const refs = value.filename
        ? new Map([...groups.values()].flatMap((g) => [...g]))
        : [...groups.values()].at(-1);
      if (!refs?.size) {
        const hasProject =
          (await options.projectFiles?.hasProject?.(actor, projectSessionId)) ?? false;
        return {
          status: 'needs_input',
          message: hasProject
            ? '当前聊天没有上传附件。若文件属于当前项目，请先调用 project.files.list 查找，再用 projectPath 接入本地文件夹中的文件；这不表示项目没有文件。'
            : '当前聊天没有上传附件，也没有可用的关联项目。不要调用项目文件工具。若任务不依赖已有资料，请直接继续；需要特定资料时再请用户提供。'
        };
      }
      const selected = [];
      for (const [id, digest] of refs) {
        const file = await options.attachments.read(await resolveActor(), id);
        if (value.filename && file.name !== value.filename) continue;
        selected.push({ id, digest });
      }
      if (value.filename && selected.length !== 1)
        return {
          status: 'needs_input',
          message: selected.length
            ? '有多个同名文件，请重新上传需要处理的文件。'
            : '当前聊天中没有这个文件，请上传需要处理的文件。'
        };
      const results = [];
      for (const { id, digest } of selected) {
        const file = await attachments.read(id);
        if (file.source.digest !== digest) throw new Error('data_source_changed');
        const header = /\.csv$/i.test(file.name) ? parseTable(file.text).columns : [];
        const surface =
          value.surface ??
          (/\.csv$/i.test(file.name)
            ? ['subject', 'relation', 'object'].every((c) => header.includes(c))
              ? 'graph'
              : 'table'
            : 'document');
        const current = await data.originalForResource(inv, file.source);
        const replayed =
          !!current && current.kind === surface && isDeepStrictEqual(current.source, file.source);
        const stored = replayed
          ? { generationId: current.id, source: current.source }
          : /\.(json|jsonl|ndjson|xlsx)$/i.test(file.name) && !value.surface
            ? await data.storeStructured(inv, file.source, file.name, current?.id ?? null)
            : await data.store(inv, file.source, surface, current?.id ?? null, file.name);
        results.push({ name: file.name, surface, ...stored, replayed });
      }
      return { status: 'ready', files: results };
    }
    const doc = await guardedDocuments.readDocument(actor, value.documentId, 0);
    if (doc.format !== 'text') throw new Error('data_source_format_unsupported');
    const source = {
      resource: { kind: 'keeco' as const, owner: 'document', entityId: doc.id },
      revision: String(doc.version),
      digest: `sha256:${doc.digest.replace(/^sha256:/, '')}`,
      readMode: 'conditional' as const
    };
    const current = await data.originalForResource(inv, source);
    const surface = value.surface ?? 'document';
    if (current && current.kind === surface && isDeepStrictEqual(current.source, source))
      return { generationId: current.id, source, replayed: true };
    return {
      ...(await data.store(
        inv,
        source,
        surface,
        value.expectedGeneration === undefined ? (current?.id ?? null) : value.expectedGeneration,
        doc.sourceName
      )),
      replayed: false
    };
  }
  if (input.tool === 'data.remove')
    return data.forgetSource(inv, dataChatSchemas['data.remove'].parse(args).generationId);
  if (Object.hasOwn(dataGraphSchemas, input.tool))
    return mutateDataGraph(data, inv, input.tool as DataGraphTool, args);
  if (['data.index', 'data.index.status', 'data.index.remove'].includes(input.tool))
    return (await storage.semanticIndex()).call(
      data,
      data.models,
      inv,
      input.tool as 'data.index' | 'data.index.status' | 'data.index.remove',
      args
    );
  if (Object.hasOwn(dataPublicationSchemas, input.tool)) {
    const publications = await storage.publications({
      put: async (content, name, idempotencyKey) => {
        await validate();
        const saved = await withSourceAccess(() =>
          options.artifacts.put({
            tenantId: actor.tenantId,
            createdBy: actor.userId,
            name,
            mediaType: 'application/json',
            idempotencyKey,
            recoveryPolicy: 'retire-on-interruption',
            content: (async function* () {
              yield Buffer.from(content);
            })(),
            expectedDigest: textDigest(content)
          })
        );
        return { artifactId: saved.record.id, digest: saved.record.digest! };
      },
      read: (artifactId, expectedDigest) =>
        sourceConsumption.resources.read(
          publicationInvocation,
          dataArchiveSource(artifactId, expectedDigest)
        )
    });
    return publications.call(publicationInvocation, input.tool as DataPublicationTool, args);
  }
  if ('readId' in args && typeof args.readId === 'string') {
    const publications = await storage.publications();
    const reader = await publications.reader(publicationInvocation, args.readId);
    return {
      readId: args.readId,
      revisionId: reader.revisionId,
      result:
        input.tool === 'data.query'
          ? await analyzeData({ ...reader.view, models: data.models }, publicationInvocation, args)
          : input.tool === 'data.search.semantic'
            ? await (
                await storage.semanticIndex()
              ).call(reader.view, data.models, publicationInvocation, input.tool, args)
            : input.tool === 'data.sql'
              ? await queryDataSql(reader.view, publicationInvocation, args)
              : await exploreData(
                  reader.view,
                  publicationInvocation,
                  input.tool as DataExplorationTool,
                  args
                )
    };
  }
  await (await storage.publications()).assertLiveReadAllowed(publicationInvocation);
  if (input.tool === 'data.query') return analyzeData(data, inv, args);
  if (input.tool === 'data.sql') return queryDataSql(data, inv, args);
  if (input.tool === 'data.search.semantic')
    return (await storage.semanticIndex()).call(data, data.models, inv, input.tool, args);
  return exploreData(data, inv, input.tool as DataExplorationTool, args);
}
