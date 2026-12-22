const action = (operation, object, inputs, outputs, constraints = [], readOnly = true) => ({
  operation,
  objects: [object],
  inputs,
  outputs,
  constraints,
  readOnly
});

const records = {
  plugin: [
    [
      'dustpilot',
      '清扫遥控',
      '控制扫地机清洁指定房间，查看上次工作轨迹。',
      'Dispatch a robot vacuum to a room and view its previous route.',
      [
        action('启动清扫', '扫地机器人', ['房间名称'], ['清扫任务号'], [], false),
        action('查看', '清扫轨迹', ['清扫任务号'], ['路径图'])
      ],
      '让扫地机器人现在去厨房扫一遍吧。',
      '启动厨房清扫',
      '把扫地机器人上次在厨房的清扫轨迹删掉。'
    ],
    [
      'row-tally',
      'Needle Counter',
      '为编织项目逐行计数并播报进度。',
      'Increment a knitting row counter and speak the current count.',
      [
        action('increment', 'knitting row counter', ['project key'], ['new row number'], [], false),
        action('speak', 'row count', ['project key'], ['spoken number'])
      ],
      'Just finished another row of the scarf. Can you bump the counter up one?',
      'add one knitted row',
      'I unraveled the last row of the scarf. Can you take one off the counter?'
    ],
    [
      'brushpad',
      '写字板伴侣',
      '提供楷书笔顺示范和隶书字帖检索。',
      'Play stroke order guides for regular script and browse clerical script copybooks.',
      [
        action('播放笔顺', '楷书汉字', ['单字'], ['书写动画']),
        action('检索', '隶书字帖', ['单字'], ['字帖页码'])
      ],
      '演示一下“舟”用楷书写时该先落哪一笔。',
      '楷书笔顺演示',
      '演示一下“舟”用隶书写时该先落哪一笔。'
    ],
    [
      'pantry-tags',
      'Pantry Strip',
      '按食材记录保质期，为调味品生成标签。',
      'Track pantry expiry dates and generate labels for spices.',
      [
        action('make label', 'spice jars', ['spice name', 'origin'], ['printable label']),
        action('track expiry', 'frozen meals', ['meal name', 'freeze date'], ['use by date'])
      ],
      'Would you make labels showing the origin of each spice in my jars?',
      'spice jar origin labels',
      'Would you make labels showing the origin of each frozen meal in my freezer?'
    ],
    [
      'boundary-kit',
      '地块文件助手',
      '处理农田边界和测量标记的格式交换。',
      'Exchange field boundary files and survey markers.',
      [
        action('导出', '地块边界', ['GeoJSON 文件'], ['KML 文件']),
        action('读取', '测量标记', ['GPX 文件'], ['经纬度列表'])
      ],
      '把地块边界从 GeoJSON 导出成能在地球仪软件上看的 KML。',
      '地块 GeoJSON 转 KML',
      '把同一份 GeoJSON 地块边界导出成 Shapefile。'
    ],
    [
      'webtype',
      'Face Pack',
      '压缩字体供网页嵌入，并检查字体字符覆盖范围。',
      'Compress desktop fonts for web embedding and inspect glyph coverage.',
      [
        action('compress', 'typeface', ['OpenType OTF'], ['WOFF2']),
        action('inspect', 'glyph coverage', ['TrueType TTF'], ['code point ranges'])
      ],
      'The designer sent an OTF font. Can I compress it to WOFF2 for our site?',
      'web font compression from OTF',
      'The designer sent a TTF font. Can I compress it to WOFF2 for our site?'
    ],
    [
      'sweepstakes',
      '幸运转盘',
      '对活动签到名单抽取奖品得主并查询中奖历史。',
      'Draw prize winners from event check-ins and review past draws.',
      [
        action(
          '抽取',
          '中奖者',
          ['签到名单', '奖品数'],
          ['中奖名单'],
          ['同一人不可重复中奖'],
          false
        ),
        action('查询', '往期抽奖', ['活动编号'], ['中奖记录'])
      ],
      '现场抽五份奖，已经抽中过的人这轮别再抽到了。',
      '抽奖 不重复中奖',
      '现场抽五份奖，已经抽中过的人这轮还能再中一次。'
    ],
    [
      'label-port',
      'Emboss Desk',
      '把触觉点字标签任务发到桌面压印机。',
      'Send tactile label jobs to a desktop embosser.',
      [
        action(
          'send',
          'embosser job',
          ['dot pattern', 'device ID'],
          ['job number'],
          ['direct USB connection only'],
          false
        ),
        action('preview', 'dot pattern', ['dot pattern'], ['preview image'], ['offline'])
      ],
      'My embosser is plugged in via USB. Can I send this tactile label straight to it?',
      'USB embosser label job',
      'My embosser is connected solely over Bluetooth. Can I send this tactile label straight to it?'
    ]
  ],
  skill: [
    [
      'ancestry',
      '谱系核查法',
      '根据家谱中的生卒日期发现代际时间矛盾。',
      'Spot generational chronology conflicts in a family register.',
      [
        action('核查', '家谱', ['生卒年月', '亲属关系'], ['矛盾条目']),
        action('归类', '家谱', ['世系编号'], ['分代清单'])
      ],
      '帮我查查这份家谱里有没有孩子出生反而比父母还早的地方。',
      '家谱生卒年代矛盾',
      '帮我依据这份家谱写一首传给后辈的字辈诗。'
    ],
    [
      'scent-wheel',
      'Scent Copy',
      '将香水试闻反馈整理成香调介绍。',
      'Turn fragrance testing notes into a perfume description.',
      [
        action('write', 'perfume description', ['wear test notes'], ['fragrance copy']),
        action('group', 'scent notes', ['aroma list'], ['top heart and base notes'])
      ],
      'Can you describe how this perfume develops on the skin from my wear test notes?',
      'perfume copy from tester notes',
      'Can you work out the perfume formula and ingredient percentages from my wear test notes?'
    ],
    [
      'wayfinding',
      '楼宇标识编写',
      '为大型展馆编写导向标识，校对图书馆标牌编号。',
      'Write exhibition hall wayfinding signs and check library sign numbering.',
      [
        action('编写', '展馆导向牌', ['目的地', '方向'], ['箭头提示文字']),
        action('校对', '图书馆标牌', ['编号列表'], ['重号清单'])
      ],
      '给展馆的导向牌拟几句指向无障碍入口的短提示。',
      '展馆导向牌提示语',
      '给图书馆的导向牌拟几句指向无障碍入口的短提示。'
    ],
    [
      'bakers-math',
      'Batch Book',
      '换算面包配方的原料用量，核对冰淇淋配方的原料名称。',
      'Resize bread recipes and check ingredient names in ice cream recipes.',
      [
        action(
          'scale',
          'bread recipe',
          ['ingredient amounts', 'target servings'],
          ['adjusted amounts']
        ),
        action('check names', 'ice cream recipe', ['ingredient list'], ['unrecognized names'])
      ],
      'How much of each ingredient in this bread recipe will I need for twelve portions?',
      'resize bread batch for twelve',
      'How much of each ingredient in this ice cream recipe will I need for twelve portions?'
    ],
    [
      'lesson-plan',
      '课时拆分',
      '把培训大纲拆分成标注时长与练习的课程单元。',
      'Divide training outlines into timed lessons with exercises.',
      [
        action('拆解', '授课大纲', ['分级文字提纲'], ['分课时教案']),
        action('核对', '课堂录音', ['音频文件'], ['实际授课时长'])
      ],
      '这份文字大纲要讲三节课，请按课时拆成教案。',
      '文字提纲拆解教案',
      '手上只有一段课堂录音，能直接按课时拆成教案吗？'
    ],
    [
      'garden-notes',
      'Seed Packet Copy',
      '编写种子包装说明和栽培术语索引。',
      'Write text for seed packets and compile a growing glossary.',
      [
        action('prepare', 'seed packet', ['growing instructions'], ['plain text label']),
        action('index', 'horticultural terms', ['text label'], ['glossary'])
      ],
      'Using these growing instructions, give me the text to put on a seed packet.',
      'seed packet text from growing notes',
      'Using these growing instructions, give me a print-ready illustrated seed packet dieline.'
    ],
    [
      'quick-puzzle',
      '格子谜题生成',
      '按固定大小生成数字谜题并检查答案。',
      'Create number puzzles and validate solutions.',
      [
        action('生成', '数独题目', ['难度'], ['题盘', '答案'], ['仅九宫格 9×9']),
        action('验证', '数独答案', ['题盘', '答案'], ['错误坐标'], ['支持 4×4 和 9×9'])
      ],
      '出一道入门难度的九行九列数独，附带答案。',
      '生成 9×9 数独和答案',
      '出一道入门难度的四行四列数独，附带答案。'
    ],
    [
      'podscript',
      'Host Cues',
      '编写访谈节目的片头和收尾提示。',
      'Write opening scripts and closing cues for interview podcasts.',
      [
        action(
          'draft',
          'opening script',
          ['episode outline'],
          ['spoken introduction'],
          ['two hosts required']
        ),
        action(
          'draft',
          'closing remarks',
          ['episode outline'],
          ['closing cues'],
          ['one or two hosts']
        )
      ],
      'Our podcast has two hosts. Write the opening so we can alternate lines.',
      'two host podcast opening',
      'Our podcast has a single host. Write the opening for me to deliver on my own.'
    ]
  ],
  agent: [
    [
      'philately',
      '邮品研究员',
      '鉴别纪念邮票的版别与发行批次。',
      'Identify commemorative stamp editions and issue series.',
      [
        action('辨认', '纪念邮票', ['票面照片', '齿孔数'], ['版别']),
        action('比对', '纪念邮票', ['印刷特征'], ['发行批次'])
      ],
      '根据这张纪念邮票的照片和齿孔数，能判断是哪一版吗？',
      '辨别邮票版别',
      '想把这张纪念邮票挂到邮品拍卖行出售，谁能替我代办？'
    ],
    [
      'dialogue-coach',
      'Accent Listener',
      '点评演员试演录音的口音和重读方式。',
      'Critique dialect pronunciation and stress in audition recordings.',
      [
        action('critique', 'audition recording', ['spoken lines'], ['accent feedback']),
        action('mark', 'stressed syllables', ['script'], ['stress marks'])
      ],
      'I need someone to point out where my accent slips in this audition tape.',
      'review audition pronunciation',
      'I need someone to dub over the accent slips in this audition tape.'
    ],
    [
      'tile-referee',
      '桌游裁判',
      '裁定围棋争议局面并记录象棋赛果。',
      'Adjudicate disputed Go positions and log Chinese chess results.',
      [
        action('裁定', '围棋比赛', ['棋局记录', '争议说明'], ['判罚意见']),
        action('登记', '象棋比赛', ['参赛者', '胜负结果'], ['赛果表'])
      ],
      '这盘围棋出现了争议局面，请裁判给个判罚意见。',
      '围棋争议裁定',
      '这盘象棋出现了争议局面，请裁判给个判罚意见。'
    ],
    [
      'shell-lab',
      'Beach Naturalist',
      '鉴别贝壳品种并评估珊瑚标本的完整度。',
      'Identify seashell species and assess coral specimen condition.',
      [
        action('identify species', 'seashell', ['specimen photo'], ['species name']),
        action('assess condition', 'coral', ['specimen photo'], ['damage assessment'])
      ],
      'Who could put a species name to the shell in this beach photo?',
      'seashell species identification',
      'Who could put a species name to the coral in this beach photo?'
    ],
    [
      'garment-grid',
      '染织设计师',
      '为提花织物设计配色与纹样并评议实物样布。',
      'Plan colors and motifs for jacquard fabric and review swatches.',
      [
        action('设计', '提花纹样', ['配色要求', '组织密度'], ['方格意匠图']),
        action('评议', '样布', ['样布照片'], ['改进建议'])
      ],
      '请按这套配色和密度要求设计一幅提花用的方格意匠图。',
      '提花配色意匠图',
      '请按这套配色和密度要求交付一块实际织好的提花样布。'
    ],
    [
      'paddle',
      'Stroke Coach',
      '分析划艇训练视频，解读桨频表。',
      'Review paddling form on video and interpret stroke rate charts.',
      [
        action('assess', 'paddle entry angle', ['side view video'], ['form notes']),
        action('interpret', 'stroke rate', ['cadence chart'], ['rhythm advice'])
      ],
      'Could a coach judge where my paddle enters the water from a side view clip?',
      'paddling angle from video',
      'Could a coach judge where my paddle enters the water using only my cadence chart?'
    ],
    [
      'bridal',
      '妆造顾问',
      '为婚礼当日提供新娘发型试妆与远程搭配建议。',
      'Provide bridal hair trials and remote styling advice.',
      [
        action('试妆', '新娘发型', ['预约日期'], ['试妆记录'], ['仅限到店']),
        action('建议搭配', '发饰', ['照片'], ['发饰搭配方案'], ['远程咨询'])
      ],
      '我可以到店，想请顾问试做一下婚礼当天的发型。',
      '到店新娘发型试妆',
      '我不方便到店，想请顾问上门试做一下婚礼当天的发型。'
    ],
    [
      'language-lab',
      'Conversation Tutor',
      '提供外语会话陪练和词汇小测。',
      'Host language practice sessions and vocabulary quizzes.',
      [
        action('practice', 'conversation', ['topic'], ['live dialogue'], ['French and Italian']),
        action('quiz', 'vocabulary', ['word list'], ['quiz score'], ['French, Italian and Dutch'])
      ],
      'Can someone practice ordering in a restaurant with me in Italian?',
      'Italian conversation partner',
      'Can someone practice ordering in a restaurant with me in Dutch?'
    ]
  ],
  workflow: [
    [
      'donation-rail',
      '衣物循环',
      '安排旧衣上门回收并在收件后出具捐赠记录。',
      'Book used clothing collections and issue donation records after pickup.',
      [
        action('预约上门', '旧衣回收', ['地址', '日期'], ['预约号'], [], false),
        action('出具', '捐赠记录', ['收件编号'], ['电子凭单'], [], false)
      ],
      '下周三能派人来我家收走这两袋旧衣服吗？',
      '预约旧衣上门收取',
      '能把我约在下周三的旧衣回收取消吗？'
    ],
    [
      'weigh-in',
      'Show Entry',
      '登记赛犬报名和到场称重数据。',
      'Register dog show entrants and record their arrival weights.',
      [
        action(
          'register',
          'dog show entry',
          ['handler', 'dog identifier'],
          ['entry number'],
          [],
          false
        ),
        action(
          'record weight',
          'dog show entry',
          ['entry number', 'weight'],
          ['weigh-in receipt'],
          [],
          false
        )
      ],
      'Please sign my dog up for the show and send me an entry number.',
      'register dog show entrant',
      'Please withdraw my dog from the show using the entry number.'
    ],
    [
      'costume-depot',
      '球会物资',
      '统一办理球衣印号和球鞋领用登记。',
      'Route shirts for number printing and record footwear handovers.',
      [
        action('印号', '球队球衣', ['队员编号', '尺码'], ['印制工单'], [], false),
        action('领用', '球队球鞋', ['鞋码', '领用人'], ['领用记录'], [], false)
      ],
      '新队员的球衣按队员编号送去印号。',
      '球队球衣印号工单',
      '新队员的球鞋按队员编号送去印号。'
    ],
    [
      'catering',
      'Pan Exchange',
      '收取周转餐盒押金，到期回收玻璃瓶。',
      'Collect deposits for food containers and schedule glass bottle pickup.',
      [
        action(
          'collect deposit',
          'reusable food containers',
          ['quantity', 'customer'],
          ['deposit receipt'],
          [],
          false
        ),
        action('collect returns', 'glass bottles', ['pickup address'], ['pickup slip'], [], false)
      ],
      'Collect a deposit for each reusable lunch box at checkout.',
      'lunch container deposit collection',
      'Collect a deposit for each returnable glass bottle at checkout.'
    ],
    [
      'roster-drop',
      '社团换届',
      '导入会员信息并签发电子投票资格。',
      'Import membership lists and issue ballot credentials for club elections.',
      [
        action('批量签发', '投票资格', ['XLSX 会员名册'], ['投票码清单'], [], false),
        action('归档', '会议记录', ['PDF 文件'], ['归档编号'], [], false)
      ],
      '按这份 XLSX 会员名册给每个人发一个换届投票码。',
      '会员表格批量签发投票码',
      '按这份扫描版 PDF 会员名册给每个人发一个换届投票码。'
    ],
    [
      'press-kit',
      'Media Check-in',
      '为采访记者发放临时电子通行证并统计进场人数。',
      'Issue visiting press credentials and total arrivals at the media desk.',
      [
        action('issue', 'press credentials', ['approved reporters'], ['QR code passes'], [], false),
        action('count', 'press arrivals', ['gate logs'], ['attendance totals'])
      ],
      'Give each approved reporter a QR code they can scan at the press entrance.',
      'issue digital press passes',
      'Give each approved reporter a physical magnetic stripe card for the press entrance.'
    ],
    [
      'mileage',
      '积分转赠',
      '按会员账户关系办理航空里程赠送和家属绑定。',
      'Transfer airline miles between linked accounts and enroll family members.',
      [
        action('转赠', '航空里程', ['目标账号', '里程数'], ['转赠记录'], ['仅限已绑定家属'], false),
        action('绑定', '家属账号', ['关系证明'], ['绑定确认'], [], false)
      ],
      '帮我把两千航空里程赠给已绑定的家属账号。',
      '转赠里程给绑定家属',
      '帮我把两千航空里程赠给未绑定的同事账号。'
    ],
    [
      'linen',
      'Linen Run',
      '为医院病区安排床品送洗和返还。',
      'Arrange hospital laundry pickups and linen returns.',
      [
        action(
          'schedule pickup',
          'ward linens',
          ['ward', 'date'],
          ['pickup ticket'],
          ['Monday through Friday'],
          false
        ),
        action(
          'record return',
          'clean linens',
          ['batch ID'],
          ['return log'],
          ['seven days a week'],
          false
        )
      ],
      'Can our ward send the used bed sheets to the laundry on Thursday?',
      'Thursday ward linen pickup',
      'Can our ward send the used bed sheets to the laundry on Sunday?'
    ]
  ],
  mcp: [
    [
      'shower-token',
      '浴室终端',
      '查询校园淋浴卡的可用时长与扣费记录。',
      'Read dormitory shower credit and debit history.',
      [
        action('查询', '淋浴卡', ['卡号'], ['剩余分钟数']),
        action('列出', '淋浴卡扣费', ['卡号', '月份'], ['消费明细'])
      ],
      '这张宿舍淋浴卡还能洗多少分钟？',
      '淋浴卡剩余时长',
      '给这张宿舍淋浴卡再充三十分钟。'
    ],
    [
      'repair-bay',
      'Service Window',
      '连接维修门店，读取工位预约和车辆维修进度。',
      'Look up service bay appointments and vehicle repair progress.',
      [
        action(
          'look up',
          'service appointment',
          ['booking reference'],
          ['appointment date', 'bay number']
        ),
        action('read', 'repair progress', ['work order'], ['current stage'])
      ],
      'Can you check which day my service bay appointment is booked for?',
      'look up garage appointment date',
      'Can you move my service bay appointment to another day?'
    ],
    [
      'guild',
      '协会公示栏',
      '提供摄影协会会员名册和绘画协会展览信息。',
      'Read photography association members and painters association exhibitions.',
      [
        action('列举会员', '摄影协会', ['分会名称'], ['会员名单']),
        action('查询展览', '绘画协会', ['城市'], ['展览目录'])
      ],
      '把摄影协会北区分会的会员名单调出来。',
      '摄影协会名册',
      '把绘画协会北区分会的会员名单调出来。'
    ],
    [
      'aquatic',
      'Pool Desk',
      '连接游泳馆，读取泳道占用和跳台维护信息。',
      'Check lane occupancy and diving platform maintenance at an aquatic center.',
      [
        action('get occupancy', 'swimming lanes', ['time'], ['swimmer counts']),
        action('get maintenance', 'diving platforms', ['platform ID'], ['repair dates'])
      ],
      'What are the maintenance dates for the diving platforms at our pool?',
      'diving platform maintenance dates',
      'What are the maintenance dates for the swimming lanes at our pool?'
    ],
    [
      'canopy',
      '林冠观测站',
      '按样地调取森林冠层覆盖率和无人机巡查资料。',
      'Look up plot canopy statistics and drone inspection records.',
      [
        action('读取', '森林覆盖率', ['样地编号'], ['月度数值']),
        action('下载', '无人机巡查记录', ['航次编号'], ['航线文件'])
      ],
      '把三号样地的森林覆盖率按月给我一串数值。',
      '月度森林覆盖率数据',
      '给我三号样地森林覆盖率的彩色栅格地图。'
    ],
    [
      'recipe-ledger',
      'Bakery Trace',
      '根据烘焙批号读取配料，按门店查询当日出炉记录。',
      'Trace ingredients by bakery batch and look up oven logs by store.',
      [
        action('trace', 'ingredient list', ['batch code'], ['ingredients']),
        action('list', 'oven logs', ['store number'], ['time', 'oven number'])
      ],
      'I have the batch code on the loaf. Can you pull the list of ingredients?',
      'bread ingredients by batch code',
      'I only have the store number. Can you pull the list of ingredients for this loaf?'
    ],
    [
      'waste-center',
      '市政称台',
      '返回垃圾处理站的进料重量与年度汇总。',
      'Read inbound loads and annual summaries at waste treatment sites.',
      [
        action('调取', '逐车进料记录', ['站点名称', '日期'], ['车辆编号', '载重'], ['仅当日']),
        action('查询', '年度汇总', ['站点名称', '年份'], ['全年处理量'], ['历年'])
      ],
      '把西站今天每辆垃圾车送进来的重量列一下。',
      '当日垃圾车逐车重量',
      '把西站上个月十五号每辆垃圾车送进来的重量列一下。'
    ],
    [
      'landing',
      'Arrival Feed',
      '提供机场到达动态和航站楼资料。',
      'Read airport arrival updates and terminal facilities.',
      [
        action(
          'fetch',
          'arrival status',
          ['flight number'],
          ['estimated arrival'],
          ['domestic flights only']
        ),
        action(
          'list',
          'terminal facilities',
          ['terminal number'],
          ['amenities'],
          ['domestic and international terminals']
        )
      ],
      'Can I track the estimated arrival time of a domestic flight?',
      'domestic arrival tracking',
      'Can I track the estimated arrival time of an international flight?'
    ]
  ],
  model: [
    [
      'dustlight',
      '星点修复',
      '定位并去除天文长曝光照片中的热像素。',
      'Find and remove hot pixels in long exposure astronomy photographs.',
      [
        action('定位', '热像素', ['星空照片'], ['像素坐标']),
        action('去除', '热像素', ['星空照片'], ['清理后照片'])
      ],
      '帮我去掉这幅星空长曝光照片里那些一直亮着的热像素。',
      '清理星空照片热像素',
      '往这幅星空长曝光照片里模拟添加一批热像素。'
    ],
    [
      'tyre-ear',
      'Road Resonance',
      '从行车录音区分路面类型并检测异常胎噪。',
      'Classify road surfaces and flag unusual tire noise in driving audio.',
      [
        action('classify', 'road surface', ['driving recording'], ['surface class']),
        action('detect', 'tire noise', ['driving recording'], ['abnormal intervals'])
      ],
      'Which parts of this driving recording have unusual tire noise?',
      'detect tire noise events',
      'Can it remove the tire noise from this driving recording?'
    ],
    [
      'ice-core',
      '年层判读',
      '统计冰芯年层并识别石笋矿物纹理。',
      'Count ice core layers and identify mineral textures in stalagmites.',
      [
        action('统计年层', '冰芯', ['切片照片'], ['年层数']),
        action('分类纹理', '石笋', ['切片照片'], ['矿物纹理类型'])
      ],
      '这张冰芯切片能数出多少个年层？',
      '冰芯年层计数',
      '这张石笋切片能数出多少个年层？'
    ],
    [
      'orchard-vision',
      'Ripeness Lens',
      '识别牛油果成熟度及西瓜表面划伤。',
      'Predict avocado ripeness and detect surface scratches on watermelons.',
      [
        action('estimate ripeness', 'avocado', ['fruit photograph'], ['ripeness stage']),
        action('detect scratches', 'watermelon', ['fruit photograph'], ['scratch locations'])
      ],
      'Can I tell from a photo how ripe this avocado is?',
      'estimate avocado ripeness',
      'Can I tell from a photo how ripe this watermelon is?'
    ],
    [
      'drizzle',
      '降雨回波',
      '通过气象雷达回波估计局地未来半小时的雨量。',
      'Estimate local rainfall over the next half hour from radar echoes.',
      [
        action('预估雨量', '局地降雨', ['雷达回波图序列'], ['未来三十分钟降雨量']),
        action('分级', '当前雨势', ['雨量计读数'], ['降雨等级'])
      ],
      '根据这几帧雷达回波图，估一下接下来半小时能下多少雨。',
      '雷达回波短时雨量预测',
      '只根据当前雨量计的一个读数，估一下接下来半小时能下多少雨。'
    ],
    [
      'folio-sound',
      'Paper Chime',
      '检测纸张折叠视频中的步骤边界并区分折法。',
      'Detect step boundaries and classify folds in origami videos.',
      [
        action('segment', 'origami tutorial', ['video'], ['step timestamps']),
        action('classify', 'paper fold', ['still frame'], ['fold type'])
      ],
      'Could this origami video be broken down into a list of timestamps for each step?',
      'origami step timestamps',
      'Could this origami video be turned into a printable set of folding diagrams?'
    ],
    [
      'caption-line',
      '招牌字读',
      '识别店铺招牌文字并标出文字区域。',
      'Read storefront signs and locate text regions.',
      [
        action('转录', '店铺招牌', ['招牌照片'], ['文字内容'], ['仅支持横排']),
        action('定位', '招牌文字', ['招牌照片'], ['区域坐标'], ['横排或竖排'])
      ],
      '能把这张店铺招牌上横排写的字逐个读出来吗？',
      '横排招牌文字识别',
      '能把这张店铺招牌上竖排写的字逐个读出来吗？'
    ],
    [
      'pupil',
      'Blink Trace',
      '测量视频中的眨眼次数和头部姿势。',
      'Count blinks and track head orientation in video.',
      [
        action('count', 'eye blinks', ['video'], ['blink count'], ['one visible face only']),
        action('track', 'head pose', ['video'], ['pose angles'], ['up to four visible faces'])
      ],
      'If just one face is visible, will it count blinks in the clip?',
      'blink counts for one face',
      'If three faces are visible together, will it count blinks for each in the clip?'
    ]
  ]
};

const facetNames = ['operation', 'object', 'io', 'constraint'];
const entries = Object.entries(records).flatMap(([kind, rows]) =>
  rows.map(([id, name, description, english, contracts, query, retry, absent], i) => ({
    resource: { kind, id, name, description, keywords: [english], contracts },
    label: { kind, language: i % 2 ? 'en' : 'zh', facet: facetNames[Math.floor(i / 2)] },
    query,
    retry,
    absent
  }))
);
export const resources = entries.map((row) => row.resource);
export const cases = Object.keys(records).flatMap((kind) => {
  const subset = entries.filter((row) => row.label.kind === kind);
  return [
    ...subset.map(({ label, resource, query, retry }) => ({
      ...label,
      id: resource.id,
      query,
      retry,
      style: 'natural'
    })),
    ...subset.map(({ label, absent }) => ({ ...label, id: null, query: absent, style: 'negative' }))
  ];
});
