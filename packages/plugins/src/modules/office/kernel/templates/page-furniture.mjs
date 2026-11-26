/** Page furniture shared by the shipped decks: headers, footers, cover art and cards.
 * Everything is colored by the deck's palette, so a deck only states colors, fonts and wording.
 * A page holds what is filled in: a Title and boxes named `Body …`. Fixed captions, numbers
 * and decorations are separate shapes, because filling a box replaces all of its paragraphs. */
import { NO_FILL, linear, shape, solid, connector, text, wave, lines } from './deck-kit.mjs';

// Impress clips the end of translucent, letter-spaced runs when exporting to PDF.
// An opaque tint keeps the full label visible on the gradient.
export const lightLabelColor = 'E9EEF5';
/** roundRect's adjustment is a share of the shorter side, at most one half. */
export const radius = (pt, w, h) => [
  ['adj', Math.min(50000, Math.round((pt / Math.min(w, h)) * 100000))]
];
const NUMERALS = '一二三四五六七八九十';
/** Height of an 11 pt caption line, and the space below it before the card's text. */
const CAPTION = 16;
const GAP = 10;

/** Title marker at the top-left and the deck's name at the top-right. */
export function header(part, deck, { from = 54, name = true } = {}) {
  shape(part, {
    name: '装饰 标题标记',
    x: from,
    y: 41,
    w: 6,
    h: 20,
    prst: 'roundRect',
    adj: [['adj', 50000]],
    fill: linear(
      [
        [0, deck.palette.primary],
        [100, deck.palette.light]
      ],
      90
    )
  });
  if (name)
    text(part, {
      name: '页眉',
      x: 520,
      y: 42,
      w: 386,
      h: 18,
      text: [{ runs: deck.name, size: 9, color: deck.palette.muted, align: 'right', spc: 1 }],
      type: deck.type
    });
}

/** Hairline and three dots along the bottom. Page numbers stay off: the page renderer
 * draws neither slide-number fields nor their placeholder, and a typed number would go stale. */
export function footer(part, deck, { from = 54, to = 906 } = {}) {
  connector(part, { x1: from, y1: 508, x2: to, y2: 508, width: 0.75, color: deck.palette.line });
  [deck.palette.primary, deck.palette.pale, deck.palette.line].forEach((color, index) =>
    shape(part, {
      name: '装饰 圆点',
      x: from + index * 10,
      y: 520,
      w: 5,
      h: 5,
      prst: 'ellipse',
      fill: solid(color)
    })
  );
}

/** A pale disc bleeding off an edge, so a white page is not flat. */
export function blob(part, deck, x, y, d) {
  shape(part, {
    name: '装饰 底纹',
    x,
    y,
    w: d,
    h: d,
    prst: 'ellipse',
    fill: solid(deck.palette.primary, 0.05)
  });
}

/** Tinted discs, rings, two accent dots and waves. `mirror` moves the art to the other
 * side and `top` flips the waves to the upper edge, which gives a closing page its own look. */
export function coverArt(part, deck, { mirror = false, top = false } = {}) {
  const at = (x, d) => (mirror ? 960 - x - d : x);
  const disc = (x, y, d, alpha) =>
    shape(part, {
      name: '装饰 圆',
      x: at(x, d),
      y,
      w: d,
      h: d,
      prst: 'ellipse',
      fill: solid('FFFFFF', alpha)
    });
  const ring = (x, y, d, alpha, width) =>
    shape(part, {
      name: '装饰 圆环',
      x: at(x, d),
      y,
      w: d,
      h: d,
      prst: 'ellipse',
      fill: NO_FILL,
      line: { width, color: 'FFFFFF', alpha }
    });
  disc(672, -170, 470, 0.07);
  disc(760, 262, 300, 0.09);
  ring(596, 84, 176, 0.24, 1.25);
  ring(548, 246, 48, 0.4, 1);
  shape(part, {
    name: '装饰 点',
    x: at(836, 13),
    y: 92,
    w: 13,
    h: 13,
    prst: 'ellipse',
    fill: solid(deck.palette.highlight)
  });
  disc(704, 214, 7, 0.75);
  for (const [y, h, left, right, crest, alpha] of [
    [438, 102, 64, 20, 0, 0.07],
    [460, 80, 46, 8, -4, 0.06]
  ])
    shape(part, {
      name: '装饰 波浪',
      x: 0,
      y: top ? 540 - y - h : y,
      w: 960,
      h,
      path: wave(960, h, left, right, crest),
      fill: solid('FFFFFF', alpha),
      ...(top ? { flipV: true } : {})
    });
}

