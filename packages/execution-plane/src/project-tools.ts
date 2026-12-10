import type { ProjectApplicationGuard } from '@keeco/plugins/projects';
import type { SessionServiceOptions } from '@keeco/plugins/sessions';
import type { Pool } from 'pg';
import type { DocumentStore, DocumentConsumerGuard } from '@keeco/document';
import { DocumentError } from '@keeco/document';
import { pgProjectMaterials, type SqlProjectMaterials } from '@keeco/plugins/sessions';

/** Session-domain project tools: every call rechecks ownership and source state. */
export interface ProjectToolsAccess {
  readMaterial(input: {
    actor: { tenantId: string; userId: string };
    sessionId: string;
    materialId: string;
    offset: number;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>>;
  searchSessions(input: {
    actor: { tenantId: string; userId: string };
    sessionId: string;
    query: string;
    limit: number;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>>;
}

const TEXT_PAGE_CHARACTERS = 20_000;
const BINARY_FORMATS = new Set(['pptx', 'docx', 'xlsx', 'pdf']);

/**
 * Reads the PINNED version — a revised source never silently substitutes its
 * new content. Office binaries report metadata honestly instead of pretending
 * extracted text; the pinned document stays openable through document tools.
 */
export function createProjectToolsAccess(
  source:
    | Pool
    | {
        materialForRead: SqlProjectMaterials['forRead'];
        searchSessions: SqlProjectMaterials['searchSessions'];
      },
  documents: Pick<DocumentStore, 'readDocument'>,
  documentAccess?: DocumentConsumerGuard,
  applications?: {
    projectApplication?: ProjectApplicationGuard;
    sessionApplication?: SessionServiceOptions['application'];
  }
): ProjectToolsAccess {
  const storage =
    'materialForRead' in source
      ? source
      : (() => {
          const materials = pgProjectMaterials(source);
          return {
            materialForRead: materials.forRead.bind(materials),
            searchSessions: materials.searchSessions.bind(materials)
          };
        })();
  const access: ProjectToolsAccess = {
    async readMaterial(input) {
      input.signal?.throwIfAborted();
      const resolved = await storage.materialForRead(
        input.actor,
        input.sessionId,
        input.materialId
      );
      if (!resolved) throw new Error('material_not_in_project');
      if ('unavailable' in resolved) throw new Error(resolved.unavailable);
      const validate = async () => {
        input.signal?.throwIfAborted();
        const current = await storage.materialForRead(
          input.actor,
          input.sessionId,
          input.materialId
        );
        if (JSON.stringify(current) !== JSON.stringify(resolved))
          throw new Error('material_source_changed');
      };
      const read = async () => {
        const { material } = resolved;
        const actor = { tenantId: input.actor.tenantId, userId: input.actor.userId };
        let document;
        try {
          document = await documents.readDocument(
            actor,
            material.documentId,
            material.pinnedVersion
          );
        } catch (error) {
          if (error instanceof DocumentError && error.code === 'document_not_found')
            throw new Error('material_source_missing', { cause: error });
          throw error;
        }
        input.signal?.throwIfAborted();
        if (
          document.version !== material.pinnedVersion ||
          document.digest !== material.pinnedDigest
        )
          throw new Error('material_source_changed');
        let currentVersion: number | null;
        try {
          currentVersion = (await documents.readDocument(actor, material.documentId, 0)).version;
        } catch (error) {
          if (error instanceof DocumentError && error.code === 'document_not_found')
            currentVersion = null;
          else throw error;
        }
        const base = {
          materialId: material.id,
          documentId: material.documentId,
          title: material.title,
          format: material.format,
          pinnedVersion: material.pinnedVersion,
          digest: material.pinnedDigest,
          source:
            currentVersion === null
              ? 'missing'
              : currentVersion > material.pinnedVersion
                ? 'revised'
                : 'current',
          currentVersion
        };
        if (BINARY_FORMATS.has(material.format))
          return {
            ...base,
            formatClass: 'binary',
            contentLength: document.content.length,
            note: '该格式是二进制文档，项目资料读取不提取其正文；请说明可在文档工具中打开的版本信息。'
          };
        let text: string;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(document.content);
        } catch {
          return {
            ...base,
            formatClass: 'binary',
            contentLength: document.content.length,
            note: '内容不是有效 UTF-8 文本，无法分页读取。'
          };
        }
        // eslint-disable-next-line no-control-regex -- binary sniffing is the point
        if (/[\u0000-\u0008\u000e-\u001f]/u.test(text))
          return {
            ...base,
            formatClass: 'binary',
            contentLength: document.content.length,
            note: '内容包含二进制字节，无法分页读取。'
          };
        const offset = Math.max(0, Math.min(input.offset, text.length));
        return {
          ...base,
          formatClass: 'text',
          offset,
          text: text.slice(offset, offset + TEXT_PAGE_CHARACTERS),
          totalCharacters: text.length,
          nextOffset:
            offset + TEXT_PAGE_CHARACTERS < text.length ? offset + TEXT_PAGE_CHARACTERS : null
        };
      };
      return documentAccess ? documentAccess(input.actor, 'read', validate, read) : read();
    },
    async searchSessions(input) {
      input.signal?.throwIfAborted();
      const result = await storage.searchSessions(
        input.actor,
        input.sessionId,
        input.query,
        input.limit
      );
      if (!result) throw new Error('project_session_required');
      if ('unavailable' in result) throw new Error(result.unavailable);
      return {
        projectId: result.project.id,
        query: input.query,
        note: '结果来自本项目其他会话的成员可见消息；引用时注明会话与条目来源。',
        hits: result.hits
      };
    }
  };
  const projectRead = <T>(
    actor: { tenantId: string; userId: string },
    task: () => Promise<T>
  ): Promise<T> =>
    applications?.projectApplication
      ? applications.projectApplication.withPermissions(actor, ['projects.read'], task)
      : task();
  const sessionRead = async <T>(
    actor: { tenantId: string; userId: string },
    task: () => Promise<T>
  ): Promise<T> => {
    const application = applications?.sessionApplication;
    if (!application) return task();
    const result = await application.withPermissions(actor, ['sessions.read'], task);
    await application.withPermissions(actor, ['sessions.read'], async () => undefined);
    return result;
  };
  return {
    readMaterial: (input) => projectRead(input.actor, () => access.readMaterial(input)),
    searchSessions: (input) =>
      projectRead(input.actor, () => sessionRead(input.actor, () => access.searchSessions(input)))
  };
}
