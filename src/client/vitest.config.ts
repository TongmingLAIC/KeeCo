import { prepareCapabilities } from '../../scripts/plugin-capabilities.mjs';
import path from 'node:path';
import { defineConfig } from 'vitest/config';
import { brandingAssetDefines } from './brandingAssets.ts';

// CI passes exclusions relative to the Vitest project root. Ordinary runs discover all tests.
const systemExclusions: string[] = JSON.parse(process.env.KEECO_CI_PLUGIN_TEST_EXCLUDES ?? '[]');

prepareCapabilities(path.resolve(import.meta.dirname, '../..'));
const sharedRoot = path.resolve(import.meta.dirname, 'shared');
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

/** Unified client Vitest config for `npm run test -w @keeco/client`. */
export default defineConfig({
  define: brandingAssetDefines,
  resolve: {
    alias: [
      {
        find: '@keeco/capabilities',
        replacement: path.resolve(import.meta.dirname, '.capabilities')
      },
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
      { find: '@keeco/shared', replacement: path.join(sharedRoot, 'index.ts') }
    ]
  },
  test: {
    // Calendar fixtures use Chinese local dates; make the timezone independent of the runner.
    env: { TZ: 'Asia/Shanghai' },
    // Whole UI flows can mount Office/FlowGram and exercise several interactions.
    // Keep assertion-level wait limits unchanged; match the backend's bounded
    // per-test budget instead of assigning timeouts to individual flaky cases.
    testTimeout: 15_000,
    environment: 'jsdom',
    // FlowGram/Office suites are CPU-heavy; an unbounded worker pool makes
    // their async render timeouts load-dependent and cascades stale act scopes.
    maxWorkers: 2,
    // Pin jsdom's location so MSW's relative-path handlers resolve against a
    // real origin (about:blank would mangle them). Tests set
    // VITE_API_BASE_URL='http://localhost' to match.
    environmentOptions: {
      jsdom: {
        url: 'http://localhost/'
      }
    },
    // Initialize i18n (zh-CN) once before any test runs. Many tests mock
    // `@keeco/shared` and never call `setupI18n()` themselves, so
    // without this, components using `useTranslation()` would render raw keys
    // instead of translated strings (react-i18next `NO_I18NEXT_INSTANCE`).
    setupFiles: [
      'shared/test/browser-setup.ts',
      'shared/test/i18n-setup.ts',
      'shared/test/cleanup-setup.ts'
    ],
    include: [
      'apiProxyTarget.test.ts',
      '{app,admin,shared,components}/**/*.test.{ts,tsx}',
      '../../packages/plugins/src/libraries/**/client/**/*.test.{ts,tsx}',
      ...(process.env.KEECO_CI_PLUGIN_TEST_EXCLUDES === undefined
        ? ['../../packages/plugins/src/modules/**/client/**/*.test.{ts,tsx}']
        : [])
    ],
    exclude: ['node_modules/**', '**/*.browser.test.ts', ...systemExclusions]
  }
});
