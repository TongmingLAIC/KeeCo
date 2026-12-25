/** 部门周例会汇报: the tables a department goes through every week, one topic a page. */
import { formRows, connector, lines, pageNumber, shape, solid, table, text } from './deck-kit.mjs';

const p = {
  main: '2F6FDE',
  band: 'EDF3FE',
  rule: 'CFDCF0',
  gridline: 'E6ECF5',
  ink: '1F2A3D',
  body: '46536A',
  muted: '7C889B',
  paper: 'FFFFFF',
  series: 'F2A65A'
};
const type = { latin: 'Arial', ea: '微软雅黑' };
const LEFT = 40;
const WIDTH = 880;

const head = { ...type, size: 12, bold: true, color: p.ink, fill: p.band, align: 'center' };
const cells = { ...type, size: 12, color: p.ink };
const centered = { align: 'center' };
const line = { color: p.rule };

const layouts = {
  cover: {
    placeholders: [
      { type: 'title', x: 72, y: 168, w: 780, h: lines(44), size: 44 },
      { type: 'body', idx: 1, x: 72, y: 250, w: 780, h: lines(20), size: 20 }
    ],
    draw(part) {
      shape(part, { name: '底色', x: 0, y: 404, w: 960, h: 136, fill: solid(p.main) });
    }
  },
  bullets: {
    placeholders: [
      { type: 'title', x: LEFT, y: 14, w: 700, h: lines(22), size: 22 },
      { type: 'body', idx: 1, x: LEFT, y: 78, w: WIDTH, h: 410, size: 14 }
    ],
    draw(part) {
      connector(part, { x1: LEFT, y1: 62, x2: LEFT + WIDTH, y2: 62, width: 1.5, color: p.main });
    }
  }
};

const title = (part, runs) => {
  text(part, {
    name: 'Title',
    ph: 'title',
    x: LEFT,
    y: 14,
    w: 700,
    h: lines(22),
    anchor: 'ctr',
    text: [{ runs, bold: true }],
    type: { ...type, size: 22, color: p.ink }
  });
  pageNumber(part, { x: 820, y: 508, w: 100, h: 18, ...type, size: 10, color: p.muted });
};

/** A shaded heading above a block, for pages that hold more than one. */
const blockTitle = (part, runs, x, y, w) =>
  text(part, {
    name: `标签 ${runs}`,
    x,
    y,
    w,
    h: 24,
    text: [{ runs, bold: true }],
    type: { ...type, size: 13, color: p.main }
  });

const grid = (part, name, y, widths, header, prompts, count, { rowHeight, columns, x = LEFT }) =>
  table(part, {
    name,
    x,
    y,
    widths,
    heights: [30, rowHeight],
    rows: formRows(header, prompts, count),
    head,
    cells,
    columns,
    line
  });

const MILESTONES = ['一', '二', '三', '四', '五'];

