/** Renders one contact sheet per structural theme so each set can be confirmed. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNodeHost } from '../dist/node-host.js';
import {
  displayList,
  OFFICE_THEME_IDS,
  OFFICE_THEMES,
  openDocument,
  renderSvg,
  THEME_LAYOUTS,
  themeOverviewDeck
} from '../dist/index.js';

const host = createNodeHost();
const themes = dirname(fileURLToPath(import.meta.url));
const out = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../../../../docs/reviews/2026-10-30-office-theme-overviews'
);

const labels = {
  cover: '封面',
  agenda: '目录',
  section: '章节',
  bullets: '要点',
  columns: '分栏',
  comparison: '对比',
  picture: '图片',
  data: '数据',
  quote: '引用',
  end: '结束'
};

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

const sheets = [];
mkdirSync(out, { recursive: true });
for (const themeId of OFFICE_THEME_IDS) {
  const theme = OFFICE_THEMES[themeId];
  const dir = join(out, themeId);
  mkdirSync(dir, { recursive: true });
  const opened = openDocument(
    themeOverviewDeck(
      readFileSync(join(themes, `${themeId}.pptx`)),
      THEME_LAYOUTS.map((layout) => contentFor(themeId, layout))
    ),
    host
  );
  if (opened.model.slides.length !== THEME_LAYOUTS.length)
    throw new Error(`${themeId} has ${opened.model.slides.length} slides`);
  const slides = [];
  for (const [index, layout] of THEME_LAYOUTS.entries()) {
    const content = contentFor(themeId, layout);
    const slide = opened.model.slides[index];
    if (!slide) throw new Error(`${themeId} ${layout} has no slide`);
    const svg = renderSvg(displayList(opened.model, slide.slideId, opened.parts));
    if (!svg.includes(content.title))
      throw new Error(`${themeId} ${layout} did not draw its title`);
    const file = `${layout}.svg`;
    writeFileSync(join(dir, file), svg);
    slides.push({ layout, file, label: labels[layout] });
  }
  sheets.push({ themeId, name: theme.name, slides });
}

const sections = sheets
  .map(
    (sheet) => `<section id="${sheet.themeId}">
  <h2>${sheet.name}</h2>
  <div class="grid">
    ${sheet.slides
      .map(
        (slide) => `<figure>
      <img src="${sheet.themeId}/${slide.file}" alt="${sheet.name} ${slide.label}">
      <figcaption>${slide.label}</figcaption>
    </figure>`
      )
      .join('\n    ')}
  </div>
</section>`
  )
  .join('\n');

writeFileSync(
  join(out, 'index.html'),
  `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>Office 主题总览</title>
  <style>
    body { margin: 24px; font-family: "Noto Sans CJK SC", "PingFang SC", sans-serif; background: #f4f1ec; color: #1c2834; }
    h1 { font-size: 24px; font-weight: 600; margin: 0 0 8px; }
    nav { display: flex; gap: 16px; margin: 0 0 32px; }
    nav a { color: #1c2834; }
    section { margin: 0 0 48px; }
    h2 { font-size: 20px; margin: 0 0 12px; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    figure { margin: 0; background: #fff; }
    img { width: 100%; height: auto; display: block; }
    figcaption { padding: 8px 12px; }
  </style>
</head>
<body>
  <h1>Office 主题总览</h1>
  <nav>
    ${sheets.map((sheet) => `<a href="#${sheet.themeId}">${sheet.name}</a>`).join('\n    ')}
  </nav>
  ${sections}
</body>
</html>
`
);

console.log(`wrote ${sheets.length} themes to ${out}`);
