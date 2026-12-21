// Questions were assigned by capability, independently of any scored ranking.
const questions = {
  plugin: [
    [
      'command-compact',
      '这段对话太长了，能不能把前面讨论过的决定归纳一下，腾出空间接着聊？',
      '总结旧对话 释放上下文'
    ],
    [
      'home',
      'Can you check if the hallway lamp is on and turn the brightness down a bit?',
      'dim a connected light'
    ],
    ['genui', '我想让大家直接在会话里点选项回答问题，可以放个表单出来吗？', '会话表单 收集回应'],
    [
      'android-bluetooth',
      'Which headsets have I already paired with this Android phone?',
      'show paired Bluetooth accessories'
    ],
    ['knowledge', '怎样把公司的制度文档导进去建索引，以后就能按意思搜索了？', '文档导入 语义检索'],
    [
      'ios-location',
      'On iOS, how can I get a route estimate to the museum with Apple Maps?',
      'estimate travel distance to a place'
    ],
    [
      'notification-access',
      '刚才手机顶上闪过一条降价消息，能帮我看看是哪个应用发的吗？',
      '读取通知栏 来源应用'
    ],
    [
      'model-routing',
      'Can new jobs pick a model automatically from the policy I already saved?',
      'select models by policy'
    ],
    [null, '能不能测一下这台冰箱冷冻室的实时温度？'],
    [null, 'Can my phone act as a metal detector for lost coins?'],
    [null, '有没有办法测出这副眼镜的度数？'],
    [null, 'Could you renew my passport online and pay the fee?']
  ],
  skill: [
    [
      'knowledge-subscription-plans',
      '上个月存的科技资讯订阅我还想改一下关注点，能先看看现在用的是哪一版吗？',
      '查看和修改订阅版本'
    ],
    [
      'optimize-workflow',
      'This existing workflow runs the same step twice. Could you simplify the execution path?',
      'improve existing workflow nodes'
    ],
    [
      'decision-brief',
      '明天董事长要拍板，帮我把备选项、证据、风险和没查清的事写成一页简报。',
      '决策人 待决事项 依据'
    ],
    [
      'create-agent',
      'How do I turn these instructions, a model and a set of capabilities into a new assistant?',
      'compose new agent capabilities'
    ],
    [
      'linkeemem',
      '我希望助手回答前先想起我过去做的决定，并长期记住偏好，哪份指南讲这个？',
      '召回记忆 保存偏好'
    ],
    [
      'report-pptx',
      'Can you turn the board update into slides with one takeaway per page and check the rendered deck?',
      'audience and conclusions for report slides'
    ],
    [
      'work-method-matching',
      '有没有办法让当前会话根据每次提问自动选一种合适的做事方法，必要时还能跳过？',
      '按请求匹配方法'
    ],
    [
      'word-report',
      'Could you put this project report into a Word document and check the text against its evidence?',
      'structure and verify a Word report'
    ],
    [null, '想给篆刻作品写一份拓印操作指南，哪里有专门的技法？'],
    [null, 'Is there a specific technique for restoring tarnished silver jewelry?'],
    [null, '能按国际象棋开局帮我分析这盘棋吗？'],
    [null, 'Can you teach me how to temper chocolate for molded pralines?']
  ],
  agent: [
    ['paper', '馆里这批线装书有好几个版本，谁能按年代编个书目并补上索书号？', '古籍书目 版本编排'],
    [
      'ports',
      'Who can estimate what it cost to unload the containers and how long the berth was occupied?',
      'container terminal handling costs'
    ],
    [
      'privacy',
      '新用户注册时有必要收这么多个人信息吗，能请人评估该保留多久吗？',
      '注册数据 留存期限'
    ],
    [
      'stage',
      'We need someone to mark actor entrances and lighting changes in a rehearsal script. Who can help?',
      'stage positions and lighting cues'
    ],
    [
      'staffing',
      '月底好几位同事要休假，能找人调一下排班，保证每班至少有四个人吗？',
      '轮班 人手 休假'
    ],
    [
      'coast',
      'Can someone compare two aerial surveys and tell us how far the shoreline has retreated?',
      'measure shoreline erosion distance'
    ],
    ['marine', '船长听不懂港口用无线电发的靠泊指令，谁能帮忙翻译一下？', '船员 港口口译'],
    [
      'budget',
      'Which reviewer could flag the departments that spent more than their annual allowance?',
      'department expenditure over budget'
    ],
    [null, '哪位师傅能给我设计一把定制吉他的琴颈？'],
    [null, 'Do we have a coach who specializes in long-distance swimming?'],
    [null, '有没有专家能从叶脉判断这株植物缺哪种营养？'],
    [null, 'Could a watchmaker inspect the escapement of a vintage pocket watch?']
  ],
  workflow: [
    [
      'defect',
      '这批刚到的零件抽检有问题，记下不合格项后能直接联系供应商吗？',
      '来料抽样 通知供应商'
    ],
    [
      'grant-close',
      'The funded study is over. How do we file the papers and final accounts together?',
      'archive closed grant publications'
    ],
    ['electric', '把电表数采回来后，能顺带标出峰谷用电不正常的住户吗？', '标记异常用电'],
    [
      'sample-disposal',
      'How can we log who witnessed the destruction of expired specimen tubes and when it happened?',
      'dispose of expired tubes'
    ],
    ['badge-staff', '员工卡丢了，能先验证身份把旧卡注销，然后再做张新的吗？', '遗失工牌重新制卡'],
    [
      'travel-book',
      'Once this business trip is approved, can the flights and hotel be booked in one go?',
      'approve itinerary and reserve lodging'
    ],
    ['grants', '科研经费快到期了，能先核对截止日期再发起续期申请吗？', '项目资助 到期续签'],
    [
      'travel',
      'I have my trip receipts. Can we send them through my manager to finance so I get paid back?',
      'route travel expenses for approval'
    ],
    [null, '到点后能不能自动投放鱼饲料，吃完再换一部分水？'],
    [null, 'Can we automatically generate a seating chart for a wedding reception?'],
    [null, '能按病房每天实际床位自动分配陪护餐吗？'],
    [null, 'Can you arrange curbside recycling collection for the entire neighborhood?']
  ],
  mcp: [
    ['film', '这家影院周末排了几场，最晚那场票价多少？', '电影场次价格'],
    [
      'herb',
      'How many young maples does the nursery have on hand, and how much is each one?',
      'nursery inventory and unit prices'
    ],
    ['record', '上个月组里每个人请了几天假？我想和出勤记录放在一起看。', '团队考勤 请假汇总'],
    [
      'scale',
      'Can we pull the odometer and fuel consumption readings from each truck in the fleet?',
      'vehicle mileage and fuel use'
    ],
    [
      'library',
      '我手里有这本书的 ISBN，能查馆里还有几册以及借出的哪天到期吗？',
      '图书副本 归还期限'
    ],
    [
      'harbor',
      'Which berths are occupied and when is the next ship due to dock?',
      'vessel arrival and berth schedule'
    ],
    ['vault', '我手上只有档案的馆藏号，怎样查出原件在哪个库房的哪一架？', '档案存放架位查询'],
    [
      'ticket',
      'Does the theater still have seats in the balcony for the Saturday performance?',
      'theater tickets by seating area'
    ],
    [null, '能从打印机里读出每种颜色还剩多少墨水吗？'],
    [null, 'Can I retrieve the daily pollen count for each allergen in my district?'],
    [null, '我想查下潜水艇现在离海底还有多远。'],
    [null, 'Where can I get live polling results for municipal elections?']
  ],
  model: [
    ['scan', '想从扫描的旧课本里逐张提取页眉和页码，有哪种模型能做？', '识别书页编号'],
    [
      'route',
      'What can trace the roads and outlines of buildings on a satellite image?',
      'extract buildings and road networks'
    ],
    ['forecast', '能从门店去年的销售额里找出忽高忽低的异常波动吗？', '门店销售异常检测'],
    [
      'tune',
      'Could I get a score with tempo markings from a recording of a solo flute?',
      'solo performance to sheet music'
    ],
    [
      'denoise',
      '有什么模型能去掉旧相片上的划痕和噪点，同时保持原来的颜色？',
      '修复老照片 划痕去噪'
    ],
    [
      'arc-edit',
      'Can anything fix the punctuation and grammar in this novel without adding new scenes?',
      'proofread fiction grammar'
    ],
    ['arc', '这部小说还差一章，哪个模型能按原来的人物口吻往下写？', '延续角色语气 续写长篇'],
    [
      'clay',
      'Could the glaze and pattern on this ceramic shard tell us which kiln it came from?',
      'infer pottery origin from decoration'
    ],
    [null, '哪种模型能估算大型桥梁在侧风下的共振频率？'],
    [null, 'Can any model estimate the age of a tree by counting rings in a cross section?'],
    [null, '有没有能通过足迹辨认野生动物种类的模型？'],
    [null, 'Which system predicts the next move in a game of backgammon?']
  ]
};

export const cases = Object.entries(questions).flatMap(([kind, rows]) =>
  rows.map(([id, query, retry], i) => ({
    kind,
    id,
    query,
    retry,
    language: i % 2 ? 'en' : 'zh',
    style: id ? 'natural' : 'negative'
  }))
);
