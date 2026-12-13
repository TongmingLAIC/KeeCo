import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { lazy, Suspense, useEffect, useState } from 'react';
import { Button, Disclosure } from '@keeco/components/basic';
import { interfaceCopy as copy } from '../../shared/interfaceCopy';
import { artifactKind } from '../../shared/domain/artifactPayload';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import { useSessionApi } from '../session/SessionAccess';
import type { SurfaceComponent } from '../session/types';

const FileContentDiff = lazy(
  () => import('../../components/advanced/fileExplorer/FileContentDiff')
);
type Comparison = Extract<SurfaceComponent, { component: 'version_compare' }>;

function resolveVersion(ref: string, resourceId?: string) {
  if (resourceId) return { resourceId, versionRef: ref };
  const at = ref.lastIndexOf('@');
  return at > 0 && at < ref.length - 1
    ? { resourceId: ref.slice(0, at), versionRef: ref.slice(at + 1) }
    : undefined;
}

function VersionText({
  sessionId,
  base,
  head
}: {
  sessionId: string;
  base: { resourceId: string; versionRef: string };
  head: { resourceId: string; versionRef: string };
}) {
  const api = useSessionApi();
  const compact = useMobileForm();
  const [state, setState] = useState<{ original: string; modified: string; name: string }>();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function read(resourceId: string, versionRef: string) {
      const meta = await api.describeSessionResource(sessionId, resourceId, versionRef);
      controller.signal.throwIfAborted();
      const name = meta.name ?? resourceId;
      if (
        !['text', 'markdown', 'html', 'svg'].includes(artifactKind(name, meta.mediaType)) ||
        meta.contentLength > 2 * 1024 * 1024
      )
        throw new Error(copy('仅可对比 2 MB 以内的文本版本。'));
      const text = await api.readSessionResourceText(
        sessionId,
        resourceId,
        versionRef,
        controller.signal
      );
      return { name, text };
    }
    setState(undefined);
    setError('');
    void Promise.all([
      read(base.resourceId, base.versionRef),
      read(head.resourceId, head.versionRef)
    ])
      .then(([before, after]) => {
        if (!controller.signal.aborted)
          setState({ original: before.text, modified: after.text, name: after.name });
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted)
          setError(err instanceof Error ? err.message : copy('文件读取失败'));
      });
    return () => controller.abort();
  }, [api, base.resourceId, base.versionRef, head.resourceId, head.versionRef, sessionId, attempt]);
  if (error)
    return (
      <StatusNotice as="div" tone="error" role="alert">
        {error}{' '}
        <Button variant="outlined" onClick={() => retry((value) => value + 1)}>
          {copy('重试')}
        </Button>
      </StatusNotice>
    );
  const loading = <ContentState busy title={copy('正在读取附件…')} />;
  return state ? (
    <Suspense fallback={loading}>
      <FileContentDiff
        allowSplit={!compact}
        path={state.name}
        original={state.original}
        modified={state.modified}
        originalLabel={base.versionRef}
        modifiedLabel={head.versionRef}
      />
    </Suspense>
  ) : (
    loading
  );
}

export function SessionVersionCompare({
  sessionId,
  comparison
}: {
  sessionId: string;
  comparison: Comparison;
}) {
  const { baseVersionRef, headVersionRef, resourceId } = comparison;
  const base = resolveVersion(baseVersionRef, resourceId),
    head = resolveVersion(headVersionRef, resourceId);
  const [open, setOpen] = useState(false);
  const label =
    copy('版本对比：') +
    (base?.versionRef ?? baseVersionRef) +
    ' → ' +
    (head?.versionRef ?? headVersionRef);
  if (!base || !head) return <p className="sess-surface-compare">{label}</p>;
  return (
    <Disclosure className="sess-surface-compare" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <Disclosure.Summary>{label}</Disclosure.Summary>
      {open && <VersionText sessionId={sessionId} base={base} head={head} />}
    </Disclosure>
  );
}
