import { useEffect, useRef, type ReactNode } from 'react';
import './CatalogWorkspace.css';

export function CatalogMobileNavigation({
  title,
  label,
  current,
  children,
  className = ''
}: {
  title?: ReactNode;
  label: string;
  current: string | undefined;
  children: ReactNode;
  className?: string;
}) {
  const strip = useRef<HTMLElement>(null);
  useEffect(() => {
    strip.current
      ?.querySelector<HTMLElement>('[aria-current="page"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [current]);
  return (
    <div className={`catalog-mobile-navigation ${className}`}>
      {title}
      <nav ref={strip} className="catalog-view-links" aria-label={label}>
        {children}
      </nav>
    </div>
  );
}
