/** 方案提案: a cover, contents, five proposal pages and a closing page. */
import { linear, shape, solid, text, lines } from './deck-kit.mjs';
import {
  card,
  caption,
  closingPage,
  contentsPage,
  coverPage,
  lightLabelColor,
  number,
  pageTitle,
  radius,
  standardLayouts,
  tile
} from './page-furniture.mjs';

const WHITE = (alpha) => ({ color: 'FFFFFF', alpha });
const primary = (deck) => ({ color: deck.palette.primary });
const STAGES = ['一', '二', '三', '四'];

export const proposal = {
  name: '方案提案',
  kicker: 'PROPOSAL',
  theme: 'studio',
  palette: {
    primary: '5A4BDA',
    deep: '372AAC',
    light: '8A7CF0',
    pale: 'CFC8F7',
    highlight: 'FF9F2E',
    secondary: 'B3A8F2',
    ink: '1F2033',
    body: '55566E',
    muted: '8C8DA3',
    line: 'E6E5F0',
    paper: 'FFFFFF',
    card: 'F7F7FB',
    tint: 'F1EEFF'
  },
  type: { latin: 'Arial', ea: '微软雅黑' },
  layouts: null,
  pages: [],
  chart: {
    page: 5,
    x: 54,
    y: 104,
    w: 548,
    h: 304,
    spec: {
      categories: ['费用项一', '费用项二', '费用项三'],
      series: [
        { name: '方案 A', values: [6, 3, 1] },
        { name: '方案 B', values: [7, 5, 2] }
      ]
    }
  }
};

const deck = proposal;
const p = deck.palette;
const type = deck.type;
deck.layouts = standardLayouts(deck, { rail: true });

