/** Catalog aliases that insert a line layer with OOXML arrowheads. */
export const ARROW_LINE_PRESETS = new Set(['oneEndArrowStraight', 'twoEndArrowStraight']);

/** UI-only inventory observed in WorkBuddy. Preset names are drawing aliases, not entity IDs. */
export const officeShapeCatalog = [
  {
    items: [
      {
        preset: 'line',
        label: '直线'
      },
      {
        preset: 'oneEndArrowStraight',
        label: '单箭头直线'
      },
      {
        preset: 'twoEndArrowStraight',
        label: '双箭头直线'
      },
      {
        preset: 'noHeadBent',
        label: '肘形连接符'
      },
      {
        preset: 'oneEndArrowBent',
        label: '肘形箭头连接符'
      },
      {
        preset: 'twoEndArrowBent',
        label: '肘形双箭头连接符'
      },
      {
        preset: 'noHeadCurved',
        label: '曲线连接符'
      },
      {
        preset: 'oneEndArrowCurved',
        label: '曲线箭头连接符'
      },
      {
        preset: 'twoEndArrowCurved',
        label: '曲线双箭头连接符'
      },
      {
        preset: 'arbitraryShape',
        label: '任意多边形'
      },
      {
        preset: 'freeCurve',
        label: '自由曲线'
      }
    ],
    label: '线条'
  },
  {
    items: [
      {
        preset: 'rect',
        label: '矩形'
      },
      {
        preset: 'roundRect',
        label: '圆角矩形'
      },
      {
        preset: 'snip1Rect',
        label: '剪去单角的矩形'
      },
      {
        preset: 'snip2SameRect',
        label: '剪去同侧角的矩形'
      },
      {
        preset: 'snip2DiagRect',
        label: '剪去对角的矩形'
      },
      {
        preset: 'snipRoundRect',
        label: '剪去单角并圆化单角的矩形'
      },
      {
        preset: 'round1Rect',
        label: '圆化单角的矩形'
      },
      {
        preset: 'round2SameRect',
        label: '圆化同侧角的矩形'
      },
      {
        preset: 'round2DiagRect',
        label: '圆化对角的矩形'
      }
    ],
    label: '矩形'
  },
  {
    items: [
      {
        preset: 'ellipse',
        label: '椭圆'
      },
      {
        preset: 'triangle',
        label: '等腰三角形'
      },
      {
        preset: 'rtTriangle',
        label: '直角三角形'
      },
      {
        preset: 'parallelogram',
        label: '平行四边形'
      },
      {
        preset: 'trapezoid',
        label: '梯形'
      },
      {
        preset: 'diamond',
        label: '菱形'
      },
      {
        preset: 'pentagon',
        label: '五边形'
      },
      {
        preset: 'hexagon',
        label: '六边形'
      },
      {
        preset: 'heptagon',
        label: '七边形'
      },
      {
        preset: 'octagon',
        label: '八边形'
      },
      {
        preset: 'decagon',
        label: '十边形'
      },
      {
        preset: 'dodecagon',
        label: '十二边形'
      },
      {
        preset: 'pie',
        label: '饼形'
      },
      {
        preset: 'chord',
        label: '弦形'
      },
      {
        preset: 'teardrop',
        label: '泪滴形'
      },
      {
        preset: 'frame',
        label: '框架'
      },
      {
        preset: 'halfFrame',
        label: '半闭框'
      },
      {
        preset: 'corner',
        label: '直角'
      },
      {
        preset: 'diagStripe',
        label: '斜纹'
      },
      {
        preset: 'plus',
        label: '十字形'
      },
      {
        preset: 'plaque',
        label: '缺角矩形'
      },
      {
        preset: 'can',
        label: '圆柱体'
      },
      {
        preset: 'cube',
        label: '立方体'
      },
      {
        preset: 'bevel',
        label: '棱台'
      },
      {
        preset: 'donut',
        label: '圆环'
      },
      {
        preset: 'noSmoking',
        label: '禁止符'
      },
      {
        preset: 'blockArc',
        label: '空心弧'
      },
      {
        preset: 'foldedCorner',
        label: '折角形'
      },
      {
        preset: 'smileyFace',
        label: '笑脸'
      },
      {
        preset: 'heart',
        label: '心形'
      },
      {
        preset: 'lightningBolt',
        label: '闪电形'
      },
      {
        preset: 'sun',
        label: '太阳形'
      },
      {
        preset: 'moon',
        label: '月亮形'
      },
      {
        preset: 'cloud',
        label: '云形'
      },
      {
        preset: 'arc',
        label: '弧形'
      },
      {
        preset: 'bracketPair',
        label: '双中括号'
      },
      {
        preset: 'bracePair',
        label: '双大括号'
      },
      {
        preset: 'leftBracket',
        label: '左中括号'
      },
      {
        preset: 'rightBracket',
        label: '右中括号'
      },
      {
        preset: 'leftBrace',
        label: '左大括号'
      },
      {
        preset: 'rightBrace',
        label: '右大括号'
      }
    ],
    label: '基本形状'
  },
  {
    items: [
      {
        preset: 'rightArrow',
        label: '右箭头'
      },
      {
        preset: 'leftArrow',
        label: '左箭头'
      },
      {
        preset: 'upArrow',
        label: '上箭头'
      },
      {
        preset: 'downArrow',
        label: '下箭头'
      },
      {
        preset: 'leftRightArrow',
        label: '左右箭头'
      },
      {
        preset: 'upDownArrow',
        label: '上下箭头'
      },
      {
        preset: 'quadArrow',
        label: '十字箭头'
      },
      {
        preset: 'leftRightUpArrow',
        label: '丁字箭头'
      },
      {
        preset: 'bentArrow',
        label: '直角箭头'
      },
      {
        preset: 'uturnArrow',
        label: '回转箭头'
      },
      {
        preset: 'leftUpArrow',
        label: '左上箭头'
      },
      {
        preset: 'bentUpArrow',
        label: '直角上箭头'
      },
      {
        preset: 'curvedRightArrow',
        label: '右弧形箭头'
      },
      {
        preset: 'curvedLeftArrow',
        label: '左弧形箭头'
      },
      {
        preset: 'curvedUpArrow',
        label: '上弧形箭头'
      },
      {
        preset: 'curvedDownArrow',
        label: '下弧形箭头'
      },
      {
        preset: 'stripedRightArrow',
        label: '虚尾箭头'
      },
      {
        preset: 'notchedRightArrow',
        label: '燕尾形箭头'
      },
      {
        preset: 'homePlate',
        label: '五边形箭头'
      },
      {
        preset: 'chevron',
        label: '燕尾形'
      },
      {
        preset: 'rightArrowCallout',
        label: '右箭头标注'
      },
      {
        preset: 'downArrowCallout',
        label: '下箭头标注'
      },
      {
        preset: 'leftArrowCallout',
        label: '左箭头标注'
      },
      {
        preset: 'upArrowCallout',
        label: '上箭头标注'
      },
      {
        preset: 'leftRightArrowCallout',
        label: '左右箭头标注'
      },
      {
        preset: 'quadArrowCallout',
        label: '十字箭头标注'
      },
      {
        preset: 'circularArrow',
        label: '环形箭头'
      }
    ],
    label: '箭头总汇'
  },
  {
    items: [
      {
        preset: 'mathPlus',
        label: '加号'
      },
      {
        preset: 'mathMinus',
        label: '减号'
      },
      {
        preset: 'mathMultiply',
        label: '乘号'
      },
      {
        preset: 'mathDivide',
        label: '除号'
      },
      {
        preset: 'mathEqual',
        label: '等号'
      },
      {
        preset: 'mathNotEqual',
        label: '不等号'
      }
    ],
    label: '公式形状'
  },
  {
    items: [
      {
        preset: 'flowChartProcess',
        label: '过程'
      },
      {
        preset: 'flowChartAlternateProcess',
        label: '可选过程'
      },
      {
        preset: 'flowChartDecision',
        label: '决策'
      },
      {
        preset: 'flowChartInputOutput',
        label: '数据'
      },
      {
        preset: 'flowChartPredefinedProcess',
        label: '预定义过程'
      },
      {
        preset: 'flowChartInternalStorage',
        label: '内部存储'
      },
      {
        preset: 'flowChartDocument',
        label: '文档'
      },
      {
        preset: 'flowChartMultidocument',
        label: '多文档'
      },
      {
        preset: 'flowChartTerminator',
        label: '终止'
      },
      {
        preset: 'flowChartPreparation',
        label: '准备'
      },
      {
        preset: 'flowChartManualInput',
        label: '手动输入'
      },
      {
        preset: 'flowChartManualOperation',
        label: '手动操作'
      },
      {
        preset: 'flowChartConnector',
        label: '连接符'
      },
      {
        preset: 'flowChartOffpageConnector',
        label: '离页连接符'
      },
      {
        preset: 'flowChartPunchedCard',
        label: '卡片'
      },
      {
        preset: 'flowChartPunchedTape',
        label: '纸带'
      },
      {
        preset: 'flowChartSummingJunction',
        label: '汇总连接'
      },
      {
        preset: 'flowChartOr',
        label: '或'
      },
      {
        preset: 'flowChartCollate',
        label: '对照'
      },
      {
        preset: 'flowChartSort',
        label: '排序'
      },
      {
        preset: 'flowChartExtract',
        label: '摘录'
      },
      {
        preset: 'flowChartMerge',
        label: '合并'
      },
      {
        preset: 'flowChartOnlineStorage',
        label: '存储数据'
      },
      {
        preset: 'flowChartDelay',
        label: '延迟'
      },
      {
        preset: 'flowChartMagneticTape',
        label: '顺序访问存储器'
      },
      {
        preset: 'flowChartMagneticDisk',
        label: '磁盘'
      },
      {
        preset: 'flowChartMagneticDrum',
        label: '直接访问存储器'
      },
      {
        preset: 'flowChartDisplay',
        label: '显示'
      }
    ],
    label: '流程图'
  },
  {
    items: [
      {
        preset: 'irregularSeal1',
        label: '爆炸形一'
      },
      {
        preset: 'irregularSeal2',
        label: '爆炸形二'
      },
      {
        preset: 'star4',
        label: '四角星'
      },
      {
        preset: 'star5',
        label: '五角星'
      },
      {
        preset: 'star6',
        label: '六角星'
      },
      {
        preset: 'star7',
        label: '七角星'
      },
      {
        preset: 'star8',
        label: '八角星'
      },
      {
        preset: 'star10',
        label: '十角星'
      },
      {
        preset: 'star12',
        label: '十二角星'
      },
      {
        preset: 'star16',
        label: '十六角星'
      },
      {
        preset: 'star24',
        label: '二十四角星'
      },
      {
        preset: 'star32',
        label: '三十二角星'
      },
      {
        preset: 'ribbon2',
        label: '上带形'
      },
      {
        preset: 'ribbon',
        label: '下带形'
      },
      {
        preset: 'ellipseRibbon2',
        label: '上弧形带'
      },
      {
        preset: 'ellipseRibbon',
        label: '下弧形带'
      },
      {
        preset: 'verticalScroll',
        label: '竖卷形'
      },
      {
        preset: 'horizontalScroll',
        label: '横卷形'
      },
      {
        preset: 'wave',
        label: '波形'
      },
      {
        preset: 'doubleWave',
        label: '双波形'
      }
    ],
    label: '星与旗帜'
  },
  {
    items: [
      {
        preset: 'wedgeRectCallout',
        label: '矩形标注'
      },
      {
        preset: 'wedgeRoundRectCallout',
        label: '圆角矩形标注'
      },
      {
        preset: 'wedgeEllipseCallout',
        label: '椭圆形标注'
      },
      {
        preset: 'cloudCallout',
        label: '云形标注'
      },
      {
        preset: 'borderCallout1',
        label: '线形标注一'
      },
      {
        preset: 'borderCallout2',
        label: '线形标注二'
      },
      {
        preset: 'borderCallout3',
        label: '线形标注三'
      },
      {
        preset: 'accentCallout1',
        label: '强调线标注一'
      },
      {
        preset: 'accentCallout2',
        label: '强调线标注二'
      },
      {
        preset: 'accentCallout3',
        label: '强调线标注三'
      },
      {
        preset: 'callout1',
        label: '无框线标注一'
      },
      {
        preset: 'callout2',
        label: '无框线标注二'
      },
      {
        preset: 'callout3',
        label: '无框线标注三'
      },
      {
        preset: 'accentBorderCallout1',
        label: '强调边框标注一'
      },
      {
        preset: 'accentBorderCallout2',
        label: '强调边框标注二'
      },
      {
        preset: 'accentBorderCallout3',
        label: '强调边框标注三'
      }
    ],
    label: '标注'
  },
  {
    items: [
      {
        preset: 'actionButtonHome',
        label: '主页'
      },
      {
        preset: 'actionButtonHelp',
        label: '帮助'
      },
      {
        preset: 'actionButtonInformation',
        label: '信息'
      },
      {
        preset: 'actionButtonBackPrevious',
        label: '上一项'
      },
      {
        preset: 'actionButtonForwardNext',
        label: '下一项'
      },
      {
        preset: 'actionButtonBeginning',
        label: '第一项'
      },
      {
        preset: 'actionButtonEnd',
        label: '最后一项'
      },
      {
        preset: 'actionButtonReturn',
        label: '返回'
      },
      {
        preset: 'actionButtonDocument',
        label: '文档'
      },
      {
        preset: 'actionButtonSound',
        label: '声音'
      },
      {
        preset: 'actionButtonMovie',
        label: '影片'
      }
    ],
    label: '动作按钮'
  }
] as const;
