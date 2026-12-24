import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runHostRouteCheck } from '../check-host-routes.mjs';
import { runMobileRouteCheck } from '../check-mobile-routes.mjs';
import { collectApiRoutes } from '../lib/api-routes.mjs';
import { extractMobileRoutes, regexPaths } from '../lib/mobile-routes.mjs';
import { parseSource } from '../lib/ast-imports.mjs';

const TRANSPORT = 'src/client/shared/api/mobileNativeTransport.ts';

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'keeco-mobile-routes-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

const keys = (routes) => routes.map((route) => `${route.method} ${route.path}`).sort();

test('backend routes resolve through constants, loops, helpers, imports and prefixes', async (t) => {
  const root = fixture(t, {
    'apps/api/src/paths.ts': `export const STREAM_PATH = '/api/v1/stream';\n`,
    'apps/api/src/routes.ts': `
      import { STREAM_PATH } from './paths.js';
      export function registerThingRoutes(app, base) {
        const root = '/api/v1/things';
        app.get(root, async () => []);
        for (const action of ['enable', 'disable'] as const)
          app.post(\`\${root}/:id/\${action}\`, async () => ({}));
        const observed = (suffix, handler) => app.get(base + suffix, handler);
        observed('/status', async () => ({}));
        app.get(STREAM_PATH, { websocket: true }, () => {});
        app.register(async (scope) => {
          scope.route({ method: ['PUT', 'PATCH'], url: '/items/:id', handler: async () => ({}) });
        }, { prefix: '/host/v1' });
        const cache = new Map();
        cache.get('/not-a-route', 1);
        void client.post('/api/v1/outbound', { body: true });
      }`,
    'apps/api/src/app.ts': `
      import { registerThingRoutes } from './routes.js';
      export function build(app) { registerThingRoutes(app, '/api/v1/observed'); }`
  });
  const { routes, unresolved } = await collectApiRoutes(root);
  assert.deepEqual(unresolved, []);
  assert.deepEqual(keys(routes), [
    'GET /api/v1/observed/status',
    'GET /api/v1/stream',
    'GET /api/v1/things',
    'PATCH /host/v1/items/:id',
    'POST /api/v1/things/:id/disable',
    'POST /api/v1/things/:id/enable',
    'PUT /host/v1/items/:id'
  ]);
  const status = routes.find((route) => route.path === '/api/v1/observed/status');
  assert.equal(status.enclosingFunction, 'observed');
  assert.equal(status.topLevelDeclaration, 'registerThingRoutes');
  assert.equal(status.file, 'apps/api/src/routes.ts');
});

test('shared definitions keep the mounting host, its prefix and the plugin source location', async (t) => {
  const root = fixture(t, {
    'packages/goals/package.json': JSON.stringify({
      name: '@test/goals',
      exports: { '.': './dist/index.js' }
    }),
    'packages/goals/src/index.ts': "export { goals } from './routes.js';",
    'packages/goals/src/routes.ts': [
      "const list = { method: 'GET', path: '/goals' } as const;",
      "const create = { method: 'POST', path: list.path };",
      "export const goals = [list, create, { method: 'POST', path: '/goals/:id/control' }];"
    ].join('\n'),
    'apps/api/src/shared.ts': `
      export function mount(app, definitions) {
        for (const entry of definitions)
          app.route({ method: entry.method, url: entry.path, handler: entry.handler });
      }`,
    'apps/api/src/app.ts': `
      import { mount as register } from './shared.js';
      import { goals } from '@test/goals';
      export function buildApp(app) {
        app.register(scope => register<Context>(scope, goals), { prefix: '/web' });
      }`,
    'apps/api/src/local-entry.ts': `
      import { mount } from './shared.js';
      export function startPersonalLocal(app) {
        mount(app, [{ method: 'GET', path: '/local' }]);
      }`,
    'apps/api/src/unrelated.ts': `
      import { mount } from './elsewhere.js';
      mount(app, [{ method: 'GET', path: '/not-a-route' }]);`
  });
  const { routes, unresolved } = await collectApiRoutes(root);
  assert.deepEqual(unresolved, []);
  assert.deepEqual(keys(routes), [
    'GET /local',
    'GET /web/goals',
    'POST /web/goals',
    'POST /web/goals/:id/control'
  ]);
  const create = routes.find((r) => r.method === 'POST' && r.path === '/web/goals');
  assert.equal(create.file, 'apps/api/src/app.ts');
  assert.equal(create.topLevelDeclaration, 'buildApp');
  assert.deepEqual(create.definition, { file: 'packages/goals/src/routes.ts', line: 2 });
  const report = await runHostRouteCheck(root, { twins: {}, oneHost: {} });
  assert.equal(report.only.web.length, 3);
  assert.equal(report.only.local.length, 1);
  assert.equal(report.shared, 0);
});

