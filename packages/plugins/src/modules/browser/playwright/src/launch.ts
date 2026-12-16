/**
 * Isolated browser launch — one resource, one browser
 * process, one dedicated profile and download staging directory.
 *
 * The resource identity dictates every path: profiles/<resourceId>,
 * downloads/<resourceId> under the operator-configured root. Nothing from a
 * model or client ever reaches the command line — the launch arguments are
 * fixed here and the Chromium build comes from the pinned Playwright install.
 * Attaching to a host-registered browser is a separate path (attach.ts, §10.3).
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserContext, CDPSession, Page } from 'playwright';
import { EgressPolicy, type DevServiceMapping } from './egress.js';

/** Fixed launch configuration; the only place browser args are decided. */
export interface LaunchOptions {
  readonly allowPublicNetwork?: boolean;
  /** Root for per-resource profiles and download staging. */
  readonly rootDir: string;
  readonly headless?: boolean;
  readonly viewport?: { width: number; height: number };
  /** Explicit project dev-service ports allowed on loopback. */
  readonly devServices?: readonly DevServiceMapping[];
  /** Browser close grace before SIGKILL-equivalent context destruction. */
  readonly closeTimeoutMs?: number;
}

/**
 * One live driver session's process-facing surface — what the provider keeps
 * per resource. Isolated launches (below) and host-registered attaches
 * (attach.ts) both satisfy this; their dispose semantics differ and are the
 * whole point of the split: an isolated session OWNS its browser process and
 * profile, an attached session owns neither and only disconnects.
 */
export interface BrowserSession {
  readonly resourceId: string;
  readonly activationId: string;
  readonly context: BrowserContext;
  readonly page: Page;
  readonly backgroundWindows?: boolean;
  readonly native?: {
    audible(page: Page): Promise<boolean>;
    select(page: Page): Promise<void>;
    inhibit(): Promise<void>;
    suspendInput(): Promise<void>;
    resize(width: number, height: number): Promise<void>;
    grant(
      interactive: boolean,
      expiresAt: number
    ): Promise<import('@keeco/contracts').NativeBrowserGrant>;
  };
  dispose(): Promise<{ cleanedUp: boolean; leftovers: Array<{ kind: string; ref: string }> }>;
}

export interface LaunchedSession extends BrowserSession {
  /** First page of the persistent context (the initial tab). */
  readonly profileDir: string;
  readonly downloadsDir: string;
  readonly egress: EgressPolicy;
}

const CHROMIUM_LAUNCH_ARGS: readonly string[] = [
  // Deterministic automation surface: no first-run, no session-restore,
  // no background networking beyond the page's own requests.
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-extensions',
  '--disable-features:Translate,MediaRouter,AcceptCHFrame',
  '--no-first-run',
  '--disable-session-crashed-bubble',
  '--disable-popup-blocking'
];

/** Minimize only this owned headless target's native window. Chromium still
 * renders the page, processes input and streams frames through CDP. */
export async function minimizeHeadlessWindow(cdp: CDPSession, newlyOpened = false) {
  const { windowId, bounds } = await cdp.send('Browser.getWindowForTarget');
  if (bounds.windowState === 'minimized') {
    if (!newlyOpened) return;
    // A popup can activate an already minimized window. Sending the same
    // bounds again does not clear its native key-window state on macOS.
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  }
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
}

async function backgroundWindow(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await minimizeHeadlessWindow(cdp, true);
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/**
 * Launch the isolated browser for one activation. The session registry keyed
 * by activation identity is kept by the provider, not here — this function
 * only creates and owns one session's lifetime.
 */
export async function launchIsolatedBrowser(input: {
  resourceId: string;
  activationId: string;
  options: LaunchOptions;
  signal?: AbortSignal;
}): Promise<LaunchedSession> {
  const { chromium } = await import('playwright');
  input.signal?.throwIfAborted();
  const profileDir = join(input.options.rootDir, 'profiles', input.resourceId);
  const downloadsDir = join(input.options.rootDir, 'downloads', input.resourceId);
  const egress = new EgressPolicy({
    ...(input.options.devServices === undefined ? {} : { devServices: input.options.devServices }),
    ...(input.options.allowPublicNetwork === undefined
      ? {}
      : { allowPublicNetwork: input.options.allowPublicNetwork })
  });

  const headless = input.options.headless ?? true;
  const backgroundWindows = headless && process.platform === 'darwin';
  const context = await chromium.launchPersistentContext(profileDir, {
    headless,
    // The macOS headless shell takes system-wide Secure Event Input when a
    // background password field has focus. The pinned full browser's headless
    // mode keeps that focus local to the streamed page.
    ...(backgroundWindows ? { channel: 'chromium' } : {}),
    ...(input.options.allowPublicNetwork === false ? { serviceWorkers: 'block' as const } : {}),
    acceptDownloads: true,
    viewport: input.options.viewport ?? { width: 1280, height: 800 },
    downloadsPath: downloadsDir,
    args: [
      ...CHROMIUM_LAUNCH_ARGS,
      ...(input.options.allowPublicNetwork === false
        ? ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp']
        : [])
    ],
    timeout: input.options.closeTimeoutMs ?? 30_000
  });
  try {
    await egress.install(context);
  } catch (error) {
    await context.close().catch(() => undefined);
    throw error;
  }
  const page = context.pages()[0] ?? (await context.newPage());
  if (backgroundWindows) {
    try {
      await backgroundWindow(page);
      context.on('page', (popup) => {
        // Pages are allowed to close immediately after opening.
        void backgroundWindow(popup).catch(() => {});
      });
    } catch (error) {
      await context.close().catch(() => {});
      throw error;
    }
  }

  const session: LaunchedSession = {
    resourceId: input.resourceId,
    activationId: input.activationId,
    context,
    page,
    backgroundWindows,
    profileDir,
    downloadsDir,
    egress,
    async dispose() {
      const leftovers: Array<{ kind: string; ref: string }> = [];
      let cleanedUp = true;
      try {
        await context.close({ reason: 'keeco-resource-close' });
      } catch {
        cleanedUp = false;
        leftovers.push({ kind: 'process', ref: `browser:${input.resourceId}` });
      }
      for (const dir of [downloadsDir, profileDir]) {
        try {
          await rm(dir, { recursive: true, force: true, maxRetries: 2 });
        } catch {
          cleanedUp = false;
          leftovers.push({ kind: 'profile', ref: dir });
        }
      }
      return { cleanedUp, leftovers };
    }
  };
  return session;
}

/** Fresh scratch directory helper for upload staging outside any profile. */
export async function newUploadStagingDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'keeco-browser-upload-'));
}
