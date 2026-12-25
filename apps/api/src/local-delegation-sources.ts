import { currentCapabilityId } from '@keeco/contracts';
import type { RunRecord, RunStore } from '@keeco/agent-runtime';
import type { DocumentConsumerGuard, DocumentStore } from '@keeco/document';
import type { CapabilityPermissions } from '@keeco/execution-plane';
import {
  extractedFileText,
  type DataProjectFilesPort
} from '@keeco/plugins/composition/libraries/workspace/extraction';
import { permissionSource } from '@keeco/plugin-permissions';
import type { DelegationSource } from '@keeco/plugins/composition/libraries/evidence/revision-tasks';
import { createHash } from 'node:crypto';
import { RevisionSourceUpdating, type TaskSourceSnapshot } from './local-revision-tasks.js';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function selectedText(source: DelegationSource, text: string) {
  return source.range
    ? text.slice(source.range.offset, source.range.offset + source.range.length)
    : text;
}

export function createDelegationSourceReader(options: {
  runs: Pick<RunStore, 'listNativeToolResults' | 'revalidateSessionRun'>;
  permissions: CapabilityPermissions;
  projects: {
    target: DataProjectFilesPort['target'];
    withWorkspaceRead?: DataProjectFilesPort['withWorkspaceRead'];
    files: Pick<DataProjectFilesPort['files'], 'readBytes' | 'sourcePath'>;
  };
  documents: DocumentStore;
  access: DocumentConsumerGuard;
  extract: DataProjectFilesPort['extract'];
  wholeDocument(run: RunRecord): Promise<boolean>;
}) {
  return async (
    run: RunRecord,
    source: DelegationSource,
    sealed?: TaskSourceSnapshot
  ): Promise<TaskSourceSnapshot> => {
    const principal = run.input.principal;
    const sessionId = run.input.sessionContext?.sessionId;
    if (
      !principal?.localOwnerAuthentication ||
      principal.peerAccess ||
      principal.subject.kind !== 'user' ||
      !sessionId
    )
      throw new Error('协作资料需要本机会话授权。');
    const actor = { tenantId: principal.tenantId, userId: principal.subject.id };
    const reads =
      (await options.runs.listNativeToolResults?.(
        run.id,
        source.kind === 'project-file'
          ? ['workspace.files.read', 'project.files.read']
          : ['office.inspect', 'office.use']
      )) ?? [];
    const proof = reads.find((call) => {
      const result = object(call.value);
      if (source.kind === 'project-file') {
        const file = object(result.file);
        return (
          currentCapabilityId(call.tool) === 'workspace.files.read' &&
          call.arguments.path === source.path &&
          file.path === source.path &&
          (source.version === undefined
            ? call.arguments.expectedVersion === undefined
            : file.version === source.version)
        );
      }
      const args =
        call.arguments.arguments === undefined ? call.arguments : object(call.arguments.arguments);
      return (
        (call.tool === 'office.inspect' ||
          (call.tool === 'office.use' && call.arguments.operation === 'inspect')) &&
        args.target === undefined &&
        args.documentId === source.documentId &&
        result.documentId === source.documentId &&
        (source.version === undefined
          ? args.targetVersion === undefined
          : result.version === source.version)
      );
    });
    if (!proof)
      throw new Error(
        source.kind === 'project-file'
          ? '先用 workspace.files.read 读取这份项目文件，再提交带来源的子任务。'
          : '先用 office.inspect 读取这份文档，再提交带来源的子任务。'
      );
    const validate = async () => {
      if (!(await options.runs.revalidateSessionRun?.(run.id, sessionId))?.ok)
        throw new Error('协作资料所属会话已变化。');
      const offer = await options.permissions.assertCall(
        run,
        proof.tool,
        proof.arguments,
        proof.callId
      );
      if (
        !(await options.permissions.allows(
          permissionSource(principal),
          offer,
          run,
          proof.arguments
        ))
      )
        throw new Error('持续读取这份协作资料需要有效的来源读取权限。');
    };
    await validate();
    const receipt = object(proof.value);
    if (source.kind === 'project-file') {
      const projects = options.projects;
      if (typeof receipt.projectId !== 'string')
        throw new Error('项目文件身份已变化，请核对原件。');
      const read = async () => {
        const target = await projects.target(actor, sessionId);
        const { projectId } = target;
        const id = receipt.fileId;
        if (
          receipt.projectId !== projectId ||
          typeof id !== 'string' ||
          (await projects.files.sourcePath(actor, projectId, id)) !== source.path
        )
          throw new Error('项目文件身份已变化，请核对原件。');
        const current = await projects.files.readBytes(actor, projectId, source.path);
        if (current.fileId !== id) throw new Error('项目文件身份已变化，请核对原件。');
        const original = object(receipt.file);
        if (
          typeof original.version !== 'number' ||
          typeof original.digest !== 'string' ||
          current.file.version < original.version ||
          (current.file.version === original.version && current.file.digest !== original.digest)
        )
          throw new Error('项目文件版本校验失败。');
        let version = current.file.version;
        let digest = current.file.digest;
        let text: string;
        if (source.version !== undefined && source.version !== version) {
          // Local folders retain observations rather than historical bytes. Only use a
          // sealed input or a full, digest-verified native read of the original revision.
          if (
            sealed?.id === id &&
            sealed.version === source.version &&
            sealed.digest === original.digest
          )
            text = /\.(docx|xlsx|pptx|pdf)$/i.test(source.path)
              ? await options.access(actor, 'read', validate, async () => sealed.text)
              : sealed.text;
          else if (
            typeof receipt.text === 'string' &&
            receipt.offset === 0 &&
            receipt.nextOffset === null &&
            createHash('sha256').update(receipt.text).digest('hex') === original.digest
          )
            text = selectedText(source, receipt.text);
          else throw new Error('固定版本的原始内容不可用，请读取所需版本后继续。');
          version = source.version;
          digest = String(original.digest);
        } else if (/\.(docx|xlsx|pptx|pdf)$/i.test(source.path)) {
          text = await options.access(actor, 'read', validate, async () => {
            if (
              sealed?.id === id &&
              sealed.version === version &&
              sealed.digest === digest &&
              sealed.name === source.path
            )
              return sealed.text;
            const parsed = await options.extract(source.path, current.bytes);
            return selectedText(
              source,
              extractedFileText(source.path, 'sha256:' + digest, parsed).text
            );
          });
          const latest = await projects.files.readBytes(actor, projectId, source.path);
          if (latest.fileId !== id) throw new Error('项目文件身份已变化，请核对原件。');
          if (latest.file.version !== version || latest.file.digest !== digest)
            throw new RevisionSourceUpdating('项目文件正在更新。');
        } else {
          if (current.bytes.includes(0)) throw new Error('这类项目文件暂不支持提取文本。');
          text = selectedText(
            source,
            new TextDecoder('utf-8', { fatal: true }).decode(current.bytes)
          );
        }
        await validate();
        const latestTarget = await projects.target(actor, sessionId);
        if (latestTarget.projectId !== projectId || latestTarget.revision !== target.revision)
          throw new Error('协作项目已变化。');
        return {
          kind: source.kind,
          id,
          name: source.path,
          version,
          digest,
          text,
          observedVersion: original.version
        };
      };
      return projects.withWorkspaceRead
        ? projects.withWorkspaceRead(actor, sessionId, receipt.projectId, read)
        : read();
    }
    const verify = async () => {
      await validate();
      if (!(await options.wholeDocument(run)))
        throw new Error('当前授权仅限文档选区，不能向子任务传递整份文档。');
    };
    return options.access(actor, 'read', verify, async () => {
      await verify();
      const doc = await options.documents.readDocument(
        actor,
        source.documentId,
        source.version ?? 0
      );
      if (
        doc.id !== source.documentId ||
        typeof receipt.version !== 'number' ||
        typeof receipt.digest !== 'string' ||
        doc.version < receipt.version ||
        (doc.version === receipt.version && doc.digest !== receipt.digest)
      )
        throw new Error('协作文档版本校验失败。');
      const text =
        sealed?.id === doc.id &&
        sealed.version === doc.version &&
        sealed.digest === doc.digest &&
        sealed.name === doc.sourceName
          ? sealed.text
          : selectedText(
              source,
              extractedFileText(
                doc.sourceName,
                'sha256:' + doc.digest,
                await options.extract(doc.sourceName, doc.content)
              ).text
            );
      if (source.version === undefined) {
        const head = await options.documents.readDocument(actor, doc.id, 0);
        if (head?.version !== doc.version || head.digest !== doc.digest)
          throw new RevisionSourceUpdating('协作文档正在更新。');
      }
      await verify();
      return {
        kind: source.kind,
        id: doc.id,
        name: doc.sourceName,
        version: doc.version,
        observedVersion: receipt.version,
        digest: doc.digest,
        text
      };
    });
  };
}
