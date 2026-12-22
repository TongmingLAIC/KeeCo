export const officeQueries = [
  {
    group: 'docs',
    prompt: '帮我读一下这份飞书文档 https://acme.feishu.cn/docx/docPlan',
    tool: 'feishu-workspace.read-document',
    args: { documentId: 'https://acme.feishu.cn/docx/docPlan' },
    path: '/open-apis/docx/v1/documents/docPlan/raw_content',
    data: { content: '本季度交付清单 FS_MARKER' }
  },
  {
    group: 'wiki',
    prompt: '查一下这个飞书知识库链接对应的文档标题 https://acme.feishu.cn/wiki/wkPlan',
    tool: 'feishu-workspace.get-wiki-node',
    args: { nodeToken: 'https://acme.feishu.cn/wiki/wkPlan' },
    path: '/open-apis/wiki/v2/spaces/get_node',
    data: {
      node: {
        space_id: '111',
        node_token: 'wkPlan',
        obj_token: 'docPlan',
        obj_type: 'docx',
        title: '项目计划 FS_MARKER',
        has_child: false
      }
    }
  },
  {
    group: 'drive',
    prompt: '飞书云盘根目录有哪些文件？',
    tool: 'feishu-drive.list-files',
    args: {},
    path: '/open-apis/drive/v1/files',
    data: {
      files: [{ token: 'docPlan', type: 'docx', name: '季度计划 FS_MARKER' }],
      has_more: false
    }
  },
  {
    group: 'sheets',
    prompt: '帮我看飞书电子表格 https://acme.feishu.cn/sheets/sales 中 sales1 工作表的 A1 到 A2。',
    tool: 'feishu-sheets.read-sheet-range',
    args: { spreadsheetToken: 'https://acme.feishu.cn/sheets/sales', range: 'sales1!A1:A2' },
    path: '/open-apis/sheets/v2/spreadsheets/sales/values/sales1!A1%3AA2',
    data: {
      spreadsheetToken: 'sales',
      revision: 3,
      valueRange: {
        range: 'sales1!A1:A2',
        majorDimension: 'ROWS',
        values: [['项目'], ['FS_MARKER']]
      }
    }
  },
  {
    group: 'base',
    prompt: '这个飞书多维表格有哪些数据表 https://acme.feishu.cn/base/basePlan',
    tool: 'feishu-base.table-list',
    args: { appToken: 'https://acme.feishu.cn/base/basePlan' },
    path: '/open-apis/bitable/v1/apps/basePlan/tables',
    data: { items: [{ table_id: 'tblPlan', name: '排期 FS_MARKER' }], has_more: false }
  },
  {
    group: 'meetings',
    prompt: '飞书视频会议实例 7011030664708603907 的主题是什么？',
    tool: 'feishu-vc.get-meeting',
    args: { meetingId: '7011030664708603907' },
    path: '/open-apis/vc/v1/meetings/7011030664708603907',
    data: {
      meeting: { id: '7011030664708603907', meeting_no: '146453285', topic: '项目复盘 FS_MARKER' }
    }
  },
  {
    group: 'minutes',
    prompt: '看一下这份飞书妙记的 AI 总结 https://acme.feishu.cn/minutes/obcn37dxcftoc3656rgyejm7',
    tool: 'feishu-minutes.artifacts',
    args: {
      minuteToken: 'https://acme.feishu.cn/minutes/obcn37dxcftoc3656rgyejm7',
      part: 'summary'
    },
    path: '/open-apis/minutes/v1/minutes/obcn37dxcftoc3656rgyejm7/artifacts',
    data: { summary: '行动项是核对交付时间 FS_MARKER' }
  }
];
