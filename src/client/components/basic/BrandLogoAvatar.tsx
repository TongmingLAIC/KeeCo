import type { CSSProperties, ReactEventHandler } from 'react';
import { type BrandLogoRecord, brandFallbackInitial } from '@keeco/shared/brandLogos';
import './BrandLogoAvatar.css';

interface BrandLogoAvatarProps {
  logo?: BrandLogoRecord | null;
  label?: string;
  size?: number;
  className?: string;
  imgClassName?: string;
  fallbackClassName?: string;
  title?: string;
  onError?: ReactEventHandler<HTMLImageElement>;
}

export function BrandLogoAvatar({
  logo,
  label,
  size,
  className = '',
  imgClassName = '',
  fallbackClassName = '',
  title,
  onError
}: BrandLogoAvatarProps) {
  const displayLabel = label || logo?.name || '';
  const style = logo?.tone
    ? ({ '--brand-logo-color': logo.tone } as CSSProperties & Record<string, string>)
    : undefined;

  return (
    <span
      className={className}
      data-brand={logo?.key}
      style={style}
      title={title ?? logo?.name ?? displayLabel}
      aria-hidden="true"
    >
      {logo ? (
        <img
          className={`keeco-brand-logo-img ${imgClassName}`.trim()}
          src={logo.src}
          width={size}
          height={size}
          alt=""
          loading="lazy"
          onError={onError}
        />
      ) : (
        <span className={fallbackClassName}>{brandFallbackInitial(displayLabel)}</span>
      )}
    </span>
  );
}
