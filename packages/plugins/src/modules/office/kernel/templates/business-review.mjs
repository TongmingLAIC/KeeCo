/** 季度经营复盘: a cover, contents, two chapters of review pages and a closing page. */
import { linear, shape, solid, table, text, lines } from './deck-kit.mjs';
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
  sectionPage,
  standardLayouts,
  tile
} from './page-furniture.mjs';

const WHITE = (alpha) => ({ color: 'FFFFFF', alpha });
const primary = (deck) => ({ color: deck.palette.primary });
const MARKS = ['一', '二', '三'];
const WORKS = ['一', '二', '三', '四'];
const AMOUNTS = ['[金额]', '[金额]', '[金额]', '[金额]'];

export const businessReview = {
  name: '季度经营复盘',
  kicker: 'QUARTERLY BUSINESS REVIEW',
  theme: 'launch',
  palette: {
    primary: '1F4E9C',
    deep: '0C2A5C',
    light: '3E77C9',
    pale: 'B9CDE8',
    highlight: 'D9A441',
    secondary: 'E2C275',
    ink: '14213D',
    body: '55607A',
    muted: '8A93A8',
    line: 'E3E7EF',
    paper: 'FFFFFF',
    card: 'F6F8FB',
    tint: 'EAF0F9'
  },
  type: { latin: 'Arial', ea: '微软雅黑' },
  layouts: null,
  pages: [],
  chart: {
    page: 6,
    x: 54,
    y: 104,
    w: 548,
    h: 304,
    spec: {
      categories: ['业务一', '业务二', '业务三'],
      series: [
        { name: '上期', values: [32, 27, 30] },
        { name: '本期', values: [28, 30, 24] }
      ]
    }
  }
};

const deck = businessReview;
const p = deck.palette;
const type = deck.type;
const label = { color: p.primary };
deck.layouts = standardLayouts(deck, { rail: true, section: true });

/** A native table in the deck's style: navy header, alternating pale rows. */
const sheet = (part, spec) =>
  table(part, {
    ...spec,
    header: { fill: p.primary, color: 'FFFFFF', size: 13, bold: true, ...type },
    body: {
      fill: p.paper,
      tint: p.card,
      color: p.ink,
      size: 13,
      bold: false,
      noteSize: 10,
      noteColor: p.muted
    },
    line: { color: p.line, width: 0.75 }
  });
/** A full-width bar with a fixed caption and one line to fill in. */
const bar = (part, name, wording, y = 404, height = 58) => {
  shape(part, {
    name: `装饰 ${name}底`,
    x: 54,
    y,
    w: 852,
    h: height,
    prst: 'roundRect',
    adj: radius(12, 852, height),
    fill: linear(
      [
        [0, p.deep],
        [100, p.primary]
      ],
      0
    )
  });
  const middle = y + height / 2;
  text(part, {
    name: `标签 ${name}`,
    x: 78,
    y: middle - 11,
    w: 76,
    h: 22,
    text: [{ runs: name, size: 15, bold: true, ...WHITE(0.78) }],
    type
  });
  text(part, {
    name: `Body ${name}`,
    ph: 'body',
    x: 166,
    y: middle - 20,
    w: 716,
    h: lines(15),
    text: [{ runs: wording, size: 15, bold: true, ...WHITE(1) }],
    type
  });
};
/** A card with a large fixed number: the measure's name, its owner and date, and the effect. */
const measure = (part, mark, index) => {
  const x = 54 + index * 290;
  shape(part, {
    name: `装饰 措施${mark}底`,
    x,
    y: 104,
    w: 272,
    h: 336,
    prst: 'roundRect',
    adj: radius(14, 272, 336),
    fill: solid(p.paper),
    line: { width: 0.75, color: p.line },
    shadow: { blur: 20, dist: 6, alpha: 0.08 }
  });
  number(
    part,
    deck,
    `0${index + 1}`,
    { x: x + 22, y: 126, w: 228, h: 49 },
    { size: 34, ...primary(deck) }
  );
  text(part, {
    name: `Body 措施${mark}`,
    ph: 'body',
    x: x + 22,
    y: 187,
    w: 228,
    h: 234,
    anchor: 't',
    text: [
      { runs: `[改进措施${mark}]`, size: 17, bold: true, color: p.ink },
      { runs: '[负责人]    ·    [完成时间]', size: 11, color: p.body, before: 10 },
      { runs: '[预期效果]', size: 11, color: p.muted, before: 14 }
    ],
    type
  });
};

