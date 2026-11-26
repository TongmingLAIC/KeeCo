/** 周例会汇报: a cover, contents, five meeting pages and a closing page. */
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
  standardLayouts,
  tile
} from './page-furniture.mjs';

const WHITE = (alpha) => ({ color: 'FFFFFF', alpha });
const primary = (deck) => ({ color: deck.palette.primary });
const MARKS = ['一', '二', '三'];

export const weeklyMeeting = {
  name: '周例会汇报',
  kicker: 'WEEKLY MEETING',
  theme: 'briefing',
  palette: {
    primary: '165DFF',
    deep: '0B3FBF',
    light: '4D8DFF',
    pale: 'B8CCFF',
    highlight: 'FFC53D',
    secondary: '94BFFF',
    ink: '1D2129',
    body: '4E5969',
    muted: '86909C',
    line: 'E5E6EB',
    paper: 'FFFFFF',
    card: 'F7F8FA',
    tint: 'EDF3FF'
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
      categories: ['类别一', '类别二', '类别三', '类别四'],
      series: [
        { name: '上期', values: [4, 2, 2, 1] },
        { name: '本期', values: [3, 3, 3, 2] }
      ]
    }
  }
};

const deck = weeklyMeeting;
const p = deck.palette;
const type = deck.type;
deck.layouts = standardLayouts(deck);

/** The chart's caption, under the figure. */
const chartNote = (part, wording) =>
  text(part, {
    name: 'Body 图表说明',
    ph: 'body',
    x: 56,
    y: 414,
    w: 546,
    h: lines(11),
    text: [{ runs: `${wording}（图表为占位数据，请替换）`, size: 11, color: p.muted }],
    type
  });

deck.pages = [
  coverPage(deck, '[会议主题]', '[部门]    ·    [汇报人]    ·    [日期]'),
  contentsPage(deck, ['本周结论', '已完成事项', '进展对比', '下周分工', '待定事项']),
  {
    title: '本周结论',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '本周结论');
      shape(part, {
        name: '装饰 结论底',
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
        '核心结论',
        { x: 80, y: 130, w: 352 },
        { color: lightLabelColor, spc: 2 }
      );
      text(part, {
        name: 'Body 核心结论',
        ph: 'body',
        x: 80,
        y: 156,
        w: 352,
        h: 264,
        anchor: 't',
        text: [
          { runs: '[本周最主要的进展或结论]', size: 21, bold: true, ...WHITE(1), line: 130 },
          { runs: '[补充说明：完成情况与数据来源]', size: 12, ...WHITE(0.9), before: 12, line: 145 }
        ],
        type
      });
      card(part, deck, {
        name: 'Body 问题与风险',
        x: 482,
        y: 104,
        w: 424,
        h: 162,
        label: '需要关注',
        labelStyle: primary(deck),
        title: '[需要会上关注的问题或风险]',
        note: '[影响及当前的处理办法]'
      });
      card(part, deck, {
        name: 'Body 协同事项',
        x: 482,
        y: 282,
        w: 424,
        h: 162,
        label: '需要协同',
        labelStyle: primary(deck),
        title: '[需要其他人配合的事项]',
        note: '[期望的配合方式与时间]'
      });
    }
  },
  {
    title: '已完成事项',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '已完成事项');
      MARKS.forEach((mark, index) => {
        const x = 54 + index * 290;
        shape(part, {
          name: `装饰 事项${mark}底`,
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
          name: `Body 事项${mark}`,
          ph: 'body',
          x: x + 22,
          y: 187,
          w: 228,
          h: 234,
          anchor: 't',
          text: [
            { runs: `[事项${mark}]`, size: 17, bold: true, color: p.ink },
            { runs: '[完成情况与结果]', size: 11.5, color: p.body, before: 8, line: 145 },
            { runs: '[负责人]    ·    [完成日期]', size: 10.5, color: p.muted, before: 14 }
          ],
          type
        });
      });
    }
  },
  {
    title: '进展对比',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '进展对比');
      tile(part, deck, {
        name: 'Body 指标一',
        x: 626,
        y: 104,
        w: 280,
        h: 142,
        label: '[指标名称]',
        value: '[本期数值]',
        note: '[与上期或计划的差异]'
      });
      tile(part, deck, {
        name: 'Body 指标二',
        x: 626,
        y: 266,
        w: 280,
        h: 142,
        label: '[对比指标]',
        value: '[上期数值]',
        note: '[统计口径和数据来源]'
      });
      chartNote(part, '[进展说明]');
    }
  },
  {
    title: '下周分工',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '下周分工');
      table(part, {
        name: '下周分工',
        x: 54,
        y: 110,
        widths: [282, 170, 180, 220],
        rowHeight: [50, 54, 54, 54, 54],
        rows: [
          ['工作项', '负责人', '完成时间', '交付物'],
          ...Array.from({ length: 4 }, () => ['[工作项]', '[负责人]', '[时间]', '[交付物]'])
        ],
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
      shape(part, {
        name: 'Body 协同',
        ph: 'body',
        x: 54,
        y: 416,
        w: 852,
        h: 50,
        prst: 'roundRect',
        adj: [['adj', 50000]],
        fill: solid(p.tint),
        inset: { l: 22, r: 22 },
        text: [{ runs: '[需要其他人配合的事项]', size: 12, color: p.body }],
        type
      });
    }
  },
  {
    title: '待定事项',
    layout: 'bullets',
    shapes(part) {
      pageTitle(part, deck, '待定事项');
      card(part, deck, {
        name: 'Body 需会上决定',
        x: 54,
        y: 104,
        w: 416,
        h: 274,
        label: '需会上决定',
        labelStyle: primary(deck),
        title: '[需要会议决定的事项]',
        titleSize: 19,
        note: '[可选方案及建议]'
      });
      card(part, deck, {
        name: 'Body 决定前的安排',
        x: 490,
        y: 104,
        w: 416,
        h: 274,
        label: '决定前的安排',
        labelStyle: primary(deck),
        title: '[未决期间的工作安排]',
        titleSize: 19,
        note: '[责任人和复议时间]'
      });
      shape(part, {
        name: '装饰 决议底',
        x: 54,
        y: 400,
        w: 852,
        h: 66,
        prst: 'roundRect',
        adj: radius(14, 852, 66),
        fill: linear(
          [
            [0, p.deep],
            [100, p.primary]
          ],
          0
        )
      });
      text(part, {
        name: '标签 会议决议',
        x: 78,
        y: 422,
        w: 76,
        h: 22,
        text: [{ runs: '会议决议', size: 15, bold: true, ...WHITE(0.78) }],
        type
      });
      text(part, {
        name: 'Body 会议决议',
        ph: 'body',
        x: 166,
        y: 413,
        w: 716,
        h: lines(15),
        text: [{ runs: '[决议结果；未定的写明后续安排]', size: 15, bold: true, ...WHITE(1) }],
        type
      });
    }
  },
  closingPage(deck, '[会议主题]    ·    [汇报人]    ·    [日期]')
];
