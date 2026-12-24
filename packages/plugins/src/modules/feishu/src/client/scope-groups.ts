// Presentation only. The installed declaration and the selected account's catalog determine eligibility.
export const feishuScopeGroups: readonly {
  service: string;
  title: string;
  groups: readonly {
    title: string;
    batch: boolean;
    items: readonly [string, string][];
  }[];
}[] = [
  {
    service: 'im',
    title: '消息与群聊',
    groups: [
      {
        title: '群聊信息',
        batch: true,
        items: [
          ['im:chat:read', '查看群信息'],
          ['im:chat.members:read', '读取群成员'],
          ['im:chat.group_info:readonly', '读取群资料']
        ]
      },
      {
        title: '群聊设置',
        batch: true,
        items: [
          ['im:chat.membership_application:read', '查看入群申请'],
          ['im:chat.moderation:read', '读取群禁言设置'],
          ['im:chat.nickname:read', '查看群昵称'],
          ['im:chat.user_setting:read', '查看个人群设置'],
          ['im:feed_group_v1:read', '查看会话分组']
        ]
      },
      {
        title: '消息阅读',
        batch: true,
        items: [
          ['im:message.p2p_msg:get_as_user', '以用户身份获取单聊消息'],
          ['im:message:readonly', '获取单聊和群聊消息'],
          ['im:message.group_msg:get_as_user', '以用户身份获取群聊消息']
        ]
      },
      {
        title: '消息检索',
        batch: true,
        items: [
          ['search:message', '搜索消息'],
          ['im:message.history:readonly', '读取历史消息'],
          ['im:message.pins:read', '查看置顶消息'],
          ['im:message.reactions:read', '查看消息表情回复']
        ]
      },
      {
        title: '消息发送',
        batch: true,
        items: [
          ['im:message', '获取与发送单聊和群聊消息'],
          ['im:message.send_as_user', '以用户身份发送消息']
        ]
      },
      {
        title: '消息编辑',
        batch: true,
        items: [
          ['im:message:update', '更新消息'],
          ['im:message.pins:write_only', '管理置顶消息'],
          ['im:message.reactions:write_only', '管理消息表情回复'],
          ['im:message:recall', '撤回消息']
        ]
      },
      {
        title: '群聊管理',
        batch: true,
        items: [
          ['im:chat.membership_application:write', '处理入群申请'],
          ['im:chat.managers:write_only', '管理群管理员'],
          ['im:chat.members:write_only', '管理群成员'],
          ['im:chat:moderation:write_only', '设置群禁言'],
          ['im:chat:update', '修改群聊信息']
        ]
      },
      {
        title: '个人设置',
        batch: true,
        items: [
          ['im:chat.nickname:write', '修改群昵称'],
          ['im:chat.user_setting:write', '更新个人群设置'],
          ['im:feed_group_v1:write', '修改会话分组']
        ]
      },
      {
        title: '其他消息权限',
        batch: false,
        items: [
          ['im:chat:readonly', '读取群聊信息'],
          ['im:chat', '管理群聊'],
          ['im:message:get_as_user', '以用户身份获取消息'],
          ['im:message:basic', '访问消息基础信息']
        ]
      }
    ]
  },
  {
    service: 'mail',
    title: '邮箱',
    groups: [
      {
        title: '邮件阅读',
        batch: true,
        items: [
          ['mail:user_mailbox.folder:read', '读取邮箱文件夹'],
          ['mail:user_mailbox.message:readonly', '读取邮件信息'],
          ['mail:user_mailbox.message.subject:read', '读取邮件主题'],
          ['mail:user_mailbox.message.body:read', '读取邮件正文'],
          ['mail:user_mailbox.message.address:read', '读取邮件收发地址']
        ]
      },
      {
        title: '邮件联系人',
        batch: true,
        items: [
          ['mail:user_mailbox.mail_contact:read', '读取邮件联系人'],
          ['mail:user_mailbox.mail_contact:write', '修改邮件联系人']
        ]
      },
      {
        title: '邮件规则',
        batch: true,
        items: [
          ['mail:user_mailbox.rule:read', '读取邮件规则'],
          ['mail:user_mailbox.rule:write', '修改邮箱规则']
        ]
      },
      {
        title: '邮箱管理',
        batch: true,
        items: [
          ['mail:user_mailbox.folder:write', '管理邮件文件夹'],
          ['mail:user_mailbox.message:modify', '修改邮件']
        ]
      },
      {
        title: '邮件发送',
        batch: false,
        items: [['mail:user_mailbox.message:send', '以本人身份发送邮件']]
      },
      {
        title: '其他邮箱权限',
        batch: false,
        items: [
          ['mail:user_mailbox:readonly', '读取用户邮箱'],
          ['mail:user_mailbox', '管理用户邮箱'],
          ['mail:event', '访问邮件事件']
        ]
      }
    ]
  },
  {
    service: 'approval',
    title: '审批',
    groups: [
      {
        title: '审批查询',
        batch: true,
        items: [
          ['approval:approval:read', '查看审批定义'],
          ['approval:instance:read', '读取审批实例'],
          ['approval:task:read', '读取审批任务']
        ]
      },
      {
        title: '审批处理',
        batch: true,
        items: [
          ['approval:instance:write', '写入审批实例'],
          ['approval:task:write', '处理审批任务']
        ]
      }
    ]
  },
  {
    service: 'contact',
    title: '通讯录',
    groups: [
      {
        title: '人员查询',
        batch: true,
        items: [
          ['contact:user:search', '搜索用户'],
          ['contact:contact.base:readonly', '获取通讯录基本信息'],
          ['contact:user.base:readonly', '读取基本信息'],
          ['profile:user_profile:read', '查看个人资料']
        ]
      }
    ]
  },
  {
    service: 'calendar',
    title: '日历',
    groups: [
      {
        title: '日程查询',
        batch: true,
        items: [
          ['calendar:calendar:read', '读取日历'],
          ['calendar:calendar.event:read', '读取日历事件'],
          ['calendar:calendar.free_busy:read', '查询日历忙闲']
        ]
      },
      {
        title: '日程编辑',
        batch: true,
        items: [
          ['calendar:calendar.event:create', '创建日程'],
          ['calendar:calendar.event:update', '更新日程'],
          ['calendar:calendar.event:delete', '删除日程']
        ]
      },
      {
        title: '日历管理',
        batch: true,
        items: [
          ['calendar:calendar:create', '创建日历'],
          ['calendar:calendar:update', '更新日历'],
          ['calendar:calendar:delete', '删除日历']
        ]
      },
      {
        title: '其他日历权限',
        batch: false,
        items: [
          ['calendar:calendar:readonly', '读取日历（只读）'],
          ['calendar:calendar', '管理日历'],
          ['calendar:calendar.calendar:readonly', '查看日历信息'],
          ['calendar:calendar.event:writeonly', '写入日程']
        ]
      }
    ]
  },
  {
    service: 'task',
    title: '任务',
    groups: [
      {
        title: '任务查询',
        batch: true,
        items: [
          ['task:task:read', '读取任务'],
          ['task:tasklist:read', '读取任务清单'],
          ['task:comment:read', '查看任务评论'],
          ['task:custom_field:read', '查看任务自定义字段'],
          ['task:section:read', '查看任务分组']
        ]
      },
      {
        title: '任务编辑',
        batch: true,
        items: [
          ['task:task:writeonly', '修改任务'],
          ['task:tasklist:writeonly', '修改任务清单'],
          ['task:personnel:writeonly', '修改任务成员'],
          ['task:comment:writeonly', '添加任务评论'],
          ['task:custom_field:writeonly', '修改任务自定义字段'],
          ['task:section:writeonly', '修改任务分组']
        ]
      },
      {
        title: '任务删除',
        batch: true,
        items: [
          ['task:comment:delete', '删除任务评论'],
          ['task:section:delete', '删除任务分组'],
          ['task:tasklist:delete', '删除任务清单'],
          ['task:task:delete', '删除任务']
        ]
      },
      {
        title: '其他任务权限',
        batch: false,
        items: [
          ['task:task:write', '查看、创建、更新和删除任务'],
          ['task:comment:write', '管理任务评论'],
          ['task:custom_field:write', '管理任务自定义字段'],
          ['task:section:write', '管理任务分组'],
          ['task:tasklist:write', '管理任务清单']
        ]
      }
    ]
  },
  {
    service: 'doc',
    title: '文档',
    groups: [
      {
        title: '文档阅读',
        batch: true,
        items: [
          ['docx:document:readonly', '读取文档'],
          ['search:docs:read', '搜索可访问的云文档'],
          ['docs:document.media:download', '下载文档图片和附件'],
          ['docs:document.comment:read', '读取文档评论']
        ]
      },
      {
        title: '文档编辑',
        batch: true,
        items: [
          ['docx:document:create', '创建新版文档'],
          ['docx:document:write_only', '修改文档'],
          ['docs:document.media:upload', '上传文档图片和附件'],
          ['docs:document:copy', '复制云文档']
        ]
      },
      {
        title: '评论管理',
        batch: true,
        items: [
          ['docs:document.comment:create', '添加文档评论'],
          ['docs:document.comment:write_only', '写入文档评论'],
          ['docs:document.comment:update', '编辑文档评论'],
          ['docs:document.comment:delete', '删除文档评论']
        ]
      },
      {
        title: '文档分享',
        batch: true,
        items: [
          ['docs:permission.member:auth', '核验文档成员权限'],
          ['docs:permission.setting:read', '读取文档权限设置'],
          ['docs:permission.member:create', '添加文档协作者'],
          ['docs:permission.member:transfer', '转移文档所有权'],
          ['docs:permission.setting:write_only', '修改文档权限设置']
        ]
      },
      {
        title: '其他文档权限',
        batch: false,
        items: [
          ['docx:document', '创建及编辑新版文档'],
          ['docs:doc:readonly', '读取旧版文档'],
          ['docs:doc', '管理旧版文档']
        ]
      }
    ]
  },
  {
    service: 'drive',
    title: '云空间',
    groups: [
      {
        title: '云盘查询',
        batch: true,
        items: [
          ['space:document:retrieve', '读取文件夹清单'],
          ['drive:drive.metadata:readonly', '读取文件元数据与异步任务状态'],
          ['drive:file:view_record:readonly', '查看文件访问记录'],
          ['drive:quota_detail:read_one', '查看云空间用量']
        ]
      },
      {
        title: '文件传输',
        batch: true,
        items: [
          ['drive:file:download', '下载云盘文件'],
          ['drive:file:upload', '上传文件']
        ]
      },
      {
        title: '文件管理',
        batch: true,
        items: [
          ['space:folder:create', '创建云盘文件夹'],
          ['docs:event:subscribe', '订阅云文档事件'],
          ['space:document:move', '移动文件']
        ]
      },
      {
        title: '其他云盘权限',
        batch: false,
        items: [
          ['drive:drive:readonly', '查看、评论和下载云空间文件'],
          ['drive:drive', '查看、评论、编辑和管理云空间文件'],
          ['drive:file', '管理云盘文件'],
          ['drive:file:readonly', '查看和下载云盘文件']
        ]
      }
    ]
  },
  {
    service: 'wiki',
    title: '知识库',
    groups: [
      {
        title: '知识库查询',
        batch: true,
        items: [
          ['wiki:node:read', '查看知识库节点'],
          ['wiki:space:retrieve', '查看知识空间列表'],
          ['wiki:node:retrieve', '查看知识库目录'],
          ['wiki:member:retrieve', '查看知识库成员']
        ]
      },
      {
        title: '知识库编辑',
        batch: true,
        items: [
          ['wiki:node:create', '创建知识库节点'],
          ['wiki:node:copy', '复制知识库节点'],
          ['wiki:space:write_only', '修改知识空间']
        ]
      },
      {
        title: '成员管理',
        batch: true,
        items: [
          ['wiki:member:create', '添加知识库成员'],
          ['wiki:member:update', '修改知识库成员']
        ]
      },
      {
        title: '其他知识库权限',
        batch: false,
        items: [
          ['wiki:wiki:readonly', '查看知识库'],
          ['wiki:wiki', '查看、编辑和管理知识库'],
          ['wiki:space:read', '读取知识空间']
        ]
      }
    ]
  },
  {
    service: 'sheets',
    title: '电子表格',
    groups: [
      {
        title: '电子表格查询',
        batch: true,
        items: [
          ['sheets:spreadsheet:readonly', '读取电子表格'],
          ['sheets:spreadsheet.meta:read', '查看电子表格信息']
        ]
      },
      {
        title: '电子表格编辑',
        batch: true,
        items: [
          ['sheets:spreadsheet:write_only', '写入电子表格'],
          ['sheets:spreadsheet:create', '创建电子表格'],
          ['sheets:spreadsheet.meta:write_only', '修改电子表格信息']
        ]
      },
      {
        title: '其他电子表格权限',
        batch: false,
        items: [
          ['sheets:spreadsheet', '修改电子表格'],
          ['sheets:spreadsheet:read', '读取电子表格内容']
        ]
      }
    ]
  },
  {
    service: 'bitable',
    title: '多维表格',
    groups: [
      {
        title: '数据表查询',
        batch: true,
        items: [
          ['base:record:read', '读取多维表格记录'],
          ['base:record:retrieve', '查询多维表格记录'],
          ['base:table:read', '读取多维表格数据表'],
          ['base:field:read', '读取多维表格字段']
        ]
      },
      {
        title: '数据表编辑',
        batch: true,
        items: [
          ['base:record:create', '创建多维表格记录'],
          ['base:record:update', '修改多维表格记录'],
          ['base:table:create', '新增多维表格数据表'],
          ['base:field:create', '新增多维表格字段'],
          ['base:record:delete', '删除多维表格记录']
        ]
      },
      {
        title: '其他多维表格权限',
        batch: false,
        items: [
          ['bitable:bitable', '管理多维表格'],
          ['bitable:app', '管理多维表格应用'],
          ['base:app:update', '更新多维表格应用']
        ]
      }
    ]
  },
  {
    service: 'minutes',
    title: '妙记',
    groups: [
      {
        title: '妙记查询',
        batch: true,
        items: [
          ['minutes:minutes.transcript:export', '读取妙记转写'],
          ['minutes:minutes.search:read', '搜索妙记'],
          ['minutes:minutes.basic:read', '读取妙记基础信息'],
          ['minutes:minutes.artifacts:read', '读取妙记产物']
        ]
      },
      {
        title: '其他妙记权限',
        batch: false,
        items: [
          ['minutes:minutes:readonly', '读取妙记'],
          ['minutes:minutes', '管理妙记']
        ]
      }
    ]
  },
  {
    service: 'vc',
    title: '视频会议',
    groups: [
      {
        title: '会议查询',
        batch: true,
        items: [
          ['vc:meeting.meetingid:read', '按会议号查询会议'],
          ['vc:meeting.meetingevent:read', '查看会议事件'],
          ['vc:meeting.search:read', '搜索视频会议'],
          ['vc:record:readonly', '查看会议录制'],
          ['vc:note:read', '查看会议纪要']
        ]
      },
      { title: '其他会议权限', batch: false, items: [['vc:meeting:readonly', '读取会议详情']] }
    ]
  },
  {
    service: 'board',
    title: '画板',
    groups: [
      { title: '画板访问', batch: false, items: [['board:whiteboard:node:read', '读取画板']] },
      { title: '画板编辑', batch: false, items: [['board:whiteboard:node:create', '创建画板节点']] }
    ]
  },
  {
    service: 'slides',
    title: '幻灯片',
    groups: [
      {
        title: '幻灯片阅读',
        batch: true,
        items: [
          ['slides:presentation:read', '读取幻灯片'],
          ['slides:presentation:screenshot', '获取幻灯片截图']
        ]
      },
      {
        title: '幻灯片编辑',
        batch: true,
        items: [
          ['slides:presentation:create', '创建幻灯片'],
          ['slides:presentation:write_only', '写入幻灯片'],
          ['slides:presentation:update', '修改幻灯片']
        ]
      }
    ]
  },
  {
    service: 'mindnotes',
    title: '思维笔记',
    groups: [
      { title: '思维笔记阅读', batch: false, items: [['mindnote:node:read', '查看思维笔记节点']] },
      { title: '思维笔记编辑', batch: false, items: [['mindnote:node:create', '创建思维笔记节点']] }
    ]
  },
  {
    service: 'okr',
    title: 'OKR',
    groups: [
      {
        title: 'OKR 查询',
        batch: true,
        items: [
          ['okr:okr.content:readonly', '读取 OKR 内容'],
          ['okr:okr.setting:read', '查看 OKR 设置'],
          ['okr:okr.period:readonly', '查看 OKR 周期']
        ]
      },
      { title: 'OKR 编辑', batch: false, items: [['okr:okr.content:writeonly', '修改 OKR 内容']] }
    ]
  },
  {
    service: 'attendance',
    title: '考勤打卡',
    groups: [
      { title: '考勤查询', batch: false, items: [['attendance:task:readonly', '查看考勤打卡记录']] }
    ]
  }
];