/** A letter-spaced English line above a title. */
function kicker(part, deck, wording, box) {
  return text(part, {
    ...box,
    name: '引导语',
    text: [{ runs: wording, size: 11, spc: 4, color: lightLabelColor }],
    type: deck.type
  });
}

/** A small fixed caption above a card's text. */
export function caption(part, deck, wording, box, style = {}) {
  return text(part, {
    ...box,
    h: CAPTION,
    name: `标签 ${wording}`,
    anchor: 't',
    text: [{ runs: wording, size: 11, bold: true, spc: 1.5, ...style }],
    type: deck.type
  });
}

/** A large fixed number, the badge of a card or a list row. */
export function number(part, deck, wording, box, style = {}) {
  return text(part, {
    ...box,
    name: `序号 ${wording}`,
    anchor: 't',
    text: [{ runs: wording, bold: true, ...style }],
    type: deck.type
  });
}

/** The page title, in the position the content layouts expect. */
export function pageTitle(part, deck, title, box = { x: 72, y: 24, w: 640, h: lines(24) }) {
  return text(part, {
    ...box,
    name: 'Title',
    ph: 'title',
    anchor: 'ctr',
    text: [{ runs: title, size: 24, bold: true, color: deck.palette.ink }],
    type: deck.type
  });
}

/**
 * A card that is its own text box. `label` is a caption: fixed, unless `captionInBody` says
 * it is to be filled in as the first line. `title` is the main line, `note` the explanatory
 * text, `foot` a muted last line and `lines` further paragraphs.
 */
export function card(part, deck, options) {
  const { x, y, w, h } = options;
  const ink = options.ink ?? deck.palette.ink;
  const body = options.body ?? deck.palette.body;
  const inset = { l: 22, r: 22, t: 20, b: 16, ...options.inset };
  // A fixed caption is its own shape, so filling the card can neither drop nor restyle it.
  const fixed = Boolean(options.label) && !options.captionInBody;
  const box = shape(part, {
    name: options.name,
    ph: options.ph ?? 'body',
    x,
    y,
    w,
    h,
    prst: options.prst ?? 'roundRect',
    adj: radius(options.round ?? 14, w, h),
    fill: options.fill ?? solid(deck.palette.card),
    line: options.line ?? { width: 0.75, color: deck.palette.line },
    shadow: options.shadow ?? { blur: 18, dist: 5, alpha: 0.08 },
    anchor: options.anchor ?? 't',
    inset: { ...inset, t: inset.t + (fixed ? CAPTION + GAP : 0) },
    text: [
      ...(options.label && !fixed
        ? [{ runs: options.label, size: 11, bold: true, spc: 1.5, ...options.labelStyle }]
        : []),
      ...(options.title
        ? [
            {
              runs: options.title,
              size: options.titleSize ?? 18,
              bold: true,
              color: ink,
              line: 128
            }
          ]
        : []),
      ...(options.note
        ? [{ runs: options.note, size: options.noteSize ?? 12, color: body, before: 9, line: 140 }]
        : []),
      ...(options.foot
        ? [{ runs: options.foot, size: 10.5, color: deck.palette.muted, before: 12 }]
        : []),
      ...(options.lines ?? [])
    ],
    type: deck.type
  });
  // Later shapes paint over earlier ones, so the caption follows the card it sits on.
  if (fixed)
    caption(
      part,
      deck,
      options.label,
      { x: x + inset.l, y: y + inset.t, w: w - inset.l - inset.r },
      options.labelStyle
    );
  return box;
}

