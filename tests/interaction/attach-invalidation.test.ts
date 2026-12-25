import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright';
import { newEntityId } from '@keeco/ids';
import { InMemoryInteractionStore, InteractionAuthority } from '@keeco/interaction-runtime';
import { PlaywrightProvider, type SessionChange } from '@keeco/browser-use-playwright';
import { BrowserUseService, type RunContext } from '@keeco/browser-use';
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
 * WP09 attach invalidation — when the user closes the tab an
 * attached resource owns, or the whole host browser goes away, every
 * reference into that session must die HONESTLY: the provider reports the
 * session stopped (frame source detaches), observe/act refuse as
 * target_changed/reobserve instead of driving a dead target or hanging, and a
 * re-open provisions a fresh tab in the still-running host browser. The user
 * closing the browser is the user's right — nothing we run may kill it, and
 * nothing of theirs may leak out with the dying session.
 */

const chromiumReady = existsSync(chromium.executablePath());

/** The pw-default flag set the pinned 156/1.64 pair needs to be attachable. */
const HOST_FLAGS = [
  '--headless',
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
  '--use-mock-keychain'
];

interface AttachHost {
  wsUrl: string;
  alive(): boolean;
  close(): Promise<void>;
}

/**
 * A stand-in user browser: about:blank startup + pw flags (see the WP09
 * ledger for the pinned-stack connectOverCDP quirk), one pre-existing tab
 * steered to the synthetic site through a bootstrap probe.
 */
