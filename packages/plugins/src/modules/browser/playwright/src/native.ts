import type { Page } from 'playwright';
import {
  nativeBrowserOpenedSchema,
  nativeBrowserGrantSchema,
  type NativeBrowserPort
} from '@keeco/contracts';
import { EgressPolicy } from './egress.js';
import type { BrowserSession, LaunchOptions } from './launch.js';

/** Keep the existing driver/target registry, replacing only process ownership.
 * connectOverCDP attaches to the host's existing page; never create a mirror. */
export async function openNativeBrowser(input: {
  resourceId: string;
  activationId: string;
  host: NativeBrowserPort;
  options: LaunchOptions;
  signal: AbortSignal;
}): Promise<BrowserSession> {
  const { resourceId, activationId, host, signal } = input;
  const { chromium } = await import('playwright');
  signal.throwIfAborted();
  const close = () => host.request({ action: 'close', resourceId, activationId });
  const opened = nativeBrowserOpenedSchema.parse(
    await host.request({
      action: 'open',
      resourceId,
      activationId,
      ...(input.options.allowPublicNetwork === undefined
        ? {}
        : { allowPublicNetwork: input.options.allowPublicNetwork }),
      ...(input.options.devServices ? { devServices: [...input.options.devServices] } : {})
    })
  );
  let browser: Awaited<ReturnType<typeof chromium.connectOverCDP>> | undefined;
  try {
    signal.throwIfAborted();
    browser = await chromium.connectOverCDP(opened.endpoint, {
      timeout: input.options.closeTimeoutMs ?? 30_000,
      isLocal: true
    });
    signal.throwIfAborted();
    const context = browser.contexts()[0];
    const page = context?.pages()[0];
    if (!context || !page || context.pages().length !== 1)
      throw Error('native_browser_page_missing');
    await new EgressPolicy({
      ...(input.options.devServices ? { devServices: input.options.devServices } : {}),
      ...(input.options.allowPublicNetwork === undefined
        ? {}
        : { allowPublicNetwork: input.options.allowPublicNetwork })
    }).install(context);
    const select = async (selected: Page) => {
      const cdp = await context.newCDPSession(selected);
      try {
        const { targetInfo } = await cdp.send('Target.getTargetInfo');
        await host.request({
          action: 'select',
          resourceId,
          activationId,
          targetId: targetInfo.targetId
        });
      } finally {
        await cdp.detach().catch(() => {});
      }
    };
    return {
      resourceId,
      activationId,
      context,
      page,
      native: {
        audible: async (selected) => {
          const cdp = await context.newCDPSession(selected);
          try {
            const { targetInfo } = await cdp.send('Target.getTargetInfo');
            return (
              (await host.request({
                action: 'audible',
                resourceId,
                activationId,
                targetId: targetInfo.targetId
              })) === true
            );
          } finally {
            await cdp.detach().catch(() => {});
          }
        },
        select,
        suspendInput: async () => {
          await host.request({ action: 'suspend-input', resourceId, activationId });
        },
        resize: async (width, height) => {
          await host.request({ action: 'resize', resourceId, activationId, width, height });
        },
        inhibit: async () => {
          await host.request({ action: 'inhibit', resourceId });
        },
        grant: async (interactive, expiresAt) =>
          nativeBrowserGrantSchema.parse(
            await host.request({
              action: 'grant',
              resourceId,
              activationId,
              interactive,
              expiresAt
            })
          )
      },
      async dispose() {
        await browser?.close().catch(() => {});
        try {
          await close();
          return { cleanedUp: true, leftovers: [] };
        } catch {
          return { cleanedUp: false, leftovers: [{ kind: 'browser', ref: resourceId }] };
        }
      }
    };
  } catch (error) {
    await browser?.close().catch(() => {});
    await close().catch(() => {});
    throw error;
  }
}
