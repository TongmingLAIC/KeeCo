import { useEffect, useRef } from 'react';
import { mountNativeBrowserPool } from '@keeco/shared/host/nativeBrowserPool';

/** The persistent DOM owner of desktop guests; never mounted per conversation. */
export function NativeBrowserPool() {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => (root.current ? mountNativeBrowserPool(root.current) : undefined), []);
  return <div ref={root} style={{ display: 'contents' }} />;
}