async function startAttachHost(site: SyntheticSite, dataDir: string): Promise<AttachHost> {
  const host = spawn(
    chromium.executablePath(),
    [
      ...(process.env.KEECO_TEST_CHROMIUM_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
      '--remote-debugging-port=0',
      `--user-data-dir=${dataDir}`,
      ...HOST_FLAGS,
      'about:blank'
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  const wsUrl = await new Promise<string>((resolve, reject) => {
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
      reject(new Error(`host browser exited during startup (${code ?? signal}): ${buffer.trim()}`));
    });
  });
  const bootstrap = await chromium.connectOverCDP(wsUrl, { timeout: 30_000 });
  try {
    await bootstrap.contexts()[0]!.pages()[0]!.goto(`${site.baseUrl}/`);
  } finally {
    await bootstrap.close();
  }
  return {
    wsUrl,
    alive: () => {
      try {
        process.kill(host.pid!, 0);
        return true;
      } catch {
        return false;
      }
    },
    close: async () => {
      host.kill();
      await new Promise<void>((resolve) => {
        if (host.exitCode !== null) resolve();
        else host.on('exit', () => resolve());
      });
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}

/** Poll until the condition holds (lifecycle events are async by design). */
async function until(condition: () => boolean, timeoutMs = 8_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition timeout');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe.skipIf(!chromiumReady)('WP09 attach invalidation (real host browser)', () => {
  let site: SyntheticSite;
  let launchRoot: string;

  const runContext = (): RunContext => ({
    runId: newEntityId(),
    subjectId: FAKE_AUTHORITY_ACCOUNT,
    policyRevision: 'policy-wp09i',
    grantRef: 'grant-wp09i'
  });

  function compose(hostWs: string): { provider: PlaywrightProvider; service: BrowserUseService } {
    const provider = new PlaywrightProvider({
      launch: { rootDir: launchRoot },
      attachments: new MemoryAttachments(),
      attach: { endpoints: [{ ref: 'user-chrome', url: hostWs }] }
    });
    const service = new BrowserUseService({
      store: new InMemoryInteractionStore(),
      provider,
      authority: new InteractionAuthority({ source: new FakeAuthoritySource() }),
      node: { nodeId: newEntityId(), authorityDomain: 'wp09i-test' }
    });
    return { provider, service };
  }

  beforeAll(async () => {
    site = await startSite();
    launchRoot = await mkLaunchRoot();
  });

  afterAll(async () => {
    await rmLaunchRoot(launchRoot);
    await site.close();
  });

  it('user closing OUR tab invalidates the session honestly; re-open provisions a fresh tab', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'keeco-wp09i-a-'));
    const host = await startAttachHost(site, dataDir);
    try {
      const { provider, service } = compose(host.wsUrl);
      const changes: SessionChange[] = [];
      provider.onSessionChange((change) => changes.push(change));
      const castHandles: Array<{ stop(): Promise<void> }> = [];

      const opened = await service.open({
        scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
        context: runContext(),
        attachRef: 'user-chrome',
        url: `${site.baseUrl}/upload`
      });
      if (!opened.opened) throw new Error(opened.error.message);
      expect(changes.filter((c) => c.kind === 'started')).toHaveLength(1);
      // A live cast exists for the live session.
      const cast = await provider.startScreencast(opened.resourceId, () => undefined);
      expect(cast).not.toBeNull();
      castHandles.push(cast!);

      // The USER closes our tab through their own connection.
      const probe = await chromium.connectOverCDP(host.wsUrl);
      try {
        const our = probe
          .contexts()[0]!
          .pages()
          .find((page) => page.url().includes('/upload'));
        expect(our).toBeDefined();
        await our!.close();
      } finally {
        await probe.close();
      }

      // The session dies NOW: lifecycle event first, then honest refusals.
      await until(() =>
        changes.some((c) => c.resourceId === opened.resourceId && c.kind === 'stopped')
      );
      expect(provider.sessionCount()).toBe(0);
      expect(await provider.startScreencast(opened.resourceId, () => undefined)).toBeNull();

      const observed = await service.observe({
        context: runContext(),
        resourceId: opened.resourceId,
        request: { modes: ['dom'] }
      });
      expect(observed).toMatchObject({
        error: { code: 'target_changed', recovery: 'reobserve' }
      });
      // act settles through the operation ledger as a refused receipt — the
      // action never reached a browser, so the effect is honestly 'none'
      // (a thrown error here is reserved for the A09 crash window).
      const acted = await service.act({
        context: runContext(),
        resourceId: opened.resourceId,
        invocationId: newEntityId(),
        action: {
          kind: 'activate',
          target: {
            observationId: opened.observation.observationId,
            targetRef: 'dom:any',
            revision: opened.observation.revision
          }
        }
      });
      expect(acted).toMatchObject({
        receipt: { execution: 'rejected', effect: 'none', errorCode: 'target_changed' }
      });

      // Re-open provisions a FRESH resource (restart = new row, WP03): one
      // stopped for the dead one, one started for the new tab, the user's own
      // tab and the host browser untouched throughout.
      const reopened = await service.open({
        scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
        context: runContext(),
        attachRef: 'user-chrome',
        url: `${site.baseUrl}/upload`
      });
      if (!reopened.opened) throw new Error(reopened.error.message);
      expect(reopened.resourceId).not.toBe(opened.resourceId);
      expect(
        changes.filter((c) => c.resourceId === opened.resourceId && c.kind === 'stopped')
      ).toHaveLength(1);
      expect(
        changes.filter((c) => c.resourceId === reopened.resourceId && c.kind === 'started')
      ).toHaveLength(1);
      expect(provider.sessionCount()).toBe(1);
      expect(host.alive()).toBe(true);

      const stop = await service.stop({ resourceId: reopened.resourceId, reason: 'user_stop' });
      if ('error' in stop) throw new Error(stop.error.message);
      expect(stop.close.closed).toBe(true);
      expect(host.alive()).toBe(true);
      for (const handle of castHandles) await handle.stop().catch(() => undefined);
    } finally {
      await host.close();
    }
  }, 90_000);

  it('the host browser dying invalidates the session; nothing of ours survives to leak', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'keeco-wp09i-b-'));
    const host = await startAttachHost(site, dataDir);
    try {
      const { provider, service } = compose(host.wsUrl);
      const changes: SessionChange[] = [];
      provider.onSessionChange((change) => changes.push(change));

      const opened = await service.open({
        scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
        context: runContext(),
        attachRef: 'user-chrome',
        url: `${site.baseUrl}/upload`
      });
      if (!opened.opened) throw new Error(opened.error.message);

      // The user kills their own browser — nothing we control does this.
      await host.close();
      await until(() => !host.alive());
      await until(() =>
        changes.some((c) => c.resourceId === opened.resourceId && c.kind === 'stopped')
      );

      expect(provider.sessionCount()).toBe(0);
      const observed = await service.observe({
        context: runContext(),
        resourceId: opened.resourceId,
        request: { modes: ['dom'] }
      });
      expect(observed).toMatchObject({ error: { code: 'target_changed', recovery: 'reobserve' } });

      // Host-shutdown disposal has nothing left to dispose (no phantom
      // processes, no leftover connections) and closing the dead resource is
      // an honest no-live-session receipt.
      expect(await provider.dispose()).toEqual({ disposed: 0, leftovers: 0 });
      const stop = await service.stop({ resourceId: opened.resourceId, reason: 'user_stop' });
      if ('error' in stop) throw new Error(stop.error.message);
      expect(stop.close.closed).toBe(true);
      expect(stop.close.leftovers).toEqual([]);
    } finally {
      await host.close();
    }
  }, 90_000);
});
