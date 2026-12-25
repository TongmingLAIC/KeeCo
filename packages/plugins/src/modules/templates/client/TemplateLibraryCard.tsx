import { useId, useState } from 'react';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { Button } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { templateInfo } from './templateLibrary';
import type { TemplateRow } from './TemplatesSection';
import './TemplateLibraryCard.css';

interface TemplateLibraryCardProps {
  row: TemplateRow;
  pages: string[];
  onUse: () => void;
  onPreview: () => void;
  disabledReason?: string;
  previewDisabledReason?: string;
}

function CoverPages({ row, pages }: Pick<TemplateLibraryCardProps, 'row' | 'pages'>) {
  const [failed, setFailed] = useState<string[]>([]);
  const { slides = [1, 2, 3], portrait } = templateInfo(row);
  function paper(
    page: number | undefined,
    x: number,
    y: number,
    width: number,
    angle: number,
    opacity = 1
  ) {
    const src = page === undefined ? undefined : pages[page];
    return (
      <span
        className="template-library-paper"
        style={{
          left: `${(100 * x) / 252}%`,
          top: `${(100 * y) / 198}%`,
          width: `${(100 * width) / 252}%`,
          transform: `rotate(${angle}deg)`,
          opacity
        }}
      >
        {src && !failed.includes(src) ? (
          <img
            src={src}
            alt=""
            loading="lazy"
            draggable={false}
            onError={() => setFailed((urls) => [...urls, src])}
          />
        ) : page === 0 ? (
          <FileTypeIcon name={row.name} extension={row.format} size={48} />
        ) : null}
      </span>
    );
  }
  if (row.format === 'pptx') {
    return (
      <>
        {paper(slides[0], -20, 79, 130, -6)}
        {paper(slides[1], 130, 65, 136, 5)}
        {paper(slides[2], -2, 144, 128, -4)}
        {paper(0, 37, 84, 190, 3)}
      </>
    );
  }
  if (row.format === 'docx' || portrait) {
    return (
      <>
        {pages[1] ? paper(1, 12, 89, 185, -6, 0.88) : paper(undefined, 14, 86, 188, -6, 0.62)}
        {paper(undefined, 52, 68, 188, 6, 0.68)}
        {paper(0, 32, 70, 188, 0)}
      </>
    );
  }
  return (
    <>
      {pages[1] ? paper(1, 11, 85, 213, -5, 0.8) : paper(undefined, 10, 86, 219, -4, 0.6)}
      {paper(0, 18, 69, 224, 2)}
    </>
  );
}

export function TemplateLibraryCard({
  row,
  pages,
  onUse,
  onPreview,
  disabledReason,
  previewDisabledReason
}: TemplateLibraryCardProps) {
  const nameId = useId();
  const reasonId = useId();
  const {
    subtitle,
    colors: [start, end, ink]
  } = templateInfo(row);
  const count = pages.length || (row.format === 'pptx' ? row.pages.length : 0);
  const reason = disabledReason || previewDisabledReason;
  return (
    <article
      className="template-library-card"
      aria-labelledby={nameId}
      aria-describedby={reason ? reasonId : undefined}
      data-template-id={row.templateId}
      tabIndex={disabledReason && previewDisabledReason ? 0 : undefined}
    >
      <div
        className="template-library-cover"
        data-format={row.format}
        style={{
          background: `linear-gradient(161deg, #${start} 8%, #${end} 93%)`,
          color: ink ? `#${ink}` : 'var(--keeco-color-on-media)'
        }}
      >
        <strong aria-hidden="true">{row.name}</strong>
        <small>{subtitle}</small>
        <CoverPages row={row} pages={pages} />
      </div>
      <div className="template-library-caption">
        <FileTypeIcon name={row.name} extension={row.format} size={24} />
        <span id={nameId} title={row.name}>
          {row.name}
        </span>
        {count ? <small>{interfaceCopy('{{v0}} 页', { v0: count })}</small> : null}
      </div>
      <div className="template-library-actions">
        {reason && <span id={reasonId}>{reason}</span>}
        <Button
          type="primary"
          presentation="catalog-footer-primary"
          aria-describedby={nameId}
          disabled={Boolean(disabledReason)}
          title={disabledReason}
          onClick={onUse}
        >
          {interfaceCopy('使用该模板')}
        </Button>
        <Button
          color="primary"
          variant="outlined"
          presentation="catalog-footer-secondary"
          aria-describedby={nameId}
          disabled={Boolean(previewDisabledReason)}
          title={previewDisabledReason}
          onClick={onPreview}
        >
          {interfaceCopy('预览')}
        </Button>
      </div>
    </article>
  );
}
