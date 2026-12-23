import type { ToolCatalogContribution } from '../../catalog.js';

export default {
  order: 260,
  value: {
    groups: [
      {
        domain: '日程',
        capabilities: [
          'agenda.events.read',
          'agenda.events.update',
          'agenda.events.delete',
          'agenda.events.create'
        ]
      }
    ],
    zh: {
      'agenda.events.read': ['读取日程', '读取本机个人日程；外部日历须另有有效授权。'],
      'agenda.events.update': [
        '修改日程',
        '修改已读取的一场本机或外部日历日程。写入前核对变动和冲突，写入后重新读取核对。'
      ],
      'agenda.events.delete': [
        '删除日程',
        '删除已读取的一场本机或外部日历日程。写入前核对变动，写入后确认已删除。'
      ],
      'agenda.events.create': [
        '创建 KeeCo 日程',
        '在本机创建个人日程；不写入外部日历，不发送会议邀请。'
      ]
    }
  } satisfies ToolCatalogContribution
};
