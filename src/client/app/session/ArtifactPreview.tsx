import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { useRemoteSession, useSessionApi } from './SessionAccess';
/**
 * 统一 Session — shows a pinned file revision in the page. Every read goes
 * through the authorized resource-content route; HTML runs only in the
 * isolated frame, SVG only as an image, Markdown without raw HTML.
 */

import { useCallback, useEffect, useState, type JSX } from 'react';

import {
  FileVisualPreview,
  filePreviewKind
} from '../../components/advanced/resourceDocument/FileVisualPreview';
import { ResourceViewer } from './ResourceViewer';
import { artifactImageType, type ArtifactKind } from '../../shared/domain/artifactPayload';
import type { SessionResourceDescription } from './sessionApi';

export function useResourceDescription(
  sessionId: string,
  resourceId: string | undefined,
  versionRef: string | undefined
): { description?: SessionResourceDescription; failed: boolean; retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const retry = () => setAttempt((value) => value + 1);
  const { describeSessionResource } = useSessionApi();

  const [state, setState] = useState<{
    key: string;
    description?: SessionResourceDescription;
    failed: boolean;
  }>();
  const key = JSON.stringify([sessionId, resourceId, versionRef, attempt]);
  useEffect(() => {
    if (!resourceId || !versionRef) return;
    let active = true;
    void describeSessionResource(sessionId, resourceId, versionRef)
      .then((description) => {
        if (active) setState({ key, description, failed: false });
      })
      .catch(() => {
        if (active) setState({ key, failed: true });
      });
    return () => {
      active = false;
    };
  }, [key, sessionId, resourceId, versionRef, describeSessionResource]);
  return state?.key === key
    ? { description: state.description, failed: state.failed, retry }
    : { failed: false, retry };
}

export function useResourceObjectUrl(
  sessionId: string,
  resourceId: string | undefined,
  versionRef: string | undefined,
  mediaType: string | undefined
): { url?: string; error?: string } {
  const { readSessionResourceBlob } = useSessionApi();

  const [state, setState] = useState<{ url?: string; error?: string }>({});
  useEffect(() => {
    if (!resourceId || !versionRef || !mediaType) return;
    const controller = new AbortController();
    let url: string | undefined;
    setState({});
    void readSessionResourceBlob(sessionId, resourceId, versionRef, mediaType, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setState({ url });
      })
      .catch((reason) => {
        if (!controller.signal.aborted)
          setState({ error: reason instanceof Error ? reason.message : '图片读取失败' });
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [sessionId, resourceId, versionRef, mediaType]);
  return state;
}

export function ArtifactIcon({ kind, size = 24 }: { kind: ArtifactKind; size?: number }) {
  const format = kind === 'svg' ? 'vector' : kind === 'other' ? 'unknown' : kind;
  return <SpectrumIcon name={`file-${format}`} size={size} />;
}

/** Whether a source view exists beside the rendered view. */
export function artifactHasSource(kind: ArtifactKind, name: string): boolean {
  return (
    kind === 'html' || kind === 'svg' || kind === 'markdown' || filePreviewKind(name) === 'table'
  );
}

export function ReadOnlyArtifactPreview({
  sessionId,
  resourceId,
  versionRef,
  description,
  mode
}: {
  sessionId: string;
  resourceId: string;
  versionRef: string;
  description: SessionResourceDescription;
  mode: 'preview' | 'source';
}): JSX.Element {
  const { readSessionResourceBlob, readSessionResourceText } = useSessionApi();
  const name = description.name || '文件';
  const mediaType = description.mediaType || '';
  const kind = filePreviewKind(name, mediaType);
  const loadBlob = useCallback(
    async (signal: AbortSignal) => {
      // Keep the resource owner's decoding and fixed-version read contract.
      if (['html', 'markdown', 'text', 'table'].includes(kind)) {
        const text = await readSessionResourceText(sessionId, resourceId, versionRef, signal);
        return new Blob([text], { type: mediaType });
      }
      const type =
        kind === 'image' || kind === 'svg' ? artifactImageType(name, mediaType) : mediaType;
      return readSessionResourceBlob(sessionId, resourceId, versionRef, type, signal);
    },
    [
      sessionId,
      resourceId,
      versionRef,
      name,
      mediaType,
      kind,
      readSessionResourceBlob,
      readSessionResourceText
    ]
  );
  return (
    <FileVisualPreview
      sourceKey={JSON.stringify([sessionId, resourceId, versionRef, description.digest])}
      name={name}
      mediaType={mediaType}
      sizeBytes={description.contentLength}
      loadBlob={loadBlob}
      mode={mode}
      controls={false}
    />
  );
}

export function ArtifactPreview(
  props: Parameters<typeof ReadOnlyArtifactPreview>[0] & {
    historical?: boolean;
    onClose: () => void;
  }
): JSX.Element {
  const remote = useRemoteSession();
  if (remote) return <ReadOnlyArtifactPreview {...props} />;
  return (
    <ResourceViewer
      sessionId={props.sessionId}
      resourceId={props.resourceId}
      versionRef={props.versionRef}
      description={props.description}
      mode={props.mode}
      fallback={<ReadOnlyArtifactPreview {...props} />}
    />
  );
}
