import { useLayoutEffect, useRef, type RefObject } from 'react';
import { readHostBridge } from '@keeco/shared/host/hostBridge';

/** Only painted surfaces intercept desktop clicks, including after a panel disappears. */
export function useCompanionHitRegions(root: RefObject<HTMLElement | null>) {
  const last = useRef('');
  useLayoutEffect(() => {
    const bridge = readHostBridge();
    const element = root.current;
    if (!bridge?.setCompanionHitRegions || !element) return;
    const observer = new ResizeObserver(() => update());
    // Region elements appear and disappear with error states, and the status
    // panel toggles through the hidden attribute; both must be measured without
    // waiting for the next render.
    const mutations = new MutationObserver(() => {
      attach();
      update();
    });
    let surfaces: HTMLElement[] = [];
    const attach = () => {
      observer.disconnect();
      surfaces = [...element.querySelectorAll<HTMLElement>('[data-companion-hit-region]')];
      surfaces.forEach((surface) => observer.observe(surface));
    };
    const update = () => {
      const regions = surfaces.flatMap((surface) => {
        if (!surface.getClientRects().length) return [];
        const { x, y, width, height } = surface.getBoundingClientRect();
        return width > 0 && height > 0 ? [{ x, y, width, height }] : [];
      });
      const key = JSON.stringify(regions);
      if (last.current === key) return;
      last.current = key;
      void bridge.setCompanionHitRegions!(regions).catch(() => {
        if (last.current === key) last.current = '';
      });
    };
    attach();
    update();
    mutations.observe(element, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden']
    });
    window.addEventListener('resize', update);
    return () => {
      observer.disconnect();
      mutations.disconnect();
      window.removeEventListener('resize', update);
    };
  }, []);
  useLayoutEffect(
    () => () => {
      last.current = '';
      void readHostBridge()
        ?.setCompanionHitRegions?.([])
        .catch(() => {});
    },
    []
  );
}