/** A tinted tile with a caption, a large figure and a short note. The caption is to be filled
 * in, unless `fixedLabel` makes it a fixed label of the figure. */
export function tile(part, deck, { name, x, y, w, h, label, value, note, valueStyle, fixedLabel }) {
  const inset = { l: 22, r: 22, t: 20, b: 16 };
  const box = shape(part, {
    name,
    ph: 'body',
    x,
    y,
    w,
    h,
    prst: 'roundRect',
    adj: radius(14, w, h),
    fill: solid(deck.palette.tint),
    anchor: 't',
    inset: { ...inset, t: inset.t + (fixedLabel ? CAPTION + GAP : 0) },
    text: [
      ...(fixedLabel ? [] : [{ runs: label, size: 11, color: deck.palette.body, spc: 1 }]),
      {
        runs: value,
        size: 30,
        bold: true,
        color: deck.palette.primary,
        before: fixedLabel ? 0 : 6,
        ...valueStyle
      },
      ...(note ? [{ runs: note, size: 11, color: deck.palette.muted, before: 6 }] : [])
    ],
    type: deck.type
  });
  if (fixedLabel)
    caption(
      part,
      deck,
      label,
      { x: x + inset.l, y: y + inset.t, w: w - inset.l - inset.r },
      { color: deck.palette.body, spc: 1 }
    );
  return box;
}

/** Contents entries laid out in columns: a large fixed number over the section's name. */
export function contents(
  part,
  deck,
  items,
  { columns = [366, 638], rows = [118, 244, 370], width = 244, height = 96 } = {}
) {
  items.forEach((item, index) => {
    const x = columns[Math.floor(index / rows.length)];
    const y = rows[index % rows.length];
    const top = y + height / 2 - 26;
    shape(part, {
      name: `装饰 目录底${NUMERALS[index]}`,
      x,
      y,
      w: width,
      h: height,
      prst: 'roundRect',
      adj: radius(12, width, height),
      fill: solid(deck.palette.card),
      line: { width: 0.75, color: deck.palette.line }
    });
    number(
      part,
      deck,
      String(index + 1).padStart(2, '0'),
      { x: x + 18, y: top, w: width - 30, h: CAPTION + 10 },
      { size: 18, color: deck.palette.primary }
    );
    text(part, {
      name: `Body 目录${NUMERALS[index]}`,
      ph: 'body',
      x: x + 18,
      y: top + 30,
      w: width - 30,
      h: lines(16),
      anchor: 't',
      text: [{ runs: item, size: 16, bold: true, color: deck.palette.ink }],
      type: deck.type
    });
  });
}

/** A timeline rail with evenly spaced nodes, for pages that list stages or milestones. */
export function timeline(part, deck, { y = 296, from = 84, to = 876, count = 4 }) {
  connector(part, { x1: from, y1: y, x2: to, y2: y, width: 2, color: deck.palette.pale });
  for (let index = 0; index < count; index++) {
    const x = from + ((to - from) * index) / (count - 1);
    shape(part, {
      name: '装饰 节点',
      x: x - 9,
      y: y - 9,
      w: 18,
      h: 18,
      prst: 'ellipse',
      fill: solid(deck.palette.primary)
    });
    shape(part, {
      name: '装饰 节点',
      x: x - 3,
      y: y - 3,
      w: 6,
      h: 6,
      prst: 'ellipse',
      fill: solid(deck.palette.paper)
    });
  }
}

/** The layouts every shipped deck uses, colored by its palette. `rail` adds a timeline
 * layout and `section` a chapter divider. Each layout's placeholders sit where a page of
 * that kind puts its title and text, so a new slide lines up with the furniture. */
