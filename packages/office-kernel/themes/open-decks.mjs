/** One ten-slide deck per theme, for opening in another application. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNodeHost } from '../dist/node-host.js';
import {
  OFFICE_THEME_IDS,
  OFFICE_THEMES,
  THEME_LAYOUTS,
  openDocument,
  themeOverviewDeck
} from '../dist/index.js';

const host = createNodeHost();
const themes = dirname(fileURLToPath(import.meta.url));
const out = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../../../../docs/reviews/2026-10-30-office-theme-overviews/open'
);
function contentFor(themeId, layout) {
  const spec = OFFICE_THEMES[themeId].layouts[layout];
  const title =
    layout === 'end'
      ? '谢谢'
      : layout === 'section'
        ? '经营情况'
        : layout === 'agenda'
          ? '目录'
          : '季度回顾';
  return { layout, title, bodies: ['经营情况', '下周安排'].slice(0, spec.bodies.length) };
}

function deck(themeId) {
  const bytes = readFileSync(join(themes, `${themeId}.pptx`));
  return themeOverviewDeck(
    bytes,
    THEME_LAYOUTS.map((layout) => contentFor(themeId, layout))
  );
}

mkdirSync(out, { recursive: true });
for (const themeId of OFFICE_THEME_IDS) {
  const bytes = deck(themeId);
  writeFileSync(join(out, `${themeId}.pptx`), bytes);
  const opened = openDocument(bytes, host);
  if (opened.model.slides.length !== THEME_LAYOUTS.length)
    throw new Error(`${themeId} has ${opened.model.slides.length} slides`);
}
console.log(`wrote ${OFFICE_THEME_IDS.length} decks to ${out}`);
