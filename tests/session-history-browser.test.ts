import { chromium, type Browser, type Page } from 'playwright';
import { resolve } from 'node:path';
import { build } from 'vite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { SessionItemView } from '@keeco/contracts';
import { hydrateSessionItems } from '@keeco/execution-plane/portable';
import { projectSessionProcess } from '@keeco/session/process-projection';
import { projectSessionFixture } from '../src/client/shared/test/session-process.js';
import { deferred } from './helpers/resource-deferred.js';

let browser: Browser;
const origin = 'http://history.test';
const assets = new Map<string, { contentType: string; body: string | Buffer }>();
let html: string;

beforeAll(async () => {
  const entry = resolve('tests/fixtures/session-history-browser.tsx');
  const built = await build({
    root: resolve('src/client'),
    configFile: resolve('src/client/vite.config.ts'),
    publicDir: false,
    logLevel: 'error',
    build: {
      write: false,
      emptyOutDir: false,
      minify: false,
      cssCodeSplit: false,
      rollupOptions: { input: entry }
    }
  });
  let script: string | undefined;
  const styles: string[] = [];
  for (const output of Array.isArray(built) ? built : [built]) {
    if (!('output' in output)) throw new Error('Expected built history fixture');
    for (const file of output.output) {
      const path = `/${file.fileName}`;
      if (file.type === 'chunk') {
        assets.set(path, { contentType: 'text/javascript', body: file.code });
        if (file.isEntry && file.facadeModuleId === entry) script = path;
      } else if (path.endsWith('.css')) {
        assets.set(path, { contentType: 'text/css', body: Buffer.from(file.source) });
        styles.push(`<link rel="stylesheet" href="${path}">`);
      }
    }
  }
  if (!script) throw new Error('History fixture entry was not emitted');
  html = `<!doctype html><meta charset="utf-8"><style>body{margin:0}.sess-root{--keeco-font-content:16px}</style>${styles.join('')}<div id="root"></div><script type="module" src="${script}"></script>`;
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

const at = '2026-11-28T00:00:00Z';
const session = {
  id: 'history',
  title: '长会话测试',
  lifecycle: 'open',
  revision: 1,
  policyRevision: 1,
  controlRevision: 0,
  stopEpoch: 0,
  mainRunId: null,
  createdAt: at,
  updatedAt: at
};

function historyRows() {
  const rows: SessionItemView[] = [];
  const append = (itemId: string, kind: SessionItemView['kind'], payload: unknown) => {
    rows.push({
      itemId,
      kind,
      sessionId: session.id,
      parentItemId: null,
      revision: 1,
      throughCursor: String(rows.length + 1),
      audience: 'members',
      payload
    });
  };
  return { rows, append };
}

function transcript() {
  const { rows, append } = historyRows();
  for (let round = 1; round <= 90; round++) {
    const runId = `run:${round}`;
    append(`input:${round}`, 'user_message', { text: `第 ${round} 轮问题`, inputSeq: round });
    const steps = round === 90 ? 95 : 2;
    for (let step = 0; step < steps; step++) {
      append(`tool:${round}:${step}`, 'call', {
        runId,
        inputSeq: round,
        status: 'succeeded',
        kind: 'tool',
        name: 'read_file',
        output: { text: `步骤 ${step} 结果：${'文件检查结果 '.repeat(20)}` }
      });
    }
    append(`reply:${round}`, 'agent_message', {
      runId,
      inputSeq: round,
      phase: 'final_answer',
      text: `第 ${round} 轮回复\n\n${'这是用于验证真实换行的历史正文。'.repeat(8)}\n\n- 检查记录\n- 汇总结果`
    });
    append(`settled:${round}`, 'agent_message', {
      runId,
      inputSeq: round,
      lastEventType: 'run.settled',
      status: 'succeeded',
      resultItemId: `reply:${round}`
    });
  }
  return projectSessionFixture(rows);
}

async function openHistory(page: Page, alignPages = true, rows = transcript()) {
  const reads: { end: number; start: number; bytes: number; firstRoundComplete: boolean }[] = [];
  let hold: { requested: () => void; released: Promise<void> } | undefined;
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    const asset = assets.get(url.pathname);
    if (asset) return route.fulfill(asset);
    if (url.pathname.endsWith('/items')) {
      const end = Math.min(
        Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER) - 1,
        rows.length
      );
      const limit = Number(url.searchParams.get('limit'));
      let start = Math.max(end - limit, 0);
      if (alignPages && url.searchParams.get('roundBoundary') === '1') {
        const floor = Math.max(0, end - Math.max(limit, 200));
        while (start > floor && rows[start]?.kind !== 'user_message') start--;
      }
      reads.push({
        end,
        start,
        bytes: end - start,
        firstRoundComplete: rows.slice(start, end).some((row) => row.itemId === 'input:90')
      });
      if (hold && end < rows.length) {
        const gate = hold;
        hold = undefined;
        gate.requested();
        await gate.released;
      }
      return route.fulfill({
        json: {
          items: rows.slice(start, end),
          before: start + 1,
          hasMore: start > 0,
          through: rows.length,
          policyRevision: 1
        }
      });
    }
    if (url.pathname.endsWith('/events'))
      return route.fulfill({ contentType: 'text/event-stream', body: ': fixture heartbeat\n\n' });
    if (url.pathname.endsWith('/sessions/history'))
      return route.fulfill({
        json: { session, role: 'owner', liveRun: null, inputs: [], eventHead: rows.length }
      });
    return route.fulfill({ json: [] });
  });
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
  return {
    reads,
    holdOlder() {
      const released = deferred<void>();
      let requested = false;
      hold = {
        requested: () => {
          requested = true;
        },
        released: released.promise
      };
      return { requested: () => requested, release: () => released.resolve() };
    }
  };
}

