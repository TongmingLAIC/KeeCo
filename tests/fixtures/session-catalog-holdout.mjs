// The same bilingual metadata is available for target and distractor entries.
// These are descriptive records. No provider, credential or executable is bound.
const synthetic = {
  agent: [
    [
      'budget',
      '预算复核顾问',
      '核算部门年度开支，标出超出预算的科目。',
      'Review annual department spending and flag budget overruns.'
    ],
    [
      'marine',
      'Harbor Interpreter',
      '为船员翻译靠泊指令和港口无线电通话。',
      'Interpret docking instructions and port radio traffic for ship crews.'
    ],
    [
      'ports',
      '港务分析员',
      '核算集装箱码头靠泊时长和装卸成本。',
      'Review berth occupancy and unloading costs at container terminals.'
    ],
    [
      'repair',
      '古籍修复师',
      '根据纸张酸度、虫蛀和装订破损制定修复建议。',
      'Assess acidity, insect damage and bindings in rare books.'
    ],
    [
      'court',
      'Case Curator',
      '公开庭审记录前遮盖证人身份和住址。',
      'Redact witness identities and home addresses from court transcripts.'
    ],
    [
      'tender',
      '采购合规员',
      '逐项对照投标文件与招标资格条款，找出缺失的资质。',
      'Check bid documents against tender eligibility and missing certificates.'
    ],
    [
      'maps',
      'Atlas Cartographer',
      '校对地图比例尺、图例和投影坐标系。',
      'Check map legends, scale and coordinate projections.'
    ],
    [
      'paper',
      '馆藏编目员',
      '按年代和版本整理古籍书目，补齐索书号。',
      'Catalog rare book editions and assign library call numbers.'
    ],
    [
      'shift',
      '车间排产师',
      '按工时和设备产能找出瓶颈，建议工单排期。',
      'Plan work orders against machine capacity and production bottlenecks.'
    ],
    [
      'layout',
      'Folio Typesetter',
      '校对长篇书稿的页眉、脚注和跨页排版。',
      'Review running headers, footnotes and page breaks in book manuscripts.'
    ],
    [
      'licence',
      '开源许可审读员',
      '解释软件依赖的许可证义务，评估商业再分发条件。',
      'Explain open source license obligations for commercial redistribution.'
    ],
    [
      'staffing',
      '轮班协调员',
      '安排工人轮班和休假，核对每班人数。',
      'Schedule staff shifts and leave while maintaining coverage.'
    ],
    [
      'acoustics',
      'Quiet Stage',
      '分析礼堂混响与回声，提出吸声板布置建议。',
      'Assess auditorium echo and recommend acoustic panel placement.'
    ],
    [
      'access',
      '辅助体验员',
      '模拟读屏和键盘操作，检查表单焦点顺序与无障碍标签。',
      'Audit form accessibility using screen readers, keyboard focus and labels.'
    ],
    [
      'reef',
      'Reef Surveyor',
      '比对潜水样方照片，估计珊瑚白化面积。',
      'Estimate coral bleaching coverage from underwater survey photographs.'
    ],
    [
      'stage',
      '舞台监督',
      '按剧本安排演员走位和灯光切换时机。',
      'Plan actor positions and lighting cues for stage performances.'
    ],
    [
      'privacy',
      '隐私专员',
      '评估注册表单的个人信息收集范围与留存期限。',
      'Review signup form data collection and retention periods.'
    ],
    [
      'coast',
      '海岸测绘员',
      '利用航拍影像估算海岸线侵蚀距离。',
      'Measure coastal erosion from aerial surveys.'
    ]
  ],
  workflow: [
    [
      'travel',
      '差旅报销',
      '提交行程票据，主管审批后转交财务付款。',
      'Approve travel expenses and send receipts to finance for payment.'
    ],
    [
      'grants',
      'Grant Renewal',
      '检查科研资助的到期时间，发起续期申请。',
      'Check research grant expiry and submit renewal applications.'
    ],
    [
      'travel-book',
      '差旅预订',
      '审核出差计划并预订机票与酒店。',
      'Approve a travel plan and book flights and hotels.'
    ],
    [
      'sample',
      '样本入库',
      '扫描试管条码，登记采集时间，分配冷冻柜位置。',
      'Scan tube barcodes and assign freezer locations for samples.'
    ],
    [
      'gallery',
      'Gallery Launch',
      '审核参展作品，生成展签并排定开幕时间。',
      'Approve exhibits, print gallery labels and schedule opening day.'
    ],
    [
      'calibrate',
      '计量到期处理',
      '临近到期自动生成仪器校准工单并通知实验员。',
      'Issue instrument calibration orders before expiry and notify lab staff.'
    ],
    [
      'returns',
      'Return Desk',
      '收到退货后验货并按原支付渠道退款。',
      'Inspect returned goods and refund the original payment method.'
    ],
    [
      'grant-close',
      '科研结题',
      '归档资助项目的论文与财务决算。',
      'Archive publications and final accounts for closed research grants.'
    ],
    [
      'badge',
      '访客登记',
      '前台核实来访预约，发送临时门禁码，到时失效。',
      'Verify visitor appointments and issue temporary access codes.'
    ],
    [
      'print',
      'Proof Cycle',
      '把印刷样稿送给作者确认，签字后安排印刷。',
      'Route page proofs for author approval before the print run.'
    ],
    [
      'meter',
      '水费结算',
      '采集水表读数，按阶梯水价计算账单并寄送。',
      'Read water meters, apply tiered tariffs and mail bills.'
    ],
    [
      'badge-staff',
      '工牌补发',
      '核实员工身份，注销遗失工牌后制作新卡。',
      'Verify staff identity, revoke lost badges and issue replacements.'
    ],
    [
      'seed',
      'Field Dispatch',
      '按农田编号分配播种任务，完工后回收作业照片。',
      'Assign sowing jobs by field and collect photographs upon completion.'
    ],
    [
      'recall',
      '批次召回',
      '追溯问题批号，冻结对应库存并通知经销商。',
      'Trace defective lots, block inventory and alert distributors.'
    ],
    [
      'volunteer',
      'Volunteer Check-in',
      '核对志愿者签到和签退，累计服务时长并发放证书。',
      'Total volunteer attendance hours and issue service certificates.'
    ],
    [
      'electric',
      '电费抄表',
      '收集电表读数，标记峰谷用电异常。',
      'Read electricity meters and flag abnormal peak consumption.'
    ],
    [
      'sample-disposal',
      '样本销毁',
      '核对过期试管，登记销毁时间和复核人。',
      'Dispose of expired sample tubes and record a witness.'
    ],
    [
      'defect',
      '来料质检',
      '对入库货物抽样检验，登记不合格项并联系供应商。',
      'Inspect incoming goods and notify suppliers about defects.'
    ]
  ],
  mcp: [
    [
      'ticket',
      '票务桥',
      '查询剧场演出余票和座位区域。',
      'Look up theater seat availability and performance dates.'
    ],
    [
      'vault',
      'Vault Index',
      '按馆藏号查找档案原件的库房和架位。',
      'Find archive storage rooms and shelf positions by accession number.'
    ],
    [
      'film',
      '影讯通',
      '查询影院排片和场次票价。',
      'Look up movie schedules and cinema ticket prices.'
    ],
    [
      'charge',
      '驿电服务',
      '读取附近充电桩的接口类型、空闲状态和每度电价格。',
      'Read EV charger connectors, availability and energy prices.'
    ],
    [
      'ocean',
      'Tidal Station',
      '按测站查询未来潮汐高度和涨落时间。',
      'Fetch tide heights and high water times by station.'
    ],
    [
      'patent',
      '专利登记服务',
      '按申请号查询发明人、法律状态和年费缴纳记录。',
      'Look up patent inventors, legal status and annual fees.'
    ],
    [
      'citation',
      'Scholar Link',
      '用 DOI 查论文的引用次数和参考文献列表。',
      'Retrieve citation counts and references by DOI.'
    ],
    [
      'track',
      '列车动态',
      '连接调度台查看站台变更和列车晚点时间。',
      'Get rail platforms and train delays from the dispatch system.'
    ],
    [
      'plant',
      'Flora Ledger',
      '从植物标本库调取采集地点、拉丁学名和采集日期。',
      'Fetch specimen collection sites, dates and botanical names from a herbarium.'
    ],
    [
      'rent',
      '车位连接器',
      '查看停车场空位、计费标准和出入口。',
      'Get parking spaces, entrances and hourly rates.'
    ],
    [
      'air',
      '环境探头',
      '读取厂区各传感器的颗粒物浓度和空气质量历史。',
      'Read particulate levels and air quality history from factory sensors.'
    ],
    [
      'cargo',
      'Dock Scale',
      '读取码头地磅的货车毛重、皮重和净重。',
      'Retrieve gross, tare and net truck weights from a dock weighbridge.'
    ],
    [
      'herb',
      '苗圃库存',
      '查询苗木品种、销售单价和现货数量。',
      'Check plant nursery stock and selling prices.'
    ],
    [
      'record',
      'Records Bridge',
      '汇总团队的出勤记录和每月请假信息。',
      'Combine team attendance records and monthly leave requests.'
    ],
    [
      'library',
      '借阅接口',
      '按书号查询馆藏副本和借阅到期日。',
      'Check library copies and loan due dates by ISBN.'
    ],
    [
      'harbor',
      '码头通告',
      '查询港区泊位占用情况和船舶靠泊计划。',
      'Read port berth availability and vessel arrivals.'
    ],
    [
      'scale',
      '车队里程',
      '读取货车仪表盘里程和油耗记录。',
      'Retrieve truck mileage and fuel use from dashboard logs.'
    ]
  ],
  model: [
    [
      'clay',
      '陶土一号',
      '识别陶片的釉色和纹饰，推断窑口。',
      'Identify pottery glazes, patterns and kiln origins.'
    ],
    [
      'arc',
      'Arc Writer 7B',
      '补全长篇小说并延续角色语气。',
      'Continue long-form fiction in a consistent character voice.'
    ],
    [
      'arc-edit',
      'Arc Editor 7B',
      '纠正小说中的标点和语法。',
      'Correct fiction punctuation and grammar.'
    ],
    [
      'score',
      '谱页识别器',
      '把五线谱扫描件转成可编辑的 MusicXML。',
      'Convert sheet music scans into editable MusicXML scores.'
    ],
    [
      'polar',
      'Polar 4B',
      '从卫星影像中分割海冰边界。',
      'Segment sea ice boundaries in satellite imagery.'
    ],
    [
      'lint',
      '方言校音',
      '识别粤语发音中的声调偏差并给出分数。',
      'Score Cantonese pronunciation and tone errors.'
    ],
    [
      'sound',
      'Studio Split',
      '从混音中分离人声、鼓点和伴奏音轨。',
      'Separate vocals, drums and backing tracks from mixed audio.'
    ],
    [
      'route',
      'Geo Tile',
      '识别卫星图像中的道路和建筑物轮廓。',
      'Detect roads and building outlines in satellite photos.'
    ],
    [
      'math',
      '墨算',
      '将手写数学公式识别为 LaTeX 表达式。',
      'Transcribe handwritten mathematical formulas into LaTeX.'
    ],
    [
      'sign',
      'Gestures Mini',
      '识别视频里的手语动作，翻译成英文字幕。',
      'Translate sign language video into English subtitles.'
    ],
    [
      'fabric',
      '织检',
      '检测布匹图像上的破洞和断纱并标注坐标。',
      'Locate holes and broken yarn on fabric images.'
    ],
    [
      'tune',
      'Melody Tracker',
      '将独奏音频转写成乐谱和节拍标记。',
      'Transcribe solo audio to sheet music with tempo marks.'
    ],
    [
      'color',
      'Silver Tint',
      '给黑白老照片上色，保留原始颗粒。',
      'Colorize monochrome archival photographs while preserving grain.'
    ],
    [
      'predict',
      '序列预测器',
      '根据门店历史销量预测未来七天的需求。',
      'Forecast store demand over the next seven days from sales history.'
    ],
    [
      'align',
      'Dub Sync',
      '把现有字幕与音轨逐句对齐，纠正时间偏移。',
      'Align subtitle timestamps with spoken dialogue.'
    ],
    [
      'forecast',
      '销量异常检查',
      '检测门店历史销售额中的异常波动。',
      'Detect anomalies in historic store revenue.'
    ],
    [
      'scan',
      '页码识别器',
      '检测扫描书页的页码和页眉。',
      'Extract page numbers and running headers from scans.'
    ],
    [
      'denoise',
      'Silver Clean',
      '清除老照片划痕和噪点，保留原始色调。',
      'Remove scratches and noise in old photographs.'
    ]
  ]
};
export const resources = Object.entries(synthetic).flatMap(([kind, rows]) =>
  rows.map(([id, name, description, english]) => ({
    kind,
    id,
    name,
    description,
    keywords: [english]
  }))
);

