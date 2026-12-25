import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { defineConfig } from 'vite';
import YAML from 'yaml';
import {
  allowHttpDevelopmentSessionCookies,
  localDevelopmentEntryPlugin,
  resolveApiProxyTarget
} from './apiProxyTarget.ts';
import { brandingAssetDefines, defaultFaviconUrl, startupStyles } from './brandingAssets.ts';
import { pdfAssetsPlugin } from './pdfAssets.ts';
import { appearanceTypographyCss } from './shared/appearanceTypographyCss.ts';
import { WORKFLOW_EDITOR_VITE_DEDUPE } from '@keeco/plugins/authoring/client/agentWorkflow/canvas/viteDedupe';
// Vite caches workspace exports until a config dependency changes.
import '@keeco/plugins/package.json' with { type: 'json' };
import '../../packages/contracts/package.json' with { type: 'json' };

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '../..');
const sharedRoot = path.join(import.meta.dirname, 'shared');
const sharedAliases = [
  ['api/runtime', 'api/runtime/index.ts'],
  ['auth/core', 'auth/core/index.ts'],
  ['branding/provider', 'branding/provider/index.ts'],
  ['domain/i18n', 'domain/i18n/index.ts'],
  ...['api', 'auth', 'branding', 'domain', 'hooks', 'sandbox', 'shell', 'telemetry', 'theme'].map(
    (subpath) => [subpath, `${subpath}/index.ts`]
  )
].map(([subpath, entry]) => ({
  find: new RegExp(`^@keeco/shared/${subpath}$`),
  replacement: path.join(sharedRoot, entry)
}));