const pages = [
  {
    title: '封面',
    layout: 'cover',
    draw(part) {
      text(part, {
        name: 'Body 单位名称',
        ph: 'body',
        idx: 1,
        x: 72,
        y: 44,
        w: 600,
        h: lines(16),
        text: ['[单位名称]'],
        type: { ...type, size: 16, color: p.body }
      });
      text(part, {
        name: 'Title',
        ph: 'title',
        x: 72,
        y: 168,
        w: 780,
        h: lines(44),
        text: [{ runs: '部门周例会汇报', bold: true }],
        type: { ...type, size: 44, color: p.ink }
      });
      text(part, {
        name: 'Body 汇报周期',
        ph: 'body',
        idx: 2,
        x: 72,
        y: 250,
        w: 780,
        h: lines(20),
        text: ['[年份]年第[周次]周（[起止日期]）'],
        type: { ...type, size: 20, color: p.body }
      });
      [
        ['汇报部门', '[部门名称]'],
        ['汇报人', '[姓名]'],
        ['汇报日期', '[日期]']
      ].forEach(([label, value], index) => {
        const x = 72 + index * 280;
        text(part, {
          name: `标签 ${label}`,
          x,
          y: 436,
          w: 240,
          h: 20,
          text: [label],
          type: { ...type, size: 12, color: 'DCE8FD' }
        });
        text(part, {
          name: `Body ${label}`,
          ph: 'body',
          idx: 3 + index,
          x,
          y: 456,
          w: 240,
          h: lines(18),
          text: [value],
          type: { ...type, size: 18, color: 'FFFFFF' }
        });
      });
    }
  },
  {
    title: '上周待办完成情况',
    draw(part) {
      title(part, '上周待办完成情况');
      grid(
        part,
        '上周待办',
        78,
        [44, 262, 76, 88, 90, 320],
        [
          '序号',
          '待办事项',
          '责任人',
          '要求完成',
          '状态',
          '完成情况（未完成事项注明原因及调整时间）'
        ],
        ['序号', '待办事项', '姓名', '日期', '完成/延期', '结果或原因'],
        8,
        {
          rowHeight: 47,
          columns: [centered, {}, centered, centered, centered, {}]
        }
      );
    }
  },
  {
    title: '项目进展总表',
    draw(part) {
      title(part, '项目进展总表');
      grid(
        part,
        '项目进展',
        78,
        [44, 160, 78, 262, 178, 78, 80],
        ['序号', '项目名称', '当前阶段', '本周进展', '下一里程碑及时间', '负责人', '总体状态'],
        ['序号', '项目名称', '阶段', '本周工作成果', '里程碑，计划日期', '姓名', '正常/滞后'],
        7,
        {
          rowHeight: 53,
          columns: [centered, { bold: true }, centered, {}, {}, centered, centered]
        }
      );
    }
  },
  {
    title: '重点项目进展',
    draw(part) {
      title(part, '重点项目进展：[项目名称]');
      const label = (value) => ({ text: value, bold: true, fill: p.band, align: 'center' });
      table(part, {
        name: '项目信息',
        x: LEFT,
        y: 76,
        widths: [86, 208, 86, 207, 86, 207],
        heights: [28],
        rows: [
          [
            label('项目负责人'),
            '[姓名]',
            label('当前阶段'),
            '[阶段]',
            label('总体状态'),
            '[正常/滞后]'
          ],
          [
            label('报告周期'),
            '[起止日期]',
            label('投入人数'),
            '[人数]',
            label('预算执行'),
            '[已用/总额]'
          ]
        ],
        cells,
        line
      });
      shape(part, {
        name: '标签 里程碑',
        x: LEFT,
        y: 144,
        w: 86,
        h: 84,
        fill: solid(p.band),
        line: { width: 0.75, color: p.rule },
        text: [{ runs: '里程碑', bold: true, align: 'center' }],
        type: { ...type, size: 12, color: p.ink }
      });
      shape(part, {
        name: '边框',
        x: LEFT + 86,
        y: 144,
        w: WIDTH - 86,
        h: 84,
        line: { width: 0.75, color: p.rule }
      });
      connector(part, {
        x1: 146,
        y1: 186,
        x2: 902,
        y2: 186,
        width: 1.5,
        color: p.rule,
        end: 'triangle'
      });
      MILESTONES.forEach((mark, index) => {
        const x = 138 + index * 152;
        shape(part, { name: `装饰 里程碑${mark}`, x, y: 150, w: 144, h: 74 });
        shape(part, {
          name: '装饰 节点',
          x: x + 67,
          y: 181,
          w: 10,
          h: 10,
          prst: 'ellipse',
          fill: solid(p.main)
        });
        text(part, {
          name: `Body 里程碑${mark}`,
          ph: 'body',
          idx: 10 + index,
          x: x + 2,
          y: 151,
          w: 140,
          h: 72,
          anchor: 'ctr',
          text: [
            {
              runs: index === 0 ? '[日期]' : '',
              size: 11,
              color: p.muted,
              align: 'center',
              after: 20
            },
            { runs: index === 0 ? '[里程碑]' : '', size: 11.5, color: p.ink, align: 'center' }
          ],
          type
        });
      });
      grid(
        part,
        '本周工作',
        242,
        [40, 268, 128, 70, 74],
        ['序号', '本周工作内容', '交付物', '责任人', '完成度'],
        ['序号', '工作内容', '交付物', '姓名', '%'],
        5,
        { rowHeight: 44, columns: [centered, {}, {}, centered, centered] }
      );
      [
        ['存在问题', '[问题、影响及已采取的措施]', 242, 118],
        ['下周安排', '[工作内容、责任人及完成时间]', 374, 118]
      ].forEach(([label, prompt, y, h], index) => {
        shape(part, {
          name: `标签 ${label}`,
          x: 636,
          y,
          w: 284,
          h: 30,
          fill: solid(p.band),
          line: { width: 0.75, color: p.rule },
          text: [{ runs: label, bold: true, align: 'center' }],
          type: { ...type, size: 12, color: p.ink }
        });
        shape(part, {
          name: `Body ${label}`,
          ph: 'body',
          idx: 20 + index,
          x: 636,
          y: y + 30,
          w: 284,
          h: h - 30 + (index ? 10 : 6),
          line: { width: 0.75, color: p.rule },
          inset: { l: 10, r: 10, t: 6, b: 6 },
          anchor: 't',
          text: [{ runs: prompt, after: 3 }],
          type: { ...type, size: 12, color: p.ink }
        });
      });
    }
  },
  {
    title: '关键指标',
    draw(part) {
      title(part, '关键指标');
      grid(
        part,
        '指标',
        78,
        [160, 84, 84, 84, 84, 84, 300],
        ['指标', '单位', '本周', '上周', '环比', '月度目标', '变化原因'],
        ['指标名称', '单位', '数值', '数值', '±%', '目标值', '变化原因'],
        4,
        {
          rowHeight: 34,
          columns: [{ bold: true }, centered, centered, centered, centered, centered, {}]
        }
      );
      blockTitle(part, '近八周趋势', LEFT, 258, 420);
      blockTitle(part, '本周分类构成', 500, 258, 420);
    },
    charts: [
      {
        name: '趋势',
        type: 'line',
        x: 40,
        y: 284,
        w: 430,
        h: 214,
        categories: ['第1周', '第2周', '第3周', '第4周', '第5周', '第6周', '第7周', '第8周'],
        series: [
          { name: '指标一', values: [5, 5, 5, 5, 5, 5, 5, 5] },
          { name: '指标二', values: [3, 3, 3, 3, 3, 3, 3, 3] }
        ],
        style: { labels: false }
      },
      {
        name: '构成',
        type: 'column',
        x: 500,
        y: 284,
        w: 420,
        h: 214,
        categories: ['类别一', '类别二', '类别三', '类别四', '类别五'],
        series: [{ name: '本周', values: [4, 4, 4, 4, 4] }]
      }
    ]
  },
  {
    title: '人力投入情况',
    draw(part) {
      title(part, '人力投入情况');
      grid(
        part,
        '人力投入',
        78,
        [160, 72, 72, 176, 270, 130],
        ['项目或工作', '计划人数', '实际人数', '主要成员', '本周主要工作', '缺口及安排'],
        ['项目名称', '人数', '人数', '姓名', '工作内容', '缺口及补充安排'],
        7,
        { rowHeight: 53, columns: [{ bold: true }, centered, centered, {}, {}, {}] }
      );
    }
  },
  {
    title: '下周工作计划',
    draw(part) {
      title(part, '下周工作计划');
      grid(
        part,
        '下周计划',
        78,
        [44, 150, 310, 184, 82, 110],
        ['序号', '项目或类别', '工作内容', '交付物', '责任人', '完成时间'],
        ['序号', '项目名称', '工作内容', '交付物', '姓名', '日期'],
        8,
        { rowHeight: 47, columns: [centered, { bold: true }, {}, {}, centered, centered] }
      );
    }
  },
  {
    title: '风险与协调事项',
    draw(part) {
      title(part, '风险与协调事项');
      blockTitle(part, '风险', LEFT, 74, 300);
      grid(
        part,
        '风险',
        100,
        [250, 220, 270, 140],
        ['风险描述', '可能影响', '应对措施', '责任人及时间'],
        ['风险描述', '影响范围及程度', '应对措施', '姓名，日期'],
        4,
        { rowHeight: 40, columns: [{}, {}, {}, centered] }
      );
      blockTitle(part, '提请协调事项', LEFT, 304, 500);
      grid(
        part,
        '协调事项',
        330,
        [250, 220, 270, 140],
        ['事项', '协调部门或领导', '所需支持', '期望解决时间'],
        ['事项', '部门或领导', '决策、资源或配合事项', '日期'],
        3,
        { rowHeight: 44, columns: [{}, {}, {}, centered] }
      );
    }
  }
].map((page) => ({ layout: 'bullets', ...page }));

export const weeklyMeeting = {
  theme: 'briefing',
  type,
  palette: p,
  scheme: {
    dk1: p.ink,
    dk2: p.muted,
    lt2: p.paper,
    accent1: p.main,
    accent2: p.band,
    accent3: p.series
  },
  layouts,
  pages
};