it('opens mobile reply actions on a long press without overlapping tap targets', async () => {
  const { rows, append } = historyRows();
  const run = { runId: 'run:1', inputSeq: 1, status: 'succeeded' };
  append('input:1', 'user_message', { inputSeq: 1, text: '整理记录' });
  append('reply:1', 'agent_message', { ...run, phase: 'final_answer', text: '已整理记录。' });
  append('settled:1', 'agent_message', {
    ...run,
    lastEventType: 'run.settled',
    resultItemId: 'reply:1'
  });
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    locale: 'zh-CN'
  });
  try {
    await openHistory(page, true, projectSessionFixture(rows));
    const actions = page.getByRole('group', { name: '回复操作' });
    const copyButton = actions.getByRole('button', { name: '复制回复' });
    const bubble = page.locator('.sess-turn .sess-message-bubble');
    await bubble.waitFor();
    await page.evaluate(() => document.fonts.ready);
    expect(await copyButton.isVisible()).toBe(false);
    const answer = (await bubble.boundingBox())!;
    await page.mouse.move(answer.x + answer.width / 2, answer.y + answer.height / 2);
    await page.mouse.down();
    await copyButton.waitFor();
    await page.mouse.up();
    // The buttons grow from nothing when they open.
    await expect
      .poll(async () => (await copyButton.boundingBox())!.width)
      .toBeGreaterThanOrEqual(40);
    const copy = (await copyButton.boundingBox())!;
    const like = (await actions.getByRole('button', { name: '点赞' }).boundingBox())!;
    expect(Math.min(copy.height, like.width, like.height)).toBeGreaterThanOrEqual(40);
    expect(like.x).toBeGreaterThanOrEqual(copy.x + copy.width);
    expect(copy.x).toBeGreaterThanOrEqual(0);
    expect(like.x + like.width).toBeLessThanOrEqual(390);
    await page.waitForTimeout(300);
    expect(await copyButton.isVisible()).toBe(true);
  } finally {
    await page.close();
  }
});

it.each([920, 390])('opens a persisted catalog lookup after reload at %i pixels', async (width) => {
  const { rows, append } = historyRows();
  const run = { runId: 'run:1', inputSeq: 1, status: 'succeeded' };
  append('input:1', 'user_message', { inputSeq: 1, text: '生成演示稿' });
  append('model:1', 'call', {
    ...run,
    tool: 'model.generate',
    detail: JSON.stringify({ usage: { reasoningTokens: 375 } })
  });
  append('catalog:1', 'call', {
    ...run,
    tool: 'catalog.search',
    conversation: {
      ...run,
      version: 1,
      kind: 'tool',
      role: 'progress',
      title: 'catalog.search',
      visibility: 'trajectory'
    },
    detail: JSON.stringify({
      parameters: { query: 'PPT 模板' },
      output: { items: [], unavailableSources: ['catalog'], nextAction: 'internal.instructions' }
    })
  });
  append('reply:1', 'agent_message', { ...run, phase: 'final_answer', text: '未找到模板' });
  append('settled:1', 'agent_message', {
    ...run,
    lastEventType: 'run.settled',
    resultItemId: 'reply:1'
  });
  const page = await browser.newPage({ viewport: { width, height: 680 }, locale: 'zh-CN' });
  try {
    await openHistory(page, true, projectSessionFixture(rows));
    for (const load of ['open', 'reload']) {
      if (load === 'reload') await page.reload();
      const process = page.locator('[data-turn-process]');
      await expect.poll(() => process.textContent({ timeout: 2500 })).toContain('思考 375 tokens');
      if ((await process.getAttribute('aria-expanded')) === 'false') await process.click();
      await page
        .getByRole('button', { name: /PPT 模板.*能力目录暂不可用/ })
        .click({ timeout: 3000 });
      expect(await page.locator('.sess-turn').innerText()).not.toContain('internal.instructions');
    }
  } finally {
    await page.close();
  }
});

