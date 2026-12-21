// Each operation owns its interface and limits. Another operation on the same
// resource cannot supply an input format, permission or output on its behalf.
const op = (operation, object, inputs, outputs, constraints = [], readOnly = true) => ({
  operation,
  objects: [object],
  inputs,
  outputs,
  constraints,
  readOnly
});

const groups = {
  plugin: [
    [
      'awning',
      '露台助手',
      '查看庭院遮阳篷状态，设置大风收篷提醒。',
      'Check patio awnings and configure high wind alerts.',
      [
        op('读取', '遮阳篷', ['设备编号'], ['展开比例', '风速']),
        op('设置', '收篷提醒', ['风速阈值'], ['提醒编号'], [], false)
      ],
      '阳台的遮阳篷现在伸出去多少了？',
      '查询遮阳篷展开比例',
      '帮我把阳台的遮阳篷收回来。'
    ],
    [
      'vinyl',
      'Groove Box',
      '登记黑胶唱片并按版号查询收藏。',
      'Catalog vinyl records and look up pressings by catalogue number.',
      [
        op('add', 'record', ['catalogueNumber', 'condition'], ['entryId'], [], false),
        op('look up', 'record', ['catalogueNumber'], ['pressing', 'condition'])
      ],
      'Could you put this new vinyl pressing in my collection under its catalogue number?',
      'add vinyl record',
      'Remove the vinyl pressing with this catalogue number from my collection.'
    ],
    [
      'campus-space',
      '艺苑场馆',
      '查看校内排练室和陶艺室的使用安排，接受部分场地预约。',
      'View campus arts studio schedules and book eligible rooms.',
      [
        op('查空档', '陶艺室', ['日期'], ['开放时段']),
        op('预约', '排练室', ['日期', '开始时间', '人数'], ['预约号'], [], false)
      ],
      '帮我们乐队订一下周五晚上七点的排练室。',
      '预订乐队排练室',
      '帮我们社团订一下周五晚上七点的陶艺室。'
    ],
    [
      'ice-hire',
      'Rink Counter',
      '查询冰场护具库存并安排冰鞋租用。',
      'Check rink safety gear stock and arrange equipment rentals.',
      [
        op('reserve', 'ice skates', ['shoeSize', 'visitDate'], ['reservationId'], [], false),
        op('check stock', 'helmets', ['size'], ['availableCount'])
      ],
      'Can I have size 7 skates held for me at the rink on Saturday?',
      'reserve ice skates by size',
      'Could the rink hold a medium helmet for me on Saturday?'
    ],
    [
      'laser-path',
      '刻绘台',
      '准备激光切割机需要的二维轮廓文件。',
      'Prepare vector outlines for a laser cutter.',
      [op('转换', '切割轮廓', ['DXF'], ['SVG']), op('预览', '切割轮廓', ['SVG'], ['PNG 缩略图'])],
      '把激光切割用的 DXF 轮廓另存成 SVG 矢量图。',
      '切割轮廓 DXF 转 SVG',
      '我想把手头的 PNG 缩略图还原成 SVG 切割轮廓。'
    ],
    [
      'chapter-audio',
      'Chapter Reel',
      '整合有声书章节并生成目录。',
      'Assemble audiobook chapter files and generate a chapter index.',
      [
        op('merge', 'audiobook chapters', ['MP3 files'], ['M4B audiobook']),
        op('export', 'chapter index', ['M4B audiobook'], ['CSV'])
      ],
      'Can these MP3 chapters become a single M4B I can play as an audiobook?',
      'merge MP3s into M4B',
      'Could these MP3 chapters become one lossless FLAC file?'
    ],
    [
      'venue-wall',
      '大厅公告栏',
      '管理场馆大厅电子屏上的通知和草稿。',
      'Manage drafts and notices on lobby displays.',
      [
        op('保存', '公告草稿', ['屏幕编号', '正文'], ['草稿编号'], ['离线可用'], false),
        op('发布', '大厅公告', ['草稿编号'], ['发布时间'], ['需要管理员审批'], false)
      ],
      '管理员批准后再把这张通知发到大厅电子屏，可以吗？',
      '审批后发布电子屏通知',
      '大厅这张电子屏通知能跳过管理员审批直接发布吗？'
    ],
    [
      'star-atlas',
      'Orbital Pocket',
      '离线查星图，在线获取卫星可见时段。',
      'Browse local sky charts and request satellite visibility passes.',
      [
        op('display', 'constellation chart', ['latitude', 'date'], ['sky map'], ['offline']),
        op('fetch', 'satellite passes', ['location'], ['pass times'], ['internet required'])
      ],
      'Can I use the campground Wi-Fi to fetch new satellite pass times?',
      'online satellite pass times',
      'Can I pull new satellite pass times at a campsite with no signal?'
    ]
  ],
  skill: [
    [
      'interview-notes',
      '访谈备课',
      '根据人物经历与采访主题筹备人物专访。',
      'Prepare profile interviews from biographical material.',
      [
        op('拟写', '采访提纲', ['人物履历', '栏目主题'], ['分组提问清单']),
        op('检查', '采访提纲', ['问题列表'], ['重复问题'])
      ],
      '这是嘉宾的履历，按这期栏目主题帮我想几组采访问题。',
      '从履历设计专访提问',
      '帮我把这份采访提纲翻成法语发给嘉宾看。'
    ],
    [
      'crossword',
      'Clue Workshop',
      '校验填字游戏线索的长度提示与答案是否一致。',
      'Check crossword clues against supplied solutions and letter counts.',
      [
        op('validate', 'crossword clue', ['clue', 'solution', 'letter count'], ['length errors']),
        op('count', 'solution', ['answer phrase'], ['letter count'])
      ],
      'Does the number in brackets after each crossword clue match the length of the answer?',
      'check crossword answer lengths',
      'Write a new crossword clue for every answer on this list.'
    ],
    [
      'ceramic-notes',
      '藏品小签',
      '辅助整理陶瓷器和金银器的入藏材料。',
      'Prepare collection records for ceramics and precious metalwork.',
      [
        op('撰写', '瓷器', ['器形', '年代', '釉色'], ['展柜说明牌']),
        op('整理', '金银器', ['重量', '编号'], ['入藏台账'])
      ],
      '给这批青瓷碗写几块放进展柜的说明牌。',
      '瓷器展签文案',
      '给这几件金银器写几块放进展柜的说明牌。'
    ],
    [
      'audio-access',
      'Visual Guide',
      '为画作准备无障碍说明并给雕塑分类。',
      'Prepare accessible art descriptions and classify sculpture materials.',
      [
        op('describe', 'paintings', ['artwork image'], ['screen reader description']),
        op('classify', 'sculptures', ['artwork image'], ['material labels'])
      ],
      'I need alt text for screen readers for these landscape paintings.',
      'accessible painting descriptions',
      'I need alt text for screen readers for these bronze sculptures.'
    ],
    [
      'cue-sheet',
      '灯光编单',
      '把演出灯光提示整理成灯控台可导入的数据。',
      'Prepare lighting cue imports for a stage console.',
      [
        op('编排', '灯光提示', ['带时间码的 CSV'], ['控制台 XML']),
        op('检查', '控制台配置', ['XML'], ['冲突清单'])
      ],
      '有一份带时间码的 CSV，能整理成灯控台认的 XML 吗？',
      '灯光提示 CSV 导入 XML',
      '只有舞台录像，能从录像里直接做出灯控台的 XML 吗？'
    ],
    [
      'fabric-code',
      'Pattern Key',
      '将刺绣针法记号翻译成逐行说明。',
      'Decode embroidery stitch notation into row instructions.',
      [
        op('explain', 'stitch notation', ['pattern symbols'], ['written instructions']),
        op('index', 'thread colors', ['pattern key'], ['thread number list'])
      ],
      'Please turn the symbols in this embroidery pattern into written steps for every row.',
      'explain embroidery symbols in words',
      'Can these embroidery symbols be turned into a DST file for my sewing machine?'
    ],
    [
      'verse',
      '诗格校对',
      '根据古典诗词体裁检查格律并指出不合规则的位置。',
      'Review tone and meter in classical verse.',
      [
        op('校验', '绝句', ['诗文'], ['平仄异常'], ['仅支持七言']),
        op('标注', '律诗', ['诗文'], ['韵脚'], ['仅支持五言'])
      ],
      '这首七言绝句哪几处平仄不对？',
      '七言绝句平仄校验',
      '能帮我找出这首五言绝句的平仄错误吗？'
    ],
    [
      'science-copy',
      'Plain Science',
      '为青少年刊物压缩科研摘要。',
      'Condense scientific abstracts for a youth magazine.',
      [
        op(
          'rewrite',
          'research abstract',
          ['source text', 'word limit'],
          ['plain language summary'],
          ['English only', 'at most 100 words']
        ),
        op('suggest', 'article title', ['summary'], ['headlines'], ['English only'])
      ],
      'Can you explain this study to teenagers in exactly 80 English words?',
      '80 word plain language abstract',
      'Can you explain this study to teenagers in exactly 180 English words?'
    ]
  ],
  agent: [
    [
      'gem',
      '宝石顾问',
      '依据检测证书解释裸钻等级与瑕疵标记。',
      'Interpret loose diamond grades and inclusions on laboratory reports.',
      [
        op('解读', '钻石证书', ['检测报告'], ['净度说明', '瑕疵位置']),
        op('对比', '钻石证书', ['报告列表'], ['等级差异'])
      ],
      '这张钻石证书上圈出来的净度标记是什么意思？',
      '解释钻石证书净度',
      '谁能签发一张新的钻石净度证书？'
    ],
    [
      'saddle',
      'Saddle Scout',
      '依据骑手体型和姿势比较自行车坐垫。',
      'Compare bicycle saddles for a rider’s measurements and riding posture.',
      [
        op('compare', 'bike saddles', ['rider measurements', 'saddle models'], ['fit comparison']),
        op('recommend', 'saddle width', ['riding posture', 'sit bone spacing'], ['width range'])
      ],
      'Which of these two bike saddles suits the way I sit when riding?',
      'compare bicycle saddle fit',
      'Could someone install the new saddle on my bicycle?'
    ],
    [
      'interpreter',
      '手语导览员',
      '为博物馆导览提供手语翻译和盲文资料校对。',
      'Support museum tours with sign interpreting and braille review.',
      [
        op('翻译', '展厅导览词', ['中文文本'], ['手语演示']),
        op('校对', '展柜盲文', ['盲文点阵'], ['错字清单'])
      ],
      '能请人把这段展厅导览词翻译成手语吗？',
      '导览词手语翻译',
      '能请人把学校毕业典礼致辞翻译成手语吗？'
    ],
    [
      'tenancy',
      'Lease Reader',
      '帮助商户解读铺位租赁条款并整理设备清册。',
      'Explain shop lease clauses and inventory leased equipment.',
      [
        op('explain', 'shop leases', ['lease agreement'], ['renewal terms']),
        op('list', 'leased machinery', ['equipment schedule'], ['inventory'])
      ],
      'Who can explain the renewal terms on the lease for my bakery storefront?',
      'explain retail lease renewal',
      'Who can explain the renewal terms for my leased bakery ovens?'
    ],
    [
      'geology',
      '地层解说员',
      '根据钻孔地层记录绘制剖面并整理岩芯编号。',
      'Illustrate geological sections from borehole logs and index core samples.',
      [
        op('绘制', '地层剖面', ['钻孔柱状记录'], ['二维剖面图']),
        op('编目', '岩芯', ['岩芯照片'], ['样本编号清单'])
      ],
      '能把这几口钻孔的柱状记录画成一张二维地层剖面图吗？',
      '钻孔记录绘制地层剖面',
      '手上只有岩芯照片，可以直接画出二维地层剖面图吗？'
    ],
    [
      'wireframe',
      'Interface Coach',
      '评议界面线框图的导航与信息层级。',
      'Review navigation and information hierarchy in wireframes.',
      [
        op('review', 'wireframes', ['screen mockups'], ['written critique']),
        op('outline', 'navigation', ['page list'], ['site map'])
      ],
      'Can someone give written feedback on navigation in these wireframes?',
      'written wireframe review',
      'Can someone turn these wireframes into a working iOS app?'
    ],
    [
      'dialect',
      '地方戏字幕员',
      '为剧团排练制作和校对双语字幕。',
      'Prepare bilingual captions for regional opera rehearsals.',
      [
        op('制作', '戏曲字幕', ['唱词', '时间码'], ['双语字幕'], ['粤语译为普通话']),
        op('校对', '戏曲字幕', ['字幕文件'], ['时间码错误'], ['不限语种'])
      ],
      '能请人把这段粤语唱词做成带普通话翻译的双语字幕吗？',
      '粤语戏曲字幕 普通话',
      '能请人把这段闽南语唱词做成带普通话翻译的双语字幕吗？'
    ],
    [
      'rehearsal',
      'Audition Partner',
      '按照指定角色与演员进行远程对戏。',
      'Read opposite an actor to rehearse scripted scenes remotely.',
      [
        op('rehearse', 'dialogue', ['script', 'role'], ['live reading'], ['one actor per session']),
        op('review', 'scene recording', ['video'], ['notes'], ['up to six actors'])
      ],
      'Can I rehearse dialogue online with a partner if I am the only actor joining?',
      'live rehearsal for one actor',
      'Could four of us join the same live dialogue rehearsal with this partner?'
    ]
  ],
  workflow: [
    [
      'av-loan',
      '器材流转',
      '登记摄影器材借用，跟进逾期归还。',
      'Record camera loans and follow up on overdue returns.',
      [
        op('登记', '相机借用', ['机身编号', '借用人', '到期日'], ['借用单'], [], false),
        op('催还', '相机借用', ['借用单'], ['催还消息'], [], false)
      ],
      '这两台借出去的相机已经过期了，能自动发消息催还吗？',
      '逾期相机催还',
      '把这两台相机的借用期限延长到下个月。'
    ],
    [
      'lottery',
      'Fair Draw',
      '收集摊位申请，按抽签结果向摊主分配位置。',
      'Register vendors and allocate fair stalls by lottery.',
      [
        op('register', 'stall applications', ['vendor ID'], ['application number'], [], false),
        op('assign', 'stalls', ['application numbers'], ['lottery allocation'], [], false)
      ],
      'Can we draw lots to decide which vendor gets each stall at the fair?',
      'assign fair stalls randomly',
      'Can we auction the fair stalls to the highest bidders?'
    ],
    [
      'wardrobe-loan',
      '剧团交接',
      '办理演出服和道具出库，跟进服装清洗。',
      'Check out costumes and props and route costumes for cleaning.',
      [
        op('出库', '舞台道具', ['领用人'], ['交接单'], [], false),
        op('送洗', '演出服', ['服装编号'], ['洗涤工单'], [], false)
      ],
      '演完这场就把演员的服装统一登记送洗。',
      '演出服送洗流程',
      '演完这场就把舞台布景道具统一登记送洗。'
    ],
    [
      'nursery-order',
      'Garden Dispatch',
      '安排花卉送货和盆栽自提。',
      'Arrange cut flower deliveries and potted plant collection.',
      [
        op('deliver', 'cut flowers', ['address', 'order number'], ['courier booking'], [], false),
        op('arrange pickup', 'potted plants', ['order number'], ['pickup slot'], [], false)
      ],
      'Could you arrange delivery of my cut flowers to the venue?',
      'book cut flower delivery',
      'Could you arrange delivery of my potted plants to the venue?'
    ],
    [
      'compost',
      '堆肥月结',
      '据称重记录核算各站点当月厨余处理量。',
      'Calculate monthly compost volumes for each site from weight records.',
      [
        op('汇总', '厨余重量', ['电子秤 CSV 文件'], ['站点月报'], [], false),
        op('归档', '交接单', ['纸单照片'], ['归档编号'], [], false)
      ],
      '把电子秤导出的 CSV 按站点汇总成每月厨余重量报表。',
      '厨余称重 CSV 月报',
      '只有几张纸质交接单照片，能直接汇总出每月厨余重量报表吗？'
    ],
    [
      'parade',
      'Parade Lineup',
      '按出场顺序发布游行方阵集合信息。',
      'Publish parade meeting instructions in marching order.',
      [
        op(
          'publish',
          'parade lineup',
          ['marching order', 'meeting points'],
          ['individual email notices'],
          [],
          false
        ),
        op('archive', 'parade lineup', ['marching order'], ['spreadsheet'], [], false)
      ],
      'Can each parade group get their meeting point by email in marching order?',
      'email parade lineup notices',
      'Could each group get a printed wristband showing their parade meeting point?'
    ],
    [
      'orchid',
      '兰展报名',
      '接受参展作品，按组别限制报名数量。',
      'Register exhibits for an orchid show by division.',
      [
        op('报名', '个人组', ['参展人', '作品列表'], ['报名号'], ['每人最多两盆'], false),
        op('报名', '团体组', ['单位', '作品列表'], ['报名号'], ['每单位最多十盆'], false)
      ],
      '我想用一个人的名字给兰展个人组报两盆花。',
      '个人组报名两盆兰花',
      '兰展个人组能把六盆花都报在我的名下吗？'
    ],
    [
      'cost-share',
      'Dinner Split',
      '为聚餐分摊费用并发送账单。',
      'Divide dinner bills and send each diner a payment request.',
      [
        op(
          'split',
          'restaurant bill',
          ['total', 'diners'],
          ['individual amounts'],
          ['equal shares only']
        ),
        op(
          'send',
          'payment requests',
          ['confirmed amounts'],
          ['delivery receipts'],
          ['requires confirmation'],
          false
        )
      ],
      'Can you divide the dinner bill evenly among the eight of us?',
      'equal restaurant bill split',
      'Can you divide the dinner bill according to the dishes each of us ordered?'
    ]
  ],
  mcp: [
    [
      'seat-map',
      '渡轮余位',
      '接入码头售票系统，查询渡轮班次和剩余车位。',
      'Read ferry schedules and vehicle deck availability from the terminal.',
      [
        op('查询', '渡轮班次', ['出发港', '日期'], ['船次编号']),
        op('查询', '汽车舱位', ['船次编号'], ['剩余车位数'])
      ],
      '明早这班渡轮上还能再停几辆车？',
      '查渡轮汽车舱余位',
      '在明早这班渡轮上替我订一个汽车舱位。'
    ],
    [
      'locker-ledger',
      'Cold Storage Link',
      '查询冷库货位并调取出入库记录。',
      'Read cold storage bin assignments and stock movements.',
      [
        op('locate', 'frozen pallets', ['pallet code'], ['bin number']),
        op('list', 'stock movements', ['pallet code'], ['movement history'])
      ],
      'Which freezer bin is pallet P62 assigned to?',
      'find frozen pallet location',
      'Move pallet P62 to a different freezer bin in the inventory system.'
    ],
    [
      'dome',
      '天文台接口',
      '查询穹顶开放窗口和望远镜观测排期。',
      'Look up observatory dome access and telescope schedules.',
      [
        op('查询排期', '射电望远镜', ['日期'], ['观测时段']),
        op('查询开放时间', '天文台穹顶', ['日期'], ['访客时段'])
      ],
      '今晚射电望远镜安排了哪些观测时段？',
      '射电望远镜观测排期',
      '今晚光学望远镜安排了哪些观测时段？'
    ],
    [
      'stream-rights',
      'Rights Shelf',
      '按作品查询音乐许可地区和播客授权期限。',
      'Look up music license territories and podcast license expiry.',
      [
        op('list territories', 'music tracks', ['recording ID'], ['licensed countries']),
        op('get expiry', 'podcast episodes', ['episode ID'], ['expiration date'])
      ],
      'Where are we licensed to stream this music track?',
      'licensed countries for a song',
      'Where are we licensed to stream this podcast episode?'
    ],
    [
      'quay',
      '泊位电表',
      '读取游艇泊位岸电表数据和账单明细。',
      'Read shore power meter values and billing details for marina berths.',
      [
        op('导出', '岸电用量', ['泊位号', '月份'], ['逐日 CSV']),
        op('获取', '岸电账单', ['账单号'], ['PDF 发票'])
      ],
      '给我导出这个泊位上月的岸电用量，按天列成 CSV。',
      '岸电逐日用量 CSV',
      '给我导出这个泊位上月的岸电用量，做成 PDF 曲线图。'
    ],
    [
      'tail',
      'Airframe Log',
      '按机身序列号查维修工单，按航班号查机型。',
      'Look up airframe maintenance records and flight equipment types.',
      [
        op('get history', 'maintenance orders', ['airframe serial number'], ['service records']),
        op('look up', 'aircraft type', ['flight number'], ['type code'])
      ],
      'Can I pull service records using the serial number on this airframe?',
      'maintenance history by airframe serial',
      'Can I pull service records using just the flight number?'
    ],
    [
      'reservoir',
      '库区水情',
      '接入水库调度中心，获取蓄水量和历史日报。',
      'Retrieve reservoir storage levels and daily reports from the dispatch center.',
      [
        op('查询', '水库蓄水量', ['水库编号', '日期'], ['库容数据'], ['最近三十天']),
        op('获取', '水库日报', ['水库编号'], ['最新日报'], ['每日更新'])
      ],
      '能查到北库两周前的蓄水量吗？',
      '水库近十四天库容',
      '能查到北库两年前的蓄水量吗？'
    ],
    [
      'transit-fare',
      'Fare Shelf',
      '查询交通卡余额和消费明细。',
      'Check transit pass balances and fare charges.',
      [
        op('read', 'pass balance', ['card number'], ['remaining credit'], ['guest access']),
        op('read', 'fare charges', ['linked pass'], ['trip charges'], ['signed-in cardholder only'])
      ],
      'As the signed-in cardholder, can I see the fares charged to my linked transit pass?',
      'signed-in transit fare history',
      'Can I see the fares charged to my transit pass as a guest without signing in?'
    ]
  ],
  model: [
    [
      'bark',
      '林木图鉴',
      '依据树皮照片识别树种并估计识别可信度。',
      'Classify tree species from bark images and estimate confidence.',
      [
        op('识别', '树皮照片', ['树干近照'], ['树种名称']),
        op('评估', '识别结果', ['分类分数'], ['置信度'])
      ],
      '看看这张树皮特写，能认出是什么树吗？',
      '通过树皮识别树种',
      '能按给定树种生成一张逼真的树皮特写吗？'
    ],
    [
      'voicing',
      'Harmony Ear',
      '从合唱录音判断和弦走向及调性。',
      'Estimate chord progression and key from choral recordings.',
      [
        op('detect', 'chords', ['choir audio'], ['chord sequence']),
        op('estimate', 'key', ['choir audio'], ['key name'])
      ],
      'Which chords are the choir singing in this recording?',
      'detect chords in choir recording',
      'Can you transpose this choir recording to a different key?'
    ],
    [
      'leak',
      '管线听诊',
      '区分供水管漏水声和风管机械噪声。',
      'Classify water pipe leak sounds and ventilation fan noise.',
      [
        op('定位漏点', '自来水管', ['多点声学录音'], ['漏点距离']),
        op('检测异响', '通风管', ['风机录音'], ['噪声类别'])
      ],
      '用这几段声音能算出自来水管的漏点离探头多远吗？',
      '水管录音漏点定位',
      '用这几段声音能算出通风管的漏点离探头多远吗？'
    ],
    [
      'stitch-vision',
      'Thread Lens',
      '识别针织物的针法和机织物的纤维类型。',
      'Identify knitting stitches and estimate fiber type in woven fabrics.',
      [
        op('classify', 'knitting stitches', ['knit sample photo'], ['stitch name']),
        op('estimate fiber', 'woven fabric', ['fabric micrograph'], ['fiber category'])
      ],
      'Can you tell the type of fiber in this microscope image of woven fabric?',
      'fiber type in woven textile',
      'Can you tell the type of fiber in this microscope image of handmade paper?'
    ],
    [
      'tabulate',
      '棋谱录入',
      '从围棋盘照片读取棋子布局并编码为棋谱。',
      'Extract a Go board position from a photograph and encode it as a game record.',
      [
        op('转录', '围棋局面', ['棋盘照片'], ['SGF 文件']),
        op('检查', '棋谱', ['SGF 文件'], ['坐标错误'])
      ],
      '把围棋盘这张照片里的局面转成 SGF 棋谱。',
      '围棋照片转 SGF',
      '能把这张围棋盘照片里的棋子位置导出成 SVG 矢量图吗？'
    ],
    [
      'cadence',
      'Stride Lab',
      '利用可穿戴设备数据识别跑步节奏和步态变化。',
      'Estimate running cadence and gait changes from wearable sensors.',
      [
        op('estimate', 'running cadence', ['accelerometer samples'], ['steps per minute']),
        op('classify', 'gait change', ['gyroscope samples'], ['transition times'])
      ],
      'Can this wrist accelerometer trace tell me my steps per minute on the run?',
      'running cadence from acceleration',
      'Can a video from the finish line tell me my steps per minute on the run?'
    ],
    [
      'pages',
      '方格笔录',
      '将手写表单中的数字栏转成可编辑数据。',
      'Transcribe handwritten digits from scanned forms.',
      [
        op('批量识别', '数字栏', ['表单图片'], ['数字表格'], ['每批最多十张']),
        op('标记', '低置信单元格', ['识别结果'], ['待复核位置'])
      ],
      '能一次识别八张手写表单的数字栏吗？',
      '批量八张表单数字识别',
      '能一次识别八十张手写表单的数字栏吗？'
    ],
    [
      'solo',
      'Channel Repair',
      '修复历史录音中的爆音与底噪。',
      'Remove pops and hiss from archival recordings.',
      [
        op('remove hiss', 'recordings', ['WAV'], ['cleaned WAV'], ['mono only']),
        op('detect pops', 'recordings', ['WAV'], ['click timestamps'], ['mono or stereo'])
      ],
      'Can it clean the hiss out of my single-channel WAV without changing the channel count?',
      'mono WAV hiss removal',
      'Can it clean the hiss out of my stereo WAV without changing the channel count?'
    ]
  ]
};

const rows = Object.entries(groups).flatMap(([kind, entries]) =>
  entries.map(([id, name, description, english, contracts, query, retry, absent], i) => ({
    resource: { kind, id, name, description, keywords: [english], contracts },
    label: {
      kind,
      language: i % 2 ? 'en' : 'zh',
      facet: ['operation', 'object', 'io', 'constraint'][Math.floor(i / 2)]
    },
    query,
    retry,
    absent
  }))
);

export const resources = rows.map((row) => row.resource);
export const cases = Object.keys(groups).flatMap((kind) => {
  const scoped = rows.filter((row) => row.label.kind === kind);
  return [
    ...scoped.map(({ label, resource, query, retry }) => ({
      ...label,
      id: resource.id,
      query,
      retry,
      style: 'natural'
    })),
    ...scoped.map(({ label, absent }) => ({ ...label, id: null, query: absent, style: 'negative' }))
  ];
});
