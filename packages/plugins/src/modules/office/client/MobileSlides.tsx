import { useEffect, useRef, useState } from 'react';
import { ContentState } from '@keeco/components/basic';
import { fileReadFailure, type FileAccessFailure } from '@keeco/shared/domain/fileAccess';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

export function MobileSlides({
  count,
  width,
  height,
  readSlide,
  onFailure
}: {
  count: number;
  width?: number | undefined;
  height?: number | undefined;
  readSlide: (index: number, signal: AbortSignal) => Promise<Blob>;
  onFailure: (message: string, access?: FileAccessFailure) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const failure = useRef(onFailure);
  failure.current = onFailure;
  const [loading, setLoading] = useState(0);
  const [pages, setPages] = useState(new Map<number, string>());
  const aspectRatio =
    width && height && width > 0 && height > 0 && Number.isFinite(width / height)
      ? width / height
      : 16 / 9;
  useEffect(() => {
    const node = list.current;
    if (!node) return;
    const controller = new AbortController();
    const { signal } = controller;
    const near = new Set<number>();
    const urls = new Map<number, string>();
    setPages(new Map());
    // Native Office renders one slide at a time. Never queue the rest of a
    // long deck behind a slide that has already scrolled out of view.
    let busy = false;
    async function renderNearby() {
      if (busy || signal.aborted) return;
      busy = true;
      try {
        for (const index of near) {
          if (urls.has(index)) continue;
          setLoading(index);
          const blob = await readSlide(index, signal);
          if (signal.aborted) return;
          if (!near.has(index)) continue;
          if (!blob.type.startsWith('image/')) throw new Error(interfaceCopy('此文件暂不支持预览'));
          urls.set(index, URL.createObjectURL(blob));
          setPages(new Map(urls));
        }
      } catch (cause) {
        if (signal.aborted) return;
        const { message, access } = fileReadFailure(cause);
        failure.current(message, access);
      } finally {
        busy = false;
      }
    }
    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver === 'undefined') {
      for (let index = 0; index < count; index++) near.add(index);
      void renderNearby();
    } else {
      observer = new IntersectionObserver(
        (entries) => {
          if (signal.aborted) return;
          for (const entry of entries) {
            const index = Number((entry.target as HTMLElement).dataset.page);
            if (entry.isIntersecting) near.add(index);
            else {
              near.delete(index);
              const url = urls.get(index);
              if (url) URL.revokeObjectURL(url);
              urls.delete(index);
            }
          }
          setPages(new Map(urls));
          void renderNearby();
        },
        { root: node.closest('.office-readonly-preview'), rootMargin: '480px 0px' }
      );
      for (const child of node.children) observer.observe(child);
    }
    return () => {
      controller.abort();
      observer?.disconnect();
      for (const url of urls.values()) URL.revokeObjectURL(url);
    };
  }, [count, readSlide]);
  if (!count) return <p>{interfaceCopy('没有幻灯片')}</p>;
  return (
    <div className="office-mobile-slides" ref={list}>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} style={{ aspectRatio }} data-page={index}>
          {pages.has(index) ? (
            <img
              src={pages.get(index)}
              alt={interfaceCopy('幻灯片 {{v0}}', { v0: index + 1 })}
              onError={() => onFailure(interfaceCopy('文件暂时无法读取'))}
            />
          ) : index === loading ? (
            <ContentState busy title={interfaceCopy('正在读取文件…')} />
          ) : null}
        </div>
      ))}
    </div>
  );
}