deck.pages = [
  coverPage(deck, '[方案名称]', '[客户或项目]    ·    [提案人]    ·    [日期]'),
  contentsPage(deck, ['背景与需求', '方案对比', '费用估算', '实施计划', '结论与下一步']),
  {
    title: '背景与需求',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '背景与需求');
      caption(
        part,
        deck,
        '现状与问题',
        { x: 56, y: 102, w: 300 },
        { size: 13, color: p.ink, spc: 0 }
      );
      ['一', '二', '三'].forEach((mark, index) => {
        const y = 140 + index * 104;
        shape(part, {
          name: `装饰 现状${mark}底`,
          x: 54,
          y,
          w: 404,
          h: 90,
          prst: 'roundRect',
          adj: radius(12, 404, 90),
          fill: solid(p.card),
          line: { width: 0.75, color: p.line }
        });
        number(
          part,
          deck,
          `0${index + 1}`,
          { x: 74, y: y + 14, w: 34, h: 22 },
          { size: 15, ...primary(deck) }
        );
        text(part, {
          name: `Body 现状${mark}`,
          ph: 'body',
          x: 112,
          y: y + 12,
          w: 328,
          h: 66,
          anchor: 't',
          text: [
            { runs: `[现状问题${mark}]`, size: 15, bold: true, color: p.ink },
            { runs: '[问题带来的影响]', size: 11.5, color: p.body, before: 6, line: 130 }
          ],
          type
        });
      });
      shape(part, {
        name: '装饰 客户目标底',
        x: 490,
        y: 104,
        w: 416,
        h: 166,
        prst: 'roundRect',
        adj: radius(14, 416, 166),
        fill: linear(
          [
            [0, p.deep],
            [100, p.primary]
          ],
          55
        ),
        shadow: { blur: 22, dist: 7, alpha: 0.2, color: p.primary }
      });
      caption(
        part,
        deck,
        '客户目标',
        { x: 514, y: 126, w: 368 },
        { color: lightLabelColor, spc: 2 }
      );
      text(part, {
        name: 'Body 客户目标',
        ph: 'body',
        x: 514,
        y: 152,
        w: 368,
        h: 100,
        anchor: 't',
        text: [{ runs: '[客户要达到的目标]', size: 19, bold: true, ...WHITE(1), line: 130 }],
        type
      });
      card(part, deck, {
        name: 'Body 约束条件',
        x: 490,
        y: 288,
        w: 200,
        h: 156,
        round: 12,
        label: '约束条件',
        labelStyle: primary(deck),
        title: '[时间、预算或其他限制]',
        titleSize: 14,
        inset: { l: 18, r: 14, t: 16, b: 12 }
      });
      card(part, deck, {
        name: 'Body 评价标准',
        x: 706,
        y: 288,
        w: 200,
        h: 156,
        round: 12,
        label: '评价标准',
        labelStyle: primary(deck),
        title: '[怎样判断方案合适]',
        titleSize: 14,
        inset: { l: 18, r: 14, t: 16, b: 12 }
      });
    }
  },
  {
    title: '方案对比',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '方案对比');
      ['A', 'B'].forEach((mark, index) => {
        const x = 54 + index * 436;
        const inner = { x: x + 24, w: 368 };
        shape(part, {
          name: `装饰 方案 ${mark}底`,
          x,
          y: 104,
          w: 416,
          h: 340,
          prst: 'roundRect',
          adj: radius(14, 416, 340),
          fill: solid(p.paper),
          line: { width: 0.75, color: p.line },
          shadow: { blur: 20, dist: 6, alpha: 0.08 }
        });
        caption(
          part,
          deck,
          `方案 ${mark}`,
          { ...inner, y: 128 },
          { size: 12, ...primary(deck), spc: 2 }
        );
        text(part, {
          name: `Body 方案 ${mark} 要点`,
          ph: 'body',
          ...inner,
          y: 154,
          h: lines(20, 2),
          anchor: 't',
          text: [{ runs: '[方案要点]', size: 20, bold: true, color: p.ink }],
          type
        });
        for (const [field, top] of [
          ['优点', 244],
          ['局限', 338]
        ]) {
          caption(part, deck, field, { ...inner, y: top }, { color: p.muted, spc: 1 });
          text(part, {
            name: `Body 方案 ${mark} ${field}`,
            ph: 'body',
            ...inner,
            y: top + 20,
            h: lines(12.5, 2, 140),
            anchor: 't',
            text: [{ runs: `[${field}]`, size: 12.5, color: p.body, line: 140 }],
            type
          });
        }
      });
    }
  },
  {
    title: '费用估算',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '费用估算');
      tile(part, deck, {
        name: 'Body 方案 A 费用',
        x: 626,
        y: 104,
        w: 280,
        h: 142,
        label: '方案 A',
        fixedLabel: true,
        value: '[金额]',
        note: '[费用说明]'
      });
      tile(part, deck, {
        name: 'Body 方案 B 费用',
        x: 626,
        y: 266,
        w: 280,
        h: 142,
        label: '方案 B',
        fixedLabel: true,
        value: '[金额]',
        note: '[费用说明]'
      });
      card(part, deck, {
        name: 'Body 报价口径',
        x: 626,
        y: 428,
        w: 280,
        h: 50,
        title: '[报价口径：是否含税、包含范围]',
        titleSize: 11.5,
        round: 12,
        shadow: null,
        anchor: 'ctr',
        inset: { l: 18, r: 14, t: 8, b: 8 }
      });
      text(part, {
        name: 'Body 图表说明',
        ph: 'body',
        x: 56,
        y: 414,
        w: 546,
        h: lines(11),
        text: [{ runs: '[费用构成]（图表为占位数据，请替换）', size: 11, color: p.muted }],
        type
      });
    }
  },
  {
    title: '实施计划',
    layout: 'steps',
    shapes(part) {
      pageTitle(part, deck, '实施计划');
      STAGES.forEach((mark, index) =>
        card(part, deck, {
          name: `Body 阶段${mark}`,
          x: 54 + index * 218,
          y: index % 2 === 0 ? 112 : 330,
          w: 200,
          h: 156,
          round: 12,
          label: `[阶段${mark}]`,
          captionInBody: true,
          labelStyle: primary(deck),
          title: '[起止时间]',
          titleSize: 15,
          note: '[主要工作与交付物]',
          noteSize: 11,
          inset: { l: 18, r: 14, t: 16, b: 12 }
        })
      );
    }
  },
  {
    title: '结论与下一步',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '结论与下一步');
      shape(part, {
        name: '装饰 建议结论底',
        x: 54,
        y: 104,
        w: 404,
        h: 340,
        prst: 'roundRect',
        adj: radius(14, 404, 340),
        fill: linear(
          [
            [0, p.deep],
            [100, p.primary]
          ],
          55
        ),
        shadow: { blur: 24, dist: 8, alpha: 0.22, color: p.primary }
      });
      caption(
        part,
        deck,
        '建议结论',
        { x: 80, y: 130, w: 352 },
        { color: lightLabelColor, spc: 2 }
      );
      text(part, {
        name: 'Body 建议结论',
        ph: 'body',
        x: 80,
        y: 156,
        w: 352,
        h: 264,
        anchor: 't',
        text: [
          { runs: '[建议结论]', size: 24, bold: true, ...WHITE(1) },
          { runs: '[选择该方案的理由]', size: 12.5, ...WHITE(0.9), before: 14, line: 145 }
        ],
        type
      });
      // Three numbered lines: what to confirm, how, and by when.
      shape(part, {
        name: '装饰 下一步底',
        x: 482,
        y: 104,
        w: 424,
        h: 340,
        prst: 'roundRect',
        adj: radius(14, 424, 340),
        fill: solid(p.card),
        line: { width: 0.75, color: p.line },
        shadow: { blur: 18, dist: 5, alpha: 0.08 }
      });
      caption(part, deck, '下一步', { x: 506, y: 128, w: 376 }, primary(deck));
      ['[需客户确认的事项]', '[确认的方式和联系人]', '[时间节点与后续安排]'].forEach(
        (wording, index) => {
          const top = 170 + index * 92;
          number(
            part,
            deck,
            `0${index + 1}`,
            { x: 506, y: top, w: 36, h: 23 },
            { size: 16, ...primary(deck) }
          );
          text(part, {
            name: `Body 下一步${STAGES[index]}`,
            ph: 'body',
            x: 546,
            y: top - 2,
            w: 312,
            h: lines(16, 2),
            anchor: 't',
            text: [{ runs: wording, size: 16, bold: true, color: p.ink }],
            type
          });
        }
      );
    }
  },
  closingPage(deck, '[方案名称]    ·    [提案人]    ·    [日期]')
];
