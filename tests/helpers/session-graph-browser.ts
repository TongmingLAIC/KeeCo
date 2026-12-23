import { resolve } from 'node:path';
import type { Page } from 'playwright';
import { build } from 'vite';

/** Bundles a client fixture the way the client itself is built, so plugin contributions resolve. */
export async function buildSessionGraphFixture(entry: string) {
  const input = resolve(entry);
  const built = await build({
    root: resolve('src/client'),
    configFile: resolve('src/client/vite.config.ts'),
    publicDir: false,
    logLevel: 'error',
    build: {
      write: false,
      emptyOutDir: false,
      minify: false,
      cssCodeSplit: false,
      rollupOptions: { input }
    }
  });
  const assets = new Map<string, { contentType: string; body: string | Buffer }>();
  let script: string | undefined;
  let styles = '';
  for (const output of Array.isArray(built) ? built : [built]) {
    if (!('output' in output)) throw new Error('Expected a built client fixture');
    for (const file of output.output) {
      const path = `/${file.fileName}`;
      if (file.type === 'chunk') {
        assets.set(path, { contentType: 'text/javascript', body: file.code });
        if (file.isEntry && file.facadeModuleId === input) script = path;
      } else if (path.endsWith('.css')) {
        assets.set(path, { contentType: 'text/css', body: Buffer.from(file.source) });
        styles += `<link rel="stylesheet" href="${path}">`;
      }
    }
  }
  if (!script) throw new Error('Client fixture entry was not emitted');
  const origin = 'http://session.test';
  return {
    async open(page: Page, root = '<div id="root"></div>') {
      const body = `<!doctype html><meta charset="utf-8">${styles}${root}<script type="module" src="${script}"></script>`;
      await page.route(`${origin}/**`, (route) => {
        const { pathname } = new URL(route.request().url());
        const asset = assets.get(pathname);
        if (asset) return route.fulfill(asset);
        if (pathname.startsWith('/api/')) return route.fallback();
        return pathname === '/'
          ? route.fulfill({ contentType: 'text/html', body })
          : route.fulfill({ status: 404 });
      });
      await page.goto(`${origin}/`);
    }
  };
}
