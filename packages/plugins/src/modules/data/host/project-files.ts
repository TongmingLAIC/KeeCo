import type { LocalCodeFiles } from '@keeco/plugins/project-files';
import type { AttachmentTextExtraction, OfficeHost } from '@keeco/plugins/documents';
import {
  dataSheetSnapshot,
  textDigest,
  type DataResourceOwner,
  type DataInvocation,
  type VersionRef
} from '@keeco/plugins/data';
import { decodeDataTextBytes } from './text-decoding.js';

/** The current owner proved the same file identity at a newer revision. Digest,
 * parser and identity mismatches remain ordinary integrity failures. */
export class ProjectFileRevisionChanged extends Error {
  constructor() {
    super('data_source_changed');
  }
}

export interface DataProjectFilesPort {
  /** Owner-scoped session membership metadata only; does not read or authorize project files. */
  hasProject?(actor: { tenantId: string; userId: string }, sessionId: string): Promise<boolean>;
  files: Pick<LocalCodeFiles, 'readBytes' | 'sourcePath' | 'list'>;
  withCachedExtraction?: OfficeHost['withCachedFileText'];
  target(
    actor: { tenantId: string; userId: string },
    sessionId: string
  ): Promise<{ projectId: string }>;
  extract(
    name: string,
    content: Uint8Array,
    signal?: AbortSignal
  ): Promise<AttachmentTextExtraction>;
}

export function extractedFileText(path: string, digest: string, parsed: AttachmentTextExtraction) {
  if (parsed.contentDigest !== digest || parsed.parseDigest !== textDigest(parsed.text))
    throw new Error('data_source_changed');
  if (parsed.truncated) throw new Error('data_project_file_partial_extraction');
  if (/\.xlsx$/i.test(path)) {
    if (!parsed.sheets) throw new Error('data_sheet_structure_unavailable');
    const text = dataSheetSnapshot(parsed.sheets);
    return { text, extraction: { digest: textDigest(text), parserVersion: 'office-sheets-v1' } };
  }
  return {
    text: parsed.text,
    extraction: { digest: parsed.parseDigest, parserVersion: parsed.parserVersion }
  };
}

function projectSourceId(source: VersionRef) {
  if (
    source.resource.kind !== 'keeco' ||
    source.resource.owner !== 'project-file' ||
    source.readMode !== 'conditional'
  )
    throw new Error('data_source_unsupported');
  return source.resource.entityId;
}