test('personal plugin routes follow live default exports and reject orphaned handlers', async (t) => {
  const root = fixture(t, {
    'apps/api/src/local-entry.ts': `
      import contributions from '../../../packages/plugins/src/composition/bindings/personal.service.js';
      export function startPersonalLocal(app) {
        for (const provider of contributions) provider.routes(app);
      }`,
    'packages/plugins/src/composition/bindings/personal.service.ts': `
      import entry from '../../modules/example/contributions/personal.service.js';
      export default [entry].map(item => item.value);`,
    'packages/plugins/src/modules/example/contributions/personal.service.ts': `
      import { mount } from '../host/routes.js';
      export default { value: { routes: mount } };`,
    'packages/plugins/src/modules/example/host/routes.ts': `
      export function mount(app) { app.get('/personal', async () => ({})); }
      export function unused(app) { app.get('/unused', async () => ({})); }`
  });
  const report = await runHostRouteCheck(root, { twins: {}, oneHost: {} });
  assert.equal(report.only.local.length, 1);
  assert.equal(report.failures.length, 1);
  assert.match(report.failures[0], /#unused .*neither host reaches/);
});

test('typed verbs, helper arguments and loop branches retain only their own method and path', async (t) => {
  const root = fixture(t, {
    'apps/api/src/assets.ts': "app.get<{ Params: Params }>('/asset/:id', async () => {});",
    'apps/api/src/resources.ts': `
      const route = (method, suffix) =>
        app.route({ method, url: '/plugins' + suffix, handler });
      route('GET', '/items');
      route('POST', '/install');
      route('DELETE', dynamic());
      for (const action of ['list', 'cancel'] as const)
        app.route({ method: action === 'cancel' ? 'POST' : 'GET',
          url: '/jobs' + (action === 'list' ? '' : '/' + action), handler });`
  });
  const { routes, unresolved } = await collectApiRoutes(root);
  assert.deepEqual(keys(routes), [
    'GET /asset/:id',
    'GET /jobs',
    'GET /plugins/items',
    'POST /jobs/cancel',
    'POST /plugins/install'
  ]);
  assert.equal(unresolved.length, 1);
  assert.equal(unresolved[0].line, 6);
});

test('a backend path that is not static is reported, not dropped', async (t) => {
  const root = fixture(t, {
    'apps/api/src/routes.ts': `export function register(app, config) { app.get(config.path(), async () => 1); }`
  });
  const { routes, unresolved } = await collectApiRoutes(root);
  assert.deepEqual(routes, []);
  assert.equal(unresolved.length, 1);
  assert.equal(unresolved[0].line, 1);
});

test('path regular expressions expand to every accepted path', () => {
  assert.deepEqual(
    regexPaths(
      String.raw`^\/api\/v1\/sessions\/([^/]+)\/resources(?:\/(settings)|\/([^/]+)\/view)?$`
    ).sort(),
    [
      '/api/v1/sessions/:/resources',
      '/api/v1/sessions/:/resources/:/view',
      '/api/v1/sessions/:/resources/settings'
    ]
  );
  assert.equal(regexPaths(String.raw`^\/api\/v1\/files\/.*$`), null);
  assert.equal(regexPaths(String.raw`\/api\/v1\/files`), null);
});

test('mobile matchers are read with the method their condition requires', () => {
  const source = `
    function dispatch(method, barePath) {
      const route = method + ' ' + barePath;
      if (route === 'GET /api/v1/files') return 1;
      if (barePath === '/api/v1/meetings' && method === 'GET') return 2;
      if (method === 'POST' && barePath.startsWith('/api/v1/lan/')) return 3;
      if (method === 'GET' && barePath.startsWith('/api/v1/sessions?')) return 6;
      const project = /^\\/api\\/v1\\/projects\\/([^/]+)(\\/sessions)?$/u.exec(barePath);
      const segments = barePath.split('/').filter(Boolean);
      if (
        (method === 'GET' || method === 'POST') &&
        segments.length === 5 &&
        segments[0] === 'api' &&
        segments[1] === 'v1' &&
        segments[2] === 'sessions' &&
        (segments[4] === 'items' || segments[4] === 'events')
      ) {
        if (segments[4] === 'items') return 4;
        return 5;
      }
      return project;
    }`;
  const { served, unrecognized } = extractMobileRoutes(parseSource('t.ts', source), 't.ts');
  assert.deepEqual(unrecognized, []);
  assert.deepEqual(
    served
      .map(
        (matcher) =>
          `${matcher.methods?.join('|') ?? 'ANY'} ${
            matcher.kind === 'prefix' ? `${matcher.prefix}*` : `/${matcher.segments.join('/')}`
          }`
      )
      .sort(),
    [
      'ANY /api/v1/projects/:',
      'ANY /api/v1/projects/:/sessions',
      'GET /api/v1/files',
      'GET /api/v1/meetings',
      'GET /api/v1/sessions',
      'GET|POST /api/v1/sessions/:/events',
      'GET|POST /api/v1/sessions/:/items',
      'POST /api/v1/lan/*'
    ]
  );
});

test('a matcher the extractor cannot read is surfaced', () => {
  const source = `
    function dispatch(barePath) {
      const segments = barePath.split('/');
      if (segments[2] === 'sessions') return 1;
      if (/^\\/api\\/v1\\/files\\/\\d+$/u.test(barePath)) return 2;
      return ['/api/v1/known'].includes(barePath);
    }`;
  const { served, unrecognized } = extractMobileRoutes(parseSource('t.ts', source), 't.ts');
  assert.deepEqual(served, []);
  assert.deepEqual(
    unrecognized.map((entry) => entry.line),
    [4, 5, 6]
  );
});

test('the check fails on a matcher whose backend route is gone or changed method', async (t) => {
  const backend = (path) => `
    export function registerRoutes(app) {
      app.get('/api/v1/sessions/:sessionId', async () => ({}));
      app.post('${path}', async () => ({}));
    }`;
  const transport = `
    export function dispatch(method: string, barePath: string) {
      const route = method + ' ' + barePath;
      if (route === 'POST /api/v1/session-inputs') return 1;
      if (route === 'POST /api/v1/sessions/current') return 2;
      return null;
    }`;
  const current = fixture(t, {
    'apps/api/src/routes.ts': backend('/api/v1/session-inputs'),
    [TRANSPORT]: transport
  });
  assert.deepEqual((await runMobileRouteCheck(current, { unbacked: {} })).failures, [
    `${TRANSPORT}:5: the mobile transport answers POST /api/v1/sessions/current, but the backend registers that path only for GET; update the matcher to the current route, remove it, or record in UNBACKED why no backend route exists`
  ]);

  const renamed = fixture(t, {
    'apps/api/src/routes.ts': backend('/api/v1/session-submissions'),
    [TRANSPORT]: transport.replace(`if (route === 'POST /api/v1/sessions/current') return 2;`, '')
  });
  assert.deepEqual((await runMobileRouteCheck(renamed, { unbacked: {} })).failures, [
    `${TRANSPORT}:4: the mobile transport answers POST /api/v1/session-inputs, but no backend route has that path; update the matcher to the current route, remove it, or record in UNBACKED why no backend route exists`
  ]);
});

test('a catch-all backend route satisfies no matcher, and unbacked matchers are listed', async (t) => {
  const root = fixture(t, {
    'apps/api/src/routes.ts': `
      export function registerRoutes(app) {
        app.get('/*', async () => 'index.html');
        app.post('/*', async () => 'proxy');
        app.get('/api/v1/files', async () => []);
      }`,
    [TRANSPORT]: `
      export function dispatch(method: string, barePath: string) {
        if (barePath === '/api/v1/account/preferences') return 1;
        if (barePath === '/api/v1/reminders/open' && method === 'POST') return 2;
        return null;
      }`
  });
  const stale = (path) =>
    `the mobile transport answers ${path}, but no backend route has that path; update the matcher to the current route, remove it, or record in UNBACKED why no backend route exists`;
  assert.deepEqual((await runMobileRouteCheck(root, { unbacked: {} })).failures, [
    `${TRANSPORT}:3: ${stale('ANY /api/v1/account/preferences')}`,
    `${TRANSPORT}:4: ${stale('POST /api/v1/reminders/open')}`
  ]);
  const unbacked = {
    'ANY /api/v1/account/preferences': 'bridge only',
    'POST /api/v1/reminders/open': 'native only'
  };
  assert.deepEqual((await runMobileRouteCheck(root, { unbacked })).failures, []);
  assert.deepEqual(
    (await runMobileRouteCheck(root, { unbacked: { ...unbacked, 'GET /api/v1/files': 'gone' } }))
      .failures,
    [
      'UNBACKED lists GET /api/v1/files, which now has a backend route or no longer has a matcher; remove the entry'
    ]
  );
});
