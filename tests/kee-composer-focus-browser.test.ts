import { afterAll, beforeAll, expect, test } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { dirname, resolve } from 'node:path';

let browser: Browser;
let server: Server;
let origin: string;

async function styles(file: string): Promise<string> {
  const text = await readFile(file, 'utf8');
  const imports = [...text.matchAll(/@import\s+['"]([^'"]+)['"];?/g)];
  return (
    (await Promise.all(imports.map((item) => styles(resolve(dirname(file), item[1]!))))).join(
      '\n'
    ) + text.replace(/@import[^;]+;/g, '')
  );
}

// Chromium matches :focus-visible on every focused text-entry element, however
// focus arrived. The kee home global focus ring (.kee-home :focus-visible) is
// meant for keyboard navigation, so it must not paint a second dark outline
// around the composer input — the composer surface already signals focus with
// its own :focus-within shadow (#273).
function html(css: string): string {
  return `<!doctype html>
<html>
<head>
<style>
:root {
  --keeco-color-success: #52c41a;
  --keeco-color-text-heading: #0f172a;
  --keeco-color-text-secondary: #64748b;
  --keeco-color-bg-container: #ffffff;
}
${css}
</style>
</head>
<body>
<main class="kee-home">
  <section class="kee-home-composer" id="kee-private-composer" tabindex="-1">
    <div class="agent-input-composer">
      <div class="agent-home-composer agent-composer">
        <div class="agent-composer__surface">
          <div class="agent-composer__input-stack">
            <div class="agent-composer__text-surface">
              <textarea class="agent-composer__input" data-agent-composer-input rows="1"></textarea>
            </div>
          </div>
        </div>
      </div>
    </div>
    <button id="collapse" type="button">收起对话</button>
  </section>
</main>
</body>
</html>`;
}

beforeAll(async () => {
  const css = (
    await Promise.all(
      [
        'src/client/components/advanced/AgentComposer.css',
        'src/client/components/advanced/AgentInputComposer.css',
        'src/client/app/kee/keeWorkspace.css'
      ].map(styles)
    )
  ).join('\n');
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(html(css));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  server?.close();
});

test('composer input shows no outline when focused; keyboard focus ring survives on buttons', async () => {
  const page = await browser.newPage();
  await page.goto(origin);
  const outlineStyle = (selector: string) =>
    page.evaluate((sel) => getComputedStyle(document.querySelector(sel)!).outlineStyle, selector);

  // The panel autofocuses the input through HTMLElement.focus(), exactly as
  // KeeWorkspace's focusMessageInput does when 和 Kee 对话 opens.
  await page.evaluate(() => {
    document.querySelector<HTMLTextAreaElement>('[data-agent-composer-input]')!.focus();
  });
  expect(await outlineStyle('[data-agent-composer-input]')).toBe('none');

  // Keyboard users keep the kee-ink ring on the composer's buttons.
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('collapse');
  expect(await outlineStyle('#collapse')).toBe('solid');
  await page.close();
});
