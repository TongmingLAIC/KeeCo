import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { HTMLAttributes } from 'react';
import { LoadingLogo, loadingMarkSize } from './LoadingLogo';
import './BrandLoading.css';

export interface BrandLoadingProps extends HTMLAttributes<HTMLDivElement> {
  /** Optional status copy under the logo. */
  tip?: string;
  /** `page` fills the viewport; `inline` stays compact for cards/panels. */
  variant?: 'page' | 'inline';
  /** Use a compact mark when the surrounding surface already shows branding. */
  showLogo?: boolean;
  label?: string;
}

/**
 * Calm brand loading state used for route Suspense and auth gates.
 * Prefer this over Ant Design's default multi-dot spinner for shell-level waits.
 */
export function BrandLoading({
  tip,
  variant = 'page',
  showLogo = true,
  label = interfaceCopy('加载中'),
  className,
  ...rest
}: BrandLoadingProps) {
  useInterfaceLanguage();
  const statusLabel = tip?.trim() || label;

  return (
    <div
      className={[
        'brand-loading',
        `brand-loading-${variant}`,
        showLogo ? '' : 'brand-loading-compact',
        className
      ]
        .filter(Boolean)
        .join(' ')}
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label={statusLabel}
      {...rest}
    >
      <div className="brand-loading-stage">
        <div className="brand-loading-mark">
          <LoadingLogo
            size={loadingMarkSize[!showLogo ? 'compact' : variant === 'page' ? 'startup' : 'fill']}
          />
        </div>
        <span className="brand-loading-sr-only">{statusLabel}</span>
        {tip ? (
          <span key={statusLabel} className="brand-loading-tip">
            {tip}
          </span>
        ) : null}
      </div>
    </div>
  );
}
