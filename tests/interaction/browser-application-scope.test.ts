import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { Page } from 'playwright';
import { newEntityId } from '@keeco/ids';
import { PlaywrightProvider, pinnedPlaywrightVersion } from '@keeco/browser-use-playwright';
import { siteDevService, startSite } from './helpers/browser-site.js';

async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-page-scope-'));
  const site = await startSite();
  const other = await startSite();
  const provider = new PlaywrightProvider({
    launch: {
      rootDir: root,
      headless: true,
      devServices: [siteDevService(site.baseUrl), siteDevService(other.baseUrl)]
    },
    attachments: {
      write: async () => ({ attachmentId: newEntityId() }),
      open: async () => ({ refused: 'not-found' })
    }
  });
  const close = async () => {
    await provider.dispose();
    await site.close();
    await other.close();
    await rm(root, { recursive: true, force: true });
  };
  try {
    const signal = new AbortController().signal;
    const { binding } = await provider.open(
      {
        resourceId: newEntityId(),
        kind: 'browser',
        providerId: 'playwright',
        providerVersion: pinnedPlaywrightVersion(),
        nodeId: newEntityId(),
        launchMode: 'isolated'
      },
      signal
    );
    provider.noteBinding(binding.resourceId, binding);
    await provider.navigate(binding, site.baseUrl + '/windows');
    const page = await provider.borrowApplicationPage(
      binding,
      async () => {},
      async (p) => p as Page
    );
    const select = async (targetPage: Page) => {
      const tab = (await provider.tabs(binding)).find((tab) => tab.url === targetPage.url());
      if (!tab?.target) throw Error('Expected a selectable browser tab');
      const receipt = await provider.act(
        { action: { kind: 'switch_page', target: tab.target } },
        {
          initiator: 'human',
          invocationId: newEntityId(),
          operationId: newEntityId(),
          subjectId: newEntityId(),
          runId: newEntityId(),
          leaseId: newEntityId(),
          binding,
          fence: 0,
          argsDigest: '0'.repeat(64),
          policyRevision: 'test-scope',
          deadline: new Date(Date.now() + 30000).toISOString(),
          grantRef: 'test-scope'
        },
        signal
      );
      expect(receipt.execution).toBe('completed');
    };
    const borrow = <T>(
      work: (page: Page, check: () => Promise<void>) => Promise<T>,
      authority = async () => {}
    ) =>
      provider.borrowApplicationPage(
        binding,
        authority,
        (page, check) => work(page as Page, check),
        { fence: 0, readOnly: true, allowSameOriginPopups: true }
      );
    return { provider, binding, page, site, other, borrow, select, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function popup(page: Page, url: string) {
  const [child] = await Promise.all([
    page.waitForEvent('popup'),
    page.evaluate((url) => {
      window.open(url, '_blank');
    }, url)
  ]);
  await child.waitForLoadState('domcontentloaded');
  return child;
}

it('keeps ordinary application borrows restricted to the original page', async () => {
  const w = await world();
  try {
    await expect(
      w.provider.borrowApplicationPage(
        w.binding,
        async () => {},
        async (page) => {
          await popup(page as Page, w.site.baseUrl + '/detail');
        }
      )
    ).rejects.toThrow('target_changed');
  } finally {
    await w.close();
  }
});

it('follows new same-origin descendants and returns to their opener while capturing', async () => {
  const w = await world();
  try {
    await w.borrow(async (page, check) => {
      const child = await popup(page, w.site.baseUrl + '/detail');
      await check();
      const grandchild = await popup(child, w.site.baseUrl + '/inner');
      await check();
      await grandchild.close();
      await check();
      await child.close();
      await check();
    });
  } finally {
    await w.close();
  }
});

it.each(['unrelated', 'pre-existing popup'] as const)(
  'rejects selecting an %s even after returning to the starting page',
  async (kind) => {
    const w = await world();
    try {
      const outside =
        kind === 'unrelated'
          ? await w.page.context().newPage()
          : await popup(w.page, w.site.baseUrl + '/detail');
      await outside.goto(w.site.baseUrl + '/detail');
      await w.select(w.page);
      await expect(
        w.borrow(async (page, check) => {
          await w.select(outside);
          await w.select(page);
          await check();
        })
      ).rejects.toThrow('target_changed');
    } finally {
      await w.close();
    }
  }
);

it('rejects a popup that navigates across origins even if it navigates back', async () => {
  const w = await world();
  try {
    await expect(
      w.borrow(async (page, check) => {
        const child = await popup(page, w.site.baseUrl + '/detail');
        await check();
        await child.goto(w.other.baseUrl + '/detail');
        await child.goto(w.site.baseUrl + '/detail');
        await check();
      })
    ).rejects.toThrow('target_changed');
  } finally {
    await w.close();
  }
});

it.each(['authorization', 'closed page', 'activation'] as const)(
  'still rejects lost %s while following popups',
  async (loss) => {
    const w = await world();
    let revoked = false;
    try {
      await expect(
        w.borrow(
          async (page, check) => {
            await popup(page, w.site.baseUrl + '/detail');
            await check();
            if (loss === 'authorization') revoked = true;
            else if (loss === 'closed page') await page.close();
            else
              w.provider.noteBinding(w.binding.resourceId, {
                activationId: newEntityId(),
                generation: 2
              });
            await check();
          },
          async () => {
            if (revoked) throw Error('authorization_revoked');
          }
        )
      ).rejects.toThrow(loss === 'authorization' ? 'authorization_revoked' : 'target_changed');
    } finally {
      await w.close();
    }
  }
);
