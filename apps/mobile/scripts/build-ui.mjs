#!/usr/bin/env node
/**
 * Local shared-UI build for the mobile container (phase 3, 2026-10-22).
 *
 * Bundles the EXISTING client app (`src/client/app/main.tsx` through the
 * existing shared pages) with the EXISTING client Vite config — loaded as
 * the config file so its own aliases/define/plugins apply unchanged — and
 * only overrides what a local container needs:
 *
 *   - output to apps/mobile/dist-ui (the Capacitor webDir);
 *   - origin-root asset base ('/') so packaged routes also reload correctly;
 *   - the three remote CDN webfont <link>s are stripped from the HTML so a
 *     local boot never depends on a remote font (the UI falls back to the
 *     locally-bundled/system families already in the CSS stack);
 *   - the `public/` copies the mobile shell never requests are removed from
 *     the output (list and checks in mobile-ui-prune.mjs);
 *   - the code editor engine and the authoring workbench are built from their
 *     mobile stand-ins (list and checks in mobile-ui-replacements.mjs).
 *
 * The default web/desktop build (`npm run build -w @keeco/client` →
 * dist/client) is untouched: this script never writes outside dist-ui and
 * never changes the shared config file. After the build it FAILS if the
 * output HTML still references a remote font — the guarantee is checked, not
 * assumed. Runs on Node; requires the repo's installed Vite (8.0.16 via
 * @keeco/client), no new dependency is added.
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { readDefaultEnterprise } from '../../../scripts/release/client-config.mjs';
import { MOBILE_UI_PRUNED, pruneMobileUi } from './mobile-ui-prune.mjs';
import { MOBILE_UI_REPLACED, mobileUiReplacements } from './mobile-ui-replacements.mjs';

const mobileRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const repoRoot = dirname(dirname(mobileRoot));
const outDir = resolve(mobileRoot, 'dist-ui');

/** Strips remote webfont links from the packaged HTML (local boot only). */
const stripRemoteFonts = {
  name: 'keeco-mobile-strip-remote-fonts',
  transformIndexHtml: {
    order: 'pre',
    handler(html) {
      return html.replace(/<link\b[^>]*cdn\.jsdelivr\.net[^>]*>\s*/gu, '');
    }
  }
};

const enterprise = await readDefaultEnterprise();
await build({
  configFile: resolve(repoRoot, 'src/client/vite.config.ts'),
  root: resolve(repoRoot, 'src/client'),
  base: '/',
  mode: 'production',
  define: {
    'import.meta.env.KEECO_DEFAULT_ENTERPRISE_ORIGIN':
      JSON.stringify(enterprise?.defaultEnterpriseOrigin) ?? 'undefined',
    'import.meta.env.KEECO_DEFAULT_ENTERPRISE_NAME':
      JSON.stringify(enterprise?.defaultEnterpriseName) ?? 'undefined'
  },
  plugins: [stripRemoteFonts, mobileUiReplacements(repoRoot)],
  build: {
    outDir,
    emptyOutDir: true
  }
});

const html = await readFile(resolve(outDir, 'index.html'), 'utf8');
if (/cdn\.jsdelivr\.net|<link[^>]*https?:\/\/[^>]*stylesheet/u.test(html)) {
  console.error(
    'mobile UI build FAILED: index.html still references a remote stylesheet — local boot must not depend on remote fonts'
  );
  process.exit(1);
}
pruneMobileUi(outDir);
console.log(
  `mobile UI written: ${outDir} (remote font links stripped, ${MOBILE_UI_PRUNED.length} unrequested public files pruned, ${MOBILE_UI_REPLACED.length} modules built from their mobile stand-ins)`
);
