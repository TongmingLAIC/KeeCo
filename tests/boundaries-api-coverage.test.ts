// API contract ledger regressions: validator errors, merge preservation, and
// real-repo sync. Static discovery and accepted business are deliberately
// separate — these tests pin that the validator refuses fabricated acceptance
// and that endpoint counting never closes the migration. Round-2 review cases
// are marked [codex-repro-r2] (same-name lexical folding, deleted-route
// acceptance, structured acceptance evidence, unsupported decisions); round-3
// cases [codex-repro-r3] (fabricated decision sources, phantom manual entries,
// failed acceptance results, non-canonical references); round-4 cases
// [codex-repro-r4] (full route identity for manual backing, strict
// implementationKind enum, node-anchor as the WS-only evidence class, key
// consistency); round-5 cases [codex-repro-r5] (strict protocol enum so a
// missing/unknown value never enters the upgrade evidence branch, upgrade
// methods that cannot be masqueraded by HTTP verbs).
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildLedger,
  discoverFrontend,
  discoverNodeRoutes,
  discoverTestEvidence,
  LEDGER_PROTOCOLS,
  LEDGER_STATUSES,
  mergeLedger,
  paramAwareEqual,
  sha256,
  summarizeLedger,
  validateLedger
} from '../scripts/lib/api-coverage.mjs';
import type {
  FreshLedger,
  FrontendDiscovery,
  Ledger,
  LedgerEntry,
  LedgerEvidence,
  ManualEntry,
  NodeDiscovery
} from '../scripts/lib/api-coverage.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const roots: string[] = [];

/** Minimal three-tree workspace: one matched endpoint, one unmatched, one folded dual-surface. */
async function ledgerFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'keeco-ledger-'));
  roots.push(root);
  const files: Record<string, string> = {
    'src/client/shared/api/endpoints.ts': `${[
      'export const authApi = {',
      "  login: (body: unknown) => apiCommand('/api/public/v1/login', body),",
      "  logout: () => apiQuery('/api/public/v1/logout'),",
      "  profile: (scope: 'center' | 'tenant') =>",
      "    apiQuery(`${scope === 'center' ? '/api/center/v1' : '/api/v1'}/profile`)",
      '};'
    ].join('\n')}\n`,
    'apps/api/src/auth.ts': `${[
      "import type { FastifyInstance } from 'fastify';",
      'export function register(app: FastifyInstance): void {',
      "  app.post('/api/public/v1/login', async () => ({}));",
      "  app.delete('/api/public/v1/sessions/current', async () => ({}));",
      '}'
    ].join('\n')}\n`,
    'tests/auth.test.ts': "it('login', () => { expect('/api/public/v1/login').toBeDefined(); });\n"
  };
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), content);
  }
  return root;
}

interface FixtureSetup {
  root: string;
  frontend: FrontendDiscovery;
  node: NodeDiscovery;
  evidenceIndex: Map<string, Set<string>>;
  fresh: FreshLedger;
}

async function setup(): Promise<FixtureSetup> {
  const root = await ledgerFixture();
  const frontend = await discoverFrontend(root);
  const node = await discoverNodeRoutes(root);
  const evidenceIndex = await discoverTestEvidence(root);
  const fresh = buildLedger({ frontend, node, evidenceIndex });
  return { root, frontend, node, evidenceIndex, fresh };
}

const validate = (s: FixtureSetup, ledger: Ledger | null) =>
  validateLedger({
    ledger,
    frontend: s.frontend,
    node: s.node,
    evidenceIndex: s.evidenceIndex,
    root: s.root
  });

const entryByKey = (entries: LedgerEntry[], key: string): LedgerEntry => {
  const found = entries.find((entry) => entry.key === key);
  if (!found) throw new Error(`fixture ledger missing ${key}`);
  return found;
};
const first = (entries: LedgerEntry[]): LedgerEntry => {
  const found = entries[0];
  if (!found) throw new Error('empty fixture ledger');
  return found;
};

describe('original helper shorthand request options', () => {
  it('keeps reads and shorthand-body writes distinct, including raw bodies and quoted method keys', async () => {
    const root = await ledgerFixture();
    await writeFile(
      join(root, 'src/client/shared/api/resources.ts'),
      `
      const body = { title: 'saved' };
      const rawBody = new Uint8Array([1]);
      apiQuery('/api/v1/resources');
      apiRequest('/api/v1/resources', { body });
      apiResponse('/api/v1/bytes', { rawBody });
      apiRequest('/api/v1/explicit-read', { 'method': 'GET', body });
      apiRequest('/api/v1/quoted-body', { 'body': body });
    `
    );
    const frontend = await discoverFrontend(root);
    const fresh = buildLedger({
      frontend,
      node: await discoverNodeRoutes(root),
      evidenceIndex: new Map()
    });
    expect(fresh.entries.map((entry) => entry.key)).toEqual(
      expect.arrayContaining([
        'GET /api/v1/resources',
        'POST /api/v1/resources',
        'POST /api/v1/bytes',
        'GET /api/v1/explicit-read',
        'POST /api/v1/quoted-body'
      ])
    );
    expect(fresh.entries.map((entry) => entry.key)).not.toContain('GET /api/v1/bytes');
    expect(entryByKey(fresh.entries, 'POST /api/v1/bytes').needsReview).toContain(
      'multipart-upload'
    );
  });
});

