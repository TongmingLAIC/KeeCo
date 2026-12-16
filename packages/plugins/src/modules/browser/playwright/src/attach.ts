/**
 * Host-registered CDP attach — connect to a browser the
 * OPERATOR registered in config, never a URL from a model or client.
 *
 * Scope by construction: the session creates ONE new tab in the attached
 * browser and the provider's target registry / diagnostics / download queue
 * are built on that page alone — other tabs of the user's browser are never
 * observed, listed or harvested (P3 "不泄露其他 tab"). The shared context is
 * left untouched: no egress routing is installed (context-level routing would
 * hijack the user's own tabs), so the operator registering the endpoint
 * vouches for that browser — attach is the documented advanced entry.
 *
 * Detach semantics: dispose closes the tab this session created and
 * disconnects the CDP connection. The original browser process, its profile
 * and every pre-existing tab survive — `browser.close()` on a CDP connection
 * disconnects, it never kills the host process.
 */

import type { BrowserContext, Page } from 'playwright';
import type { BrowserSession } from './launch.js';

/** One operator-registered attach target. The ref is all a model may quote. */
export interface AttachEndpoint {
  readonly ref: string;
  readonly url: string;
}

export interface AttachOptions {
  /** Host-registered endpoints (config browserUse.attachEndpoints). */
  readonly endpoints?: readonly AttachEndpoint[];
  /** CDP connect timeout; the launch close grace is a sane default. */
  readonly connectTimeoutMs?: number;
}

export interface AttachedSession extends BrowserSession {
  readonly endpoint: AttachEndpoint;
  readonly context: BrowserContext;
  readonly page: Page;
}

/** Exact-ref resolution — no prefix, wildcard or fuzzy matching, ever. */
export function resolveAttachEndpoint(
  ref: string,
  registered: readonly AttachEndpoint[] | undefined
): AttachEndpoint | undefined {
  return registered?.find((endpoint) => endpoint.ref === ref);
}

/**
 * Attach to a registered browser and create this resource's tab. The session
 * owns exactly that tab; dispose is a detach, not a shutdown.
 */
export async function attachRegisteredBrowser(input: {
  resourceId: string;
  activationId: string;
  endpoint: AttachEndpoint;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<AttachedSession> {
  const { chromium } = await import('playwright');
  input.signal?.throwIfAborted();
  const browser = await chromium.connectOverCDP(input.endpoint.url, {
    timeout: input.timeoutMs ?? 30_000
  });
  const context = browser.contexts()[0];
  if (!context) {
    // Disconnect before refusing — never leave a dangling connection.
    await browser.close().catch(() => undefined);
    throw new Error(
      `capability_unavailable: attached browser at ${input.endpoint.ref} exposes no default context`
    );
  }
  input.signal?.throwIfAborted();
  const page = await context.newPage();

  const session: AttachedSession = {
    resourceId: input.resourceId,
    activationId: input.activationId,
    endpoint: input.endpoint,
    context,
    page,
    async dispose() {
      const leftovers: Array<{ kind: string; ref: string }> = [];
      let cleanedUp = true;
      // Our own tab only. A tab the user already closed is success, not a leak.
      try {
        await page.close({ reason: 'keeco-resource-detach' });
      } catch {
        // The tab vanishing before detach is fine; only the disconnect matters.
      }
      try {
        // CDP-connection close = disconnect. The host browser keeps running.
        await browser.close();
      } catch {
        cleanedUp = false;
        leftovers.push({ kind: 'connection', ref: `cdp:${input.endpoint.ref}` });
      }
      return { cleanedUp, leftovers };
    }
  };
  return session;
}
