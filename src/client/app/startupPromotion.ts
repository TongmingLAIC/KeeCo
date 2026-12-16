import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { readHostBridge, type HostBridge } from '@keeco/shared/host/hostBridge';
import { z } from 'zod';

const storageKey = 'keeco.startup.promotion';
const day = 86_400_000;
const productsSchema = z.array(z.object({ id: z.string(), name: z.string(), url: z.string() }));
type Products = z.infer<typeof productsSchema>;

async function loadProducts() {
  const response = await fetch('/startup/products.json');
  if (!response.ok) throw new Error('startup_products_unavailable');
  return productsSchema.parse(await response.json());
}

export function isStartupEntry() {
  const navigation = performance.getEntriesByType?.('navigation')[0] as
    PerformanceNavigationTiming | undefined;
  return (
    ['/', '/desktop'].includes(location.pathname || '/') &&
    !location.search &&
    !location.hash &&
    !history.state?.usr &&
    (!navigation ||
      navigation.type === 'navigate' ||
      (import.meta.env.DEV && navigation.type === 'reload')) &&
    !document.hidden
  );
}

function poster(products: Products, id: string | null, claim: () => boolean) {
  const product = products.find((item) => item.id === id);
  if (!product) return;
  const portrait = window.matchMedia('(orientation: portrait)').matches;
  return {
    ...product,
    portrait,
    image: `/startup/${product.id}-${portrait ? 'tall' : 'wide'}.webp`,
    claim
  };
}

export function startupPromotion(native: boolean) {
  const host = readHostBridge();
  if (!native && !host) return;
  return loadStartupPromotion(host);
}

async function loadStartupPromotion(host: HostBridge | null) {
  if (!navigator.onLine || window.matchMedia('(forced-colors: active)').matches) return;
  try {
    const theme = localStorage.getItem('tlaic.app.themeMode');
    if (
      theme === 'dark' ||
      (theme !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    )
      return;
    if (host) {
      if (!host.getStartupPromotion || !host.startupPromotionShown) return;
      const offer = await host.getStartupPromotion();
      if (!offer) return;
      return poster(await loadProducts(), offer, () => {
        void host.startupPromotionShown?.().catch(() => {});
        return true;
      });
    }

    const previous = localStorage.getItem(storageKey);
    const [time, last] = (previous ?? '0').split(':');
    if (!import.meta.env.DEV && previous && Date.now() - Number(time) < day) return;
    const products = await loadProducts();
    if (!products.length) return;
    const first = androidPresentation() ? 'guanlan' : 'linkeemem';
    const id = last
      ? products[(products.findIndex((item) => item.id === last) + 1) % products.length]!.id
      : first;
    return poster(products, id, () => {
      try {
        if (localStorage.getItem(storageKey) !== previous) return false;
        localStorage.setItem(storageKey, `${Date.now()}:${id}`);
        return true;
      } catch {
        return false;
      }
    });
  } catch {
    return;
  }
}
