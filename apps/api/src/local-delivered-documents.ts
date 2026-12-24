import type { RunRecord, RunStore } from '@keeco/agent-runtime';
import type { DocumentConsumerGuard, DocumentStore } from '@keeco/document';
import type { DeliveredDocument } from '@keeco/execution-plane';
import {
  extractedFileText,
  type DataProjectFilesPort
} from '@keeco/plugins/composition/libraries/workspace/extraction';
import {
  OFFICE_COMMITTED_RECEIPT_OPERATIONS,
  savedOfficeDocuments
} from '@keeco/plugins/composition/libraries/documents/host/history';
import type { SqliteDatabase } from '@keeco/storage';
import { localFileChanges, testable } from './local-coding-finish.js';

const MAX_DOCUMENTS = 8;
const officeFile = /\.(?:docx|pptx|xlsx|pdf)$/i;
const officeTools = [
  'office.use',
  ...OFFICE_COMMITTED_RECEIPT_OPERATIONS.map((operation) => `office.${operation}`)
];

/** What a Run saved for its user: Office documents, and the documents it left in its folder. */
export function localDeliveredDocuments(options: {
  db: SqliteDatabase;
  runs: Pick<RunStore, 'listNativeToolResults' | 'revalidateSessionRun'>;
  projects: Pick<DataProjectFilesPort, 'target' | 'withWorkspaceRead'> & {
    files: Pick<DataProjectFilesPort['files'], 'readBytes'>;
  };
  documents: Pick<DocumentStore, 'readDocument'>;
  access: DocumentConsumerGuard;
  extract: DataProjectFilesPort['extract'];
  /** False while the Run may only use a selection of a document. */
  wholeDocument(run: RunRecord): Promise<boolean>;
}) {
  /** The documents alone. A Run that changed existing source code hands over code instead. */
  async function savedPaths(run: RunRecord) {
    const { touches } = await localFileChanges(options.db, run.id);
    const created = new Map<string, boolean>();
    for (const { added, altered } of touches) {
      for (const path of altered) if (!created.has(path)) created.set(path, false);
      for (const path of added) if (!created.has(path)) created.set(path, true);
    }
    const paths = [...created];
    if (paths.some(([path, own]) => !own && testable(path))) return [];
    return paths.flatMap(([path, own]) =>
      !testable(path) && (own || officeFile.test(path)) ? [path] : []
    );
  }

  return async (run: RunRecord, signal: AbortSignal): Promise<DeliveredDocument[]> => {
    const principal = run.input.principal;
    const sessionId = run.input.sessionContext?.sessionId;
    if (
      !principal?.localOwnerAuthentication ||
      principal.peerAccess ||
      principal.subject.kind !== 'user' ||
      !sessionId
    )
      return [];
    const actor = { tenantId: principal.tenantId, userId: principal.subject.id };
    const delivered: DeliveredDocument[] = [];
    const read = async (id: string, name: string, bytes: Uint8Array, digest: string) => {
      signal.throwIfAborted();
      const text = officeFile.test(name)
        ? extractedFileText(
            name,
            `sha256:${digest.replace(/^sha256:/, '')}`,
            await options.extract(name, bytes, signal)
          ).text
        : new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (text.trim()) delivered.push({ id, name, text });
    };
    // One unreadable document must not keep the others from being checked.
    const attempt = async (task: () => Promise<void>) => {
      if (delivered.length >= MAX_DOCUMENTS) return;
      await task().catch(() => signal.throwIfAborted());
    };

    const ids = savedOfficeDocuments(
      (await options.runs.listNativeToolResults?.(run.id, officeTools)) ?? []
    );
    const validate = async () => {
      if (
        !(await options.runs.revalidateSessionRun?.(run.id, sessionId))?.ok ||
        !(await options.wholeDocument(run))
      )
        throw new Error('delivered_document_access_revoked');
    };
    for (const id of ids)
      await attempt(() =>
        options.access(actor, 'read', validate, async () => {
          const document = await options.documents.readDocument(actor, id, 0);
          await read(id, document.sourceName, document.content, document.digest);
        })
      );

    const paths = await savedPaths(run);
    if (!paths.length || !options.projects.withWorkspaceRead) return delivered;
    const { projectId } = await options.projects.target(actor, sessionId);
    for (const path of paths)
      await attempt(() =>
        options.projects.withWorkspaceRead!(actor, sessionId, projectId, async () => {
          const { file, bytes } = await options.projects.files.readBytes(actor, projectId, path);
          await read(path, path, bytes, file.digest);
        })
      );
    return delivered;
  };
}
