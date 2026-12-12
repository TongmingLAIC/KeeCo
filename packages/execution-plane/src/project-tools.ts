import type { ProjectApplicationGuard } from '@keeco/plugins/projects';
import type { SessionServiceOptions } from '@keeco/plugins/sessions';
import type { Pool } from 'pg';
import type { DocumentStore, DocumentConsumerGuard } from '@keeco/document';
import { DocumentError, documentTextPage } from '@keeco/document/portable';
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
        const page = BINARY_FORMATS.has(material.format)
          ? null
          : documentTextPage(document.content, input.offset);
        return page
          ? { ...base, formatClass: 'text', ...page }
          : {
              ...base,
              formatClass: 'binary',
              contentLength: document.content.length,
              documentReference: {
                documentId: material.documentId,
                documentVersion: material.pinnedVersion
              },
              note: '二进制文档请通过已授权的文档工具读取此固定版本。'
            };
      };
      if (documentAccess) return documentAccess(input.actor, 'read', validate, read);
      const result = await read();
      await validate();
      return result;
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
