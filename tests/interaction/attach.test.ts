import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright';
import { newEntityId } from '@keeco/ids';
import { InMemoryInteractionStore, InteractionAuthority } from '@keeco/interaction-runtime';
import { PlaywrightProvider } from '@keeco/browser-use-playwright';
import {
  BrowserUseService,
  type EnterpriseAttachResolver,
  type RunContext
} from '@keeco/browser-use';
import {
  FAKE_AUTHORITY_ACCOUNT,
  FakeAuthoritySource,
  MemoryAttachments,
  mkLaunchRoot,
  rmLaunchRoot,
  startSite,
  type SyntheticSite
} from './helpers/browser-site.js';

/**
 * WP09 attach — CDP attach against a host-registered browser, driven
 * end to end against a REAL pinned Chromium standing in for the user's
 * browser (spawned with --remote-debugging-port, pre-existing tab loaded).
 *
 * What must hold: the resource scopes to ONE tab this provider
 * creates; the user's other tabs are never listed, read or harvested;
 * downloads queue only for the resource's own tab; close and host-shutdown
 * dispose DETACH (our tab + disconnect) — the user's browser process, profile
 * and pre-existing tabs survive; an unregistered ref refuses before any
 * resource row exists.
 */

const chromiumReady = existsSync(chromium.executablePath());