/** The original stays in its folder. Each use rechecks the session, grants and source version. */
export function localDataProjectFiles(options: {
  port: DataProjectFilesPort;
  actor: { tenantId: string; userId: string };
  sessionId: string;
  subjectId: string;
  signal: AbortSignal;
  authorize(path: string, operation?: 'read' | 'list'): Promise<void>;
}) {
  const target = () => options.port.target(options.actor, options.sessionId);
  const readAtProject = async (path: string, resolvedProjectId?: string) => {
    options.signal.throwIfAborted();
    await options.authorize(path);
    const projectId = resolvedProjectId ?? (await target()).projectId;
    const file = await options.port.files.readBytes(options.actor, projectId, path);
    const source: VersionRef = {
      resource: { kind: 'keeco', owner: 'project-file', entityId: file.fileId },
      revision: String(file.file.version),
      digest: `sha256:${file.file.digest}`,
      readMode: 'conditional'
    };
    let text: string;
    if (/\.(pdf|docx|xlsx|pptx)$/i.test(path)) {
      const parsed = await options.port.extract(path, file.bytes, options.signal);
      const extracted = extractedFileText(path, source.digest, parsed);
      source.extraction = extracted.extraction;
      text = extracted.text;
    } else {
      text = decodeDataTextBytes(file.bytes);
    }
    await options.authorize(path);
    if ((await target()).projectId !== projectId) throw new Error('data_project_changed');
    // Parsing may outlive a filesystem edit or folder rebind; verify the actual bytes again.
    const current = await options.port.files.readBytes(
      options.actor,
      projectId,
      path,
      file.file.version
    );
    if (current.fileId !== file.fileId || current.file.digest !== file.file.digest)
      throw new Error('data_source_changed');
    // The final file read can outlive the original grant or session binding.
    await options.authorize(path);
    if ((await target()).projectId !== projectId) throw new Error('data_project_changed');
    options.signal.throwIfAborted();
    return { name: path, text, source };
  };
  const read = (path: string) => readAtProject(path);
  const fromSource = async (source: VersionRef) => {
    const fileId = projectSourceId(source);
    const { projectId } = await target();
    const path = await options.port.files.sourcePath(options.actor, projectId, fileId);
    // Resolve and consume the original project's path as one identity. A session
    // rebind must not redirect this source to the same path in a different project.
    const current = await readAtProject(path, projectId);
    if (
      current.source.resource.kind === 'keeco' &&
      current.source.resource.entityId === fileId &&
      Number(current.source.revision) > Number(source.revision)
    )
      throw new ProjectFileRevisionChanged();
    if (
      current.source.resource.kind !== 'keeco' ||
      current.source.resource.entityId !== fileId ||
      current.source.revision !== source.revision ||
      current.source.digest !== source.digest ||
      current.source.extraction?.digest !== source.extraction?.digest ||
      current.source.extraction?.parserVersion !== source.extraction?.parserVersion
    )
      throw new Error('data_source_changed');
    return current;
  };
  const validateScope = (inv: DataInvocation) => {
    options.signal.throwIfAborted();
    inv.signal.throwIfAborted();
    if (inv.subjectId !== options.subjectId || inv.sessionId !== options.sessionId)
      throw new Error('data_project_source_scope_invalid');
  };
  const resources: DataResourceOwner = {
    async authorizeRead(inv, source) {
      validateScope(inv);
      const fileId = projectSourceId(source);
      const { projectId } = await target();
      const path = await options.port.files.sourcePath(options.actor, projectId, fileId);
      await options.authorize(path);
      // Frozen representations retain old bytes, but never permission to a
      // missing/replaced file or a different project's identically named path.
      const current = await options.port.files.readBytes(options.actor, projectId, path);
      if (current.fileId !== fileId) throw new Error('data_source_changed');
      await options.authorize(path);
      if ((await target()).projectId !== projectId) throw new Error('data_project_changed');
      if ((await options.port.files.sourcePath(options.actor, projectId, fileId)) !== path)
        throw new Error('data_source_changed');
      validateScope(inv);
    },
    async validateRead(inv, source) {
      validateScope(inv);
      const fileId = projectSourceId(source);
      if (source.extraction && options.port.withCachedExtraction) {
        const { projectId } = await target();
        const path = await options.port.files.sourcePath(options.actor, projectId, fileId);
        if (/\.(pdf|docx|xlsx|pptx)$/i.test(path)) {
          await options.authorize(path);
          const matched = await options.port.withCachedExtraction(async (lookup) => {
            await options.authorize(path);
            if ((await target()).projectId !== projectId) throw new Error('data_project_changed');
            const current = await options.port.files.readBytes(options.actor, projectId, path);
            if (
              current.fileId !== fileId ||
              String(current.file.version) !== source.revision ||
              `sha256:${current.file.digest}` !== source.digest
            )
              throw new Error('data_source_changed');
            // The lookup is synchronous after the last full authorized byte read;
            // there is no parser await requiring another filesystem snapshot.
            const cached = lookup(path, current.bytes);
            if (!cached) return false;
            const { extraction } = extractedFileText(path, source.digest, cached);
            if (
              extraction.digest !== source.extraction?.digest ||
              extraction.parserVersion !== source.extraction?.parserVersion
            )
              throw new Error('data_source_changed');
            await options.authorize(path);
            if ((await target()).projectId !== projectId) throw new Error('data_project_changed');
            validateScope(inv);
            return true;
          });
          validateScope(inv);
          if (matched) return;
        }
      }
      await resources.read(inv, source);
    },
    async read(inv, source) {
      validateScope(inv);
      const current = await fromSource(source);
      validateScope(inv);
      return current.text;
    }
  };
  const visible = async (source: VersionRef) => {
    if (source.resource.kind !== 'keeco' || source.resource.owner !== 'project-file') return false;
    try {
      const { projectId } = await target();
      await options.port.files.sourcePath(options.actor, projectId, source.resource.entityId);
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === 'project_session_required' ||
          ('code' in error && error.code === 'project_file_not_found'))
      )
        return false;
      throw error;
    }
  };
  return {
    assertInvocation: validateScope,
    read,
    fromSource,
    resources,
    visible,
    target,
    list: async (path: string) => {
      await options.authorize(path, 'list');
      const { projectId } = await target();
      const listing = await options.port.files.list(options.actor, projectId, path);
      await options.authorize(path, 'list');
      if ((await target()).projectId !== projectId) throw new Error('data_project_changed');
      return listing;
    }
  };
}
