import type { ComponentPropsWithoutRef } from 'react';
import { markUrl, wordmarkUrl } from '@keeco/shared/productBrand';
import './KeeCoLogo.css';

type KeeCoLogoProps = Omit<ComponentPropsWithoutRef<'img'>, 'src' | 'srcSet'> & {
  wordmark?: boolean;
};

export function KeeCoLogo({
  wordmark = false,
  alt = wordmark ? 'KeeCo' : '',
  className,
  ...props
}: KeeCoLogoProps) {
  return (
    <img
      {...props}
      className={className ? `keeco-logo ${className}` : 'keeco-logo'}
      src={wordmark ? wordmarkUrl : markUrl}
      alt={alt}
    />
  );
}
