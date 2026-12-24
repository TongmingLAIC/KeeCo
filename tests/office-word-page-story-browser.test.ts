import { expect, test } from 'vitest';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { DocxFormatEngine } from '../packages/office/src/docx-format.js';

test('paints saved header and footer PAGE fields in the actual story component', async () => {
  const engine = new DocxFormatEngine();
  const source = engine.create('页码预览', 'blank').document;
  const saved = engine.apply(source, [
    { type: 'insertPageNumber', target: 'header' },
    { type: 'insertPageNumber', target: 'footer' }
  ]).document;
  const stories = engine.inspect(saved).metadata['pageStories'];
  const bundle = await build({
    stdin: {
      contents: `import React from 'react';
        import {createRoot} from 'react-dom/client';
        import {OfficeWordPageStory} from './packages/plugins/src/modules/office/client/OfficeWordPageStory';
        const story = ${JSON.stringify(stories)}[0];
        story.header[0].align = 'left';
        story.footer[0].align = 'right';
        createRoot(document.getElementById('root')).render(<article className="office-word-paper"
          style={{width:600,height:800,padding:'96px 80px',background:'white',color:'black'}}>
          <OfficeWordPageStory kind="header" label="页眉" paragraphs={story.header} pageNumber={2}/>
          <p id="body">正文</p>
          <OfficeWordPageStory kind="footer" label="页脚" paragraphs={story.footer} pageNumber={2}/>
        </article>);`,
      resolveDir: process.cwd(),
      loader: 'tsx'
    },
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }
  });
  const css = await readFile('packages/plugins/src/modules/office/client/OfficeSuite.css', 'utf8');
  const html = `<style>${css}</style><div id="root"></div><script>${bundle.outputFiles[0]!.text}</script>`;
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ headless: true });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test address');
    const page = await browser.newPage({
      viewport: { width: 900, height: 1000 },
      deviceScaleFactor: 1
    });
    await page.goto(`http://127.0.0.1:${address.port}`);
    await page.locator('[data-word-page-field]').first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    const fields = page.locator('[data-word-page-field]');
    expect(await fields.allTextContents()).toEqual(['2', '2']);
    const styles = await fields.evaluateAll((nodes) =>
      nodes.map((node) => {
        const style = getComputedStyle(node);
        return {
          color: style.color,
          fontFamily: style.fontFamily,
          fontSize: style.fontSize,
          textAlign: getComputedStyle(node.parentElement!).textAlign
        };
      })
    );
    expect(styles[0]).toEqual(styles[1]);
    expect(styles[0]).toMatchObject({ color: 'rgb(147, 155, 168)', textAlign: 'center' });
    const paper = await page.locator('article').boundingBox();
    const header = await fields.nth(0).boundingBox();
    const footer = await fields.nth(1).boundingBox();
    const body = await page.locator('#body').boundingBox();
    expect(paper && header && footer && body).toBeTruthy();
    expect(header!.y + header!.height).toBeLessThan(body!.y);
    expect(footer!.y).toBeGreaterThan(body!.y + body!.height);
    for (const box of [header!, footer!]) {
      expect(Math.abs(box.x + box.width / 2 - (paper!.x + paper!.width / 2))).toBeLessThan(2);
    }
    // Confirm the browser actually paints glyphs, rather than matching an empty
    // or invisible field. Hiding the field must change the component screenshot.
    for (const kind of ['header', 'footer']) {
      const story = page.locator(`.office-word-story.is-${kind}`);
      const visible = await story.screenshot();
      await story.locator('[data-word-page-field]').evaluate((node) => {
        (node as HTMLElement).style.visibility = 'hidden';
      });
      expect(await story.screenshot()).not.toEqual(visible);
    }
  } finally {
    await browser?.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
