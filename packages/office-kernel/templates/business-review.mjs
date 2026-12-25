/** 季度经营分析: statement-style pages. Titles state the finding; tables are ruled, not boxed. */
import { connector, formRows, lines, pageNumber, shape, solid, table, text } from './deck-kit.mjs';

const p = {
  main: '17916B',
  ink: '1F2B2A',
  body: '4A5756',
  muted: '83908E',
  rule: 'DCE5E2',
  gridline: 'E9EFED',
  shade: 'EFF8F4',
  paper: 'FFFFFF',
  second: '8FD3B9',
  third: 'D3DBD9'
};
const type = { latin: 'Arial', ea: '微软雅黑' };
const LEFT = 48;
const WIDTH = 864;

const head = { ...type, size: 11.5, bold: true, color: p.ink, anchor: 'b', inset: [6, 6, 4, 6] };
const cells = { ...type, size: 12, color: p.ink, inset: [6, 6, 4, 4] };
const line = { color: p.rule, edges: 'B' };
const figure = { align: 'right' };
const middle = { align: 'center' };
/** A text column that follows a right-aligned figure. */
const after = { inset: [22, 6, 4, 4] };

const layouts = {
  cover: {
    placeholders: [
      { type: 'title', x: 348, y: 176, w: 560, h: lines(42), size: 42 },
      { type: 'body', idx: 1, x: 348, y: 252, w: 560, h: lines(22), size: 22 }
    ],
    draw(part) {
      shape(part, { name: '底色', x: 0, y: 0, w: 288, h: 540, fill: solid(p.main) });
    }
  },
  bullets: {
    placeholders: [
      { type: 'title', x: LEFT, y: 22, w: WIDTH, h: 62, size: 22 },
      { type: 'body', idx: 1, x: LEFT, y: 100, w: WIDTH, h: 380, size: 14 }
    ],
    draw(part) {
      connector(part, { x1: LEFT, y1: 506, x2: LEFT + WIDTH, y2: 506, width: 0.75, color: p.rule });
    }
  }
};

/** The page's finding over up to two lines, and where its figures come from. */
const frame = (part, finding, source = '[报表名称、统计口径和截止日期]') => {
  text(part, {
    name: 'Title',
    ph: 'title',
    x: LEFT,
    y: 22,
    w: WIDTH,
    h: 62,
    anchor: 'ctr',
    text: [{ runs: finding, bold: true, line: 112 }],
    type: { ...type, size: 22, color: p.ink }
  });
  if (source) {
    text(part, {
      name: '标签 数据来源',
      x: LEFT,
      y: 511,
      w: 52,
      h: 16,
      text: ['数据来源：'],
      type: { ...type, size: 9.5, color: p.muted }
    });
    text(part, {
      name: 'Body 数据来源',
      ph: 'body',
      idx: 30,
      x: LEFT + 50,
      y: 506,
      w: 690,
      h: 26,
      text: [source],
      type: { ...type, size: 9.5, color: p.muted }
    });
  }
  pageNumber(part, { x: 832, y: 510, w: 80, h: 18, ...type, size: 10, color: p.muted });
};

/** A ruled table under a heavy top rule, the way a financial statement is set. */
const statement = (part, options) => {
  const {
    name,
    x = LEFT,
    y,
    widths,
    header,
    prompts,
    count,
    given,
    rowHeight,
    columns,
    total
  } = options;
  const width = widths.reduce((sum, item) => sum + item, 0);
  connector(part, { x1: x, y1: y, x2: x + width, y2: y, width: 1.5, color: p.main });
  const rows = formRows(header, prompts, count, given);
  if (total) rows.push(total.map((value) => ({ text: value, bold: true, fill: p.shade })));
  table(part, {
    name,
    x,
    y,
    widths,
    heights: [34, rowHeight],
    rows,
    head,
    cells,
    columns,
    line,
    total: Boolean(total)
  });
};

