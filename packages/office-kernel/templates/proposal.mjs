/** 合作方案提案: the page title sits in a left column and the content fills the rest. */
import { connector, formRows, lines, pageNumber, shape, solid, table, text } from './deck-kit.mjs';

const p = {
  main: '0E86B4',
  accent: 'F0A04B',
  ink: '1D2B36',
  body: '4B5A66',
  muted: '84919C',
  rule: 'D7E3EA',
  gridline: 'E8EFF3',
  shade: 'F2F8FB',
  deep: 'C9DEE8',
  paper: 'FFFFFF'
};
const type = { latin: 'Arial', ea: '微软雅黑' };
const X = 248;
const W = 672;

const head = { ...type, size: 12, bold: true, color: p.ink, fill: 'DFF0F7' };
const cells = { ...type, size: 12, color: p.ink, inset: [8, 8, 5, 5] };
const line = { color: p.rule, edges: 'TB' };
const middle = { align: 'center' };
const figure = { align: 'right' };
const lead = { bold: true, fill: p.shade };

const layouts = {
  cover: {
    placeholders: [
      { type: 'title', x: 64, y: 176, w: 660, h: lines(40), size: 40 },
      { type: 'body', idx: 1, x: 64, y: 254, w: 620, h: lines(18) * 2, size: 18 }
    ],
    draw(part) {
      shape(part, { name: '底色', x: 760, y: 0, w: 200, h: 540, fill: solid(p.main) });
      shape(part, { name: '底色', x: 760, y: 404, w: 200, h: 136, fill: solid(p.accent) });
      connector(part, { x1: 64, y1: 404, x2: 700, y2: 404, width: 0.75, color: p.rule });
    }
  },
  bullets: {
    placeholders: [
      { type: 'title', x: 40, y: 36, w: 176, h: 200, size: 24 },
      { type: 'body', idx: 1, x: X, y: 40, w: W, h: 440, size: 14 }
    ],
    draw(part) {
      connector(part, { x1: 228, y1: 40, x2: 228, y2: 500, width: 0.75, color: p.rule });
    }
  }
};

const frame = (part, title, lede) => {
  text(part, {
    name: 'Title',
    ph: 'title',
    x: 40,
    y: 36,
    w: 176,
    h: 66,
    anchor: 't',
    text: [{ runs: title, bold: true, line: 116 }],
    type: { ...type, size: 24, color: p.ink }
  });
  text(part, {
    name: 'Body 本页结论',
    ph: 'body',
    idx: 30,
    x: 40,
    y: 104,
    w: 176,
    h: 360,
    anchor: 't',
    text: [{ runs: lede, line: 140 }],
    type: { ...type, size: 14, color: p.body }
  });
  pageNumber(part, {
    x: 40,
    y: 484,
    w: 80,
    h: 18,
    align: 'left',
    ...type,
    size: 10,
    color: p.muted
  });
};

const sheet = (part, options) => {
  const {
    name,
    y = 40,
    widths,
    header,
    prompts,
    count,
    given,
    rowHeight,
    columns,
    total
  } = options;
  const rows = formRows(header, prompts, count, given);
  if (total) rows.push(total.map((value) => ({ text: value, bold: true, fill: p.shade })));
  table(part, {
    name,
    x: X,
    y,
    widths,
    heights: [32, rowHeight],
    rows,
    head,
    cells,
    columns,
    line,
    total: Boolean(total)
  });
};

const blockTitle = (part, runs, y) =>
  text(part, {
    name: `标签 ${runs}`,
    x: X,
    y,
    w: 400,
    h: 22,
    text: [{ runs, bold: true }],
    type: { ...type, size: 13, color: p.ink }
  });

const MARKS = ['一', '二', '三', '四', '五'];

/** A row of arrow-shaped steps. Each step is its own text box, so the row resizes to its steps. */
const steps = (part, name, prompts, { y, h, fill, color, border, size = 12.5 }) => {
  const gap = 6;
  const w = (W - gap * (prompts.length - 1)) / prompts.length;
  prompts.forEach((prompt, index) =>
    shape(part, {
      name: `Body ${name}${MARKS[index]}`,
      ph: 'body',
      idx: 60 + Math.round(y) + index,
      x: X + index * (w + gap),
      y,
      w,
      h,
      prst: 'homePlate',
      adj: [['adj', 16000]],
      fill: solid(fill),
      line: border ? { width: 0.75, color: border } : undefined,
      inset: { l: 12, r: 16, t: 5, b: 5 },
      text: [prompt].flat().map((runs, row) => ({ runs, bold: row === 0, line: 118 })),
      type: { ...type, size, color }
    })
  );
};

