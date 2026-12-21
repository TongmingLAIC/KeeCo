import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useSessionDeliveries } from './useSessionDeliveries';
import { isTransientSessionReadError } from './sessionReadRecovery';
import { ContentState, Drawer, Button, ListItemButton } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { readProjectFileBlob } from '@keeco/plugins/projects/client/projectApi';
import { FileVisualPreview } from '../../components/advanced/resourceDocument/FileVisualPreview';
import { deliveryProjectFile } from './sessionTimelineFiles';
import type { ArtifactReference } from './ArtifactPane';
import { ArtifactIcon, ReadOnlyArtifactPreview, useResourceDescription } from './ArtifactPreview';
import type { SessionResourceLink } from '@keeco/contracts';
import {
  artifactKind,
  artifactTypeLabel,
  formatByteSize,
  isOlderArtifactVersion
} from '../../shared/domain/artifactPayload';

function FileRow({
  sessionId,
  file,
  open
}: {
  sessionId: string;
  file: SessionResourceLink;
  open: (file: ArtifactReference) => void;
}) {
  const row = useRef<HTMLLIElement>(null);
  const projectName = deliveryProjectFile(file)?.path.split('/').at(-1);
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (visible || !row.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) setVisible(true);
      },
      { rootMargin: '160px' }
    );
    observer.observe(row.current);
    return () => observer.disconnect();
  }, [visible]);
  const { description, failed } = useResourceDescription(
    sessionId,
    visible && !projectName ? file.resourceId : undefined,
    file.versionRef
  );
  return (
    <li ref={row}>
      <ListItemButton variant="cell" className="sess-artifact-row" onClick={() => open(file)}>
        <span className="sess-artifact-row-content">
          <ArtifactIcon
            kind={artifactKind(projectName ?? description?.name, description?.mediaType)}
            size={20}
          />
          <span className="sess-artifact-row-text">
            <span className="sess-artifact-row-name">
              {projectName || description?.name || interfaceCopy(failed ? '文件不可读取' : '文件')}
            </span>
            {description && (
              // The artifact pane lists the same description's type and size;
              // the reader row must not drop what it already fetched.
              <small className="sess-artifact-row-meta">
                {[
                  artifactTypeLabel(
                    artifactKind(projectName ?? description.name, description.mediaType)
                  ),
                  formatByteSize(description.contentLength)
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </small>
            )}
          </span>
          <ChevronRight size={16} className="sess-artifact-row-chevron" aria-hidden />
        </span>
      </ListItemButton>
    </li>
  );
}

function latestDeliveries(links: SessionResourceLink[], sessionId: string) {
  const files = new Map<string, SessionResourceLink>();
  for (const link of [...links].sort((a, b) => a.linkedAt.localeCompare(b.linkedAt))) {
    if (link.sessionId !== sessionId || link.relation !== 'artifact_delivery' || link.unlinkedAt)
      continue;
    const project = deliveryProjectFile(link);
    const key = project ? JSON.stringify(['project', project.path]) : link.resourceId;
    const current = files.get(key);
    if (
      current &&
      (project
        ? project.version < (deliveryProjectFile(current)?.version ?? 0)
        : isOlderArtifactVersion(link.versionRef, current.versionRef))
    )
      continue;
    files.delete(key);
    files.set(key, link);
  }
  return [...files.values()].reverse();
}

export interface ProjectFileRevision {
  projectId: string;
  path: string;
  version: number;
  digest: string;
}

function ProjectRevisionBody({ file }: { file: ProjectFileRevision }) {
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

export function SessionFileReader({
  sessionId,
  scope,
  focus,
  projectFile,
  onClose
}: {
  sessionId: string;
  scope: string;
  focus: ArtifactReference | undefined;
  projectFile?: ProjectFileRevision | undefined;
  onClose: () => void;
}) {
  const [selection, setSelection] = useState<ArtifactReference>();
  const file = focus ?? selection;
  const deliveries = useSessionDeliveries(scope, sessionId, !focus && !projectFile);
  const listed = useMemo(
    () => latestDeliveries(deliveries.data?.links ?? [], sessionId),
    [deliveries.data, sessionId]
  );
  const { description, failed, retry } = useResourceDescription(
    sessionId,
    file?.resourceId,
    file?.versionRef
  );
  const title =
    projectFile?.path.split('/').at(-1) ||
    (file ? description?.name || interfaceCopy('文件') : interfaceCopy('会话文件'));
  const back = selection && !focus ? () => setSelection(undefined) : onClose;
  return (
    <Drawer
      open
      title={title}
      closable={{
        placement: 'start',
        'aria-label':
          selection && !focus ? interfaceCopy('返回文件列表') : interfaceCopy('返回会话')
      }}
      closeIcon={<ChevronLeft size={21} aria-hidden />}
      bodyLayout="canvas"
      overlaySize="wide"
      onClose={back}
      rootClassName="sess-remote-files"
      classNames={{
        section: 'sess-remote-files-section',
        header: 'sess-remote-files-header',
        close: 'sess-remote-files-close',
        title: 'sess-remote-files-title',
        body: 'sess-remote-files-body'
      }}
    >
      {!focus && !projectFile && (
        <div hidden={Boolean(file)} className="sess-remote-file-list">
          {deliveries.isPending ? (
            <ContentState layout="fill" busy title={interfaceCopy('正在读取文件…')} />
          ) : deliveries.isError &&
            (!listed.length || !isTransientSessionReadError(deliveries.error)) ? (
            <ContentState
              layout="fill"
              tone="error"
              title={interfaceCopy('文件列表读取失败')}
              actions={
                <Button onClick={() => void deliveries.refetch()}>{interfaceCopy('重试')}</Button>
              }
            />
          ) : listed.length ? (
            <ul className="sess-artifact-list" aria-label={interfaceCopy('文件列表')}>
              {listed.map((file) => (
                <FileRow
                  key={file.resourceId}
                  sessionId={sessionId}
                  file={file}
                  open={setSelection}
                />
              ))}
            </ul>
          ) : (
            <ContentState layout="fill" title={interfaceCopy('暂无文件')} />
          )}
        </div>
      )}
      {projectFile && (
        <section className="sess-remote-document" aria-label={title}>
          <ProjectRevisionBody file={projectFile} />
        </section>
      )}
      {file && (
        <section className="sess-remote-document" aria-label={title}>
          {failed ? (
            <ContentState
              layout="fill"
              tone="error"
              title={interfaceCopy('无法读取这份文件，请检查资源权限后重试。')}
              actions={<Button onClick={retry}>{interfaceCopy('重试')}</Button>}
            />
          ) : description ? (
            <ReadOnlyArtifactPreview
              sessionId={sessionId}
              resourceId={file.resourceId}
              versionRef={file.versionRef}
              description={description}
              mode="preview"
            />
          ) : (
            <ContentState layout="fill" busy title={interfaceCopy('正在读取文件…')} />
          )}
        </section>
      )}
    </Drawer>
  );
}