const blockTitle = (part, runs, x, y, w) =>
  text(part, {
    name: `标签 ${runs}`,
    x,
    y,
    w,
    h: 22,
    text: [{ runs, bold: true }],
    type: { ...type, size: 13, color: p.ink }
  });

/** Running commentary beside a chart or a table. */
const commentary = (part, name, { x, y, w, h, idx = 40, prompts }) =>
  text(part, {
    name: `Body ${name}`,
    ph: 'body',
    idx,
    x,
    y,
    w,
    h,
    anchor: 't',
    text: prompts.map((runs) => ({ runs, line: 130, after: 8 })),
    type: { ...type, size: 13, color: p.body }
  });

const quarter = ['第一月', '第二月', '第三月'];

const pages = [
  {
    title: '封面',
    layout: 'cover',
    draw(part) {
      text(part, {
        name: 'Body 单位名称',
        ph: 'body',
        idx: 2,
        x: 36,
        y: 40,
        w: 222,
        h: 60,
        anchor: 't',
        text: ['[单位名称]'],
        type: { ...type, size: 16, color: 'FFFFFF' }
      });
      text(part, {
        name: 'Title',
        ph: 'title',
        x: 348,
        y: 176,
        w: 560,
        h: lines(42),
        text: [{ runs: '季度经营分析报告', bold: true }],
        type: { ...type, size: 42, color: p.ink }
      });
      text(part, {
        name: 'Body 报告期',
        ph: 'body',
        idx: 1,
        x: 348,
        y: 252,
        w: 560,
        h: lines(22),
        text: ['[年份]年第[季度]季度'],
        type: { ...type, size: 22, color: p.body }
      });
      ['编制部门', '汇报人', '报告日期'].forEach((label, index) => {
        text(part, {
          name: `标签 ${label}`,
          x: 36,
          y: 392 + index * 36,
          w: 64,
          h: 24,
          text: [label],
          type: { ...type, size: 12, color: 'D5F1E6' }
        });
        text(part, {
          name: `Body ${label}`,
          ph: 'body',
          idx: 3 + index,
          x: 104,
          y: 387 + index * 36,
          w: 166,
          h: lines(12.5),
          text: [['[部门名称]', '[姓名]', '[日期]'][index]],
          type: { ...type, size: 12.5, color: 'FFFFFF' }
        });
      });
    }
  },
  {
    title: '经营结论',
    draw(part) {
      frame(part, '[概括本季度经营成果、主要变化及提请决策的事项]');
      statement(part, {
        name: '经营结论',
        y: 100,
        widths: [96, 268, 270, 230],
        header: ['方面', '结论', '依据', '下季度措施'],
        prompts: ['方面', '结论', '数据及对比口径', '措施、责任人'],
        given: [['收入'], ['利润'], ['现金流'], ['费用'], ['订单']],
        count: 5,
        rowHeight: 70,
        columns: [{ bold: true }, {}, {}, {}]
      });
    }
  },
  {
    title: '主要指标完成情况',
    draw(part) {
      frame(part, '[预算指标总体完成情况，未完成指标及差额]');
      statement(part, {
        name: '主要指标',
        y: 100,
        widths: [164, 60, 96, 96, 84, 96, 84, 96, 88],
        header: [
          '指标',
          '单位',
          '本季实际',
          '本季预算',
          '完成率',
          '上年同期',
          '同比',
          '本年累计',
          '年度进度'
        ],
        prompts: ['指标名称', '单位', '数值', '数值', '%', '数值', '±%', '数值', '%'],
        given: [
          ['营业收入', '万元'],
          ['毛利额', '万元'],
          ['毛利率', '%'],
          ['期间费用', '万元'],
          ['经营利润', '万元'],
          ['新签合同额', '万元'],
          ['经营现金净流入', '万元'],
          ['应收账款余额', '万元'],
          ['人均收入', '万元']
        ],
        count: 9,
        rowHeight: 40,
        columns: [
          { bold: true },
          middle,
          { ...figure, bold: true },
          figure,
          figure,
          figure,
          figure,
          figure,
          figure
        ]
      });
    }
  },
  {
    title: '收入完成情况',
    draw(part) {
      frame(part, '[收入较预算及上年同期的变动金额和主要原因]');
      blockTitle(part, '分月收入（万元）', LEFT, 100, 300);
      blockTitle(part, '变化原因', 640, 100, 260);
      commentary(part, '变化原因', {
        x: 640,
        y: 128,
        w: 272,
        h: 360,
        prompts: [
          '[首要影响因素、金额及发生月份]',
          '[其他影响因素及金额]',
          '[一次性因素及对下季度的影响]'
        ]
      });
    },
    charts: [
      {
        name: '分月收入',
        type: 'column',
        x: 48,
        y: 126,
        w: 560,
        h: 366,
        categories: quarter,
        series: [
          { name: '本年实际', values: [5, 5, 5] },
          { name: '本年预算', values: [5, 5, 5] },
          { name: '上年同期', values: [4, 4, 4] }
        ],
        style: { gap: 60, size: 11 }
      }
    ]
  },
  {
    title: '分业务收入与毛利',
    draw(part) {
      frame(part, '[收入增长的主要来源，毛利率变动较大的业务]');
      statement(part, {
        name: '分业务收入与毛利',
        y: 100,
        widths: [180, 98, 98, 88, 98, 98, 100, 104],
        header: [
          '业务',
          '本季收入',
          '上年同期',
          '同比',
          '本季毛利',
          '上年同期',
          '本季毛利率',
          '毛利率变化'
        ],
        prompts: ['业务名称', '金额', '金额', '±%', '金额', '金额', '%', '±百分点'],
        count: 5,
        rowHeight: 40,
        columns: [{ bold: true }, figure, figure, figure, figure, figure, figure, figure],
        total: ['合计', '', '', '', '', '', '', '']
      });
      commentary(part, '业务说明', {
        x: LEFT,
        y: 390,
        w: WIDTH,
        h: 104,
        prompts: ['[变动较大的业务、原因及对整体毛利率的影响]']
      });
    }
  },
  {
    title: '利润变动因素',
    draw(part) {
      frame(part, '[利润变动金额，主要影响因素及各自影响金额]');
      blockTitle(part, '各因素对利润的影响（万元）', LEFT, 100, 400);
      statement(part, {
        name: '利润变动因素',
        x: 520,
        y: 104,
        widths: [104, 76, 212],
        header: ['因素', '影响金额', '说明'],
        prompts: ['因素', '±金额', '具体情况及持续性'],
        count: 6,
        rowHeight: 58,
        columns: [{ bold: true }, figure, after]
      });
    },
    charts: [
      {
        name: '利润变动因素',
        type: 'bar',
        x: 48,
        y: 126,
        w: 440,
        h: 366,
        categories: ['因素一', '因素二', '因素三', '因素四', '因素五', '因素六'],
        series: [{ name: '影响金额', values: [3, 3, 3, -2, -2, -2] }],
        style: { gap: 55, size: 11, baseline: false }
      }
    ]
  },
  {
    title: '费用执行情况',
    draw(part) {
      frame(part, '[费用总体执行情况，超支项目及原因]');
      statement(part, {
        name: '费用执行',
        y: 100,
        widths: [160, 100, 100, 84, 100, 320],
        header: ['费用项目', '本季预算', '本季实际', '执行率', '差额', '差异原因及处理'],
        prompts: ['费用项目', '金额', '金额', '%', '±金额', '原因及处理措施'],
        given: [
          ['人工成本'],
          ['市场费用'],
          ['研发费用'],
          ['差旅费'],
          ['房租物业'],
          ['折旧摊销'],
          ['其他费用']
        ],
        count: 7,
        rowHeight: 42,
        columns: [{ bold: true }, figure, figure, figure, figure, after],
        total: ['合计', '', '', '', '', '']
      });
    }
  },
  {
    title: '现金流与应收账款',
    draw(part) {
      frame(part, '[期末现金余额及可支撑月数，逾期应收账款金额及主要客户]');
      blockTitle(part, '近六个月现金流（万元）', LEFT, 100, 300);
      blockTitle(part, '应收账款账龄（万元）', 512, 100, 300);
      statement(part, {
        name: '应收账龄',
        x: 512,
        y: 128,
        widths: [104, 80, 72, 144],
        header: ['逾期时间', '金额', '占比', '主要客户及催收安排'],
        prompts: ['账龄区间', '金额', '%', '客户、责任人'],
        given: [['未逾期'], ['30天以内'], ['31至90天'], ['91至180天'], ['180天以上']],
        count: 5,
        rowHeight: 58,
        columns: [{ bold: true }, figure, figure, after]
      });
    },
    charts: [
      {
        name: '现金流',
        type: 'column',
        x: 48,
        y: 126,
        w: 430,
        h: 366,
        categories: ['1月', '2月', '3月', '4月', '5月', '6月'],
        series: [
          { name: '经营流入', values: [5, 5, 5, 5, 5, 5] },
          { name: '经营流出', values: [4, 4, 4, 4, 4, 4] }
        ],
        style: { gap: 60, labels: false }
      }
    ]
  },
  {
    title: '上季度决议执行情况',
    draw(part) {
      frame(part, '[上季度决议事项总数、完成数量及未完成原因]', '[上季度会议纪要及执行记录]');
      statement(part, {
        name: '决议执行',
        y: 100,
        widths: [40, 258, 88, 92, 76, 310],
        header: ['序号', '决议事项', '责任人', '要求完成', '状态', '结果或未完成原因'],
        prompts: ['', '决议事项', '姓名', '日期', '状态', '结果、原因及调整后时间'],
        count: 7,
        rowHeight: 50,
        columns: [middle, {}, middle, middle, middle, {}]
      });
    }
  },
  {
    title: '主要问题与原因',
    draw(part) {
      frame(part, '[影响经营成果的主要问题及根本原因]');
      statement(part, {
        name: '主要问题',
        y: 100,
        widths: [166, 220, 270, 208],
        header: ['问题', '数据表现', '原因', '影响金额及期限'],
        prompts: ['问题', '指标、数值及对比', '经核实的原因；待核实的注明', '金额及持续时间'],
        count: 4,
        rowHeight: 86,
        columns: [{ bold: true }, {}, {}, {}]
      });
    }
  },
  {
    title: '下季度目标与措施',
    draw(part) {
      frame(part, '[下季度经营目标及主要实现措施]', '[年度预算及下季度滚动预测]');
      statement(part, {
        name: '目标与措施',
        y: 100,
        widths: [140, 92, 92, 312, 100, 128],
        header: ['目标', '本季实际', '下季目标', '措施', '责任人', '完成时间'],
        prompts: ['目标名称', '数值', '数值', '具体措施', '姓名', '日期'],
        count: 6,
        rowHeight: 58,
        columns: [{ bold: true }, figure, { ...figure, bold: true }, after, middle, middle]
      });
    }
  },
  {
    title: '提请决策事项',
    draw(part) {
      frame(part, '[提请本次会议审议的事项及最迟决策时间]', '');
      statement(part, {
        name: '决策事项',
        y: 100,
        widths: [160, 214, 214, 176, 100],
        header: ['事项', '方案一', '方案二', '建议及理由', '决策时限'],
        prompts: [
          '提请决策的事项',
          '做法、费用及效果',
          '做法、费用及效果',
          '推荐方案及理由',
          '日期'
        ],
        count: 3,
        rowHeight: 112,
        columns: [{ bold: true }, {}, {}, {}, middle]
      });
    }
  }
].map((page) => ({ layout: 'bullets', ...page }));

export const businessReview = {
  theme: 'briefing',
  type,
  palette: p,
  scheme: {
    dk1: p.ink,
    dk2: p.muted,
    lt2: p.paper,
    accent1: p.main,
    accent2: p.shade,
    accent3: p.second,
    accent4: p.third
  },
  layouts,
  pages
};
