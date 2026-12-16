import { useEffect, useState } from 'react';
import { LoadingLogo } from '@keeco/components/basic/LoadingLogo';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

/** Render the real source page; a color swatch is not a template preview. */
export function OfficeTemplatePreview({
  slideId,
  renderSlide
}: {
  slideId: string;
  renderSlide: (id: string) => Promise<string>;
}) {
  const [preview, setPreview] = useState<{ id: string; svg?: string; failed?: boolean }>();
  useEffect(() => {
    let active = true;
    void renderSlide(slideId)
      .then((svg) => {
        if (active) setPreview({ id: slideId, svg });
      })
      .catch(() => {
        if (active) setPreview({ id: slideId, failed: true });
      });
    return () => {
      active = false;
    };
  }, [slideId, renderSlide]);
  const current = preview?.id === slideId ? preview : undefined;
  return (
    <figure className="office-template-preview">
      {current?.svg ? (
        <img
          alt="所选模板页预览"
          src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(current.svg)}`}
        />
      ) : current?.failed ? (
        <span>{interfaceCopy('此模板页暂不可预览')}</span>
      ) : (
        <span role="status" aria-busy="true" aria-label={interfaceCopy('正在读取预览')}>
          <LoadingLogo size={20} />
        </span>
      )}
    </figure>
  );
}
