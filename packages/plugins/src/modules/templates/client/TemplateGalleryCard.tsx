import { useId } from 'react';
import { ListRow } from '@keeco/components/advanced/PageSkeletons';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { EnterpriseResourceMark } from '@keeco/components/basic/EnterpriseResourceMark';
import './TemplateGallery.css';

export interface TemplatePalette {
  ink: string;
  paper: string;
  accent: string;
}

interface TemplateGalleryCardProps {
  id: string;
  name: string;
  format: string;
  thumbnail?: string;
  palette?: TemplatePalette;
  description?: string;
  label: string;
  source: string;
  enterprise: boolean;
  detail?: string;
  status?: string;
  onOpen: () => void;
}

export function TemplateGalleryCard({
  id,
  name,
  format,
  thumbnail,
  palette,
  description,
  label,
  source,
  enterprise,
  detail,
  status,
  onOpen
}: TemplateGalleryCardProps) {
  const copyId = useId();
  const metaId = useId();
  return (
    <ListRow
      className="template-gallery-card"
      data-preview={thumbnail ? format : undefined}
      data-template-id={id}
      aria-label={label}
      aria-describedby={[description && copyId, metaId].filter(Boolean).join(' ')}
      onOpen={onOpen}
    >
      {thumbnail ? (
        <img className="template-card-print" alt="" loading="lazy" src={thumbnail} />
      ) : palette ? (
        <span
          className="template-theme-sample"
          aria-hidden="true"
          style={{ backgroundColor: palette.paper, color: palette.ink }}
        >
          <span>Aa</span>
          <i style={{ backgroundColor: palette.accent }} />
        </span>
      ) : (
        <span className="template-file-mark" aria-hidden="true">
          <FileTypeIcon name={name} extension={format} size={48} />
        </span>
      )}
      <div className="template-card-info">
        <strong>{name}</strong>
        {description && (
          <span className="template-card-description" id={copyId}>
            {description}
          </span>
        )}
        <span className="template-card-meta" id={metaId}>
          {enterprise && <EnterpriseResourceMark />}
          <span>
            {source}
            {detail && ' · ' + detail}
          </span>
          {status && <span className="template-card-status">{status}</span>}
        </span>
      </div>
    </ListRow>
  );
}