deck.pages = [
  coverPage(deck, '[部门]    ·    [期间]', '[汇报人]    ·    [日期]'),
  contentsPage(
    deck,
    [
      '总体情况',
      '收入与毛利',
      '毛利率变化',
      '重点项目分析',
      '问题与原因',
      '改进措施',
      '下一步计划',
      '需协调与决策事项'
    ],
    { rows: [96, 190, 284, 378], height: 80 }
  ),
  sectionPage(deck, '01', '经营概况', '[本章要点：总体情况、收入与毛利、毛利率变化]'),
  {
    title: '总体情况',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '总体情况');
      ['[营业收入]', '[毛利]', '[毛利率]'].forEach((name, index) =>
        tile(part, deck, {
          name: `Body 指标${MARKS[index]}`,
          x: 54 + index * 290,
          y: 104,
          w: 272,
          h: 150,
          label: name,
          value: '[本期数值]',
          note: '[较上期的变化]'
        })
      );
      card(part, deck, {
        name: 'Body 本期概述',
        x: 54,
        y: 278,
        w: 852,
        h: 166,
        label: '本期概述',
        labelStyle: label,
        title: '[总体判断]',
        note: '[概述本期经营的整体情况、主要变化和原因]'
      });
    }
  },
  {
    title: '收入与毛利',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '收入与毛利');
      sheet(part, {
        name: '收入与毛利',
        x: 54,
        y: 108,
        widths: [212, 160, 160, 160, 160],
        rowHeight: 46,
        rows: [
          ['业务板块', '上期收入', '本期收入', '上期毛利', '本期毛利'],
          ['[业务一]', ...AMOUNTS],
          ['[业务二]', ...AMOUNTS],
          ['[业务三]', ...AMOUNTS],
          ['合计', ...AMOUNTS]
        ]
      });
      card(part, deck, {
        name: 'Body 口径说明',
        x: 54,
        y: 404,
        w: 852,
        h: 54,
        title: '[金额单位、成本包含范围和统计口径]',
        titleSize: 12.5,
        shadow: null,
        inset: { l: 20, r: 20, t: 8, b: 8 }
      });
    }
  },
  {
    title: '毛利率变化',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '毛利率变化');
      card(part, deck, {
        name: 'Body 变化最大的业务',
        x: 626,
        y: 104,
        w: 280,
        h: 196,
        label: '变化最大的业务',
        labelStyle: label,
        title: '[业务名称]',
        titleSize: 20,
        note: '[毛利率变动及对整体的影响]'
      });
      tile(part, deck, {
        name: 'Body 其他业务',
        x: 626,
        y: 320,
        w: 280,
        h: 138,
        label: '其他业务',
        fixedLabel: true,
        value: '[变化幅度]',
        note: '[其他业务的毛利率变化]'
      });
      text(part, {
        name: 'Body 图表说明',
        ph: 'body',
        x: 56,
        y: 414,
        w: 546,
        h: lines(11),
        text: [{ runs: '[各业务毛利率]（图表为占位数据，请替换）', size: 11, color: p.muted }],
        type
      });
    }
  },
  sectionPage(deck, '02', '分析与举措', '[本章要点：重点项目、问题原因、改进措施、下一步安排]'),
  {
    title: '重点项目分析',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '重点项目分析');
      sheet(part, {
        name: '成本明细',
        x: 54,
        y: 108,
        widths: [180, 104, 104, 134],
        rowHeight: 46,
        rows: [
          ['成本项目', '预算', '实际', '依据'],
          ['[成本项一]', '[金额]', '[金额]', '[凭证或记录]'],
          ['[成本项二]', '[金额]', '[金额]', '[凭证或记录]'],
          ['[成本项三]', '[金额]', '[金额]', '[凭证或记录]'],
          ['合计', '[金额]', '[金额]', '']
        ]
      });
      tile(part, deck, {
        name: 'Body 实际毛利',
        x: 604,
        y: 108,
        w: 302,
        h: 230,
        label: '实际毛利',
        fixedLabel: true,
        value: '[金额]',
        note: '[与预算毛利的差异及原因]'
      });
      card(part, deck, {
        name: 'Body 项目说明',
        x: 54,
        y: 362,
        w: 852,
        h: 96,
        label: '项目说明',
        labelStyle: label,
        title: '[项目或订单名称、归属的业务板块和选取理由]',
        titleSize: 15
      });
    }
  },
  {
    title: '问题与原因',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '问题与原因');
      MARKS.slice(0, 2).forEach((mark, index) =>
        card(part, deck, {
          name: `Body 问题${mark}`,
          x: 54 + index * 436,
          y: 104,
          w: 416,
          h: 340,
          label: `问题${mark}`,
          labelStyle: label,
          title: '[问题及其表现]',
          titleSize: 19,
          note: '[相关数据]',
          lines: [
            { runs: '[原因分析]', size: 12, color: p.body, before: 12, line: 140 },
            { runs: '[尚需核实的事项]', size: 11, color: p.muted, before: 16 }
          ]
        })
      );
    }
  },
  {
    title: '改进措施',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '改进措施');
      MARKS.forEach((mark, index) => measure(part, mark, index));
    }
  },
  {
    title: '下一步计划',
    layout: 'steps',
    shapes(part) {
      pageTitle(part, deck, '下一步计划');
      WORKS.forEach((mark, index) =>
        card(part, deck, {
          name: `Body 工作${mark}`,
          x: 54 + index * 218,
          y: index % 2 === 0 ? 112 : 330,
          w: 200,
          h: 156,
          round: 12,
          label: `[工作${mark}]`,
          captionInBody: true,
          labelStyle: label,
          title: '[时间节点]',
          titleSize: 15,
          note: '[工作内容和交付物]',
          noteSize: 11,
          inset: { l: 18, r: 14, t: 16, b: 12 }
        })
      );
    }
  },
  {
    title: '需协调与决策事项',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '需协调与决策事项');
      card(part, deck, {
        name: 'Body 需协调事项',
        x: 54,
        y: 104,
        w: 416,
        h: 274,
        label: '需协调事项',
        labelStyle: label,
        title: '[需要的支持或资源]',
        titleSize: 19,
        note: '[说明原因和期望的解决时间]'
      });
      card(part, deck, {
        name: 'Body 需会议决定',
        x: 490,
        y: 104,
        w: 416,
        h: 274,
        label: '需会议决定',
        labelStyle: label,
        title: '[需决定的事项]',
        titleSize: 19,
        note: '[建议方案及理由]'
      });
      bar(part, '会前准备', '[需会前准备的材料]');
    }
  },
  {
    title: '会议决定',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '会议决定');
      shape(part, {
        name: '装饰 决定事项底',
        x: 54,
        y: 104,
        w: 852,
        h: 150,
        prst: 'roundRect',
        adj: radius(14, 852, 150),
        fill: linear(
          [
            [0, p.deep],
            [100, p.primary]
          ],
          0
        ),
        shadow: { blur: 22, dist: 7, alpha: 0.2, color: p.primary }
      });
      caption(
        part,
        deck,
        '会议决定',
        { x: 82, y: 130, w: 796 },
        { color: lightLabelColor, spc: 2 }
      );
      text(part, {
        name: 'Body 决定事项',
        ph: 'body',
        x: 82,
        y: 156,
        w: 796,
        h: 76,
        anchor: 't',
        text: [{ runs: '[请会议决定的事项]', size: 24, bold: true, ...WHITE(1) }],
        type
      });
      card(part, deck, {
        name: 'Body 会议结论',
        x: 54,
        y: 278,
        w: 416,
        h: 166,
        label: '会议结论',
        labelStyle: label,
        title: '[决定内容；未定的写明后续安排]',
        titleSize: 15
      });
      card(part, deck, {
        name: 'Body 执行安排',
        x: 490,
        y: 278,
        w: 416,
        h: 166,
        label: '执行安排',
        labelStyle: label,
        title: '[责任人、时间节点和复核方式]',
        titleSize: 15
      });
    }
  },
  closingPage(deck, '[部门]    ·    [期间]    ·    [汇报人]')
];
