import { useCallback, useMemo } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { ConversationContentButton } from '@keeco/components/advanced/ConversationContent';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useProjectOpen } from '@keeco/shared/pluginUI/fileNavigation';
import { sessionProjectFileReference } from '@keeco/contracts';
import './TurnProjectFiles.css';
import type { SavedProjectFile } from '@keeco/shared/pluginUI/callPresentation';

export type ProjectFileAction = (path: string) => (() => void) | undefined;

export function useTurnProjectFiles(
  projectId: string | null | undefined,
  files?: readonly SavedProjectFile[],
  openReceipt?: (resourceId: string, versionRef: string) => void
) {
  const workspace = useProjectOpen();
  const lookup = useMemo(() => new Map(files?.map((file) => [file.path, file])), [files]);
  const fileAction = useCallback<ProjectFileAction>(
    (path) => {
      const saved = lookup.get(path);
      if (!saved) return;
      if (openReceipt) {
        const ref = sessionProjectFileReference(saved.itemId, saved.version, saved.digest);
        return () => openReceipt(ref.resourceId, ref.versionRef);
      }
      if (!workspace || !projectId) return;
      return () =>
        workspace.openProjectFile(projectId, path, {
          preview: true,
          revision: { version: saved.version, digest: saved.digest.replace(/^sha256:/, '') }
        });
    },
    [lookup, projectId, workspace, openReceipt]
  );
  return (openReceipt || (workspace && projectId)) && lookup.size ? fileAction : undefined;
}

export function TurnProjectFiles({
  files,
  fileAction,
  list
}: {
  files: readonly SavedProjectFile[];
  fileAction: ProjectFileAction;
  list: boolean;
}) {
  return files.map(({ path }) => {
    const parts = path.split('/');
    const name = parts.pop()!;
    return (
      <li className="sess-project-file" key={path}>
        <ConversationContentButton
          kind="file"
          compact={list}
          className="sess-file-card"
          title={path}
          aria-label={interfaceCopy('打开文件 {{v0}}', { v0: path })}
          onClick={fileAction(path)}
        >
          <span className="sess-file-line">
            <FileTypeIcon name={name} size={24} />
            <span className="sess-file-text">
              <span className="sess-file-name">{name}</span>
              {parts.length ? <span className="sess-file-meta">{parts.join('/')}</span> : null}
            </span>
            <span className="sess-project-file-open" aria-hidden>
              {!list && interfaceCopy('打开')}
              <ArrowUpRight size={14} />
            </span>
          </span>
        </ConversationContentButton>
      </li>
    );
  });
}
