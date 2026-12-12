import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ BrowserWindow: class {}, screen: {} }));
const { parseCompanionSnapshot } = await import('../apps/desktop/src/listening-window.js');

const snapshot = {
  state: '在听',
  clock: '18:42',
  topic: '分工确认',
  live: true,
  quiet: false,
  listening: true,
  card: { id: 'w1', kind: 'question', label: '有人提问', text: '谁来修？', mutable: true },
  trail: [{ topic: '分工确认', summary: '登录模块', time: '进行中', current: true }],
  entries: [{ id: 'w1', label: '有人提问', question: '', text: '谁来修？' }],
  note: '',
  allowance: '本场余量充足',
  share: 0.8,
  asking: false,
  askError: ''
};

it('hands the floating page only the declared display fields', () => {
  expect(parseCompanionSnapshot({ ...snapshot, extra: '<script>', card: null })).toEqual({
    ...snapshot,
    card: null
  });
  expect(
    parseCompanionSnapshot({ ...snapshot, card: { ...snapshot.card, onclick: 'x' } }).card
  ).toEqual(snapshot.card);
});

it('refuses display data of the wrong shape or size', () => {
  for (const broken of [
    { ...snapshot, state: 7 },
    { ...snapshot, share: 2 },
    { ...snapshot, trail: 'x' },
    { ...snapshot, entries: Array.from({ length: 41 }, () => snapshot.entries[0]) },
    { ...snapshot, topic: 'x'.repeat(201) }
  ])
    expect(() => parseCompanionSnapshot(broken)).toThrow('invalid_companion');
});

it('draws the capsule, opens a card for a new remark and returns the chosen intents', async () => {
  const jsdomModule = 'jsdom';
  const { JSDOM } = (await import(jsdomModule)) as {
    JSDOM: new (
      html: string,
      options: { runScripts: string }
    ) => {
      window: {
        eval(code: string): unknown;
        document: Document;
        [key: string]: unknown;
      };
    };
  };
  const { companionPageScript } = await import('../apps/desktop/src/listening-window.js');
  const page = new JSDOM('<body><div id="root"></div></body>', { runScripts: 'outside-only' });
  const labels = new Proxy({}, { get: (_target, key) => String(key) }) as Record<string, string>;
  page.window.eval(
    companionPageScript(
      Object.fromEntries(
        ['expand', 'detail', 'less', 'muted', 'end', 'send', 'ask'].map((key) => [
          key,
          labels[key]!
        ])
      )
    )
  );
  const press = (name: string) => {
    const button = [...page.window.document.querySelectorAll('button')].find(
      (item) => item.textContent === name || item.getAttribute('aria-label') === name
    )!;
    button.click();
  };
  const next = () => page.window.eval('window.__next()') as Promise<Record<string, unknown>>;
  const render = (value: unknown) => page.window.eval(`window.__render(${JSON.stringify(value)})`);

  render({ ...snapshot, card: null });
  expect((await next()).type).toBe('size');
  expect(page.window.document.body.textContent).toContain('分工确认');
  expect(page.window.document.querySelector('.card')).toBeNull();
  render(snapshot);
  expect(page.window.document.querySelector('.card')?.textContent).toContain('谁来修？');
  press('less');
  expect(await next()).toEqual({ type: 'mute', kind: 'question' });
  expect(page.window.document.querySelector('.card')).toBeNull();
  press('expand');
  press('end');
  expect(await next()).toEqual({ type: 'end' });
});
