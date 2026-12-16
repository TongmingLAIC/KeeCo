import type { SavedWorkflow } from '../../memory/work-methods.js';

export interface WorkMethod extends SavedWorkflow {
  summary?: string;
}

export interface CatalogMethod extends WorkMethod {
  readonly id: string;
  readonly version: string;
  readonly domain: string;
  readonly examples: readonly string[];
  readonly professional: true;
  readonly format?: string;
  readonly comparison?: boolean;
}
export interface MethodPreference {
  readonly id: string;
  readonly version: string;
  readonly preference: 'prefer' | 'avoid';
}

export interface OfficeSignal {
  readonly format: string;
  readonly intent: string;
  readonly comparisonRole?: string;
  readonly annotated?: boolean;
}

interface Definition {
  examples: string[];
  id: string;
  version: string;
  format?: string;
  comparison?: boolean;
  zh: WorkMethod;
  en: WorkMethod;
}

const definitions: readonly Definition[] = [
  {
    id: 'finance.variance',
    examples: ['实际与预算的差距', '营收目标和达成率', '财务成本比预期高吗', '销售缺口'],
    version: '1',
    zh: {
      name: '财务差异分析',
      scenes: ['经营分析', '预算复盘'],
      steps:
        '核对期间、币种和口径，按实际值减目标值列明差额。目标非零时计算达成率，区分事实与未证实的原因。'
    },
    en: {
      name: 'Variance analysis',
      scenes: ['budget review', 'financial review'],
      steps:
        'Check period, currency and basis. Subtract target from actual. If target is nonzero, report actual as a percentage of target. Separate observations from possible causes.'
    }
  },
  {
    id: 'finance.decision',
    examples: ['评估是否追加投资', '结合成本与收益，哪些项目值得保留'],
    version: '1',
    zh: {
      name: '经营取舍分析',
      scenes: ['经营方案取舍', '投资决策评估'],
      steps:
        '先算后写。逐个对象算同期间净额（相关收益减相关成本）。下限看实际减下限，上限看上限减实际。负差即未达标，另核对等号和附加条件，合计不能替单项达标。解释差异时核对数量、比率和单位价值。改变一项假设时固定其余条件逐步重算。数据允许时用一句话对比两种选择的合计净额与差值，注明沿用何种假设。区分情景测算与实际增量，缺可比基准时不能把存量转移算作新增。反推临界值，成本不变时最低收益＝成本＋净额下限，所需整件数向上取整。按计算结果给建议，核对开头、表格、结尾的判断一致。删去不影响决策的安排。'
    },
    en: {
      name: 'Business decision analysis',
      scenes: ['business trade-offs', 'investment appraisal'],
      steps:
        'Calculate net contribution and distance to the threshold per unit over the same period. Check mandatory conditions. Never pool independent thresholds. Recalculate a changed assumption holding other inputs constant. Where supported, compare the totals and difference for two choices in one sentence and label the assumptions. Separate modeled results from incremental impact. Do not count displaced demand as new business. Solve for the threshold, rounding required whole units up. Check the opening, figures and closing recommendation agree. Omit unrelated logistics.'
    }
  },
  {
    id: 'project.acceptance',
    examples: ['交来的内容是否符合合同约定'],
    version: '1',
    zh: {
      name: '项目交付验收',
      scenes: ['交付评审', '项目验收'],
      steps:
        '逐项对应约定的验收条件、交付物和验证证据。区分已满足、未满足和缺证据，不代替负责人签收。'
    },
    en: {
      name: 'Delivery acceptance',
      scenes: ['delivery review', 'project acceptance'],
      steps:
        'Match each agreed criterion with its deliverable and evidence. Distinguish met, unmet and unknown. Leave sign-off to the owner.'
    }
  },
  {
    id: 'office-review.compare',
    examples: ['不同版本有哪些出入'],
    comparison: true,
    version: '1',
    zh: {
      name: '文档交叉核对',
      scenes: ['跨文档核对', '多稿校对'],
      steps:
        '按同一事项对齐各份文件的版本、时间与统计口径。标出冲突的原文和出处，未指定权威版本时保留分歧。'
    },
    en: {
      name: 'Cross-document check',
      scenes: ['cross-document check', 'compare drafts'],
      steps:
        'Align versions, dates and measurement definitions. Cite each conflicting passage and preserve differences unless an authoritative version is specified.'
    }
  },
  {
    id: 'research.interview',
    examples: ['怎么问客户最近遇到的困难'],
    version: '1',
    zh: {
      name: '客户需求访谈',
      scenes: ['用户访谈', '客户调研'],
      steps:
        '从最近一次具体经历了解目标、行为和遇到的困难。区分用户原话与推断，不在问题中预设用户想要的方案。'
    },
    en: {
      name: 'Customer interviews',
      scenes: ['user interview', 'customer research'],
      steps:
        'Ask about the most recent experience, goals, actions and obstacles. Separate quotes from interpretation. Keep proposed solutions out of questions.'
    }
  },
  {
    id: 'operations.incident',
    examples: ['还原服务中断经过和原因'],
    version: '1',
    zh: {
      name: '故障复盘',
      scenes: ['故障复盘', '事故复盘'],
      steps: '按时间还原现象、影响和恢复证据。区分已证实原因与待验证假设，检查后续措施能否被验证。'
    },
    en: {
      name: 'Incident review',
      scenes: ['incident review', 'outage review'],
      steps:
        'Build a timeline of symptoms, impact and evidence of recovery. Separate verified causes from hypotheses and check how to validate corrective actions.'
    }
  },
  {
    id: 'office.word-review',
    examples: ['核实原稿里的结论'],
    version: '1',
    format: 'docx',
    zh: {
      name: 'Word 原文校审',
      summary:
        '每轮先读取当前选区，核对论据、适用条件和结论。只在明确要求且获准后修改指定字句，逐字保留其余内容、数字、单位和格式。确认保存结果，说明无法回读的内容。',
      scenes: ['文字校审', '报告审阅'],
      steps:
        '每轮先用 inspect 读取当前选区，核实证据、条件与结论。仅在明确要求且获准时修改。局部修改只替换指定字句，优先用限定段落的 replaceAllText，文本选区用 replaceTextRange。逐字保留当前稿其余内容、数字、单位及格式，不从历史重写整段。局部选区成功写入即失效，只核对保存回执，立即结束，不再调用 inspect，不声称已回读。'
    },
    en: {
      name: 'Word evidence review',
      scenes: ['review the report', 'proofread a paragraph'],
      steps:
        'Inspect the current selection on each turn. Check claims against evidence and conditions. Only make requested and authorized edits. For local edits replace just the specified words in the inspected text. Preserve everything else verbatim, including figures, units and formatting. Check the save receipt. Do not reuse an expired selection.'
    }
  },
  {
    id: 'office.sheet-formulas',
    examples: ['复算单元格中的公式'],
    version: '1',
    format: 'xlsx',
    zh: {
      name: 'Excel 公式核验',
      summary:
        '先读取选区内的数值、公式和单位，按表头复算并检查计算顺序、分母和引用范围。只在明确要求且获准后修改，保留原始数据和选区外内容，核对保存结果。',
      scenes: ['核查公式', '检查工作表'],
      steps:
        '读取所选单元格的值、公式和单位。对照行列含义复算，核对顺序、分母和引用范围。修改须有授权和明确要求，保留原始数据及范围外内容，写入前复算新公式，写入后核对保存回执。局部选区成功写入即失效，立即结束，不再调用 inspect。仅整份工作簿仍获授权时可回读新值。'
    },
    en: {
      name: 'Excel formula audit',
      scenes: ['audit formulas', 'check the spreadsheet'],
      steps:
        'Inspect values, formulas and units in the selection. Recalculate according to the labels, checking operand order, denominators and ranges. Only make requested and authorized changes. Preserve inputs and other cells. Verify saved formulas and results.'
    }
  },
  {
    id: 'office.slide-evidence',
    examples: ['图表和图例是否一致'],
    version: '1',
    format: 'pptx',
    zh: {
      name: '演示文稿图文核对',
      scenes: ['审阅幻灯片', '图文一致性'],
      steps:
        '逐页对照选中标题、图例、图表数值和来源口径。只修改明确要求且获准的范围。检查修改后的版面和数据，未能验证的内容如实说明。'
    },
    en: {
      name: 'Slide evidence check',
      scenes: ['review the slides', 'check slide consistency'],
      steps:
        'Compare selected slide titles, legends, chart data and source definitions. Only make requested and authorized edits. Check layout and data after editing, noting anything still unverified.'
    }
  }
];

export function catalogMethods(language = 'zh-CN'): readonly CatalogMethod[] {
  return definitions.map(({ id, version, format, zh, en, examples, comparison }) => {
    const text = language.startsWith('en') ? en : zh;
    return {
      ...text,
      examples: [...examples],
      scenes: [...text.scenes],
      id,
      version,
      domain: id.split('.')[0]!,
      professional: true,
      ...(comparison ? { comparison } : {}),
      ...(format ? { format } : {})
    };
  });
}

export function methodPreferenceText(
  method: Pick<CatalogMethod, 'id' | 'version'>,
  preference: MethodPreference['preference']
) {
  return 'KeeCo · work-method · ' + method.id + '@' + method.version + ' · ' + preference;
}
export function parseMethodPreference(text: string): MethodPreference | undefined {
  const [, id, version, preference] =
    /^KeeCo · work-method · ([a-z0-9.-]+)@([0-9]+) · (prefer|avoid)$/.exec(text) ?? [];
  if (id && version && (preference === 'prefer' || preference === 'avoid'))
    return { id, version, preference };
}