describe('api coverage ledger', () => {
  it('ignores absolute URL prefix checks without hiding calls to absolute URLs', async () => {
    const root = await ledgerFixture();
    await appendFile(
      join(root, 'src/client/shared/api/endpoints.ts'),
      `
      endpoint.startsWith('https://example.test/admin/api/workspaces/');
      fetch('https://example.test/api/v1/fetch');
    `
    );
    const { literals, callSites } = await discoverFrontend(root);
    expect(literals.map((item) => item.match)).not.toContain('/api/workspaces');
    expect(callSites.map((item) => item.match)).toContain('/api/v1/fetch');
  });

  it('uses the registered verb for a shared path and each method of an array route', async () => {
    const root = await ledgerFixture();
    await writeFile(
      join(root, 'apps/api/src/contract.ts'),
      "export const search = { method: 'GET', path: '/api/v1/search' };"
    );
    await writeFile(
      join(root, 'apps/api/src/search.ts'),
      `
      import { search } from './contract.js';
      const url = '/api/v1/search/options';
      app.post(search.path, async () => ({}));
      app.route<{ Params: Params }>({ method: ['GET', 'POST'], url: url, handler });
    `
    );
    const { routes } = await discoverNodeRoutes(root);
    expect(
      routes
        .filter((route) => route.match.startsWith('/api/v1/search'))
        .map((route) => `${route.method} ${route.match}`)
        .sort()
    ).toEqual(['GET /api/v1/search/options', 'POST /api/v1/search', 'POST /api/v1/search/options']);
  });

  it('keeps valid test references when a new file fills the locator limit', async () => {
    const setupState = await setup();
    const previous = mergeLedger({ fresh: setupState.fresh });
    const evidenceIndex = new Map(
      Array.from(
        { length: 6 },
        (_, index) => ['tests/' + index + '.ts', new Set(['/api/public/v1/login'])] as const
      )
    );
    const files = () =>
      buildLedger({ ...setupState, evidenceIndex, previous })
        .entries.find((entry) => entry.key === 'POST /api/public/v1/login')!
        .evidence.map((item) => item.ref);
    evidenceIndex.set('tests/auth.test.ts', new Set(['/api/public/v1/login']));
    expect(files()).toContain('tests/auth.test.ts');
    expect(files()).toHaveLength(6);
    evidenceIndex.delete('tests/auth.test.ts');
    expect(files()).not.toContain('tests/auth.test.ts');
  });

  it('credits only registrations reachable through a loaded host contribution', async () => {
    const root = await ledgerFixture();
    const module = 'packages/plugins/src/modules/example';
    await mkdir(join(root, module, 'contributions'), { recursive: true });
    await writeFile(
      join(root, 'apps/api/src/app.ts'),
      `
      import entry from '../../../packages/plugins/src/modules/example/contributions/routes.js';
      export function buildApp(app) { entry.value(app); }
    `
    );
    await writeFile(
      join(root, module, 'contributions/routes.ts'),
      `
      import { mount } from '../routes.js';
      export default { value: mount };
    `
    );
    await writeFile(
      join(root, module, 'routes.ts'),
      `
      export function mount(app) { app.post('/api/v1/example', async () => ({})); }
      export function orphan(app) { app.delete('/api/v1/example', async () => ({})); }
    `
    );
    const visible = async () =>
      (await discoverNodeRoutes(root)).routes.filter((route) => route.match === '/api/v1/example');
    expect(await visible()).toEqual([
      expect.objectContaining({ method: 'POST', file: module + '/routes.ts' })
    ]);
    await writeFile(join(root, 'apps/api/src/app.ts'), 'export function buildApp() {}');
    expect(await visible()).toEqual([]);
  });

  it('credits only the mounted routes from a single optional contribution', async () => {
    const root = await ledgerFixture();
    const registry = 'packages/plugins/src/composition/bindings/probe.ts';
    const files = {
      'apps/api/src/app.ts': `
        import { provider } from '../../../packages/plugins/src/libraries/probe.js';
        function mountHostRoutes(app, definitions) {
          for (const route of definitions)
            app.route({ method: route.method, url: route.path, handler: async () => ({}) });
        }
        export function buildApp(app) {
          if (!provider) return;
          const { routes } = provider;
          mountHostRoutes(app, routes);
        }`,
      'packages/plugins/src/libraries/provider.ts':
        'export function optionalProvider(entries) { return entries[0]; }',
      'packages/plugins/src/libraries/probe.ts': `
        import entries from '../composition/bindings/probe.js';
        import { optionalProvider } from './provider.js';
        export const provider = optionalProvider(entries, 'probe');`,
      'packages/plugins/src/modules/probe/contributions/probe.ts': `
        const routes = [{ method: 'GET', path: '/api/v1/probe' }];
        const unused = [{ method: 'POST', path: '/api/v1/probe' }];
        export default { order: 0, value: { routes, unused } };`
    };
    for (const [rel, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, rel)), { recursive: true });
      await writeFile(join(root, rel), content);
    }
    await mkdir(dirname(join(root, registry)), { recursive: true });
    const discover = async (entries: string, key = 'value') => {
      await writeFile(
        join(root, registry),
        `
        import entry from '../../modules/probe/contributions/probe.js';
        export default [${entries}].sort((a,b) => a.order - b.order).map(entry => entry.${key});`
      );
      return (await discoverNodeRoutes(root)).routes
        .filter((route) => route.match === '/api/v1/probe')
        .map((route) => route.method);
    };
    expect(await discover('entry')).toEqual(['GET']);
    expect(await discover('')).toEqual([]);
    expect(await discover('entry, entry')).toEqual([]);
    expect(await discover('entry', 'unused')).toEqual([]);
  });

  it('distinguishes lazy SDK module keys from API paths', async () => {
    const root = await ledgerFixture();
    await writeFile(
      join(root, 'src/client/shared/api/loader.ts'),
      `
      const sdk = {
        '@keeco/shared/api/client': () => import('@keeco/shared/api/client'),
        '/api/v1/items': () => import('./items')
      };
    `
    );
    const { literals } = await discoverFrontend(root);
    expect(literals.map((item) => item.match)).not.toContain('/api/client');
    expect(literals.map((item) => item.match)).toContain('/api/v1/items');
  });

  it.each([
    'src/client/features/example',
    'packages/plugins/src/modules/example-plugin/client',
    'packages/plugins/src/modules/connections/example-provider/client'
  ])(
    'discovers browser requests in %s while excluding colocated tests',
    async (sourceDirectory) => {
      const root = await ledgerFixture();
      const directory = join(root, sourceDirectory);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'requests.ts'), "apiQuery('/api/v1/feature-documents');\n");
      await writeFile(join(directory, 'requests.test.ts'), "apiQuery('/api/v1/test-only');\n");
      const frontend = await discoverFrontend(root);
      expect(frontend.callSites).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            file: `${sourceDirectory}/requests.ts`,
            method: 'GET'
          })
        ])
      );
      expect(frontend.callSites.some((site) => site.file.endsWith('requests.test.ts'))).toBe(false);
    }
  );

  it('discovers frontend contracts, node routes and test-evidence locators', async () => {
    const s = await setup();
    const login = entryByKey(s.fresh.entries, 'POST /api/public/v1/login');
    expect(login.status).toBe('implemented-unverified');
    expect(login.node?.locator).toBe('apps/api/src/auth.ts:3');
    expect(login.evidence.some((item) => item.ref === 'tests/auth.test.ts')).toBe(true);
    const logout = entryByKey(s.fresh.entries, 'GET /api/public/v1/logout');
    expect(logout.status).toBe('pending-migration');
    // conditional dual-surface base folds into two entries
    expect(s.fresh.entries.some((entry) => entry.matchPath === '/api/center/v1/profile')).toBe(
      true
    );
    expect(s.fresh.entries.some((entry) => entry.matchPath === '/api/v1/profile')).toBe(true);
  });

  it('rejects duplicate keys including manual entries', async () => {
    const s = await setup();
    const ledger = mergeLedger({ fresh: s.fresh });
    const head = first(ledger.entries);
    ledger.entries.push({ ...head });
    ledger.manualEntries.push({ ...head, origin: 'x', note: 'x' });
    const { errors } = await validate(s, ledger);
    expect(errors.some((error) => error.startsWith('duplicate-key:'))).toBe(true);
  });

  it('rejects illegal statuses', async () => {
    const s = await setup();
    const ledger = mergeLedger({ fresh: s.fresh });
    first(ledger.entries).status = 'definitely-done';
    const { errors } = await validate(s, ledger);
    expect(errors.some((error) => error.startsWith('illegal-status:'))).toBe(true);
    expect(LEDGER_STATUSES).not.toContain('definitely-done');
  });

  it('rejects dangling caller sources, node locators and evidence refs', async () => {
    const s = await setup();
    const ledger = mergeLedger({ fresh: s.fresh });
    const login = entryByKey(ledger.entries, 'POST /api/public/v1/login');
    login.frontendCallers[0]!.file = 'src/client/shared/api/gone.ts';
    login.node = { locator: 'apps/api/src/gone.ts:1', route: 'POST /x' };
    login.evidence = [{ kind: 'test-locator', ref: 'tests/gone.test.ts' }];
    const { errors } = await validate(s, ledger);
    expect(
      errors.some((error) => error.includes('dangling-source: POST /api/public/v1/login'))
    ).toBe(true);
    expect(
      errors.some((error) => error.includes('dangling-evidence: POST /api/public/v1/login'))
    ).toBe(true);
  });

  it('rejects content-anchor drift when a caller file no longer holds the folded path', async () => {
    const s = await setup();
    const ledger = mergeLedger({ fresh: s.fresh });
    const login = entryByKey(ledger.entries, 'POST /api/public/v1/login');
    login.frontendCallers[0]!.anchor = '/api/public/v1/renamed';
    const { errors } = await validate(s, ledger);
    expect(
      errors.some((error) => error.includes('no longer in src/client/shared/api/endpoints.ts'))
    ).toBe(true);
  });

  it('rejects missing and stale entries versus fresh discovery', async () => {
    const s = await setup();
    const ledger = mergeLedger({ fresh: s.fresh });
    const logoutIndex = ledger.entries.findIndex(
      (entry) => entry.key === 'GET /api/public/v1/logout'
    );
    ledger.entries.splice(logoutIndex, 1);
    ledger.entries.push({
      ...first(ledger.entries),
      key: 'GET /api/gone/endpoint',
      matchPath: '/api/gone/endpoint'
    });
    const { errors } = await validate(s, ledger);
    expect(
      errors.some((error) => error.startsWith('missing-entry: GET /api/public/v1/logout'))
    ).toBe(true);
    expect(errors.some((error) => error.startsWith('stale-entry: GET /api/gone/endpoint'))).toBe(
      true
    );
  });

  it('accepted status requires acceptance evidence and resolved review flags', async () => {
    const s = await setup();
    const ledger = mergeLedger({ fresh: s.fresh });
    const login = entryByKey(ledger.entries, 'POST /api/public/v1/login');
    login.status = 'accepted';
    login.evidence = [{ kind: 'test-locator', ref: 'tests/auth.test.ts' }]; // locator ≠ acceptance
    login.needsReview = ['dynamic-path'];
    const { errors } = await validate(s, ledger);
    expect(errors.some((error) => error.startsWith('acceptance-evidence-missing:'))).toBe(true);
    expect(errors.some((error) => error.startsWith('acceptance-review-open:'))).toBe(true);
  });

  it('rejects unexplained manual entries and reason-less unsupported entries', async () => {
    const s = await setup();
    const ledger = mergeLedger({ fresh: s.fresh });
    ledger.manualEntries.push({
      ...first(ledger.entries),
      key: 'GET /api/manual/thing',
      matchPath: '/api/manual/thing',
      frontendCallers: [],
      origin: '',
      note: ''
    });
    first(ledger.entries).status = 'explicitly-unsupported';
    first(ledger.entries).statusReason = null;
    const { errors } = await validate(s, ledger);
    expect(errors.some((error) => error.startsWith('manual-entry-unexplained:'))).toBe(true);
    expect(errors.some((error) => error.startsWith('missing-reason:'))).toBe(true);
  });

  it('flags lingering pendingDisposition keys', async () => {
    const s = await setup();
    const ledger = mergeLedger({ fresh: s.fresh });
    ledger.pendingDisposition.push({ key: 'GET /api/disappeared' });
    const { errors } = await validate(s, ledger);
    expect(errors.some((error) => error.startsWith('pending-disposition:'))).toBe(true);
  });

  it('mergeLedger preserves manual annotations and routes vanished keys to pendingDisposition', async () => {
    const s = await setup();
    const previous = mergeLedger({ fresh: s.fresh });
    const login = entryByKey(previous.entries, 'POST /api/public/v1/login');
    login.status = 'partial';
    login.statusReason = 'manual: envelope shape differs';
    login.gaps = ['manual-gap-1'];
    login.notes = 'keep me';
    previous.entries.push({
      ...entryByKey(previous.entries, 'GET /api/public/v1/logout'),
      key: 'GET /api/vanished/endpoint',
      matchPath: '/api/vanished/endpoint',
      frontendCallers: []
    });

    const merged = mergeLedger({ fresh: s.fresh, previous });
    const mergedLogin = entryByKey(merged.entries, 'POST /api/public/v1/login');
    expect(mergedLogin.status).toBe('partial');
    expect(mergedLogin.statusReason).toBe('manual: envelope shape differs');
    expect(mergedLogin.gaps).toContain('manual-gap-1');
    expect(mergedLogin.notes).toBe('keep me');
    expect(
      merged.pendingDisposition.some((item) => item.key === 'GET /api/vanished/endpoint')
    ).toBe(true);
    // the disposition queue is stable across merges until a human resolves it
    const again = mergeLedger({ fresh: s.fresh, previous: merged });
    expect(again.pendingDisposition.some((item) => item.key === 'GET /api/vanished/endpoint')).toBe(
      true
    );
  });

  it('promotes newly discovered manual endpoints without losing their review history', async () => {
    const s = await setup();
    const previous = mergeLedger({ fresh: s.fresh });
    const entry = entryByKey(previous.entries, 'POST /api/public/v1/login');
    const manual: ManualEntry = {
      ...entry,
      status: 'partial',
      gaps: ['business-effect-acceptance-required'],
      origin: 'manual inventory',
      note: 'The client previously lived outside the discovered source tree.'
    };
    previous.entries = previous.entries.filter((item) => item.key !== entry.key);
    previous.manualEntries = [manual];
    const merged = mergeLedger({
      fresh: s.fresh,
      previous,
      seeds: { statusPatterns: [], manualEntries: [manual] }
    });
    const promoted = entryByKey(merged.entries, entry.key);
    expect(promoted.status).toBe('partial');
    expect(promoted.gaps).toContain('business-effect-acceptance-required');
    expect(promoted.notes).toBe(manual.note);
    expect(promoted.frontendCallers.length).toBeGreaterThan(0);
    expect(merged.manualEntries.some((item) => item.key === entry.key)).toBe(false);
    expect(
      mergeLedger({ fresh: s.fresh, previous: merged }).entries.find(
        (item) => item.key === entry.key
      )?.notes
    ).toBe(manual.note);
  });

  it('recomputes method mismatches when the missing route is implemented', async () => {
    const s = await setup();
    await appendFile(
      join(s.root, 'apps/api/src/auth.ts'),
      "app.delete('/api/public/v1/logout', async () => ({}));\n"
    );
    const frontend = await discoverFrontend(s.root);
    const priorNode = await discoverNodeRoutes(s.root);
    const previous = mergeLedger({
      fresh: buildLedger({ frontend, node: priorNode, evidenceIndex: s.evidenceIndex })
    });
    const logout = entryByKey(previous.entries, 'GET /api/public/v1/logout');
    expect(logout.needsReview).toContain('node-method-mismatch');
    expect(logout.gaps).toContain('node registers DELETE but frontend uses GET');
    logout.gaps.push('manual: response behavior remains unverified');
    await appendFile(
      join(s.root, 'apps/api/src/auth.ts'),
      "app.get('/api/public/v1/logout', async () => ({}));\n"
    );
    const node = await discoverNodeRoutes(s.root);
    const fresh = buildLedger({ frontend, node, evidenceIndex: s.evidenceIndex });
    const merged = mergeLedger({ fresh, previous });
    const repaired = entryByKey(merged.entries, 'GET /api/public/v1/logout');
    expect(repaired.node?.route).toBe('GET /api/public/v1/logout');
    expect(repaired.needsReview).not.toContain('node-method-mismatch');
    expect(repaired.gaps).not.toContain('node registers DELETE but frontend uses GET');
    expect(repaired.gaps).toContain('manual: response behavior remains unverified');
  });

  it('seeds carry cited status opinions and the summary forbids auto-close', async () => {
    const s = await setup();
    const merged = mergeLedger({
      fresh: s.fresh,
      seeds: {
        statusPatterns: [
          {
            match: (entry) => entry.matchPath === '/api/public/v1/login',
            status: 'partial',
            reason: 'seed: protocol doc',
            gaps: ['seed-gap'],
            note: 'seeded note'
          }
        ],
        manualEntries: []
      }
    });
    const login = entryByKey(merged.entries, 'POST /api/public/v1/login');
    expect(login.status).toBe('partial');
    expect(login.statusReason).toBe('seed: protocol doc');
    expect(login.gaps).toContain('seed-gap');
    const summary = summarizeLedger(merged);
    expect(summary.byStatus.partial).toBe(1);
    expect(summary.note).toContain('never close the migration');
  });

  it('paramAwareEqual matches wildcard segments with equal depth only', () => {
    expect(paramAwareEqual('/api/v1/agents/{}', '/api/v1/agents/abc')).toBe(true);
    expect(paramAwareEqual('/api/v1/agents/{}', '/api/v1/agents/abc/items')).toBe(false);
    expect(paramAwareEqual('/api/v1/agents', '/api/v1/agents/')).toBe(true);
  });

  it('matches concrete callers to parameterized routes without widening literal registrations', async () => {
    const s = await setup();
    await appendFile(
      join(s.root, 'src/client/shared/api/endpoints.ts'),
      [
        "export const bot = () => apiQuery('/api/v1/providers/feishu/bot-link');",
        "export const updateBot = () => apiCommand('/api/v1/providers/feishu/bot-link', {});",
        'export const detail = (id: string) => apiQuery(`/api/v1/providers/${id}/detail`);'
      ].join('\n')
    );
    await appendFile(
      join(s.root, 'apps/api/src/auth.ts'),
      [
        "app.get('/api/v1/providers/:provider/bot-link', async () => ({}));",
        "app.get('/api/v1/providers/feishu/detail', async () => ({}));"
      ].join('\n')
    );
    const frontend = await discoverFrontend(s.root);
    const node = await discoverNodeRoutes(s.root);
    const fresh = buildLedger({ frontend, node, evidenceIndex: s.evidenceIndex });
    expect(entryByKey(fresh.entries, 'GET /api/v1/providers/feishu/bot-link').node?.route).toBe(
      'GET /api/v1/providers/:provider/bot-link'
    );
    expect(entryByKey(fresh.entries, 'POST /api/v1/providers/feishu/bot-link').node).toBeNull();
    expect(entryByKey(fresh.entries, 'GET /api/v1/providers/{}/detail').node).toBeNull();
    const { errors } = await validateLedger({
      ledger: mergeLedger({ fresh }),
      frontend,
      node,
      evidenceIndex: s.evidenceIndex,
      root: s.root
    });
    expect(errors).toEqual([]);
  });

  // [codex-repro-r2] same-name locals in sibling functions previously collided
  // (file-wide last-initializer-wins): one function's endpoint silently ate
  // the other's. Lexical containers resolve each use against its own scope;
  // an unresolvable name stays unresolved instead of guessing.
  it('same-name locals in sibling functions resolve to their own scopes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-ledger-shadow-'));
    roots.push(root);
    await mkdir(join(root, 'src/client/shared/api'), { recursive: true });
    await writeFile(
      join(root, 'src/client/shared/api/endpoints.ts'),
      [
        'export const firstApi = () => {',
        "  const root = '/api/v1/first';",
        '  return apiQuery(`${root}/detail`);',
        '};',
        'export const secondApi = () => {',
        "  const root = '/api/v1/second';",
        '  return apiQuery(`${root}/detail`);',
        '};'
      ].join('\n') + '\n'
    );
    const frontend = await discoverFrontend(root);
    expect(frontend.unresolved).toEqual([]);
    expect(frontend.callSites.map((site) => site.match).sort()).toEqual([
      '/api/v1/first/detail',
      '/api/v1/second/detail'
    ]);
  });

  // [codex-repro-r2] frontend callers must carry the real 1-based call line;
  // the anchor stays for drift-tolerant re-checks.
  it('frontendCallers record the real 1-based call line', async () => {
    const s = await setup();
    const login = entryByKey(s.fresh.entries, 'POST /api/public/v1/login');
    const logout = entryByKey(s.fresh.entries, 'GET /api/public/v1/logout');
    expect(login.frontendCallers[0]?.line).toBe(2); // fixture: login on line 2
    expect(logout.frontendCallers[0]?.line).toBe(3);
  });

  /** Mark the fixture's login entry accepted with full structured evidence. */
  async function acceptLogin(s: FixtureSetup, gaps: string[] = []): Promise<Ledger> {
    const ledger = mergeLedger({ fresh: s.fresh });
    const login = entryByKey(ledger.entries, 'POST /api/public/v1/login');
    login.status = 'accepted';
    login.gaps = gaps;
    login.needsReview = [];
    login.evidence = [
      {
        kind: 'acceptance',
        businessEffect: {
          kind: 'readback',
          assertion: 'Fixture observes the persisted result',
          statusCodes: [200]
        },
        ref: 'apps/api/src/auth.ts',
        command: 'npx vitest run tests/login-acceptance.test.ts',
        result: {
          outcome: 'pass',
          exitCode: 0,
          detail: 'login round-trip, cookie flags and error codes verified'
        },
        sourceDigest: sha256(await readFile(join(s.root, 'apps/api/src/auth.ts'), 'utf8'))
      }
    ];
    return ledger;
  }

  it('accepted passes only with structured evidence, closed gaps and a fresh route', async () => {
    const s = await setup();
    const { errors } = await validate(s, await acceptLogin(s));
    expect(errors).toEqual([]);
  });

  it('rejects error-only acceptance and reopens historical placeholder completion', async () => {
    const s = await setup();
    const ledger = await acceptLogin(s);
    const entry = entryByKey(ledger.entries, 'POST /api/public/v1/login');
    entry.evidence[0]!.businessEffect = {
      kind: 'observable-effect',
      assertion: 'Expected not implemented',
      statusCodes: [501]
    };
    expect(
      (await validate(s, ledger)).errors.some((error) =>
        error.startsWith('acceptance-business-effect-missing:')
      )
    ).toBe(true);
    const merged = mergeLedger({ fresh: s.fresh, previous: ledger });
    const reopened = entryByKey(merged.entries, entry.key);
    expect(reopened.status).toBe('partial');
    expect(reopened.gaps).toContain('business-effect-acceptance-required');
    expect(
      reopened.evidence.some((evidence) => evidence.businessEffect?.statusCodes.includes(501))
    ).toBe(true);
  });

  // [codex-repro-r2] replacing a route registration with a plain string const
  // kept validation green before: the residual anchor text still existed and
  // nothing compared against fresh discovery. Now the vanished route fails
  // validation, open gaps fail acceptance, and merging records an explicit
  // invalidation while keeping the historical evidence.
  it('a deleted route invalidates accepted even when the anchor text survives', async () => {
    const s = await setup();
    const ledger = await acceptLogin(s, ['missing end-to-end test']);
    await writeFile(
      join(s.root, 'apps/api/src/auth.ts'),
      "const unused = '/api/public/v1/login';\nexport const noop = unused;\n"
    );
    const frontend = await discoverFrontend(s.root);
    const node = await discoverNodeRoutes(s.root);
    const evidenceIndex = await discoverTestEvidence(s.root);
    const { errors } = await validateLedger({
      ledger,
      frontend,
      node,
      evidenceIndex,
      root: s.root
    });
    expect(
      errors.some((error) => error.startsWith('node-route-vanished: POST /api/public/v1/login'))
    ).toBe(true);
    expect(errors.some((error) => error.startsWith('acceptance-gaps-open:'))).toBe(true);
    expect(errors.some((error) => error.includes('acceptance invalidated, re-verify'))).toBe(true);

    // --write records the invalidation explicitly, preserving history
    const fresh = buildLedger({ frontend, node, evidenceIndex });
    const merged = mergeLedger({ fresh, previous: ledger });
    const mergedLogin = entryByKey(merged.entries, 'POST /api/public/v1/login');
    expect(mergedLogin.status).toBe('implemented-unverified');
    expect(mergedLogin.needsReview).toContain('acceptance-stale');
    expect(mergedLogin.statusReason).toContain('acceptance invalidated');
    expect(mergedLogin.evidence.some((item) => item.kind === 'acceptance')).toBe(true);
  });

  it('editing the implementation source after acceptance fails the digest check', async () => {
    const s = await setup();
    const ledger = await acceptLogin(s);
    // append-only edit: route and locator unchanged, content changed
    await appendFile(join(s.root, 'apps/api/src/auth.ts'), '\n// late edit\n');
    const { errors } = await validate(s, ledger);
    expect(
      errors.some((error) =>
        error.startsWith('acceptance-source-changed: POST /api/public/v1/login')
      )
    ).toBe(true);
  });

  it('acceptance evidence must be structured — a locator is not behaviour proof', async () => {
    const s = await setup();
    const ledger = await acceptLogin(s);
    const login = entryByKey(ledger.entries, 'POST /api/public/v1/login');
    login.evidence = [
      {
        kind: 'acceptance',
        businessEffect: {
          kind: 'readback',
          assertion: 'Fixture observes the persisted result',
          statusCodes: [200]
        },
        ref: 'apps/api/src/auth.ts',
        command: 'npx vitest run tests/login.test.ts'
      }
    ];
    const { errors } = await validate(s, ledger);
    expect(errors.some((error) => error.startsWith('acceptance-evidence-malformed:'))).toBe(true);
  });

  // [codex-repro-r3] three truthy fields used to pass validation: a decision
  // source nobody can open and a placeholder approver sailed through. Now the
  // source must resolve to existing in-repo reviewable evidence (fragment
  // resolved against the file), and approver/scope shapes are checked. A
  // structurally valid decision still only earns an approval-UNVERIFIED
  // warning — machine shape checks never establish that a human approved.
  // The decision document is created inside the temp fixture; no fabricated
  // approval documents in the real repo.
  it('explicitly-unsupported decisions need real in-repo evidence, and shape checks never prove approval', async () => {
    const s = await setup();
    await mkdir(join(s.root, 'docs/decisions'), { recursive: true });
    await writeFile(
      join(s.root, 'docs/decisions/login-retirement.md'),
      '# login-retirement decision\n\napproved by the identity-domain owner\n'
    );
    const ledger = mergeLedger({ fresh: s.fresh });
    const head = first(ledger.entries);
    head.status = 'explicitly-unsupported';
    head.statusReason = 'inventory note says legacy';
    let result = await validate(s, ledger);
    expect(result.errors.some((error) => error.startsWith('unsupported-decision-missing:'))).toBe(
      true
    );
    // the review's exact values: nonexistent source, placeholder approver
    head.unsupportedDecision = {
      source: 'docs/verification/DOES-NOT-EXIST-review.json',
      approvedBy: 'someone',
      scope: 'this endpoint'
    };
    result = await validate(s, ledger);
    expect(
      result.errors.some((error) => error.startsWith('unsupported-decision-source-invalid:'))
    ).toBe(true);
    expect(
      result.errors.some((error) => error.startsWith('unsupported-decision-approver-invalid:'))
    ).toBe(true);
    // valid in-fixture evidence with an anchor: complete, but still unproven
    head.unsupportedDecision = {
      source: 'docs/decisions/login-retirement.md#login-retirement',
      approvedBy: 'identity-domain owner',
      scope: 'this endpoint only'
    };
    result = await validate(s, ledger);
    expect(result.errors.filter((error) => error.startsWith('unsupported-decision-'))).toEqual([]);
    expect(
      result.warnings.some((warning) => warning.startsWith('unsupported-approval-unverified:'))
    ).toBe(true);
  });

  // [codex-repro-r3] the review's phantom manual entry verbatim: accepted, a
  // nonexistent apps/api locator, a never-executed command, a truthy-string
  // failed result and a garbage digest. It passed before because the
  // file/route/digest checks only iterated discovered entries — manual entries
  // now face every check plus an implementation-kind/backing requirement.
  it('a phantom accepted manual entry fails on every axis', async () => {
    const s = await setup();
    const ledger = mergeLedger({ fresh: s.fresh });
    ledger.manualEntries.push({
      key: 'GET /review-phantom',
      method: 'GET',
      path: '/review-phantom',
      matchPath: '/review-phantom',
      protocol: 'http',
      surface: 'other',
      domain: 'other',
      queryTemplate: null,
      frontendCallers: [],
      node: { locator: 'apps/api/src/DOES-NOT-EXIST.ts:1', route: '/review-phantom' },
      evidence: [
        {
          kind: 'acceptance',
          businessEffect: {
            kind: 'readback',
            assertion: 'Fixture observes the persisted result',
            statusCodes: [200]
          },
          ref: 'docs/verification/DOES-NOT-EXIST.md',
          command: 'never executed',
          // the repro passed a truthy string — not a structured success record
          result: 'failed' as unknown as NonNullable<LedgerEvidence['result']>,
          sourceDigest: 'garbage'
        }
      ],
      status: 'accepted',
      statusReason: null,
      gaps: [],
      needsReview: [],
      notes: null,
      reviewOverrides: null,
      unsupportedDecision: null,
      origin: 'review fixture',
      note: 'test only'
    });
    const { errors } = await validate(s, ledger);
    expect(
      errors.some((error) =>
        error.startsWith('manual-implementation-unbacked: GET /review-phantom')
      )
    ).toBe(true);
    expect(errors.some((error) => error.startsWith('dangling-evidence: GET /review-phantom'))).toBe(
      true
    );
    expect(
      errors.some((error) => error.startsWith('acceptance-evidence-malformed: GET /review-phantom'))
    ).toBe(true);
    expect(
      errors.some((error) => error.startsWith('implementation-kind-missing: GET /review-phantom'))
    ).toBe(true);
  });

  // deployment-served endpoints cannot lean on node discovery: acceptance
  // needs an explicit implementationKind plus real, in-repo, digest-bound
  // implementation evidence — here a deployment config inside the fixture.
  it('a deployment manual entry is acceptable only with real digest-bound implementation evidence', async () => {
    const s = await setup();
    await mkdir(join(s.root, 'deploy'), { recursive: true });
    const edge = join(s.root, 'deploy/edge.yaml');
    await writeFile(edge, 'routes:\n  - path: /edge/robots.txt\n    serve: static\n');
    const digest = sha256(await readFile(edge, 'utf8'));
    const deploymentEntry = (
      evidence: LedgerEvidence[],
      implementationKind?: ManualEntry['implementationKind']
    ): ManualEntry => ({
      key: 'GET /edge/robots.txt',
      method: 'GET',
      path: '/edge/robots.txt',
      matchPath: '/edge/robots.txt',
      protocol: 'http',
      surface: 'other',
      domain: 'other',
      queryTemplate: null,
      frontendCallers: [],
      node: { locator: 'deploy/edge.yaml:2', route: 'GET /edge/robots.txt' },
      evidence,
      status: 'accepted',
      statusReason: null,
      gaps: [],
      needsReview: [],
      notes: null,
      reviewOverrides: null,
      unsupportedDecision: null,
      ...(implementationKind ? { implementationKind } : {}),
      origin: 'review fixture',
      note: 'deployment-served acceptance shape'
    });

    const good = mergeLedger({ fresh: s.fresh });
    good.manualEntries.push(
      deploymentEntry(
        [
          {
            kind: 'acceptance',
            businessEffect: {
              kind: 'readback',
              assertion: 'Fixture observes the persisted result',
              statusCodes: [200]
            },
            ref: 'deploy/edge.yaml',
            command: 'curl -fsS https://edge.example/robots.txt',
            result: { outcome: 'pass', exitCode: 0 },
            sourceDigest: digest
          }
        ],
        'deployment'
      )
    );
    expect((await validate(s, good)).errors).toEqual([]);

    const stale = mergeLedger({ fresh: s.fresh });
    stale.manualEntries.push(
      deploymentEntry(
        [
          {
            kind: 'acceptance',
            businessEffect: {
              kind: 'readback',
              assertion: 'Fixture observes the persisted result',
              statusCodes: [200]
            },
            ref: 'deploy/edge.yaml',
            command: 'curl -fsS https://edge.example/robots.txt',
            result: { outcome: 'pass', exitCode: 0 },
            sourceDigest: '0'.repeat(64)
          }
        ],
        'deployment'
      )
    );
    expect(
      (await validate(s, stale)).errors.some((error) =>
        error.startsWith('acceptance-source-changed: GET /edge/robots.txt')
      )
    ).toBe(true);

    const untyped = mergeLedger({ fresh: s.fresh });
    untyped.manualEntries.push(
      deploymentEntry(
        [
          {
            kind: 'acceptance',
            businessEffect: {
              kind: 'readback',
              assertion: 'Fixture observes the persisted result',
              statusCodes: [200]
            },
            ref: 'deploy/edge.yaml',
            command: 'curl -fsS https://edge.example/robots.txt',
            result: { outcome: 'pass', exitCode: 0 },
            sourceDigest: digest
          }
        ],
        undefined
      )
    );
    expect(
      (await validate(s, untyped)).errors.some((error) =>
        error.startsWith('implementation-kind-missing: GET /edge/robots.txt')
      )
    ).toBe(true);
  });

  // [codex-repro-r3] the failure rule applies to discovered entries too: a
  // recorded FAILED result — or a nonzero exit code dressed as pass — can
  // never carry acceptance, whatever else the evidence says.
  it('a recorded failed result can never carry acceptance, discovered entries included', async () => {
    const s = await setup();
    const ledger = await acceptLogin(s);
    const login = entryByKey(ledger.entries, 'POST /api/public/v1/login');
    const digest = sha256(await readFile(join(s.root, 'apps/api/src/auth.ts'), 'utf8'));
    login.evidence = [
      {
        kind: 'acceptance',
        businessEffect: {
          kind: 'readback',
          assertion: 'Fixture observes the persisted result',
          statusCodes: [200]
        },
        ref: 'apps/api/src/auth.ts',
        command: 'npx vitest run tests/login.test.ts',
        result: { outcome: 'fail', exitCode: 1 },
        sourceDigest: digest
      }
    ];
    let { errors } = await validate(s, ledger);
    expect(errors.some((error) => error.startsWith('acceptance-result-failed:'))).toBe(true);
    login.evidence[0]!.result = { outcome: 'pass', exitCode: 2 };
    ({ errors } = await validate(s, ledger));
    expect(errors.some((error) => error.startsWith('acceptance-result-failed:'))).toBe(true);
  });

  // reference paths are shape-checked (canonical repo-relative) and realpath-
  // contained BEFORE any file is read — evidence checks must not become a
  // file-read oracle for arbitrary outside paths.
  it('non-canonical or escaping references are rejected as invalid-reference', async () => {
    const s = await setup();
    const ledger = mergeLedger({ fresh: s.fresh });
    const login = entryByKey(ledger.entries, 'POST /api/public/v1/login');
    login.frontendCallers[0]!.file = '../../outside.ts';
    login.evidence = [{ kind: 'test-locator', ref: '/etc/passwd' }];
    const { errors } = await validate(s, ledger);
    expect(
      errors.some(
        (error) =>
          error.startsWith('invalid-reference: POST /api/public/v1/login') &&
          error.includes('caller path "../../outside.ts"')
      )
    ).toBe(true);
    expect(
      errors.some(
        (error) =>
          error.startsWith('invalid-reference: POST /api/public/v1/login') &&
          error.includes('evidence ref "/etc/passwd"')
      )
    ).toBe(true);
  });

  // [codex-repro-r4] full route identity: the implementation file really
  // registers POST /api/public/v1/login, but the manual entry claims DELETE
  // with that registration's real locator, the real file digest and a passing
  // result — path equality alone used to back all of that. Backing now
  // requires method + canonical path + locator of ONE actually discovered
  // route; a sibling method's registration is not this endpoint.
  it('a manual entry is backed only by a matching method, path AND locator of a real route', async () => {
    const s = await setup();
    const node = await discoverNodeRoutes(s.root);
    const postRoute = node.routes.find((route) => route.method === 'POST');
    const deleteRoute = node.routes.find((route) => route.method === 'DELETE');
    expect(postRoute).toBeDefined();
    expect(deleteRoute).toBeDefined();
    const digest = sha256(await readFile(join(s.root, 'apps/api/src/auth.ts'), 'utf8'));
    const acceptedManual = (
      key: string,
      method: string,
      matchPath: string,
      locator: string
    ): ManualEntry => ({
      key,
      method,
      path: matchPath,
      matchPath,
      protocol: 'http',
      surface: 'other',
      domain: 'other',
      queryTemplate: null,
      frontendCallers: [],
      node: { locator, route: `${method} ${matchPath}` },
      evidence: [
        {
          kind: 'acceptance',
          businessEffect: {
            kind: 'readback',
            assertion: 'Fixture observes the persisted result',
            statusCodes: [200]
          },
          ref: 'tests/auth.test.ts',
          command: 'npx vitest run tests/auth.test.ts',
          result: { outcome: 'pass', exitCode: 0 },
          sourceDigest: digest
        }
      ],
      status: 'accepted',
      statusReason: null,
      gaps: [],
      needsReview: [],
      notes: null,
      reviewOverrides: null,
      unsupportedDecision: null,
      implementationKind: 'node-route',
      origin: 'review fixture',
      note: 'full route identity'
    });
    const run = async (entry: ManualEntry) =>
      (
        await validateLedger({
          ledger: { ...mergeLedger({ fresh: s.fresh }), manualEntries: [entry] },
          frontend: s.frontend,
          node,
          evidenceIndex: s.evidenceIndex,
          root: s.root
        })
      ).errors;

    // control: the DELETE registration itself, at its own locator, validates
    expect(
      await run(
        acceptedManual(
          'DELETE /api/public/v1/sessions/current',
          'DELETE',
          '/api/public/v1/sessions/current',
          `${deleteRoute!.file}:${deleteRoute!.line}`
        )
      )
    ).toEqual([]);

    // the repro: DELETE /api/public/v1/login citing the POST registration's
    // real locator — real digest, real file, passing result, wrong method
    const repro = await run(
      acceptedManual(
        'DELETE /api/public/v1/login',
        'DELETE',
        '/api/public/v1/login',
        `${postRoute!.file}:${postRoute!.line}`
      )
    );
    expect(
      repro.some(
        (error) =>
          error.startsWith('manual-implementation-unbacked: DELETE /api/public/v1/login') &&
          error.includes('no discovered route registers DELETE /api/public/v1/login')
      )
    ).toBe(true);

    // right identity, wrong line: the route exists but not at the claimed locator
    const drift = await run(
      acceptedManual(
        'DELETE /api/public/v1/sessions/current',
        'DELETE',
        '/api/public/v1/sessions/current',
        `${postRoute!.file}:${postRoute!.line}`
      )
    );
    expect(
      drift.some(
        (error) =>
          error.startsWith(
            'manual-implementation-unbacked: DELETE /api/public/v1/sessions/current'
          ) && error.includes('not at the claimed locator')
      )
    ).toBe(true);
  });

  // [codex-repro-r4] implementationKind is a strict enum: unknown strings are
  // rejected wherever they appear, not silently carried.
  it('implementationKind is a strict enum — unknown kinds are rejected', async () => {
    const s = await setup();
    const ledger = mergeLedger({ fresh: s.fresh });
    ledger.manualEntries.push({
      key: 'GET /enum-check',
      method: 'GET',
      path: '/enum-check',
      matchPath: '/enum-check',
      protocol: 'http',
      surface: 'other',
      domain: 'other',
      queryTemplate: null,
      frontendCallers: [],
      node: null,
      evidence: [],
      status: 'pending-migration',
      statusReason: null,
      gaps: [],
      needsReview: [],
      notes: null,
      reviewOverrides: null,
      unsupportedDecision: null,
      implementationKind: 'vibes' as unknown as NonNullable<ManualEntry['implementationKind']>,
      origin: 'review fixture',
      note: 'unknown implementation kind'
    });
    const { errors } = await validate(s, ledger);
    expect(errors.some((error) => error.startsWith('implementation-kind-invalid:'))).toBe(true);
  });

  // [codex-repro-r4] a string anchor is the WS/upgrade-only evidence class:
  // it must never back an HTTP route, whatever it cites.
  it('node-anchor evidence never backs an HTTP route', async () => {
    const s = await setup();
    const ledger = mergeLedger({ fresh: s.fresh });
    ledger.manualEntries.push({
      key: 'GET /anchor-http',
      method: 'GET',
      path: '/anchor-http',
      matchPath: '/anchor-http',
      protocol: 'http',
      surface: 'other',
      domain: 'other',
      queryTemplate: null,
      frontendCallers: [],
      node: null,
      evidence: [],
      status: 'pending-migration',
      statusReason: null,
      gaps: [],
      needsReview: [],
      notes: null,
      reviewOverrides: null,
      unsupportedDecision: null,
      implementationKind: 'node-anchor',
      origin: 'review fixture',
      note: 'anchor must not back HTTP'
    });
    const { errors } = await validate(s, ledger);
    expect(
      errors.some(
        (error) =>
          error.startsWith('implementation-kind-mismatch: GET /anchor-http') &&
          error.includes('string anchors never back HTTP routes')
      )
    ).toBe(true);
  });

  // a WS path discoverable only as a path constant gets the dedicated
  // node-anchor class: good evidence validates, mislabeling it node-route
  // fails, because no route REGISTRATION backs it.
  it('anchor-only WS endpoints need the dedicated node-anchor evidence class', async () => {
    const s = await setup();
    const wsFile = join(s.root, 'apps/api/src/ws-channel.ts');
    await writeFile(wsFile, "export const CHANNEL_PATH = '/api/self/v1/review-channel';\n");
    const node = await discoverNodeRoutes(s.root);
    const anchor = node.literalAnchors.find((a) => a.match === '/api/self/v1/review-channel');
    expect(anchor).toBeDefined();
    const locator = `${anchor!.file}:${anchor!.line}`;
    const digest = sha256(await readFile(wsFile, 'utf8'));
    const wsManual = (implementationKind: string): ManualEntry => ({
      key: 'WS /api/self/v1/review-channel',
      method: 'WS',
      path: '/api/self/v1/review-channel',
      matchPath: '/api/self/v1/review-channel',
      protocol: 'ws',
      surface: 'self',
      domain: 'review-channel',
      queryTemplate: null,
      frontendCallers: [],
      node: { locator, route: '/api/self/v1/review-channel' },
      evidence: [
        {
          kind: 'acceptance',
          businessEffect: {
            kind: 'readback',
            assertion: 'Fixture observes the persisted result',
            statusCodes: [200]
          },
          ref: 'apps/api/src/ws-channel.ts',
          command: 'npx vitest run tests/ws-channel.test.ts',
          result: { outcome: 'pass', exitCode: 0 },
          sourceDigest: digest
        }
      ],
      status: 'accepted',
      statusReason: null,
      gaps: [],
      needsReview: [],
      notes: null,
      reviewOverrides: null,
      unsupportedDecision: null,
      ...(implementationKind
        ? {
            implementationKind: implementationKind as NonNullable<ManualEntry['implementationKind']>
          }
        : {}),
      origin: 'review fixture',
      note: 'anchor-only WS evidence'
    });
    const run = async (entry: ManualEntry) =>
      (
        await validateLedger({
          ledger: { ...mergeLedger({ fresh: s.fresh }), manualEntries: [entry] },
          frontend: s.frontend,
          node,
          evidenceIndex: s.evidenceIndex,
          root: s.root
        })
      ).errors;

    expect(await run(wsManual('node-anchor'))).toEqual([]);
    expect(
      (await run(wsManual('node-route'))).some((error) =>
        error.startsWith('implementation-kind-mismatch: WS /api/self/v1/review-channel')
      )
    ).toBe(true);
  });

  // [codex-repro-r4] key/method/matchPath must stay consistent for discovered
  // and manual entries alike — the key IS the route identity the rest of the
  // ledger is keyed by.
  it('key must equal method + matchPath for discovered and manual entries alike', async () => {
    const s = await setup();
    const ledger = mergeLedger({ fresh: s.fresh });
    entryByKey(ledger.entries, 'POST /api/public/v1/login').key = 'GET /api/public/v1/login';
    ledger.manualEntries.push({
      key: 'GET /inconsistent-key',
      method: 'POST',
      path: '/inconsistent-key',
      matchPath: '/inconsistent-key',
      protocol: 'http',
      surface: 'other',
      domain: 'other',
      queryTemplate: null,
      frontendCallers: [],
      node: null,
      evidence: [],
      status: 'pending-migration',
      statusReason: null,
      gaps: [],
      needsReview: [],
      notes: null,
      reviewOverrides: null,
      unsupportedDecision: null,
      origin: 'review fixture',
      note: 'key identity check'
    });
    const { errors } = await validate(s, ledger);
    expect(
      errors.some((error) => error.startsWith('inconsistent-key: GET /api/public/v1/login'))
    ).toBe(true);
    expect(
      errors.some((error) => error.startsWith('inconsistent-key: GET /inconsistent-key'))
    ).toBe(true);
  });

  // [codex-repro-r5] a bare string constant with NO registration used to back
  // an accepted DELETE manual entry, because `protocol !== 'http'` swept
  // missing and unknown protocols into the upgrade evidence branch. Protocol
  // is now a required strict enum for every entry; node-anchor eligibility is
  // an explicit allow-list (ws/sse × matching method), never "not http".
  it('missing or unknown protocols never enter the upgrade evidence branch', async () => {
    const s = await setup();
    const constantsFile = join(s.root, 'apps/api/src/constants.ts');
    await writeFile(constantsFile, "export const unused = '/api/public/v1/phantom';\n");
    const node = await discoverNodeRoutes(s.root);
    const anchor = node.literalAnchors.find((a) => a.match === '/api/public/v1/phantom');
    expect(anchor).toBeDefined();
    const locator = `${anchor!.file}:${anchor!.line}`;
    const digest = sha256(await readFile(constantsFile, 'utf8'));
    const phantom = (protocol: string): ManualEntry => ({
      key: 'DELETE /api/public/v1/phantom',
      method: 'DELETE',
      path: '/api/public/v1/phantom',
      matchPath: '/api/public/v1/phantom',
      protocol,
      surface: 'public',
      domain: 'phantom',
      queryTemplate: null,
      frontendCallers: [],
      node: { locator, route: '/api/public/v1/phantom' },
      evidence: [
        {
          kind: 'acceptance',
          businessEffect: {
            kind: 'readback',
            assertion: 'Fixture observes the persisted result',
            statusCodes: [200]
          },
          ref: 'tests/auth.test.ts',
          command: 'npx vitest run tests/auth.test.ts',
          result: { outcome: 'pass', exitCode: 0 },
          sourceDigest: digest
        }
      ],
      status: 'accepted',
      statusReason: null,
      gaps: [],
      needsReview: [],
      notes: null,
      reviewOverrides: null,
      unsupportedDecision: null,
      implementationKind: 'node-anchor',
      origin: 'review fixture',
      note: 'protocol shape check'
    });
    const run = async (entry: ManualEntry) =>
      (
        await validateLedger({
          ledger: { ...mergeLedger({ fresh: s.fresh }), manualEntries: [entry] },
          frontend: s.frontend,
          node,
          evidenceIndex: s.evidenceIndex,
          root: s.root
        })
      ).errors;

    // protocol missing entirely (deleted from the record, as in old ledgers)
    const missingProtocol = phantom('http');
    delete (missingProtocol as Partial<ManualEntry>).protocol;
    for (const errors of [await run(missingProtocol), await run(phantom('typo'))]) {
      expect(
        errors.some((error) => error.startsWith('illegal-protocol: DELETE /api/public/v1/phantom'))
      ).toBe(true);
      expect(
        errors.some((error) =>
          error.startsWith('manual-implementation-unbacked: DELETE /api/public/v1/phantom')
        )
      ).toBe(true);
    }

    // the same strict enum applies to discovered entries — not just manuals
    const ledger = mergeLedger({ fresh: s.fresh });
    entryByKey(ledger.entries, 'POST /api/public/v1/login').protocol = 'typo';
    expect(
      (await validate(s, ledger)).errors.some((error) =>
        error.startsWith('illegal-protocol: POST /api/public/v1/login')
      )
    ).toBe(true);
    expect(LEDGER_PROTOCOLS).not.toContain('typo');
  });

  // [codex-repro-r5] an HTTP method cannot masquerade as an upgrade: DELETE
  // over protocol "ws" is not a WebSocket upgrade. The positive control is a
  // real ws entry (method WS) citing the same anchor.
  it('upgrade anchor evidence requires a matching upgrade method — HTTP methods cannot masquerade', async () => {
    const s = await setup();
    const constantsFile = join(s.root, 'apps/api/src/constants.ts');
    await writeFile(constantsFile, "export const unused = '/api/public/v1/phantom';\n");
    const node = await discoverNodeRoutes(s.root);
    const anchor = node.literalAnchors.find((a) => a.match === '/api/public/v1/phantom');
    expect(anchor).toBeDefined();
    const locator = `${anchor!.file}:${anchor!.line}`;
    const digest = sha256(await readFile(constantsFile, 'utf8'));
    const upgrade = (method: string, key: string): ManualEntry => ({
      key,
      method,
      path: '/api/public/v1/phantom',
      matchPath: '/api/public/v1/phantom',
      protocol: 'ws',
      surface: 'public',
      domain: 'phantom',
      queryTemplate: null,
      frontendCallers: [],
      node: { locator, route: '/api/public/v1/phantom' },
      evidence: [
        {
          kind: 'acceptance',
          businessEffect: {
            kind: 'readback',
            assertion: 'Fixture observes the persisted result',
            statusCodes: [200]
          },
          ref: 'tests/auth.test.ts',
          command: 'npx vitest run tests/auth.test.ts',
          result: { outcome: 'pass', exitCode: 0 },
          sourceDigest: digest
        }
      ],
      status: 'accepted',
      statusReason: null,
      gaps: [],
      needsReview: [],
      notes: null,
      reviewOverrides: null,
      unsupportedDecision: null,
      implementationKind: 'node-anchor',
      origin: 'review fixture',
      note: 'upgrade method check'
    });
    const run = async (entry: ManualEntry) =>
      (
        await validateLedger({
          ledger: { ...mergeLedger({ fresh: s.fresh }), manualEntries: [entry] },
          frontend: s.frontend,
          node,
          evidenceIndex: s.evidenceIndex,
          root: s.root
        })
      ).errors;

    // HTTP method dressed as ws: no upgrade evidence for DELETE
    expect(
      (await run(upgrade('DELETE', 'DELETE /api/public/v1/phantom'))).some((error) =>
        error.startsWith('manual-implementation-unbacked: DELETE /api/public/v1/phantom')
      )
    ).toBe(true);
    // positive control: a genuine ws upgrade (method WS) at the same anchor passes
    expect(await run(upgrade('WS', 'WS /api/public/v1/phantom'))).toEqual([]);
  });

  // §20.4: the committed ledger (docs/migration/api-coverage.json) was
  // restored from git history and resynced with --write after the R-series
  // edits moved route locators. There is no pending branch anymore: a missing
  // or drifting ledger fails this test outright — coverage evidence must be
  // real or absent-and-loud, never "PENDING but green".
  it('locates routes mounted from shared definitions where they are defined', async () => {
    const root = await ledgerFixture();
    const files: Record<string, string> = {
      'packages/feature/package.json': JSON.stringify({
        name: '@keeco/feature',
        exports: { './routes': './src/routes.ts' }
      }),
      'packages/feature/src/routes.ts': [
        'export const statusRoute = {',
        "  method: 'GET',",
        "  path: '/api/v1/feature/status',",
        '  handler: async () => ({})',
        '};',
        'export const actionRoute = {',
        "  method: 'POST',",
        "  path: '/api/v1/feature/actions/:action',",
        '  handler: async () => ({})',
        '};',
        ''
      ].join('\n'),
      'apps/api/src/host-routes.ts': [
        'export function mountHostRoutes(app, definitions) {',
        '  for (const definition of definitions)',
        '    app.route({ method: definition.method, url: definition.path, handler: async () => ({}) });',
        '}',
        ''
      ].join('\n'),
      'apps/api/src/feature.ts': [
        "import { actionRoute, statusRoute } from '@keeco/feature/routes';",
        "import { mountHostRoutes } from './host-routes.js';",
        'export function register(app) { mountHostRoutes(app, [statusRoute, actionRoute]); }',
        ''
      ].join('\n')
    };
    for (const [rel, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, rel)), { recursive: true });
      await writeFile(join(root, rel), content);
    }
    await appendFile(
      join(root, 'src/client/shared/api/endpoints.ts'),
      "export const featureStatus = () => apiQuery('/api/v1/feature/status');\n"
    );
    const frontend = await discoverFrontend(root);
    const node = await discoverNodeRoutes(root);
    const evidenceIndex = await discoverTestEvidence(root);
    const fresh = buildLedger({ frontend, node, evidenceIndex });
    expect(entryByKey(fresh.entries, 'GET /api/v1/feature/status').node).toEqual({
      locator: 'packages/feature/src/routes.ts:3',
      route: 'GET /api/v1/feature/status'
    });
    const catalog: ManualEntry = {
      key: 'POST /api/v1/feature/actions/catalog',
      method: 'POST',
      path: '/api/v1/feature/actions/catalog',
      matchPath: '/api/v1/feature/actions/catalog',
      protocol: 'http',
      surface: 'tenant',
      domain: 'feature',
      queryTemplate: null,
      frontendCallers: [],
      node: {
        locator: 'packages/feature/src/routes.ts:8',
        route: 'POST /api/v1/feature/actions/:action'
      },
      evidence: [],
      status: 'implemented-unverified',
      statusReason: null,
      gaps: [],
      needsReview: [],
      notes: null,
      reviewOverrides: null,
      unsupportedDecision: null,
      origin: 'packages/feature/src/routes.ts',
      note: 'catalog action of the shared action route'
    };
    const run = async (manual: ManualEntry) =>
      (
        await validateLedger({
          ledger: { ...mergeLedger({ fresh }), manualEntries: [manual] },
          frontend,
          node,
          evidenceIndex,
          root
        })
      ).errors;
    expect(await run(catalog)).toEqual([]);
    expect(
      await run({
        ...catalog,
        node: { ...catalog.node!, locator: 'packages/feature/src/routes.ts:3' }
      })
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining('manual-implementation-unbacked: POST /api/v1/feature')
      ])
    );
  });

  it('discovers routes registered by literal wrapper calls and finite loops within their own scope', async () => {
    const root = await ledgerFixture();
    await writeFile(
      join(root, 'apps/api/src/feature.ts'),
      `
      const suffix = '/outer';
      const action = 'outer';
      const base = '/api/v1/feature';
      function register(app) {
        const read = (suffix, handler) => { app.get(base + suffix, handler); };
        read('/info', handler);
        for (const action of ['open', 'close'] as const) {
          app.post(base + '/' + action, handler);
        }
      }
      function unrelated(read) { read('/unrelated', handler); }
    `
    );
    const discovered = await discoverNodeRoutes(root);
    expect(
      discovered.routes
        .filter((r) => r.file.endsWith('/feature.ts'))
        .map((r) => [r.method, r.match])
    ).toEqual([
      ['GET', '/api/v1/feature/info'],
      ['POST', '/api/v1/feature/open'],
      ['POST', '/api/v1/feature/close']
    ]);
  });

  it('the real-repo ledger validates against live discovery', async () => {
    const ledgerPath = join(repoRoot, 'docs/migration/api-coverage.json');
    const ledgerText = await readFile(ledgerPath, 'utf8');
    const ledger = JSON.parse(ledgerText) as Ledger;
    const frontend = await discoverFrontend(repoRoot);
    const node = await discoverNodeRoutes(repoRoot);
    const evidenceIndex = await discoverTestEvidence(repoRoot);
    const { errors } = await validateLedger({
      ledger,
      frontend,
      node,
      evidenceIndex,
      root: repoRoot
    });
    expect(errors).toEqual([]);
    // a degenerate ledger (empty or fabricated-closed) must not be green:
    // the restored ledger carries the real discovery surface and no entry
    // may claim accepted without structured evidence.
    expect(ledger.entries.length).toBeGreaterThan(400);
    expect(ledger.entries.some((entry) => entry.status === 'accepted')).toBe(false);
    const summary = summarizeLedger(ledger);
    expect(summary.total).toBe(ledger.entries.length);
    // This scans every production route and more than two thousand test
    // sources; concurrent integration workers share the same CPU and disk.
  }, 240_000);
});

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});