describe.skipIf(!chromiumReady)('WP09 attach (real host browser)', () => {
  let site: SyntheticSite;
  let launchRoot: string;
  let hostDataDir: string;
  let host: ReturnType<typeof spawn>;
  let hostWs: string;
  let store: InMemoryInteractionStore;
  let provider: PlaywrightProvider;
  let service: BrowserUseService;

  const runContext = (): RunContext => ({
    runId: newEntityId(),
    subjectId: FAKE_AUTHORITY_ACCOUNT,
    policyRevision: 'policy-wp09',
    grantRef: 'grant-wp09'
  });

  /** The user's pre-existing tab, driven through a separate probe connection. */
  async function withProbe<T>(
    work: (probe: Awaited<ReturnType<typeof chromium.connectOverCDP>>) => Promise<T>
  ): Promise<T> {
    const probe = await chromium.connectOverCDP(hostWs);
    try {
      return await work(probe);
    } finally {
      await probe.close();
    }
  }

  beforeAll(async () => {
    site = await startSite();
    launchRoot = await mkLaunchRoot();
    hostDataDir = await mkdtemp(join(tmpdir(), 'keeco-wp09-host-'));

    // The stand-in user browser: CDP on an ephemeral loopback port, started on
    // about:blank with playwright's own default flag set. Two pinned-stack
    // quirks (playwright 1.64 + Chromium 156.0.8078.4, evidence in
    // docs/reviews/2026-10-14-interaction-implementation-status.md) shape this
    // spawn: a startup argument pointing at real web content deadlocks
    // connectOverCDP, and a minimal-flag hand spawn no-ops http navigations
    // over the attached connection — so the user tab is steered to the site
    // post-startup through a bootstrap probe below. This process is NOT ours —
    // the test must leave it running through every close/dispose path.
    host = spawn(
      chromium.executablePath(),
      [
        '--headless',
        ...(process.env.KEECO_TEST_CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
        '--remote-debugging-port=0',
        `--user-data-dir=${hostDataDir}`,
        '--disable-extensions',
        '--enable-automation',
        '--disable-background-networking',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-breakpad',
        '--disable-client-side-phishing-detection',
        '--disable-component-extensions-with-background-pages',
        '--disable-component-update',
        '--disable-default-apps',
        '--disable-dev-shm-usage',
        '--disable-hang-monitor',
        '--disable-ipc-flooding-protection',
        '--disable-popup-blocking',
        '--disable-prompt-on-repost',
        '--disable-renderer-backgrounding',
        '--disable-sync',
        '--force-color-profile=srgb',
        '--metrics-recording-only',
        '--no-first-run',
        '--password-store=basic',
        '--use-mock-keychain',
        'about:blank'
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
    hostWs = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('host browser never reported its DevTools endpoint')),
        30_000
      );
      let buffer = '';
      host.stderr!.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const line = buffer.split('\n').find((entry) => entry.includes('DevTools listening on'));
        if (line) {
          clearTimeout(timer);
          resolve(/(ws:\/\/\S+)/.exec(line)![1]!);
        }
      });
      host.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(
          new Error(`host browser exited during startup (${code ?? signal}): ${buffer.trim()}`)
        );
      });
    });

    // Bootstrap: drive the startup tab to the synthetic site as the user's
    // pre-existing tab, then disconnect. The provider attaches into a browser
    // that already has a real page open — the production attach state. The
    // ?user-tab marker identifies this tab by URL later: Chromium's page
    // ordering under multiple CDP connections is NOT creation-stable, so
    // pages()[0] cannot be trusted to be the user's tab.
    const bootstrap = await chromium.connectOverCDP(hostWs, { timeout: 30_000 });
    try {
      const startupTab = bootstrap.contexts()[0]!.pages()[0]!;
      await startupTab.goto(`${site.baseUrl}/?user-tab`);
    } finally {
      await bootstrap.close();
    }

    store = new InMemoryInteractionStore();
    provider = new PlaywrightProvider({
      launch: { rootDir: launchRoot },
      attachments: new MemoryAttachments(),
      attach: { endpoints: [{ ref: 'user-chrome', url: hostWs }] }
    });
    service = new BrowserUseService({
      store,
      provider,
      authority: new InteractionAuthority({ source: new FakeAuthoritySource() }),
      node: { nodeId: newEntityId(), authorityDomain: 'wp09-test' }
    });
  }, 60_000);

  afterAll(async () => {
    host.kill();
    await new Promise<void>((resolve) => {
      if (host.exitCode !== null) resolve();
      else host.on('exit', () => resolve());
    });
    await rm(hostDataDir, { recursive: true, force: true }).catch(() => undefined);
    await rmLaunchRoot(launchRoot);
    await site.close();
  });

  const hostAlive = () =>
    expect(() => process.kill(host.pid!, 0), 'user browser process must survive').not.toThrow();

  function findNode(
    observation: { parts: ReadonlyArray<{ mode: string; nodes?: unknown[] }> },
    role: string,
    name: string
  ): { ref: string } | undefined {
    for (const part of observation.parts) {
      if (part.mode !== 'dom') continue;
      for (const node of part.nodes as Array<{ role: string; name: string; ref: string }>) {
        if (node.role === role && node.name === name) return { ref: node.ref };
      }
    }
    return undefined;
  }

  it('attaches through the registered ref, scopes to its own tab, and never lists the user tabs', async () => {
    expect(provider.registeredAttachRefs()).toEqual(['user-chrome']);
    const opened = await service.open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: runContext(),
      attachRef: 'user-chrome',
      url: `${site.baseUrl}/upload`
    });
    if (!opened.opened) throw new Error(opened.error.message);
    // The observation is of OUR tab (the upload page's file input), and the
    // tab list contains exactly this tab — the user's pre-existing site tab
    // is not ours to see.
    expect(findNode(opened.observation, 'textbox', 'upload target')).toBeDefined();
    const listed = await service.tabs({ context: runContext(), resourceId: opened.resourceId });
    if ('error' in listed) throw new Error(listed.error.message);
    expect(listed.tabs).toHaveLength(1);
    expect(listed.tabs[0]!.url).toContain('/upload');

    const closed = await service.stop({ resourceId: opened.resourceId, reason: 'user_stop' });
    if ('error' in closed) throw new Error(closed.error.message);
    expect(closed.close.closed).toBe(true);
    expect(closed.close.leftovers).toEqual([]);
    hostAlive();
  }, 60_000);

  it('acts through the CDP connection and harvests only its own tab downloads (A16/P3)', async () => {
    const opened = await service.open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: runContext(),
      attachRef: 'user-chrome',
      url: `${site.baseUrl}/`
    });
    if (!opened.opened) throw new Error(opened.error.message);
    const resourceId = opened.resourceId;

    // Agent input through the attached connection really lands in the page.
    const field = findNode(opened.observation, 'textbox', '姓名');
    const button = findNode(opened.observation, 'button', '提交');
    expect(field && button).toBeDefined();
    const typed = await service.act({
      context: runContext(),
      resourceId,
      invocationId: newEntityId(),
      action: {
        kind: 'set_text',
        target: {
          observationId: opened.observation.observationId,
          targetRef: field!.ref,
          revision: opened.observation.revision
        },
        text: 'wp09-attach',
        mode: 'replace'
      }
    });
    if ('error' in typed) throw new Error(typed.error.message);
    const read = await service.read({ context: runContext(), resourceId });
    if ('error' in read) throw new Error(read.error.message);
    expect(read.text).toContain('wp09-attach');

    // A download started by the USER in their own tab is never harvested. The
    // user tab is identified by its bootstrap URL marker, never by page order:
    // under multiple CDP connections the ordering is not creation-stable (a
    // probe run once saw pages()[0] as the tab the PROVIDER created — clicking
    // #download-link there would attribute our own download as "foreign").
    await withProbe(async (probe) => {
      const pages = probe.contexts()[0]!.pages();
      expect(pages.length).toBe(2);
      const userTab = pages.find((page) => page.url() === `${site.baseUrl}/?user-tab`);
      expect(userTab, `user tab not found among ${pages.map((page) => page.url())}`).toBeDefined();
      await userTab!.click('#download-link');
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const foreign = await service.files({ context: runContext(), resourceId });
    if ('error' in foreign) throw new Error(foreign.error.message);
    expect(foreign.deliveries).toHaveLength(0);

    // A download in OUR tab is delivered through the same queue discipline.
    const acted = await service.act({
      context: runContext(),
      resourceId,
      invocationId: newEntityId(),
      action: {
        kind: 'activate',
        target: {
          observationId: opened.observation.observationId,
          targetRef: findNode(opened.observation, 'link', 'download report')!.ref,
          revision: opened.observation.revision
        }
      }
    });
    if ('error' in acted) throw new Error(acted.error.message);
    const own = await service.files({ context: runContext(), resourceId });
    if ('error' in own) throw new Error(own.error.message);
    expect(own.deliveries).toHaveLength(1);
    if (own.deliveries[0]!.outcome !== 'delivered')
      throw new Error(`own-tab download not delivered: ${JSON.stringify(own.deliveries[0])}`);

    await service.stop({ resourceId, reason: 'user_stop' });
    hostAlive();
  }, 90_000);

  it('provider.dispose() detaches without killing the user browser (A16)', async () => {
    const opened = await service.open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: runContext(),
      attachRef: 'user-chrome',
      url: `${site.baseUrl}/upload`
    });
    if (!opened.opened) throw new Error(opened.error.message);

    // Host shutdown path: the attached session disposes (our tab + the CDP
    // connection) and the user's browser keeps running with their tabs.
    const disposal = await provider.dispose();
    expect(disposal).toEqual({ disposed: 1, leftovers: 0 });
    hostAlive();
    await withProbe(async (probe) => {
      const urls = probe
        .contexts()[0]!
        .pages()
        .map((page) => page.url());
      expect(
        urls.some((url) => url.includes('/upload')),
        `our tab must be closed, saw ${urls}`
      ).toBe(false);
      expect(urls.some((url) => url === `${site.baseUrl}/?user-tab`)).toBe(true);
    });
  }, 60_000);

  it('refuses an unregistered ref before any resource row exists', async () => {
    const before = (await store.listResourcesByOwner(FAKE_AUTHORITY_ACCOUNT)).length;
    const refused = await service.open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: runContext(),
      attachRef: 'not-registered'
    });
    expect(refused).toMatchObject({
      opened: false,
      error: { code: 'capability_unavailable', recovery: 'reconfigure' }
    });
    expect(refused.opened === false && refused.error.message).toContain('not registered');
    expect((await store.listResourcesByOwner(FAKE_AUTHORITY_ACCOUNT)).length).toBe(before);
  });

  // -- WP12 step 1: the enterprise overlay ------------------------------
  //
  // The enterprise resolver is stubbed at this layer (the unit and PG suites
  // prove its live-membership truth); what ONLY a real host browser can prove
  // is the full service→spec→provider path: an enterprise ref that is NOT in
  // the host config registry opens, connects to the server-resolved URL, and
  // keeps every §10.3 scope guarantee.

  let enterpriseResolve: EnterpriseAttachResolver['resolve'] = async () => ({
    endpoint: null,
    ambiguous: false
  });
  let enterpriseRecheck: EnterpriseAttachResolver['recheck'] = async () => true;

  const enterpriseService = () =>
    new BrowserUseService({
      store,
      provider,
      authority: new InteractionAuthority({ source: new FakeAuthoritySource() }),
      node: { nodeId: newEntityId(), authorityDomain: 'wp12-ent-test' },
      enterpriseAttach: {
        resolve: (input) => enterpriseResolve(input),
        recheck: (input) => enterpriseRecheck(input)
      }
    });

  it('attaches through an enterprise-resolved ref the config registry does not know', async () => {
    expect(provider.registeredAttachRefs()).toEqual(['user-chrome']); // ent-chrome is NOT config
    const consulted: string[] = [];
    enterpriseResolve = async ({ subjectId, ref }) => {
      consulted.push(`${subjectId}:${ref}`);
      return {
        endpoint: { ref, url: hostWs, endpointId: newEntityId(), tenantId: newEntityId() },
        ambiguous: false
      };
    };
    const opened = await enterpriseService().open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: runContext(),
      attachRef: 'ent-chrome',
      url: `${site.baseUrl}/upload`
    });
    if (!opened.opened) throw new Error(opened.error.message);
    expect(consulted).toEqual([`${FAKE_AUTHORITY_ACCOUNT}:ent-chrome`]);
    // Same scope guarantees as a config attach: OUR tab only, one tab listed.
    expect(findNode(opened.observation, 'textbox', 'upload target')).toBeDefined();
    const listed = await enterpriseService().tabs({
      context: runContext(),
      resourceId: opened.resourceId
    });
    if ('error' in listed) throw new Error(listed.error.message);
    expect(listed.tabs).toHaveLength(1);
    await enterpriseService().stop({ resourceId: opened.resourceId, reason: 'user_stop' });
    hostAlive();
  }, 60_000);

  it('A23: membership loss refuses the enterprise ref; personal isolated open still works', async () => {
    // After the leave (enterpriseContextsOfAccount → no contexts): the
    // resolver honestly misses, and the ref is not in the config registry —
    // the open refuses BEFORE any resource row exists.
    enterpriseResolve = async () => ({ endpoint: null, ambiguous: false });
    const before = (await store.listResourcesByOwner(FAKE_AUTHORITY_ACCOUNT)).length;
    const refused = await enterpriseService().open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: runContext(),
      attachRef: 'ent-chrome'
    });
    expect(refused.opened).toBe(false);
    expect(refused.opened === false && refused.error.code).toBe('capability_unavailable');
    expect(refused.opened === false && refused.error.message).toContain('not registered');
    expect((await store.listResourcesByOwner(FAKE_AUTHORITY_ACCOUNT)).length).toBe(before);

    // 个人资源保留: the same account still opens its OWN isolated browser —
    // enterprise membership is additive capability, never identity.
    const isolated = await enterpriseService().open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: runContext()
    });
    if (!isolated.opened) throw new Error(isolated.error.message);
    expect(isolated.binding.providerId).toBe('playwright');
    await enterpriseService().stop({ resourceId: isolated.resourceId, reason: 'user_stop' });
  }, 90_000);

  it('refuses honestly when two enterprises share the ref', async () => {
    enterpriseResolve = async () => ({ endpoint: null, ambiguous: true });
    const refused = await enterpriseService().open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: runContext(),
      attachRef: 'ent-chrome'
    });
    expect(refused.opened).toBe(false);
    expect(refused.opened === false && refused.error.message).toContain(
      'more than one of your enterprises'
    );
  });

  // -- AGENTS.md 企业策略: the use-boundary revocation on the REAL chain ------
  //
  // The registry truth, modeled exactly as the production resolver sees it:
  // one ACTIVE row per ref. Revocation empties the row; a same-ref
  // re-registration is a NEW entity id. The seal on an open resource quotes
  // the row's entity id — so what must hold on a real attached browser:
  // revocation stops act/observe/tabs mid-flight; the OLD binding stays dead
  // after re-registration (a new id never revives it); a fresh open through
  // the new row works; and the user's host browser survives every cleanup.
  it('revocation stops the live enterprise binding; re-registration is a new entity; the host browser survives', async () => {
    const tenantId = newEntityId();
    let activeRow: { endpointId: string } | null = { endpointId: newEntityId() };
    enterpriseResolve = async ({ ref }) =>
      activeRow
        ? {
            endpoint: { ref, url: hostWs, endpointId: activeRow.endpointId, tenantId },
            ambiguous: false
          }
        : { endpoint: null, ambiguous: false };
    enterpriseRecheck = async ({ endpointId }) => activeRow?.endpointId === endpointId;

    const opened = await enterpriseService().open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: runContext(),
      attachRef: 'ent-chrome',
      url: `${site.baseUrl}/`
    });
    if (!opened.opened) throw new Error(opened.error.message);
    const oldRow = activeRow!.endpointId;

    // While the row is live: agent input really lands in the attached page.
    const field = findNode(opened.observation, 'textbox', '姓名');
    expect(field).toBeDefined();
    const typed = await enterpriseService().act({
      context: runContext(),
      resourceId: opened.resourceId,
      invocationId: newEntityId(),
      action: {
        kind: 'set_text',
        target: {
          observationId: opened.observation.observationId,
          targetRef: field!.ref,
          revision: opened.observation.revision
        },
        text: 'before-revoke',
        mode: 'replace'
      }
    });
    if ('error' in typed) throw new Error(typed.error.message);

    // Revoke the endpoint row: every content-bearing face refuses with the
    // authorization answer, BEFORE the driver touches the page again.
    activeRow = null;
    for (const [name, call] of [
      [
        'act',
        () =>
          enterpriseService().act({
            context: runContext(),
            resourceId: opened.resourceId,
            invocationId: newEntityId(),
            action: {
              kind: 'set_text',
              target: {
                observationId: opened.observation.observationId,
                targetRef: field!.ref,
                revision: opened.observation.revision
              },
              text: 'after-revoke',
              mode: 'replace'
            }
          })
      ],
      [
        'observe',
        () =>
          enterpriseService().observe({
            context: runContext(),
            resourceId: opened.resourceId,
            request: { modes: ['dom'] }
          })
      ],
      [
        'tabs',
        () =>
          enterpriseService().tabs({
            context: runContext(),
            resourceId: opened.resourceId
          })
      ]
    ] as const) {
      const result = await call();
      expect(result, `face ${name} must refuse after revocation`).toMatchObject({
        error: { code: 'authorization_revoked', recovery: 'stop' }
      });
    }
    // The refusal was honest all the way to the page: the pre-revoke text
    // survived (the after-revoke set_text never executed).
    const read = await enterpriseService().read({
      context: runContext(),
      resourceId: opened.resourceId
    });
    // read refuses too — the refusal IS the evidence; verify the ledger kept
    // exactly one settled operation (the pre-revoke set_text) and no new one.
    expect('error' in read).toBe(true);
    const operations = await store.listOperations({ resourceId: opened.resourceId });
    expect(operations.filter((operation) => operation.state === 'settled')).toHaveLength(1);

    // Re-registration under the SAME ref is a NEW entity: the old binding
    // stays dead (its seal names the revoked row), a fresh open works.
    activeRow = { endpointId: newEntityId() };
    const oldBindingAct = await enterpriseService().act({
      context: runContext(),
      resourceId: opened.resourceId,
      invocationId: newEntityId(),
      action: {
        kind: 'set_text',
        target: {
          observationId: opened.observation.observationId,
          targetRef: field!.ref,
          revision: opened.observation.revision
        },
        text: 'revived',
        mode: 'replace'
      }
    });
    expect(oldBindingAct).toMatchObject({ error: { code: 'authorization_revoked' } });

    const fresh = await enterpriseService().open({
      scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
      context: runContext(),
      attachRef: 'ent-chrome',
      url: `${site.baseUrl}/`
    });
    if (!fresh.opened) throw new Error(fresh.error.message);
    const freshResource = await store.getResource(fresh.resourceId);
    expect(freshResource?.launchSpec.attachEndpointId).toBe(activeRow.endpointId);
    expect(freshResource?.launchSpec.attachEndpointId).not.toBe(oldRow);

    // Cleanup on BOTH resources — the user's host browser survives it all
    // (detach closes our tab and disconnects; it never kills the browser).
    await enterpriseService().stop({ resourceId: opened.resourceId, reason: 'enterprise_revoked' });
    await enterpriseService().stop({ resourceId: fresh.resourceId, reason: 'user_stop' });
    hostAlive();
  }, 120_000);
});