export default defineConfig(() => {
  // Direct browser development may use a separate Web backend while the
  // desktop host continues to own config/local.yaml and its personal data.
  const configPath =
    process.env.KEECO_DEV_API_CONFIG ??
    [
      path.join(repoRoot, 'config/web.local.yaml'),
      path.join(repoRoot, 'config/local.yaml'),
      path.join(repoRoot, 'config/example.yaml')
    ].find((candidate) => existsSync(candidate));
  let settings: {
    server?: { host?: string; port?: number };
    dev?: { ui?: { upstream?: string } };
    personal?: { dataRoot?: string };
    identity?: { localOrigin?: string };
  } = {};
  let clientPort = 5173;
  try {
    if (configPath) settings = YAML.parse(readFileSync(configPath, 'utf8'));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error();
    const host = settings.server?.host;
    const port = settings.server?.port;
    const upstream = settings.dev?.ui?.upstream;
    if (upstream !== undefined) {
      const url = new URL(upstream);
      if (url.protocol !== 'http:') throw new Error();
      clientPort = Number(url.port || 80);
    }
    if (host !== undefined && typeof host !== 'string') throw new Error();
    if (
      port !== undefined &&
      (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
    )
      throw new Error();
  } catch {
    // YAML parser errors can include complete lines containing credentials.
    throw new Error(
      'Cannot read the KeeCo service YAML; check server.host/port and dev.ui.upstream.'
    );
  }
  const host = (settings.server?.host ?? '127.0.0.1').replace(/^0\.0\.0\.0$/, '127.0.0.1');
  const port = settings.server?.port ?? 4310;
  const apiProxy = {
    target: resolveApiProxyTarget(`http://${host}:${port}`),
    // Preserve the browser-facing Host for WebSocket upgrades. The API checks
    // Origin against Host, so rewriting Host to the proxy target would reject
    // authenticated collaboration streams from the Vite development origin.
    changeOrigin: false,
    configure: allowHttpDevelopmentSessionCookies,
    ws: true,
    xfwd: true
  };

  return {
    envDir: false as const,
    css: { postcss: { plugins: [appearanceTypographyCss()] } },
    plugins: [
      localDevelopmentEntryPlugin(
        settings.personal?.dataRoot
          ? (settings.identity?.localOrigin ?? `http://${host}:${port}`)
          : null
      ),
      react(),
      tailwindcss(),
      pdfAssetsPlugin(),
      {
        name: 'keeco-watch-contracts',
        configureServer(server) {
          // Outside the client root Vite watches only known files, so a later tsc
          // emit would never invalidate a cached missing import.
          server.watcher.add(path.resolve(server.config.root, '../../packages/contracts/dist'));
        }
      },
      {
        name: 'keeco-interface-copy',
        enforce: 'pre',
        load(id) {
          if (id !== path.join(sharedRoot, 'locales/interface-zh-CN.json').replaceAll('\\', '/'))
            return;
          // The source phrase is already the Chinese fallback in interfaceCopy.
          const entries = JSON.parse(readFileSync(id, 'utf8'));
          return JSON.stringify(
            Object.fromEntries(Object.entries(entries).filter(([key, value]) => key !== value))
          );
        }
      },
      {
        name: 'keeco-independent-consoles',
        apply: 'build',
        generateBundle() {
          for (const id of this.getModuleIds()) {
            const module = id
              .replaceAll('\\', '/')
              .split('?')[0]!
              .split('/packages/plugins/src/modules/')[1];
            if (!module || !/^(?:tenant-console|platform-console|console-ui)\//.test(module))
              continue;
            if (
              !/^console-ui\/client\/(?:index|sitePreferences|pages\/forbidden\/ForbiddenPage|pages\/ManagementRouteButton)\.tsx$/.test(
                module
              )
            )
              this.error('Console module must be published separately: ' + module);
          }
        }
      },
      {
        name: 'keeco-branding-assets',
        transformIndexHtml: {
          order: 'pre',
          handler: (html) =>
            html
              .replace('%KEECO_DEFAULT_FAVICON_URL%', defaultFaviconUrl)
              .replace('/* %KEECO_STARTUP_STYLES% */', startupStyles)
        }
      }
    ],
    // Prism language components are UMD modules that reference a free
    // `Prism` identifier. Make that dependency explicit after Rolldown splits
    // the agent page into a lazy production chunk.
    define: {
      ...brandingAssetDefines,
      Prism: 'globalThis.Prism'
    },
    // Static release assets (avatars, logos, collaboration fixtures) live at
    // the repository public/ root; the served build is emitted to dist/client.
    publicDir: path.join(repoRoot, 'public'),
    // Prebundle dependencies of lazy workspaces before the first navigation.
    optimizeDeps: {
      // Serve newly discovered dependencies as soon as they are bundled
      // instead of holding the first navigation until the crawl ends.
      holdUntilCrawlEnd: false,
      include: [
        '@pierre/diffs',
        '@pierre/diffs/react',
        'fflate',
        'yaml',
        'mdast-util-to-string',
        '@flowgram.ai/free-layout-editor',
        '@flowgram.ai/form-materials',
        '@flowgram.ai/free-lines-plugin'
      ]
    },
    build: {
      outDir: path.join(repoRoot, 'dist/client'),
      rolldownOptions: {
        output: {
          codeSplitting: {
            includeDependenciesRecursively: false,
            groups: [{ name: 'icons', test: /[/\\]lucide-react[/\\]/, minShareCount: 3 }]
          }
        }
      },
      emptyOutDir: true
    },
    resolve: {
      // The prompt material lazy-loads its editor. A second proxy installation
      // would give its provider and our Mention extension different contexts.
      dedupe: WORKFLOW_EDITOR_VITE_DEDUPE,
      alias: [
        {
          find: /^@keeco\/components\/(.+)$/,
          replacement: `${path.join(import.meta.dirname, 'components')}/$1`
        },
        {
          find: '@keeco/components',
          replacement: path.join(import.meta.dirname, 'components/index.ts')
        },
        ...sharedAliases,
        { find: /^@keeco\/shared\/(.+)$/, replacement: `${sharedRoot}/$1` },
        // Monaco embeds a copy of DOMPurify in its Markdown renderer. Resolve that
        // import to the same patched browser package used for the rest of the app.
        {
          find: /^\.\/dompurify\/dompurify\.js$/,
          replacement: path.join(import.meta.dirname, 'components/advanced/monacoSanitizer.ts')
        },
        {
          find: 'monaco-editor/esm/vs/editor/editor.worker.js',
          // Resolve through the installed package so npm workspace hoisting
          // cannot point the worker at a second Monaco copy.
          replacement: path.join(
            path.dirname(require.resolve('monaco-editor/package.json')),
            'esm/vs/editor/editor.worker.js'
          )
        },
        { find: '@keeco/shared', replacement: path.join(sharedRoot, 'index.ts') }
      ]
    },
    server: {
      port: clientPort,
      strictPort: true,
      warmup: {
        clientFiles: [
          'app/main.tsx',
          'app/ClientApplication.tsx',
          'app/routes.tsx',
          'app/ApplicationRoot.tsx',
          'app/workspace/DesktopWorkspace.tsx',
          'app/desktop/DesktopHome.tsx'
        ]
      },
      // Dev proxy: forward self-service + gateway API calls to the Node
      // gateway. The API address comes from the same service YAML the gateway
      // reads; browser requests stay same-origin. Generic Sandbox service
      // traffic remains under /api and uses the same authenticated route
      // contract as production.
      proxy: {
        '/api': apiProxy,
        '/a2a/': apiProxy,
        '/docs': apiProxy,
        '/platform-config.json': apiProxy
      }
    }
  };
});
