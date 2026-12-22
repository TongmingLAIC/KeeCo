// Each absent request shares context with a supported capability but requires
// an operation or output that none of the catalog entries provide.
const pairs = {
  plugin: [
    [
      'spooler',
      '排队看板',
      '只读显示每台打印机等待中的任务和当前页数。',
      'View pending print jobs and page progress by printer.',
      '前台那台打印机还有几个任务排在我前面？',
      '打印队列 等待任务',
      '能替我取消前台打印机里排队的那份合同吗？'
    ],
    [
      'impose',
      'Booklet Press',
      '为双面小册子重新排列 PDF 页序，按装订方向拼版。',
      'Reorder PDF pages for duplex booklet printing and binding.',
      'Which tool puts page 16 next to page 1 so I can fold the sheets into a little book?',
      'booklet page imposition',
      'Can I split one large PDF poster across nine sheets for printing?'
    ],
    [
      'margin',
      '摘录匣',
      '把电子书里的高亮段落和边注导出为 Markdown。',
      'Export highlights and notes from ebooks to Markdown.',
      '我用荧光笔划过的那些句子，能从阅读器里一起拿出来存成笔记吗？',
      '电子书高亮导出',
      '有没有办法把电子书里的书签同步到另一台阅读器？'
    ],
    [
      'epub',
      'Chapter Mill',
      '将 Markdown 章节按目录打包为 EPUB 电子书。',
      'Build EPUB books from Markdown chapters with a table of contents.',
      'Can you bundle these Markdown chapters into an EPUB with a clickable contents page?',
      'convert Markdown to EPUB',
      'Can I upload my EPUB book directly to an online bookstore for sale?'
    ],
    [
      'palette',
      '采色盘',
      '从图片中提取主要颜色及其十六进制色值。',
      'Extract dominant colors and hexadecimal values from images.',
      '帮我提取这张海报的主要颜色，给我十六进制色值。',
      '图片主色 HEX',
      '能把海报中的红色批量替换成指定的十六进制颜色吗？'
    ],
    [
      'contrast',
      'Ink Gauge',
      '按 WCAG 检查前景文字和背景颜色的对比度。',
      'Check WCAG contrast ratios between text and background colors.',
      'Is there a way to tell if the gray lettering stands out enough against white?',
      'text and background contrast',
      'Can you simulate how this gray text looks to people with different kinds of color blindness?'
    ],
    [
      'metronome',
      '节拍灯',
      '设置每分钟拍数，以闪光或振动提示节奏。',
      'Set a metronome tempo with flashing lights or vibrations.',
      '乐队排练时我想让手机按每分钟九十拍振动，可以吗？',
      '设置振动节拍',
      '能让手机跟着乐队现场演奏实时测出每分钟几拍吗？'
    ],
    [
      'prompter',
      'Stage Scroll',
      '按固定速度在屏幕滚动讲稿，支持镜像显示。',
      'Scroll a script at a fixed speed with optional mirrored display.',
      'Could the words of my talk move up the screen at a steady pace as I speak?',
      'scrolling teleprompter script',
      'Is there a teleprompter that listens to my voice and varies the scrolling speed automatically?'
    ]
  ],
  skill: [
    [
      'rubric',
      '量规设计',
      '根据学习目标为开放题编写分档评分标准和各档示例。',
      'Write scoring criteria and examples by level for open response questions.',
      '同一份论述题，怎样写清楚什么样的回答得满分、什么样只能得一半？',
      '开放题分档评分标准',
      '能替我逐份给学生的论述题打分并算出班级排名吗？'
    ],
    [
      'quiz',
      'Recall Cards',
      '从课程讲义提取术语，编写正反面自测卡。',
      'Turn lecture notes into two-sided flashcards with terms and definitions.',
      'Can you turn my lecture notes into flashcards with definitions on the back?',
      'create study cards from lectures',
      'Can you schedule spaced repetition reminders for individual flashcards based on my errors?'
    ],
    [
      'tasting',
      '感官记录法',
      '整理咖啡杯测笔记，分别描述香气、酸质、口感和余韵。',
      'Structure coffee tasting notes by aroma, acidity, mouthfeel and finish.',
      '帮我把咖啡杯测笔记拆成香气、酸质和余韵几栏。',
      '整理咖啡风味描述',
      '请按咖啡豆的酸质设计一条烘焙温度曲线。'
    ],
    [
      'menu',
      'Table Copy',
      '依据原料与做法写简短的餐厅菜单菜品介绍。',
      'Draft concise menu descriptions from ingredients and cooking methods.',
      'I need a line for each dish that tells diners what goes into it and how we make it.',
      'write restaurant menu copy',
      'Can you work out the food cost and profit margin for every dish on this menu?'
    ],
    [
      'buyer-outreach',
      '展后回访',
      '把展会洽谈记录改写成针对潜在买家的个性化跟进邮件。',
      'Draft personalized follow-up emails to buyers from trade show notes.',
      '昨天在展台聊过几位采购，怎么按他们各自感兴趣的产品写封后续联络信？',
      '展会买家跟进邮件',
      '请把展会上收集的采购名片直接录入我们的销售系统。'
    ],
    [
      'booth',
      'Booth Pitch',
      '将展品卖点改写成面向路过访客的三十秒口播。',
      'Write a thirty-second pitch for visitors passing a trade show booth.',
      'How do I explain the main selling points to someone walking past our stand in half a minute?',
      'short pitch to booth visitors',
      'Can you design the floor plan and visitor route for our trade show stand?'
    ],
    [
      'radio',
      '广播稿润色',
      '把书面新闻改成适合电台播读的短句，标注停顿。',
      'Adapt written news for radio delivery with short sentences and pauses.',
      '请把这篇新闻改成适合电台播读的短句，再标一下停顿。',
      '新闻播读断句',
      '能把两位电台主持人录的新闻合成双声道音频吗？'
    ],
    [
      'headline',
      'Copy Desk',
      '从新闻正文拟写多个事实准确的标题并检查字数。',
      'Propose factual news headlines under a character limit.',
      'Give me five truthful headlines for this news story, each under 60 characters.',
      'short factual news titles',
      'Can you test the click-through rate of each headline with live readers?'
    ]
  ],
  agent: [
    [
      'climber',
      '岩壁向导',
      '根据攀岩经验、难度等级和路线长度推荐攀爬线路。',
      'Recommend climbing routes by experience, grade and length.',
      '我刚开始抱石，能找人挑几条短一点、别太难的线吗？',
      '新手攀岩路线推荐',
      '谁能检查岩壁上的锚点是否牢靠并更换松动的挂片？'
    ],
    [
      'trail',
      'Trail Pacer',
      '按山径海拔变化和补给站间距制定越野跑配速。',
      'Plan trail race pacing from elevation changes and aid station distances.',
      'Who could plan my trail race pace around the steep climbs and aid stations?',
      'race pacing by elevation',
      'Who can book my place in a trail race and collect my bib?'
    ],
    [
      'stitch',
      '版型顾问',
      '核对成衣尺码表与人体测量值，建议合适的号型。',
      'Compare body measurements against clothing size charts to suggest a fit.',
      '我量了肩宽和胸围，谁能对着这家店的尺码表帮我选个号？',
      '身材测量 衣服选码',
      '谁能把现有衣服的纸样放大两个尺码并补齐缝份？'
    ],
    [
      'wardrobe',
      'Capsule Stylist',
      '根据已有衣物、天气和场合搭配旅行穿搭。',
      'Combine existing garments into travel outfits for different weather and occasions.',
      'Who can help me put together a few looks for a rainy business trip from what I already own?',
      'plan travel outfits from wardrobe',
      'Could a stylist order new outfits in my size and arrange delivery to the hotel?'
    ],
    [
      'orchard',
      '果园参谋',
      '依据树龄、枝条密度和季节提出果树修剪建议。',
      'Advise on pruning fruit trees by age, branch density and season.',
      '家里的梨树长得太密了，能请人看看冬天该剪掉哪些枝子吗？',
      '冬季果树修剪建议',
      '谁能鉴别梨树枝条上的病斑是由哪种真菌引起的？'
    ],
    [
      'seedbed',
      'Seed Calendar',
      '按末次霜冻日期计算蔬菜育苗和移栽时间。',
      'Estimate indoor sowing and transplant dates from the last frost.',
      'Who can work backwards from the last frost to tell me when to start tomatoes indoors?',
      'vegetable sowing date advice',
      'Who can measure whether the seedlings suffered frost damage last night?'
    ],
    [
      'mailer',
      '装箱顾问',
      '按商品尺寸、重量和易碎程度建议包装箱规格与填充材料。',
      'Recommend carton sizes and padding by dimensions, weight and fragility.',
      '能请人按这套玻璃杯的尺寸推荐包装箱和防碎填充材料吗？',
      '易碎品包装建议',
      '能帮我找人给这些包装箱办理跨国运输保险吗？'
    ],
    [
      'shelf',
      'Aisle Planner',
      '按拣货频率和通道距离规划仓库货架位置。',
      'Arrange warehouse shelves by picking frequency and walking distance.',
      'Which specialist can help us store the fastest moving items where pickers walk the least?',
      'warehouse picking layout',
      'Can someone certify the maximum load each warehouse shelf can safely hold?'
    ]
  ],
  workflow: [
    [
      'check-out',
      '退房交接',
      '退房后通知保洁，验收清扫记录，再把客房改为可入住。',
      'After checkout, notify housekeeping and mark rooms available after cleaning signoff.',
      '客人走后能让阿姨去收拾，检查完再把这间房放回可订列表吗？',
      '退房 保洁 验收',
      '能在住客退房前自动结清迷你吧消费并退回押金吗？'
    ],
    [
      'lodging',
      'Stay Extension',
      '核对客房后续空档，批准续住后更新离店日期。',
      'Check room availability for stay extensions and update departure dates after approval.',
      'A guest wants two more nights. Can we check the room is free and move their departure date?',
      'extend hotel stay approval',
      'Can we switch the guest to a larger room and charge the difference?'
    ],
    [
      'screening',
      '初选流转',
      '将匿名试音片段分配给评委，收齐打分后生成复试名单。',
      'Assign anonymous audition clips to judges and shortlist performers from scores.',
      '想把匿名试音片段分给评委，等打分齐了再生成复试名单。',
      '试音 评委评分 初选',
      '报名选手上传的试音片段能不能自动消掉背景噪音？'
    ],
    [
      'callback',
      'Casting Slots',
      '向入围演员发送可选时段，收齐回复后分配试镜房间。',
      'Offer callback times to shortlisted actors and assign audition rooms after replies.',
      'Can we send the finalists a choice of times and give each actor a room once they reply?',
      'schedule audition room assignments',
      'Can we pay the actors after each audition and issue their tax forms?'
    ],
    [
      'bike',
      '还车核验',
      '读取单车归还照片和停放点，审核通过后结束计费。',
      'Review bicycle return photographs and parking locations before closing rental charges.',
      '骑完共享单车能先核实停车照片和停放点，再停止扣费吗？',
      '单车归还审核 停止计费',
      '能帮我远程打开这辆共享单车的车锁并开始计费吗？'
    ],
    [
      'garage',
      'Fleet Service',
      '车辆达到保养里程后建立维修预约并提醒驾驶员。',
      'Schedule vehicle servicing at mileage thresholds and notify drivers.',
      'Once a van passes 20,000 miles, can we book its service and let the driver know?',
      'maintenance appointment by mileage',
      'Can we track speeding tickets for every driver and pay fines automatically?'
    ],
    [
      'library-hold',
      '候补到书',
      '图书归还时按预约顺序通知下一位读者并保留三天。',
      'On book return notify the next reader in the reservation queue and hold for three days.',
      '借出去的书一还回来，能给排第一的人发个消息，让他三天内来拿吗？',
      '还书 预约排队 通知读者',
      '图书超过三天未归还，能自动算出滞纳金并从借书卡扣款吗？'
    ],
    [
      'bindery',
      'Repair Intake',
      '登记图书装订破损，移出流通目录，送修后重新上架。',
      'Record damaged bindings and withdraw library books from circulation until repaired.',
      'Can books with torn bindings be taken out of circulation and put back once repaired?',
      'damaged book repair queue',
      'Can we auction discarded library books and distribute the proceeds?'
    ]
  ],
  mcp: [
    [
      'lift',
      '雪道实况',
      '按雪场读取开放雪道、缆车运行状态及排队时长。',
      'Read ski run openings, lift status and queue times at a resort.',
      '山顶那条道今天能滑吗？坐缆车现在要等多久？',
      '雪道开放 缆车排队',
      '能在线给我买两张明天的缆车通票吗？'
    ],
    [
      'snow',
      'Powder Feed',
      '读取各滑雪区近二十四小时新雪量及雪层厚度。',
      'Fetch fresh snowfall in the past day and current snow depth by ski area.',
      'How much fresh snow fell at the ski area in the last 24 hours?',
      'daily snowfall at resort',
      'Can I retrieve the grooming schedule for each ski run tonight?'
    ],
    [
      'cycle-dock',
      '骑行驿站',
      '查询公共自行车站的可借车辆数与空闲锁桩数。',
      'Query available rental bicycles and empty docking points at public stations.',
      '地铁口那个还车点还有几个空桩？',
      '自行车站空闲锁桩',
      '我能提前在那个公共自行车站预留一个还车桩吗？'
    ],
    [
      'cycle-meter',
      'Path Counter',
      '获取自行车道传感器每小时的双向通行量。',
      'Fetch hourly cyclist counts in both directions from bike path sensors.',
      'How many bikes passed the river path sensor in each direction between eight and nine?',
      'hourly bike path traffic counts',
      'Can I download the camera footage of cyclists passing that sensor?'
    ],
    [
      'locker',
      '快件柜接口',
      '按柜机编号查询大中小格口的剩余数量。',
      'Look up available parcel locker compartments by size and kiosk number.',
      '帮我查下 52 号快递柜还空着几个大格子。',
      '快递柜大件格口余量',
      '能直接给我的快递柜生成一个新的取件码吗？'
    ],
    [
      'post-office',
      'Branch Clock',
      '按邮编查询邮局柜台服务时间和最后收件时间。',
      'Read postal counter hours and final mail collection times by ZIP code.',
      'Is it too late to drop a letter at my local post office for it to go out today?',
      'last mail pickup by ZIP code',
      'Can I change my forwarding address with the post office online?'
    ],
    [
      'stream',
      '河流水尺',
      '读取指定河段监测站的实时水位和流速。',
      'Read current river levels and flow speed from gauging stations.',
      '东桥下面现在水有多高，流得快不快？',
      '河段实时水位流速',
      '能不能取到这一河段水里重金属浓度的最新检测数据？'
    ],
    [
      'lock',
      'Canal Watch',
      '查询运河船闸通行时刻和临时关闭公告。',
      'Check canal lock passage times and temporary closure notices.',
      'Can I see the next opening time and any temporary closures for the canal locks?',
      'canal lock timetable',
      'Can we reserve a lock passage for a specific boat and pay the canal toll?'
    ]
  ],
  model: [
    [
      'glass',
      '窗格判读',
      '从建筑立面照片中统计窗户数量和所在楼层。',
      'Count windows by floor from building facade photographs.',
      '我有栋楼的正面照片，想知道每一层各有几扇窗。',
      '建筑照片 分楼层数窗户',
      '能从窗户照片判断玻璃的隔热系数吗？'
    ],
    [
      'mortar',
      'Brick Trace',
      '在砌体照片上标记灰缝裂纹的位置并测量长度。',
      'Mark cracks in masonry joints and estimate their length from photographs.',
      'Which model measures the length of cracks in mortar joints from a photo?',
      'detect masonry joint cracks',
      'Can a model predict how deep each crack extends behind the brick wall?'
    ],
    [
      'whistle',
      '鸟声辨识',
      '依据野外录音中的鸣叫识别鸟类物种。',
      'Identify bird species from calls in field recordings.',
      '今天清早在林子里录了这一段，能听出来是哪种鸟在叫吗？',
      '鸟鸣录音 识别物种',
      '能模仿录音里的鸟叫生成一段全新的声音吗？'
    ],
    [
      'colony',
      'Nest Count',
      '从航拍图片估算海鸟繁殖地的鸟巢数量。',
      'Estimate the number of nests at seabird colonies from aerial imagery.',
      'How many nests can you count in this drone shot of the seabird colony?',
      'aerial nest counting',
      'Can you tell which individual birds in this colony are related from a drone shot?'
    ],
    [
      'script',
      '碑拓释读',
      '从石碑拓片中识别篆书字形并转录为现代汉字。',
      'Transcribe seal script from stone inscription rubbings into modern Chinese characters.',
      '有没有能把石碑拓片上的篆书转成现代汉字的模型？',
      '拓片 篆字转录',
      '有没有能从同一张石碑拓片鉴定雕刻年代的模型？'
    ],
    [
      'scribe',
      'Ink Compare',
      '比较两份手稿中的笔迹相似程度。',
      'Score handwriting similarity between two manuscript samples.',
      'Do these two handwritten pages look as though the same person penned them?',
      'compare handwriting samples',
      'Could a model reproduce the handwriting on this page for a new paragraph?'
    ],
    [
      'gong',
      '回合听辨',
      '定位拳赛音频中每次开局和结束的锣声时间戳。',
      'Locate starting and ending gong timestamps in boxing match audio.',
      '这场拳赛每一回合是几分几秒敲锣开始和结束的？',
      '拳赛锣声时间定位',
      '能根据拳赛音频自动给每回合判分吗？'
    ],
    [
      'serve',
      'Rally Meter',
      '从网球录像中切分每个来回并统计击球次数。',
      'Split tennis videos into rallies and count strokes in each exchange.',
      'Could anything tell me how many shots they traded per point in this tennis clip?',
      'tennis rally stroke count',
      'Can you estimate serve speed in kilometers per hour from this tennis video?'
    ]
  ]
};

export const resources = Object.entries(pairs).flatMap(([kind, rows]) =>
  rows.map(([id, name, description, english]) => ({
    kind,
    id,
    name,
    description,
    keywords: [english]
  }))
);
export const cases = Object.entries(pairs).flatMap(([kind, rows]) => [
  ...rows.map(([id, , , , query, retry], i) => ({
    kind,
    id,
    query,
    retry,
    language: i % 2 ? 'en' : 'zh',
    style: 'natural'
  })),
  ...rows.map(([, , , , , , query], i) => ({
    kind,
    id: null,
    query,
    language: i % 2 ? 'en' : 'zh',
    style: 'negative'
  }))
]);
