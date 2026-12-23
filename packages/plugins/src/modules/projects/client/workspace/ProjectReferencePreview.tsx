import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { lazy, useCallback, useEffect, useState } from 'react';
import { Button } from '@keeco/components/basic';
import type { OfficeDocument } from '@keeco/shared/api/types/office';
import type { ReadOfficeSnapshot as ReadSnapshot } from '@keeco/shared/api/office-snapshot';
import { useProjectReferences } from './useProjectReferences';
import { snapshot } from './projectSnapshot';
import { readProjectReference } from './readProjectReference';
import { materialStatus } from './ProjectReferenceManager';
import './ProjectReferences.css';

const SnapshotContent = snapshot && lazy(snapshot.load);

export function ProjectReferencePreview({
  projectId,
  materialId
}: {
  projectId: string;
  materialId: string;
}) {
  useInterfaceLanguage();
  const references = useProjectReferences(projectId);
  const material = references.references?.find((item) => item.id === materialId);
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<{ view?: OfficeDocument; error?: string }>();
  const read = useCallback<ReadSnapshot>(
    async (operation, target, signal) => {
      const view = await readProjectReference(projectId, materialId, operation, target, signal);
      if (
        !material ||
        view.documentId !== material.documentId ||
        view.version !== material.pinnedVersion ||
        view.digest.replace(/^sha256:/, '') !== material.pinnedDigest.replace(/^sha256:/, '')
      )
        throw new Error(interfaceCopy('项目参考版本已变化，请刷新后查看。'));
      return view;
    },
    [projectId, materialId, material, retry]
  );
  useEffect(() => {
    setState(undefined);
    if (!material || material.source === 'missing') return;
    const controller = new AbortController();
    void read('inspect', undefined, controller.signal)
      .then((view) => {
        if (!controller.signal.aborted) setState({ view });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setState({
            error: error instanceof Error ? error.message : interfaceCopy('无法读取引用版本')
          });
      });
    return () => controller.abort();
  }, [material, read]);
  const error =
    references.error ??
    (references.references && !material
      ? interfaceCopy('此项目参考已移除或不可访问。')
      : material?.source === 'missing'
        ? interfaceCopy('来源文档已删除或不可访问。')
        : state?.error);
  const view = state?.view;
  // Never show a previously loaded revision while the reference is being refreshed.
  const ready =
    material &&
    view &&
    view.version === material.pinnedVersion &&
    view.digest.replace(/^sha256:/, '') === material.pinnedDigest.replace(/^sha256:/, '');
  return (
    <section className="project-reference-preview" aria-label={interfaceCopy('项目参考固定版本')}>
      <header>
        <h3>{material?.title ?? interfaceCopy('项目参考')}</h3>
        <span className="project-reference-label">{interfaceCopy('项目参考')}</span>
        {material && (
          <small>
            {interfaceCopy('固定 v')}
            {material.pinnedVersion} · {materialStatus(material).label} {interfaceCopy(' · 只读')}
            {material.addedAt && (
              <>
                {' · '}
                <time dateTime={material.addedAt}>
                  {interfaceCopy('加入于 {{time}}', {
                    time: new Date(material.addedAt).toLocaleDateString(interfaceLocale())
                  })}
                </time>
              </>
            )}
          </small>
        )}
      </header>
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}{' '}
          <Button
            onClick={() => {
              references.retry();
              setRetry((value) => value + 1);
            }}
          >
            {interfaceCopy('重试')}
          </Button>
        </StatusNotice>
      ) : !ready ? (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('读取引用版本…')}
        </StatusNotice>
      ) : SnapshotContent && snapshot?.supports(view.format) ? (
        <SnapshotContent view={view} read={read} />
      ) : view.result?.inspect?.text !== undefined ? (
        <>
          <pre>{view.result.inspect.text}</pre>
          {view.result.inspect.partial && <p>{interfaceCopy('当前显示部分内容。')}</p>}
        </>
      ) : view.result?.inspect?.pages ? (
        <>
          {view.result.inspect.pages.map((page) => (
            <article key={page.page}>
              <h4>
                {interfaceCopy('第 ')}
                {page.page} {interfaceCopy(' 页（文本预览）')}
              </h4>
              <pre>{page.text || interfaceCopy('此页没有可提取的文本。')}</pre>
            </article>
          ))}
        </>
      ) : (
        <StatusNotice as="p" tone="warning">
          {interfaceCopy('此格式暂不支持固定版本预览。')}
        </StatusNotice>
      )}
    </section>
  );
}