const pages = [
  {
    title: '封面',
    layout: 'cover',
    draw(part) {
      text(part, {
        name: 'Body 客户名称',
        ph: 'body',
        idx: 2,
        x: 64,
        y: 56,
        w: 600,
        h: lines(16),
        text: ['致：[客户名称]'],
        type: { ...type, size: 16, color: p.body }
      });
      text(part, {
        name: 'Title',
        ph: 'title',
        x: 64,
        y: 176,
        w: 660,
        h: lines(40),
        text: [{ runs: '[项目名称]合作方案', bold: true }],
        type: { ...type, size: 40, color: p.ink }
      });
      text(part, {
        name: 'Body 副题',
        ph: 'body',
        idx: 1,
        x: 64,
        y: 254,
        w: 620,
        h: lines(18) * 2,
        anchor: 't',
        text: [{ runs: '[概括本方案拟解决的主要问题及预期成效]', line: 125 }],
        type: { ...type, size: 18, color: p.body }
      });
      ['提案单位', '联系人', '版本与日期'].forEach((label, index) => {
        const x = 64 + index * 216;
        text(part, {
          name: `标签 ${label}`,
          x,
          y: 420,
          w: 200,
          h: 20,
          text: [label],
          type: { ...type, size: 12, color: p.muted }
        });
        text(part, {
          name: `Body ${label}`,
          ph: 'body',
          idx: 3 + index,
          x,
          y: 440,
          w: 206,
          h: lines(14),
          text: [['[单位名称]', '[姓名、电话]', '[版本号，日期]'][index]],
          type: { ...type, size: 14, color: p.ink }
        });
      });
    }
  },
  {
    title: '方案摘要',
    draw(part) {
      frame(part, '方案摘要', '[方案核心结论]');
      table(part, {
        name: '方案摘要',
        x: X,
        y: 40,
        widths: [132, 540],
        heights: [74],
        rows: [
          ['贵方目标', '[预期成果及完成时间]'],
          ['我方建议', '[建设内容及实施步骤]'],
          ['预期效果', '[可检验的指标及改善幅度]'],
          ['费用与周期', '[总价（注明是否含税）及起止时间]'],
          ['我方优势', '[与本项目直接相关的业绩和人员]'],
          ['需要贵方决定', '[决策事项及时限]']
        ],
        cells: { ...cells, size: 13 },
        columns: [lead, {}],
        line
      });
    }
  },
  {
    title: '现状与问题',
    draw(part) {
      frame(part, '现状与问题', '[需优先解决的问题及其影响]');
      sheet(part, {
        name: '现状与问题',
        widths: [110, 206, 206, 150],
        header: ['业务环节', '现状', '存在的问题及影响', '依据'],
        prompts: ['环节', '现状', '时间、费用或差错', '访谈、数据或现场记录'],
        count: 5,
        rowHeight: 80,
        columns: [lead, {}, {}, { color: p.body }]
      });
    }
  },
  {
    title: '需求与应答',
    draw(part) {
      frame(part, '需求与应答', '[需求总数、满足情况及未纳入需求的说明]');
      sheet(part, {
        name: '需求与应答',
        widths: [40, 188, 66, 228, 150],
        header: ['序号', '贵方需求', '优先级', '我方应答', '验收方式'],
        prompts: ['', '需求', '高中低', '满足方式；不满足的说明原因', '验收办法'],
        count: 7,
        rowHeight: 58,
        columns: [middle, { bold: true }, middle, {}, {}]
      });
    }
  },
  {
    title: '总体架构',
    draw(part) {
      frame(part, '总体架构', '[新建部分及沿用贵方现有系统的部分]');
      [
        ['使用者', ['[使用部门]', '[使用部门]', '[管理人员]'], 40, 74],
        ['业务应用', ['[应用]', '[应用]', '[应用]', '[应用]'], 130, 118],
        ['公共服务', ['[服务]', '[服务]', '[服务]', '[服务]'], 264, 90],
        ['数据与接口', ['[数据来源]', '[数据来源]', '[现有系统]'], 370, 74]
      ].forEach(([layer, prompts, y, h], row) => {
        shape(part, {
          name: `标签 ${layer}`,
          x: X,
          y,
          w: 108,
          h,
          fill: solid(p.main),
          text: [{ runs: layer, bold: true, align: 'center' }],
          type: { ...type, size: 14, color: 'FFFFFF' }
        });
        shape(part, { name: '层底', x: X + 108, y, w: W - 108, h, fill: solid(p.shade) });
        const gap = 10;
        const inner = W - 108 - 20;
        const w = (inner - gap * (prompts.length - 1)) / prompts.length;
        prompts.forEach((prompt, index) =>
          shape(part, {
            name: `Body ${layer}${MARKS[index]}`,
            ph: 'body',
            idx: 60 + row * 10 + index,
            x: X + 118 + index * (w + gap),
            y: y + 10,
            w,
            h: h - 20,
            fill: solid(p.paper),
            line: { width: 0.75, color: p.rule },
            inset: { l: 6, r: 6, t: 4, b: 4 },
            text: [{ runs: prompt, bold: true, align: 'center', line: 116 }],
            type: { ...type, size: 13, color: p.ink }
          })
        );
      });
      text(part, {
        name: 'Body 架构说明',
        ph: 'body',
        idx: 110,
        x: X,
        y: 456,
        w: W,
        h: 44,
        anchor: 't',
        text: [{ runs: '[部署位置、数据归属和安全要求]', line: 130 }],
        type: { ...type, size: 12, color: p.body }
      });
    }
  },
  {
    title: '流程变化',
    draw(part) {
      frame(part, '流程变化', '[流程环节及办理用时的变化]');
      blockTitle(part, '现行流程', 40);
      steps(
        part,
        '现行流程',
        ['[步骤]', '[步骤]', '[步骤]', '[步骤]', '[步骤]'].map((step) => [step, '[用时]']),
        {
          y: 66,
          h: 74,
          fill: p.shade,
          color: p.ink,
          border: p.deep
        }
      );
      blockTitle(part, '优化后流程', 160);
      steps(
        part,
        '优化后流程',
        ['[步骤]', '[步骤]', '[步骤]'].map((step) => [step, '[用时]']),
        {
          y: 186,
          h: 74,
          fill: p.main,
          color: 'FFFFFF'
        }
      );
      sheet(part, {
        name: '流程变化',
        y: 284,
        widths: [168, 126, 126, 252],
        header: ['衡量指标', '现状', '实施后', '改进措施'],
        prompts: ['指标', '数值', '目标值', '取消、合并或自动完成的环节'],
        count: 4,
        rowHeight: 45,
        columns: [lead, middle, middle, {}]
      });
    }
  },
  {
    title: '方案比选',
    draw(part) {
      frame(part, '方案比选', '[推荐方案及理由]');
      sheet(part, {
        name: '方案比选',
        widths: [108, 188, 188, 188],
        header: ['比较项', '方案一', '方案二', '方案三'],
        prompts: ['', '名称', '名称', '名称'],
        given: [
          ['方案名称'],
          ['主要做法'],
          ['需求满足程度'],
          ['一次性费用'],
          ['每年费用'],
          ['实施周期'],
          ['主要风险']
        ],
        count: 7,
        rowHeight: 58,
        columns: [lead, {}, {}, {}]
      });
    }
  },
  {
    title: '实施计划',
    draw(part) {
      frame(part, '实施计划', '[总工期及关键节点]');
      steps(
        part,
        '阶段',
        ['调研确认', '开发配置', '试点运行', '全面推广', '验收交接'].map((stage) => [
          stage,
          '[起止日期]'
        ]),
        {
          y: 40,
          h: 60,
          fill: p.main,
          color: 'FFFFFF'
        }
      );
      sheet(part, {
        name: '实施计划',
        y: 116,
        widths: [92, 210, 150, 140, 80],
        header: ['阶段', '主要工作', '交付物', '需要贵方配合', '完成时间'],
        prompts: ['阶段', '主要工作', '交付物', '人员、资料或环境', '日期'],
        given: [['调研确认'], ['开发配置'], ['试点运行'], ['全面推广'], ['验收交接']],
        count: 5,
        rowHeight: 68,
        columns: [lead, {}, {}, {}, middle]
      });
    }
  },
  {
    title: '项目团队',
    draw(part) {
      frame(part, '项目团队', '[项目总负责人及双方沟通机制]');
      sheet(part, {
        name: '项目团队',
        widths: [112, 90, 220, 90, 160],
        header: ['角色', '姓名', '职责', '投入时间', '相关经验'],
        prompts: ['角色', '姓名', '职责', '人天或比例', '同类项目经验'],
        given: [
          ['项目负责人'],
          ['业务顾问'],
          ['技术负责人'],
          ['开发与测试'],
          ['实施与培训'],
          ['贵方接口人']
        ],
        count: 6,
        rowHeight: 58,
        columns: [lead, middle, {}, middle, {}]
      });
      text(part, {
        name: 'Body 沟通机制',
        ph: 'body',
        idx: 110,
        x: X,
        y: 440,
        w: W,
        h: 54,
        anchor: 't',
        text: [{ runs: '沟通安排：[例会频次、问题上报流程及双方接口人]', line: 135 }],
        type: { ...type, size: 12.5, color: p.body }
      });
    }
  },
  {
    title: '报价明细',
    draw(part) {
      frame(part, '报价明细', '[总价、税率及报价有效期]');
      sheet(part, {
        name: '报价明细',
        widths: [40, 150, 216, 50, 50, 82, 84],
        header: ['序号', '项目', '内容说明', '单位', '数量', '单价（元）', '金额（元）'],
        prompts: ['', '项目', '范围和规格', '单位', '数量', '金额', '金额'],
        count: 6,
        rowHeight: 46,
        columns: [middle, { bold: true }, {}, middle, middle, figure, figure],
        total: ['', '合计', '', '', '', '', '[总金额]']
      });
      text(part, {
        name: 'Body 付款与不含内容',
        ph: 'body',
        idx: 110,
        x: X,
        y: 412,
        w: W,
        h: 82,
        anchor: 't',
        text: [
          { runs: '付款方式：[各期比例及支付条件]', line: 135, after: 4 },
          { runs: '不含内容：[另行计费的工作内容]', line: 135 }
        ],
        type: { ...type, size: 12.5, color: p.body }
      });
    }
  },
  {
    title: '风险与保障',
    draw(part) {
      frame(part, '风险与保障', '[主要风险及预防措施]');
      sheet(part, {
        name: '风险与保障',
        widths: [170, 150, 222, 130],
        header: ['风险', '触发条件', '预防及应对措施', '责任方'],
        prompts: ['风险', '触发条件', '措施', '我方或贵方'],
        given: [
          ['需求范围扩大'],
          ['外部系统接口延期'],
          ['历史数据不完整'],
          ['使用人员不习惯'],
          ['关键人员变动']
        ],
        count: 5,
        rowHeight: 80,
        columns: [lead, {}, {}, middle]
      });
    }
  },
  {
    title: '下一步',
    draw(part) {
      frame(part, '下一步', '[提请贵方确认的时限及后续安排]');
      sheet(part, {
        name: '下一步',
        widths: [40, 232, 150, 150, 100],
        header: ['序号', '事项', '贵方', '我方', '完成时间'],
        prompts: ['', '事项', '姓名或部门', '姓名', '日期'],
        count: 5,
        rowHeight: 58,
        columns: [middle, { bold: true }, middle, middle, middle]
      });
      text(part, {
        name: 'Body 联系方式',
        ph: 'body',
        idx: 110,
        x: X,
        y: 396,
        w: W,
        h: 60,
        anchor: 't',
        text: [{ runs: '联系方式：[姓名、职务、电话、邮箱]', line: 135 }],
        type: { ...type, size: 13, color: p.ink }
      });
    }
  }
].map((page) => ({ layout: 'bullets', ...page }));

export const proposal = {
  theme: 'briefing',
  type,
  palette: p,
  scheme: {
    dk1: p.ink,
    dk2: p.muted,
    lt2: p.paper,
    accent1: p.main,
    accent2: p.shade,
    accent3: p.accent,
    accent4: p.deep
  },
  layouts,
  pages
};