// Rewrites are fixed before any ranking run. Each pair of cases is Chinese, then English.
const questions = {
  plugin: [
    ['whiteboard', '白板', '便签 图形 连接线'],
    ['device-discovery', 'LAN device discovery', 'discover nearby devices'],
    ['android-phone-settings', '亮度 自动锁屏时间', '调暗屏幕 延长锁屏'],
    ['calls', 'missed incoming numbers', 'unanswered phone calls'],
    ['data', '表格 只读 SQL 精确计算', '关系数据查询'],
    ['app-usage', 'foreground time per app', 'screen time breakdown'],
    ['motion', '手机上能看出我这周一共爬了多少层楼吗？', '爬楼层数 步数'],
    ['ios-music', 'Can you skip to the next song on my iPhone?', 'change the playing track'],
    ['directory', '能按部门帮我找一下公司采购组有哪些同事吗？', '企业成员查找'],
    [
      'reminders',
      'I need a nudge to pick up milk when I leave work.',
      'alert when leaving a place'
    ],
    ['monitor', '刚才那次任务一直没结束，到底是卡在模型调用还是工具执行上？', '任务耗时 等待环节'],
    [
      'ios-photos',
      'How do I save this generated image to my camera roll?',
      'save a picture on my phone'
    ],
    [null, '扫描瞳孔直径'],
    [null, 'How can I tune a grand piano?'],
    [null, '陨石年代测定'],
    [null, 'Which adapter measures turbine blade vibration?']
  ],
  skill: [
    ['official-doc', '公文', '起草请示'],
    ['theme-guide', 'Theme and template guide', 'preview slide themes'],
    ['knowledge-subscription-sources', 'Atom 栏目预览 改名', '添加 RSS 网址'],
    [
      'meeting-requirements',
      'acceptance criteria versus suggestions',
      'separate requirements from suggestions'
    ],
    ['create-workflow', '任务 输入 输出 控制边', '新建流程节点连线'],
    ['optimize-plugin', 'improve a released plugin contract', 'update public plugin interfaces'],
    [
      'field-brief',
      '把定下来的安排改成给门店员工看的操作说明，做完怎么核验也写上。',
      '给一线人员写操作要求'
    ],
    [
      'finished-check',
      'Can you render every page and fix blank ones and text spilling over the edge?',
      'check page overflow'
    ],
    [
      'meeting-issues',
      '会上提到的故障有哪些原因已经有证据，哪些还得再查？',
      '故障现象 原因 待验证假设'
    ],
    [
      'knowledge-subscription-speech',
      'Which voices did we save for reading the news videos aloud?',
      'change the narration voice'
    ],
    ['goal-decision-review', '上季度定的指标最后做到了多少，哪些假设落空了？', '对照目标检验结果'],
    [
      'web-app-workflow',
      'Can I turn the steps I perform on this site into a plugin I can install?',
      'convert website actions to a plugin'
    ],
    [null, '自动生成缝纫纸样'],
    [null, 'Repair a damaged violin bridge'],
    [null, '如何用烤箱做无麸质面包？'],
    [null, 'Translate a poem into Sanskrit']
  ],
  agent: [
    ['budget', '预算复核顾问', '检查超支科目'],
    ['marine', 'Harbor Interpreter', 'translate ship radio calls'],
    ['repair', '古书 虫蛀 纸张酸度', '装订修复建议'],
    ['court', 'redact witness addresses', 'anonymize court transcripts'],
    ['tender', '投标文件 资格条款', '核对招标资质'],
    ['maps', 'map legend and projection check', 'verify cartographic scale'],
    ['shift', '车间这几台机器产能不够，谁能帮忙给工单排个先后？', '按设备产能排期'],
    [
      'layout',
      'Who can check whether footnotes fell onto the next page in this book?',
      'manuscript page breaks'
    ],
    ['licence', '我们打算把这个开源库打包卖给客户，得遵守哪些条款？', '依赖许可证 商业再分发'],
    [
      'acoustics',
      'Who can tell us where to put the panels so the hall stops echoing?',
      'reduce auditorium reverberation'
    ],
    ['access', '只用键盘填这个表时光标顺序很奇怪，能找人用读屏软件试试吗？', '表单焦点 无障碍'],
    [
      'reef',
      'Can someone estimate how much coral turned white in these dive pictures?',
      'measure reef bleaching'
    ],
    [null, '找人鉴定古钱币真伪'],
    [null, 'I need a circus trapeze coach'],
    [null, '烹饪调味师'],
    [null, 'Animal behavior specialist for parrots']
  ],
  workflow: [
    ['travel', '差旅报销', '出差票据审批'],
    ['grants', 'Grant Renewal', 'extend research funding'],
    ['sample', '试管扫码 冷冻柜分配', '登记样本采集时间'],
    ['gallery', 'print exhibit labels', 'approve works for the exhibition'],
    ['calibrate', '仪器 校准工单 到期提醒', '通知实验员校准'],
    ['returns', 'refund original payment method', 'inspect returned goods'],
    ['badge', '客人到前台报了预约，能给他发个过时就不能用的开门码吗？', '访客 临时门禁码'],
    [
      'print',
      'Can we make sure the author signs off on the proofs before the books go to press?',
      'author approval before printing'
    ],
    ['meter', '抄完水表以后按不同用量档位算钱，再把账单寄出去。', '阶梯水价计费'],
    [
      'seed',
      'After assigning the planting jobs by plot, can we ask each crew to send a photo when done?',
      'collect sowing completion pictures'
    ],
    ['recall', '这批货有问题，能按批号先锁住库存再通知所有经销商吗？', '追溯批号 冻结库存'],
    [
      'volunteer',
      'Can you add up the hours people volunteered and send out their certificates?',
      'service hours from sign-in logs'
    ],
    [null, '按菜品销量配餐'],
    [null, 'Open the irrigation valves at sunrise'],
    [null, '暴雨停课联动'],
    [null, 'Automate school bus seat assignment']
  ],
  mcp: [
    ['ticket', '票务桥', '剧场余票'],
    ['vault', 'Vault Index', 'archive shelf lookup'],
    ['charge', '充电桩 接口 空闲', '查询每度电价格'],
    ['ocean', 'high water times by station', 'tidal height forecast'],
    ['patent', '申请号 年费 缴纳记录', '发明人 法律状态'],
    ['citation', 'DOI citation counts', 'fetch article references'],
    ['track', '我坐的车晚点了吗，换到哪个站台上车了？', '列车站台变更'],
    [
      'plant',
      'Where and when was this specimen collected for the herbarium?',
      'botanical specimen collection dates'
    ],
    ['air', '我想调出厂房里各探头过去一周测到的颗粒物浓度。', '厂区空气质量历史'],
    [
      'cargo',
      'Can I read the weight of this truck before and after unloading at the dock?',
      'weighbridge gross and tare'
    ],
    ['linkeemem', '哪个 MCP 能把几个人各自保存的记忆汇总给团队？', 'MCP 团队记忆'],
    [
      'rent',
      'How many parking spots are free and what does an hour cost?',
      'parking availability and rates'
    ],
    [null, '连接钢琴自动演奏器'],
    [null, 'Fetch live tennis match scores'],
    [null, '调取地震震源深度'],
    [null, 'Read soil nitrogen measurements']
  ],
  model: [
    ['clay', '陶土一号', '陶片纹饰'],
    ['arc', 'Arc Writer 7B', 'continue fiction'],
    ['score', '五线谱 扫描 转 MusicXML', '识别乐谱'],
    ['polar', 'sea ice segmentation', 'satellite ice boundaries'],
    ['lint', '粤语 发音 声调打分', '识别粤语音调偏差'],
    ['sound', 'separate drum and vocal tracks', 'unmix backing audio'],
    ['math', '有没有能把纸上手写的积分公式转成 LaTeX 的？', '手写数学识别'],
    [
      'sign',
      'Which one can put English captions on a clip of someone using sign language?',
      'translate signing into subtitles'
    ],
    ['fabric', '想从相机拍的布料里找出破洞，最好连坐标也能给我。', '布匹缺陷定位'],
    [
      'color',
      'Could one of these add color to an old black and white picture without losing the grain?',
      'colorize monochrome photos'
    ],
    ['predict', '能用店里过去两年的销量估一下下周要备多少货吗？', '门店需求预测'],
    [
      'align',
      'The subtitles appear a second after each line is spoken. Can anything fix that?',
      'align dialogue timestamps'
    ],
    [null, '高分子材料分子动力学'],
    [null, 'Infer soil acidity from leaf chemistry'],
    [null, '有没有能判断围棋下一手的？'],
    [null, 'Three dimensional furniture reconstruction']
  ]
};
export const cases = Object.entries(questions).flatMap(([kind, rows]) =>
  rows.map(([id, query, retry], i) => ({
    kind,
    id,
    query,
    retry,
    language: i % 2 ? 'en' : 'zh',
    style: i < 2 ? 'name' : i < 6 ? 'terms' : i < 12 ? 'natural' : 'negative'
  }))
);
