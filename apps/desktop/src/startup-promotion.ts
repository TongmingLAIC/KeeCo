import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DesktopSettings } from './config-bootstrap.js';

export async function readStartupPromotion(
  assets: string,
  platform: string,
  previous: DesktopSettings['startupPromotion'],
  { now = Date.now(), preview = false } = {}
) {
  if (platform !== 'darwin' && platform !== 'win32') return null;
  if (!preview && previous && now - previous.shownAt < 24 * 60 * 60 * 1000) return null;
  try {
    const products: unknown = JSON.parse(
      await readFile(join(assets, 'startup', 'products.json'), 'utf8')
    );
    if (!Array.isArray(products) || !products.length) return null;
    const last = previous ? products.findIndex((product) => product?.id === previous.id) : -1;
    const first = platform === 'darwin' ? 'klein' : 'compute';
    const next =
      last < 0 ? products.find((p) => p?.id === first) : products[(last + 1) % products.length];
    if (
      typeof next?.id !== 'string' ||
      !/^[a-z][a-z0-9-]*$/u.test(next.id) ||
      typeof next.name !== 'string' ||
      typeof next.url !== 'string'
    )
      return null;
    const url = new URL(next.url);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return { id: next.id as string, name: next.name as string, url: url.href };
  } catch {
    return null;
  }
}
