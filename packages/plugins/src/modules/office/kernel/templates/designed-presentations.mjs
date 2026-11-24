/** Assembles the shipped presentation templates on a 960 × 540 pt canvas.
 * Each page sits on a layout that carries the page furniture (cover art, headers,
 * footers, timelines), so a slide holds only the boxes a reader or the model fills in.
 * Runtime reads the written files, not this script. */
import { TextDecoder, TextEncoder } from 'node:util';
import {
  applyCommands,
  deckFromTheme,
  inspectDocument,
  officeThemePackage,
  openDocument,
  parseZip,
  readPartBytes,
  zipFromParts
} from '../dist/index.js';
import { createNodeHost } from '../dist/node-host.js';
import { attachTemplateChartWorkbook } from '../dist/package-ops.js';
import { Part, placeholder } from './deck-kit.mjs';
import { weeklyMeeting } from './weekly-meeting.mjs';
import { proposal } from './proposal.mjs';
import { businessReview } from './business-review.mjs';

const host = createNodeHost();
const enc = new TextEncoder();
const dec = new TextDecoder();
const decks = { weekly: weeklyMeeting, pitch: proposal, 'special-report': businessReview };
const GROUP =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';

/** Seed one placeholder slide per page so masters, layouts and relationships exist. */
function seedDeck(deck) {
  let seed = deckFromTheme(officeThemePackage(deck.theme), deck.pages[0].title);
  for (const page of deck.pages.slice(1)) {
    const opened = openDocument(seed, host);
    seed = applyCommands(
      opened,
      [
        {
          type: 'insertSlide',
          afterSlideId: inspectDocument(opened).slides.at(-1).slideId,
          title: page.title,
          layout: page.layout,
          clientRef: page.title,
          theme: deck.theme
        }
      ],
      host
    ).output;
  }
  return seed;
}

/** Replaces a layout's stock content with the deck's own: placeholders where a page of this
 * kind puts its title and text, then the furniture. The theme package's placeholders are
 * sized for its 4:3 canvas and would sit off the furniture. */
function dressLayout(xml, design, deck) {
  const part = new Part();
  for (const spec of design.placeholders) placeholder(part, spec);
  design.draw(part, deck);
  const background = design.background
    ? `<p:bg><p:bgPr>${design.background(deck)}<a:effectLst/></p:bgPr></p:bg>`
    : '';
  return xml
    .replace(/<p:cSld name="([^"]*)">/, `<p:cSld name="$1">${background}`)
    .replace(/<p:spTree>[\s\S]*<\/p:spTree>/, `<p:spTree>${GROUP}${part.xml}</p:spTree>`);
}

/** The kernel writes a plain chart. Match it to the deck: no box, deck fonts, muted
 * labels, a bold value on each bar and a zero baseline so bar heights stay comparable. */
function restyleChart(xml, deck) {
  const fonts = `<a:latin typeface="${deck.type.latin}"/><a:ea typeface="${deck.type.ea}"/>`;
  const text = (size, bold, color) =>
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${size}" b="${bold ? 1 : 0}"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill>${fonts}</a:defRPr></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></c:txPr>`;
  const labels = `${text(1100, true, deck.palette.ink)}<c:dLblPos val="outEnd"/><c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/>`;
  return xml
    .replace(/<c:spPr><a:solidFill><a:schemeClr val="lt2"\/><\/a:solidFill>/, '<c:spPr><a:noFill/>')
    .replace(/<c:txPr>[\s\S]*?<\/c:txPr>/, text(1000, false, deck.palette.body))
    .replace(/<c:dLbls>[\s\S]*?<\/c:dLbls>/, `<c:dLbls>${labels}</c:dLbls>`)
    .replace(/<c:barChart>([\s\S]*?)<c:gapWidth/, (_match, lead) =>
      lead.includes('<c:dLbls>')
        ? `<c:barChart>${lead}<c:gapWidth`
        : `<c:barChart>${lead}<c:dLbls>${labels}</c:dLbls><c:gapWidth`
    )
    .replace(/(<c:valAx><c:axId[^>]*\/><c:scaling><c:orientation[^>]*\/>)/, '$1<c:min val="0"/>');
}

export function designedPresentation(kind) {
  const deck = decks[kind];
  const parts = Object.fromEntries(
    parseZip(seedDeck(deck)).entries.map((entry) => [entry.name, readPartBytes(entry, host)])
  );
  const write = (name, xml) => {
    parts[name] = enc.encode(xml);
  };
  const text = (name) => dec.decode(parts[name]);
  write(
    'ppt/presentation.xml',
    text('ppt/presentation.xml').replace(
      /<p:sldSz\b[^>]*\/>/,
      '<p:sldSz cx="12192000" cy="6858000" type="screen16x9"/>'
    )
  );
  const { ink, paper, primary, secondary } = deck.palette;
  write(
    'ppt/theme/theme1.xml',
    text('ppt/theme/theme1.xml').replace(
      /<a:(dk1|lt2|accent1|accent3)>[\s\S]*?<\/a:\1>/g,
      (_element, slot) =>
        `<a:${slot}><a:srgbClr val="${{ dk1: ink, lt2: paper, accent1: primary, accent3: secondary }[slot]}"/></a:${slot}>`
    )
  );
  for (const [name, design] of Object.entries(deck.layouts)) {
    const layout = Object.keys(parts).find(
      (part) =>
        /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(part) &&
        text(part).includes(`<p:cSld name="${name}">`)
    );
    if (!layout) throw new Error(`Theme ${deck.theme} has no layout named "${name}".`);
    write(layout, dressLayout(text(layout), design, deck));
  }
  deck.pages.forEach((page, index) => {
    const name = `ppt/slides/slide${index + 1}.xml`;
    const part = new Part();
    page.shapes(part, deck);
    const background = page.background
      ? `<p:bg><p:bgPr>${page.background(deck)}<a:effectLst/></p:bgPr></p:bg>`
      : '';
    write(
      name,
      text(name).replace(
        /<p:cSld\b[^>]*>[\s\S]*?<\/p:cSld>/,
        `<p:cSld name="${page.title}">${background}<p:spTree>${GROUP}${part.xml}</p:spTree></p:cSld>`
      )
    );
  });
  const doc = openDocument(zipFromParts(parts), host);
  const withChart = applyCommands(
    doc,
    [
      {
        type: 'insertChart',
        slideId: inspectDocument(doc).slides[deck.chart.page - 1].slideId,
        clientRef: '数据图表',
        chartType: 'column',
        ...deck.chart.spec,
        xEmu: Math.round(deck.chart.x * 12700),
        yEmu: Math.round(deck.chart.y * 12700),
        cxEmu: Math.round(deck.chart.w * 12700),
        cyEmu: Math.round(deck.chart.h * 12700)
      }
    ],
    host
  ).output;
  // A zero baseline keeps column heights proportional in PowerPoint and Impress.
  const output = openDocument(withChart, host).parts;
  const chartPart = 'ppt/charts/chart1.xml';
  attachTemplateChartWorkbook(
    output,
    chartPart,
    deck.chart.spec.categories,
    deck.chart.spec.series
  );
  // The kernel writes a plain chart. Match it to the deck: no box, deck fonts, muted labels.
  const chartXml = restyleChart(dec.decode(output.get(chartPart)), deck);
  output.set(chartPart, enc.encode(chartXml));
  return zipFromParts(Object.fromEntries(output));
}