it('shows one copy per legacy reply after opening and reloading a web session', async () => {
  const { rows, append } = historyRows();
  const text = '你好！有什么我可以帮你的吗？';
  for (const seq of [1, 2, 3]) {
    const runId = 'run-' + seq;
    const receiptId = `message:${runId}:call`;
    const receipt = { runId, sourceInputSeq: seq, status: 'succeeded', outputLength: text.length };
    // The window starts at a settlement, followed by a historical and a newly linked full turn.
    if (seq > 1) {
      append('question-' + seq, 'user_message', { inputSeq: seq, text: '你好' });
      append(receiptId, 'agent_message', {
        ...receipt,
        callId: 'call',
        lastEventType: 'agent.message.committed'
      });
    }
    append('run:' + runId, 'agent_message', {
      ...receipt,
      lastEventType: 'run.settled',
      ...(seq === 2 ? {} : { resultItemId: receiptId })
    });
  }
  // Persist the host's original checkpoints, including the old settlement without a reference.
  const stored = rows.map((item) => ({
    ...item,
    payload: { ...(item.payload as object), conversation: projectSessionProcess(item) }
  }));
  const items = await hydrateSessionItems({ tenantId: 'tenant' }, stored, {
    runs: {
      getRun: async (id) => ({
        id,
        tenantId: 'tenant',
        input: { sessionContext: { sessionId: session.id } },
        status: 'succeeded',
        output: text,
        failure: null
      }),
      listCalls: async (id) => [
        {
          id: 'call',
          kind: 'model',
          status: 'succeeded',
          error: null,
          idempotencyKey: `${id}:model:g1:0`,
          result: { content: text, toolCalls: [] }
        }
      ]
    },
    ledger: { loadCorrelations: async () => [] },
    admission: { getInput: async () => null },
    resources: { getSurface: async () => null },
    runBelongsToSession: async () => false
  });
  const page = await browser.newPage();
  try {
    await openHistory(page, true, items);
    for (const load of ['open', 'reload']) {
      if (load === 'reload') await page.reload();
      const replies = page.locator('.sess-turn .sess-message[data-role="agent"]');
      await expect.poll(() => replies.allTextContents()).toEqual([text, text, text]);
      expect(
        await replies.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-item-id')))
      ).toEqual(['run:run-1', 'run:run-2', 'message:run-3:call']);
    }
    await page.locator('.sess-turn').first().hover();
    const feedback = page.waitForRequest((request) => request.url().endsWith('/feedback'));
    await page.getByRole('button', { name: '点赞', exact: true }).first().click();
    expect(decodeURIComponent(new URL((await feedback).url()).pathname)).toContain(
      '/items/message:run-1:call/feedback'
    );
  } finally {
    await page.close();
  }
});

