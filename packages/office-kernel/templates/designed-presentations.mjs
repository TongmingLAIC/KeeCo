/** Assembles the shipped presentation templates on a 960 × 540 pt canvas.
 * A layout carries what every page of its kind shares, so a slide holds only what is filled in.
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
import { Part, emu, placeholder } from './deck-kit.mjs';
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
  for (const [index, page] of deck.pages.entries()) {
    if (index === 0) continue;
    const opened = openDocument(seed, host);
    seed = applyCommands(
      opened,
      [
        {
          type: 'insertSlide',
          afterSlideId: inspectDocument(opened).slides.at(-1).slideId,
          title: page.title,
          layout: page.layout,
          clientRef: `page-${index}`,
          theme: deck.theme
        }
      ],
      host
    ).output;
  }
  return seed;
}

const backgroundOf = (fill) => (fill ? `<p:bg><p:bgPr>${fill}<a:effectLst/></p:bgPr></p:bg>` : '');

/** The theme package's placeholders are sized for its own canvas, so each layout a deck
 * uses gets placeholders where a page of that kind puts its title and text. */
function dressLayout(xml, design, deck) {
  const part = new Part();
  for (const spec of design.placeholders) placeholder(part, spec);
  design.draw?.(part, deck);
  return xml
    .replace(/<p:cSld name="([^"]*)">/, `<p:cSld name="$1">${backgroundOf(design.background)}`)
    .replace(/<p:spTree>[\s\S]*<\/p:spTree>/, `<p:spTree>${GROUP}${part.xml}</p:spTree>`);
}

/** Matches the kernel's plain chart to the deck: no box, light gridlines, deck fonts and a
 * zero baseline, so bar heights stay comparable. */
function restyleChart(
  xml,
  deck,
  { labels = true, gap = 70, lineWidth = 2.25, size = 10, baseline = true } = {}
) {
  const fonts = `<a:latin typeface="${deck.type.latin}"/><a:ea typeface="${deck.type.ea}"/>`;
  const text = (pt, color, bold = false) =>
    `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${pt * 100}" b="${bold ? 1 : 0}"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill>${fonts}</a:defRPr></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></c:txPr>`;
  const pen = (color, pt) =>
    `<c:spPr><a:ln w="${emu(pt)}"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:ln></c:spPr>`;
  const show = `${text(size, deck.palette.ink)}<c:dLblPos val="${xml.includes('<c:lineChart>') ? 't' : 'outEnd'}"/><c:showLegendKey val="0"/><c:showVal val="${labels ? 1 : 0}"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/>`;
  return xml
    .replace(/<c:dLbls>[\s\S]*?<\/c:dLbls>|<c:majorGridlines\/>/g, '')
    .replace(/<c:spPr><a:solidFill><a:schemeClr val="lt2"\/><\/a:solidFill>/, '<c:spPr><a:noFill/>')
    .replace(
      /(<\/c:plotVisOnly>|<c:plotVisOnly[^>]*\/>[\s\S]*?<\/c:chart>[\s\S]*?)<c:txPr>[\s\S]*?<\/c:txPr>/,
      `$1${text(size, deck.palette.body)}`
    )
    .replace(
      /<c:gapWidth val="\d+"\/>/,
      `<c:dLbls>${show}</c:dLbls><c:gapWidth val="${gap}"/><c:overlap val="-6"/>`
    )
    .replace(/<c:marker val="1"\/>/, `<c:dLbls>${show}</c:dLbls><c:marker val="1"/>`)
    .replace(/(<c:lineChart>[\s\S]*?<\/c:lineChart>)/, (match) =>
      match.replace(/<a:ln w="\d+"/g, `<a:ln w="${emu(lineWidth)}"`)
    )
    .replace(
      /(<c:valAx><c:axId[^>]*\/><c:scaling><c:orientation[^>]*\/>)(<\/c:scaling><c:delete[^>]*\/><c:axPos[^>]*\/>)([\s\S]*?)(<c:tickLblPos[^>]*\/>)/,
      `$1${baseline ? '<c:min val="0"/>' : ''}$2<c:majorGridlines>${pen(deck.palette.gridline, 0.5)}</c:majorGridlines>$3<c:majorTickMark val="none"/><c:minorTickMark val="none"/>$4<c:spPr><a:ln><a:noFill/></a:ln></c:spPr>`
    )
    .replace(
      /(<c:catAx>[\s\S]*?)(<c:tickLblPos[^>]*\/>)/,
      `$1<c:majorTickMark val="none"/><c:minorTickMark val="none"/>$2${pen(deck.palette.rule, 0.75)}`
    );
}

export function designedPresentation(kind) {
  const deck = decks[kind];
  let parts = Object.fromEntries(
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
      '<p:sldSz cx="12192000" cy="6858000"/>'
    )
  );
  write(
    'ppt/theme/theme1.xml',
    text('ppt/theme/theme1.xml').replace(
      /<a:(dk1|lt2|dk2|accent[1-6])>[\s\S]*?<\/a:\1>/g,
      (element, slot) =>
        deck.scheme[slot]
          ? `<a:${slot}><a:srgbClr val="${deck.scheme[slot]}"/></a:${slot}>`
          : element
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
    page.draw(part, deck);
    write(
      name,
      text(name).replace(
        /<p:cSld\b[^>]*>[\s\S]*?<\/p:cSld>/,
        `<p:cSld name="${page.title}">${backgroundOf(page.background)}<p:spTree>${GROUP}${part.xml}</p:spTree></p:cSld>`
      )
    );
  });

  let bytes = zipFromParts(parts);
  const charts = deck.pages.flatMap((page, index) =>
    (page.charts ?? []).map((chart) => ({ ...chart, page: index + 1 }))
  );
  for (const [index, chart] of charts.entries()) {
    const doc = openDocument(bytes, host);
    const before = new Set(doc.parts.keys());
    const { categories, series, type, legend } = chart;
    const output = openDocument(
      applyCommands(
        doc,
        [
          {
            type: 'insertChart',
            slideId: inspectDocument(doc).slides[chart.page - 1].slideId,
            clientRef: `chart-${index}`,
            chartType: type,
            categories,
            series,
            ...(legend === undefined ? {} : { showLegend: legend }),
            xEmu: emu(chart.x),
            yEmu: emu(chart.y),
            cxEmu: emu(chart.w),
            cyEmu: emu(chart.h)
          }
        ],
        host
      ).output,
      host
    ).parts;
    const added = [...output.keys()].find(
      (name) => /^ppt\/charts\/chart\d+\.xml$/.test(name) && !before.has(name)
    );
    if (![...output.keys()].some((name) => name.endsWith('.xlsx') && !before.has(name)))
      attachTemplateChartWorkbook(output, added, categories, series);
    output.set(added, enc.encode(restyleChart(dec.decode(output.get(added)), deck, chart.style)));
    const slide = `ppt/slides/slide${chart.page}.xml`;
    // The frame's name is the key a document fills the chart by.
    output.set(
      slide,
      enc.encode(dec.decode(output.get(slide)).replace(/name="Chart \d+"/, `name="${chart.name}"`))
    );
    bytes = zipFromParts(Object.fromEntries(output));
  }
  return bytes;
}
