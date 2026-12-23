import { useCallback } from 'react';
import { readProjectFileBlob } from '@keeco/plugins/projects/client/projectApi';
import { FileVisualPreview } from '@keeco/components/advanced/resourceDocument/FileVisualPreview';

export interface ProjectFileRevision {
  projectId: string;
  path: string;
  version: number;
  digest: string;
}

export function ProjectRevisionBody({ file }: { file: ProjectFileRevision }) {
  const { projectId, path, version, digest } = file;
  const load = useCallback(
    (signal: AbortSignal) => readProjectFileBlob(projectId, path, version, signal, digest),
    [projectId, path, version, digest]
  );
  return (
    <FileVisualPreview
      sourceKey={JSON.stringify([projectId, path, version, digest])}
      name={path.split('/').at(-1) || path}
      mediaType=""
      controls={false}
      loadBlob={load}
    />
  );
}