it.each([false, true])(
  'shows a complete latest round with round-aligned pages %s',
  async (alignPages) => {
    const page = await browser.newPage({ viewport: { width: 1120, height: 680 }, locale: 'zh-CN' });
    try {
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      page.on('response', (response) => {
        if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
      });
      const { reads } = await openHistory(page, alignPages);
      const latest = page.locator('[data-timeline-anchor="input:90"]');
      await latest.waitFor({ timeout: 25_000 }).catch(async (error: Error) => {
        const body = (
          (await page
            .locator('body')
            .textContent({ timeout: 1000 })
            .catch(() => '')) ?? ''
        ).slice(0, 300);
        throw new Error(
          `${error.message}\n${errors.join('\n')}\nItem reads: ${reads.length}\n${body}`
        );
      });
      const bounds = await latest.evaluate((round) => {
        const parent = round.closest('.sess-scroll')!.getBoundingClientRect();
        const child = round.getBoundingClientRect();
        return { top: child.top - parent.top, bottom: parent.bottom - child.bottom };
      });
      const requestsToQuestion = reads.findIndex((read) => read.firstRoundComplete) + 1;
      console.info('history first viewport', { alignPages, requestsToQuestion, ...bounds });
      expect(requestsToQuestion).toBe(alignPages ? 1 : 3);
      if (alignPages) {
        // Round 90 is 1 question + 95 tool steps + reply + settled = 98 rows. A
        // round-aligned first read must carry the whole round in one page, not a
        // fixed 40-item slice that truncates the question or the steps.
        expect(reads[0]!.bytes).toBeGreaterThanOrEqual(98);
      }
      expect(bounds.top).toBeGreaterThanOrEqual(-1);
      expect(bounds.bottom).toBeGreaterThanOrEqual(-1);
      await latest.getByText('第 90 轮回复', { exact: false }).first().waitFor();
      const tools = latest.locator('[data-process-item-id^="tool:90:"]');
      expect(await tools.count()).toBe(0);
      await latest.locator('[data-turn-process]').first().click();
      const group = latest.locator('[data-process-activity]').first();
      expect(await group.getAttribute('aria-expanded')).toBe('false');
      expect(await tools.count()).toBe(0);
      await group.click();
      await expect.poll(() => tools.count()).toBe(95);
      expect(await group.getAttribute('aria-expanded')).toBe('true');
      await group.click();
      expect(await tools.first().isVisible()).toBe(false);
    } finally {
      await page.close();
    }
  },
  45_000
);

it('keeps the current message on screen during three successive wheel-triggered prepends', async () => {
  const page = await browser.newPage({
    viewport: { width: 1120, height: 680 },
    deviceScaleFactor: 1,
    locale: 'zh-CN'
  });
  try {
    const session = await openHistory(page);
    const timeline = page.locator('.sess-scroll');
    await page.locator('[data-timeline-anchor="input:90"]').waitFor({ timeout: 25_000 });
    const position = () =>
      timeline.evaluate((element) => ({
        top: element.scrollTop,
        height: element.clientHeight,
        total: element.scrollHeight
      }));
    await expect
      .poll(async () => {
        const bounds = await position();
        return bounds.total >= 2 * bounds.height;
      })
      .toBe(true);
    await page.locator('.sess-history-edge [role="status"]').waitFor({ state: 'hidden' });
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await timeline.hover();
    const offsets: number[] = [];
    for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
      if (pageIndex > 0) {
        // Reverse direction between gestures so momentum cannot merge two requests.
        const previous = await position();
        await page.mouse.wheel(0, 70);
        await expect.poll(async () => (await position()).top).toBeGreaterThan(previous.top);
      }
      const gate = session.holdOlder();
      try {
        const before = await position();
        await page.mouse.wheel(0, Math.round(before.height * 0.75 - before.top));
        await expect.poll(gate.requested).toBe(true);
        await page.mouse.wheel(0, -70);
        await expect.poll(async () => (await position()).top).toBeLessThan(before.height * 0.7);
        const anchor = await timeline.evaluate((element) => {
          const { top, bottom } = element.getBoundingClientRect();
          const visible = Array.from(
            element.querySelectorAll<HTMLElement>('.sess-round [data-item-id]')
          ).find((node) => {
            const rect = node.getBoundingClientRect();
            return rect.height > 0 && rect.bottom > top && rect.top < bottom;
          });
          return visible
            ? { id: visible.dataset.itemId!, offset: visible.getBoundingClientRect().top - top }
            : null;
        });
        expect(anchor).not.toBeNull();
        expect((await position()).top).toBeGreaterThan(0);
        gate.release();
        await expect.poll(async () => (await position()).total).toBeGreaterThan(before.total);
        await page.locator('.sess-history-edge [role="status"]').waitFor({ state: 'hidden' });
        const restored = await timeline.evaluate((element, id) => {
          const anchor = element.querySelector(`[data-item-id="${CSS.escape(id)}"]`)!;
          return anchor.getBoundingClientRect().top - element.getBoundingClientRect().top;
        }, anchor!.id);
        offsets.push(Math.abs(restored - anchor!.offset));
        expect(offsets.at(-1)).toBeLessThanOrEqual(1);
      } finally {
        gate.release();
      }
    }
    console.info('history wheel anchor drift (px)', offsets);
    const questions = await page
      .locator('.sess-round-question [data-item-id]')
      .evaluateAll((nodes) =>
        nodes.map((node) => Number(node.getAttribute('data-item-id')?.split(':').at(-1)))
      );
    expect(questions).toEqual(
      Array.from({ length: 91 - questions[0]! }, (_, i) => questions[0]! + i)
    );
  } finally {
    await page.close();
  }
}, 45_000);
