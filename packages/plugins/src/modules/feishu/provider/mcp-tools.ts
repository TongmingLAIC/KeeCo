export interface FeishuMcpTool {
  id: string;
  module: `mcp-${string}`;
  name: string;
  title: string;
  scopes: string[][];
  write: boolean;
  remote: boolean;
}

export const feishuMcpTools: readonly FeishuMcpTool[] = [
  {
    id: 'search-user',
    module: 'mcp-people',
    name: 'search-user',
    title: '搜索同事',
    scopes: [['contact:user:search']],
    write: false,
    remote: true
  },
  {
    id: 'get-user',
    module: 'mcp-people',
    name: 'get-user',
    title: '查看人员信息',
    scopes: [['contact:contact.base:readonly', 'contact:user.base:readonly']],
    write: false,
    remote: true
  },
  {
    id: 'search-doc',
    module: 'mcp-documents',
    name: 'search-doc',
    title: '搜索云文档与知识库',
    scopes: [['search:docs:read', 'wiki:wiki:readonly']],
    write: false,
    remote: true
  },
  {
    id: 'list-docs',
    module: 'mcp-documents',
    name: 'list-docs',
    title: '列出知识库文档',
    scopes: [['wiki:wiki:readonly']],
    write: false,
    remote: true
  },
  {
    id: 'fetch-doc',
    module: 'mcp-documents',
    name: 'fetch-doc',
    title: '读取云文档内容',
    scopes: [['docx:document:readonly', 'task:task:read', 'im:chat:read']],
    write: false,
    remote: true
  },
  {
    id: 'fetch-file',
    module: 'mcp-documents',
    name: 'fetch-file',
    title: '下载文档素材',
    scopes: [['docs:document.media:download', 'board:whiteboard:node:read']],
    write: false,
    remote: true
  },
  {
    id: 'get-comments',
    module: 'mcp-documents',
    name: 'get-comments',
    title: '查看文档评论',
    scopes: [['docs:document.comment:read', 'contact:contact.base:readonly']],
    write: false,
    remote: true
  },
  {
    id: 'create-doc',
    module: 'mcp-writing',
    name: 'create-doc',
    title: '创建云文档',
    scopes: [
      [
        'docx:document:create',
        'wiki:node:read',
        'wiki:node:create',
        'docs:document.media:upload',
        'board:whiteboard:node:create',
        'docx:document:write_only',
        'docx:document:readonly'
      ]
    ],
    write: true,
    remote: true
  },
  {
    id: 'update-doc',
    module: 'mcp-writing',
    name: 'update-doc',
    title: '更新云文档',
    scopes: [
      [
        'docx:document:create',
        'wiki:node:read',
        'wiki:node:create',
        'docs:document.media:upload',
        'board:whiteboard:node:create',
        'docx:document:write_only',
        'docx:document:readonly'
      ]
    ],
    write: true,
    remote: true
  },
  {
    id: 'add-comments',
    module: 'mcp-writing',
    name: 'add-comments',
    title: '添加文档评论',
    scopes: [['docs:document.comment:create']],
    write: true,
    remote: true
  },
  {
    id: 'im-v1-chat-search',
    module: 'mcp-chats',
    name: 'im.v1.chat.search',
    title: '搜索群聊',
    scopes: [['im:chat:read']],
    write: false,
    remote: false
  },
  {
    id: 'im-v1-chat-members-get',
    module: 'mcp-chats',
    name: 'im.v1.chatMembers.get',
    title: '查看群成员',
    scopes: [['im:chat.members:read']],
    write: false,
    remote: false
  },
  {
    id: 'calendar-v4-freebusy-list',
    module: 'mcp-schedule',
    name: 'calendar.v4.freebusy.list',
    title: '查询日历忙闲',
    scopes: [['calendar:calendar.free_busy:read']],
    write: false,
    remote: false
  },
  {
    id: 'calendar-v4-calendar-event-create',
    module: 'mcp-calendar-writing',
    name: 'calendar.v4.calendarEvent.create',
    title: '创建日程',
    scopes: [['calendar:calendar.event:create']],
    write: true,
    remote: false
  },
  {
    id: 'task-v2-task-create',
    module: 'mcp-tasks-writing',
    name: 'task.v2.task.create',
    title: '创建任务',
    scopes: [['task:task:writeonly'], ['task:task:write']],
    write: true,
    remote: false
  },
  {
    id: 'task-v2-task-patch',
    module: 'mcp-tasks-writing',
    name: 'task.v2.task.patch',
    title: '编辑或完成任务',
    scopes: [['task:task:writeonly'], ['task:task:write']],
    write: true,
    remote: false
  },
  {
    id: 'task-v2-task-subtask-create',
    module: 'mcp-tasks-writing',
    name: 'task.v2.taskSubtask.create',
    title: '创建子任务',
    scopes: [['task:task:writeonly'], ['task:task:write']],
    write: true,
    remote: false
  },
  {
    id: 'task-v2-tasklist-create',
    module: 'mcp-tasks-writing',
    name: 'task.v2.tasklist.create',
    title: '创建任务清单',
    scopes: [['task:tasklist:writeonly']],
    write: true,
    remote: false
  },
  {
    id: 'task-v2-task-add-tasklist',
    module: 'mcp-tasks-writing',
    name: 'task.v2.task.addTasklist',
    title: '将任务加入清单',
    scopes: [['task:task:write']],
    write: true,
    remote: false
  },
  {
    id: 'task-v2-task-add-members',
    module: 'mcp-tasks-writing',
    name: 'task.v2.task.addMembers',
    title: '添加任务成员',
    scopes: [['task:personnel:writeonly']],
    write: true,
    remote: false
  },
  {
    id: 'task-v2-comment-create',
    module: 'mcp-tasks-writing',
    name: 'task.v2.comment.create',
    title: '发表任务评论',
    scopes: [['task:comment:writeonly']],
    write: true,
    remote: false
  },
  {
    id: 'drive-v1-file-create-folder',
    module: 'mcp-drive-writing',
    name: 'drive.v1.file.createFolder',
    title: '创建文件夹',
    scopes: [['space:folder:create']],
    write: true,
    remote: false
  },
  {
    id: 'drive-v1-file-copy',
    module: 'mcp-drive-writing',
    name: 'drive.v1.file.copy',
    title: '复制文件',
    scopes: [['docs:document:copy']],
    write: true,
    remote: false
  },
  {
    id: 'sheets-v3-spreadsheet-sheet-find',
    module: 'mcp-tables',
    name: 'sheets.v3.spreadsheetSheet.find',
    title: '查找单元格',
    scopes: [['sheets:spreadsheet:readonly']],
    write: false,
    remote: false
  },
  {
    id: 'bitable-v1-app-table-record-search',
    module: 'mcp-tables',
    name: 'bitable.v1.appTableRecord.search',
    title: '筛选多维表格记录',
    scopes: [['base:record:retrieve']],
    write: false,
    remote: false
  },
  {
    id: 'sheets-v3-spreadsheet-create',
    module: 'mcp-sheets-writing',
    name: 'sheets.v3.spreadsheet.create',
    title: '创建电子表格',
    scopes: [['sheets:spreadsheet:create']],
    write: true,
    remote: false
  },
  {
    id: 'sheets-v3-spreadsheet-sheet-replace',
    module: 'mcp-sheets-writing',
    name: 'sheets.v3.spreadsheetSheet.replace',
    title: '替换单元格文本',
    scopes: [['sheets:spreadsheet']],
    write: true,
    remote: false
  },
  {
    id: 'bitable-v1-app-table-record-create',
    module: 'mcp-base-writing',
    name: 'bitable.v1.appTableRecord.create',
    title: '新增多维表格记录',
    scopes: [['base:record:create']],
    write: true,
    remote: false
  },
  {
    id: 'bitable-v1-app-table-record-update',
    module: 'mcp-base-writing',
    name: 'bitable.v1.appTableRecord.update',
    title: '更新多维表格记录',
    scopes: [['base:record:update']],
    write: true,
    remote: false
  },
  {
    id: 'search-v2-message-create',
    module: 'mcp-message-search',
    name: 'search.v2.message.create',
    title: '搜索可见消息',
    scopes: [['search:message']],
    write: false,
    remote: false
  },
  {
    id: 'im-v1-message-get',
    module: 'mcp-messages',
    name: 'im.v1.message.get',
    title: '查看单条消息',
    scopes: [
      ['im:message.p2p_msg:get_as_user', 'im:message:readonly'],
      ['im:message.group_msg:get_as_user', 'im:message:readonly']
    ],
    write: false,
    remote: false
  },
  {
    id: 'im-v1-message-list',
    module: 'mcp-messages',
    name: 'im.v1.message.list',
    title: '查看会话和话题历史',
    scopes: [
      ['im:message.p2p_msg:get_as_user', 'im:message:readonly'],
      ['im:message.group_msg:get_as_user', 'im:message:readonly']
    ],
    write: false,
    remote: false
  },
  {
    id: 'im-v1-message-create',
    module: 'mcp-messages-writing',
    name: 'im.v1.message.create',
    title: '发送飞书文本消息',
    scopes: [['im:message', 'im:message.send_as_user']],
    write: true,
    remote: false
  },
  {
    id: 'mail-v1-user-mailbox-folder-list',
    module: 'mcp-mail',
    name: 'mail.v1.userMailboxFolder.list',
    title: '查看我的邮箱文件夹',
    scopes: [['mail:user_mailbox.folder:read']],
    write: false,
    remote: false
  },
  {
    id: 'mail-v1-user-mailbox-message-list',
    module: 'mcp-mail',
    name: 'mail.v1.userMailboxMessage.list',
    title: '列出我的邮件',
    scopes: [['mail:user_mailbox.message:readonly']],
    write: false,
    remote: false
  },
  {
    id: 'mail-v1-user-mailbox-message-get',
    module: 'mcp-mail',
    name: 'mail.v1.userMailboxMessage.get',
    title: '查看我的邮件',
    scopes: [
      [
        'mail:user_mailbox.message:readonly',
        'mail:user_mailbox.message.subject:read',
        'mail:user_mailbox.message.body:read',
        'mail:user_mailbox.message.address:read'
      ]
    ],
    write: false,
    remote: false
  }
];

export function isFeishuMcpTool(name: string) {
  return feishuMcpTools.some((tool) => tool.remote && tool.name === name);
}

export const feishuMcpModules: readonly string[] = Object.freeze([
  ...new Set(feishuMcpTools.map((tool) => tool.module))
]);