export function standardLayouts(deck, { rail = false, section = false } = {}) {
  const p = deck.palette;
  const title = { type: 'title', x: 72, y: 24, w: 640, h: lines(24), size: 24 };
  const stage = (index) => ({
    type: 'body',
    idx: index + 1,
    x: 54 + index * 218,
    y: index % 2 === 0 ? 112 : 330,
    w: 200,
    h: 156,
    size: 15
  });
  const layouts = {
    cover: {
      background: () =>
        linear(
          [
            [0, p.deep],
            [52, p.primary],
            [100, p.light]
          ],
          45
        ),
      placeholders: [
        { type: 'title', x: 84, y: 230, w: 640, h: lines(46), size: 46 },
        { type: 'body', idx: 1, x: 86, y: 322, w: 600, h: lines(20), size: 20 }
      ],
      draw(part, d) {
        coverArt(part, d);
        shape(part, { name: '装饰 强调线', x: 84, y: 214, w: 54, h: 5, fill: solid(p.highlight) });
        kicker(part, d, deck.kicker, { x: 84, y: 176, w: 440, h: 22 });
      }
    },
    end: {
      background: () =>
        linear(
          [
            [0, p.light],
            [100, p.deep]
          ],
          135
        ),
      placeholders: [
        { type: 'title', x: 280, y: 202, w: 400, h: lines(54), size: 54, align: 'center' },
        { type: 'body', idx: 1, x: 280, y: 300, w: 400, h: lines(13), size: 13, align: 'center' }
      ],
      draw(part, d) {
        coverArt(part, d, { mirror: true, top: true });
        shape(part, { name: '装饰 强调线', x: 452, y: 190, w: 56, h: 5, fill: solid(p.highlight) });
      }
    },
    agenda: {
      placeholders: [
        { type: 'title', x: 54, y: 179, w: 220, h: lines(42), size: 42 },
        { type: 'body', idx: 1, x: 366, y: 118, w: 244, h: 96, size: 16 }
      ],
      draw(part, d) {
        shape(part, {
          name: '装饰 侧栏',
          x: 0,
          y: 0,
          w: 318,
          h: 540,
          fill: linear(
            [
              [0, p.deep],
              [100, p.light]
            ],
            60
          )
        });
        shape(part, {
          name: '装饰 圆',
          x: 214,
          y: -72,
          w: 200,
          h: 200,
          prst: 'ellipse',
          fill: solid('FFFFFF', 0.08)
        });
        shape(part, {
          name: '装饰 圆',
          x: -44,
          y: 398,
          w: 124,
          h: 124,
          prst: 'ellipse',
          fill: solid('FFFFFF', 0.08)
        });
        shape(part, {
          name: '装饰 圆环',
          x: 236,
          y: 414,
          w: 62,
          h: 62,
          prst: 'ellipse',
          fill: NO_FILL,
          line: { width: 1, color: 'FFFFFF', alpha: 0.3 }
        });
        shape(part, { name: '装饰 强调线', x: 54, y: 168, w: 40, h: 5, fill: solid(p.highlight) });
        blob(part, d, 826, 440, 190);
        footer(part, d, { from: 366 });
      }
    },
    bullets: {
      placeholders: [title, { type: 'body', idx: 1, x: 54, y: 104, w: 852, h: 340, size: 18 }],
      draw(part, d) {
        header(part, d);
        footer(part, d);
        blob(part, d, 848, 444, 160);
        shape(part, {
          name: '装饰 圆环',
          x: 872,
          y: 96,
          w: 26,
          h: 26,
          prst: 'ellipse',
          fill: NO_FILL,
          line: { width: 1, color: p.primary, alpha: 0.22 }
        });
      }
    }
  };
  if (rail)
    layouts.steps = {
      placeholders: [title, stage(0), stage(1), stage(2), stage(3)],
      draw(part, d) {
        layouts.bullets.draw(part, d);
        timeline(part, d, { count: 4, from: 154, to: 808 });
      }
    };
  if (section)
    layouts.section = {
      background: () =>
        linear(
          [
            [0, p.deep],
            [60, p.primary],
            [100, p.light]
          ],
          45
        ),
      placeholders: [
        { type: 'title', x: 84, y: 240, w: 620, h: lines(40), size: 40 },
        { type: 'body', idx: 1, x: 86, y: 322, w: 560, h: lines(15), size: 15 }
      ],
      draw(part, d) {
        coverArt(part, d);
        shape(part, { name: '装饰 强调线', x: 84, y: 226, w: 54, h: 5, fill: solid(p.highlight) });
      }
    };
  return layouts;
}

