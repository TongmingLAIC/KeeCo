import { Button, LoadingLogo } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef } from 'react';
import './MobileHistoryMore.css';

export function MobileHistoryMore({
  active,
  hasMore,
  loading,
  failed,
  onLoad
}: {
  active: boolean;
  hasMore: boolean;
  loading: boolean;
  failed?: boolean | undefined;
  onLoad?: (() => void) | undefined;
}) {
  const end = useRef<HTMLDivElement>(null);
  const auto = typeof IntersectionObserver !== 'undefined' && !failed;
  useEffect(() => {
    const target = end.current;
    if (!active || !auto || !target || loading || !hasMore || !onLoad) return;
    let observing = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!observing || !entries.some((entry) => entry.isIntersecting)) return;
        observing = false;
        observer.disconnect();
        onLoad();
      },
      {
        root: target.closest('.mobile-home-list, .mobile-menu-scroll, .os-search-scroll'),
        rootMargin: '0px 0px 132px'
      }
    );
    observer.observe(target);
    return () => {
      observing = false;
      observer.disconnect();
    };
  }, [active, auto, hasMore, loading, onLoad]);

  if (!hasMore || !onLoad || !active) return null;
  if (!auto)
    return (
      <Button type="text" block loading={loading} onClick={onLoad}>
        {interfaceCopy(failed ? '重新读取较早的会话' : '更多会话')}
      </Button>
    );
  return (
    <div ref={end} className="mobile-history-more">
      {loading && <LoadingLogo size={18} aria-label={interfaceCopy('正在读取会话…')} />}
    </div>
  );
}