const white = (alpha) => ({ color: 'FFFFFF', alpha });

/** Cover: the deck's name in large type, then the subject and a credit line. */
export function coverPage(deck, subtitle, credit) {
  return {
    title: deck.name,
    layout: 'cover',
    shapes(part) {
      text(part, {
        name: 'Title',
        ph: 'title',
        x: 84,
        y: 230,
        w: 640,
        h: lines(46),
        anchor: 't',
        text: [{ runs: deck.name, size: 46, bold: true, color: 'FFFFFF' }],
        type: deck.type
      });
      text(part, {
        name: 'Body 副题',
        ph: 'body',
        x: 86,
        y: 322,
        w: 600,
        h: lines(20),
        anchor: 't',
        text: [{ runs: subtitle, size: 20, ...white(0.96) }],
        type: deck.type
      });
      text(part, {
        name: 'Body 署名',
        ph: 'body',
        x: 86,
        y: 370,
        w: 540,
        h: lines(12),
        anchor: 't',
        text: [{ runs: credit, size: 12, color: lightLabelColor, spc: 0.5 }],
        type: deck.type
      });
    }
  };
}

/** Contents: a white heading on the side panel and the numbered entries beside it. */
export function contentsPage(deck, items, box) {
  return {
    title: '目录',
    layout: 'agenda',
    shapes(part) {
      text(part, {
        name: 'Title',
        ph: 'title',
        x: 54,
        y: 179,
        w: 220,
        h: lines(42),
        anchor: 'ctr',
        text: [{ runs: '目录', size: 42, bold: true, color: 'FFFFFF' }],
        type: deck.type
      });
      text(part, {
        name: '引导语',
        x: 56,
        y: 258,
        w: 200,
        h: 22,
        text: [{ runs: 'CONTENTS', size: 11, spc: 5, color: lightLabelColor }],
        type: deck.type
      });
      contents(part, deck, items, box);
    }
  };
}

/** Closing page: thanks and the deck's credit line. */
export function closingPage(deck, credit) {
  return {
    title: '谢谢',
    layout: 'end',
    shapes(part) {
      text(part, {
        name: 'Title',
        ph: 'title',
        x: 280,
        y: 202,
        w: 400,
        h: lines(54),
        anchor: 'ctr',
        text: [{ runs: '谢谢', size: 54, bold: true, color: 'FFFFFF', align: 'center' }],
        type: deck.type
      });
      text(part, {
        name: 'Body 副题',
        ph: 'body',
        x: 280,
        y: 300,
        w: 400,
        h: lines(13),
        text: [{ runs: credit, size: 13, ...white(0.84), align: 'center' }],
        type: deck.type
      });
    }
  };
}

/** Chapter divider: a large translucent number, the chapter's name and its lead. */
export function sectionPage(deck, index, title, lead) {
  return {
    title,
    layout: 'section',
    shapes(part) {
      text(part, {
        name: '章节序号',
        x: 80,
        y: 86,
        w: 320,
        h: 140,
        anchor: 't',
        text: [{ runs: index, size: 104, bold: true, ...white(0.2) }],
        type: deck.type
      });
      text(part, {
        name: 'Title',
        ph: 'title',
        x: 84,
        y: 240,
        w: 620,
        h: lines(40),
        anchor: 't',
        text: [{ runs: title, size: 40, bold: true, color: 'FFFFFF' }],
        type: deck.type
      });
      text(part, {
        name: 'Body 副题',
        ph: 'body',
        x: 86,
        y: 322,
        w: 560,
        h: lines(15),
        anchor: 't',
        text: [{ runs: lead, size: 15, ...white(0.86) }],
        type: deck.type
      });
    }
  };
}
