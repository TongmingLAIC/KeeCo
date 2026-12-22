export const inboxQueries = [
  {
    group: 'contacts',
    prompt: '飞书通讯录里，周扬（ou_zhou）属于哪个部门？',
    tool: 'feishu-contacts.get-user',
    args: { openId: 'ou_zhou' },
    path: '/open-apis/contact/v3/users/ou_zhou',
    data: {
      user: {
        open_id: 'ou_zhou',
        department_path: [{ department_name: { name: '设计组 FS_MARKER' } }]
      }
    }
  },
  {
    group: 'im',
    prompt: '看一下飞书项目群（oc_project）最新一条消息，碰头地点定在哪里？',
    tool: 'feishu-im.list-messages',
    args: { chatId: 'oc_project', limit: 1 },
    path: '/open-apis/im/v1/messages',
    data: {
      items: [
        {
          message_id: 'om_meet',
          chat_id: 'oc_project',
          msg_type: 'text',
          create_time: '1795175000000',
          sender: { id: 'ou_chen', sender_type: 'user', sender_name: '陈宁' },
          body: { content: JSON.stringify({ text: '改在北门 FS_MARKER 碰头。' }) }
        }
      ],
      has_more: false
    }
  },
  {
    group: 'mail',
    prompt: '飞书收件箱里编号 mail_sample 的邮件主题是什么？',
    tool: 'feishu-mail.get-message',
    args: { messageId: 'mail_sample', folderId: 'INBOX' },
    path: '/open-apis/mail/v1/user_mailboxes/me/messages/mail_sample',
    data: {
      message: {
        message_id: 'mail_sample',
        folder_id: 'INBOX',
        subject: '打样确认 FS_MARKER',
        internal_date: '1795175000000'
      }
    }
  },
  {
    group: 'approval',
    prompt: '我在飞书里有哪些待审批的报销？只列标题。',
    tool: 'feishu-approval.list-tasks',
    args: { topic: '1', query: '报销' },
    path: '/open-apis/approval/v4/tasks',
    data: {
      tasks: [
        {
          instance_code: 'travel-1',
          instance_status: '1',
          task_id: 'check-1',
          topic: '1',
          user_id: 'ou_user',
          status: '1',
          title: '出差报销 FS_MARKER'
        }
      ],
      has_more: false
    }
  },
  {
    group: 'attendance',
    prompt: '查一下我 2026 年 11 月 17 日飞书打卡的状态，缺少哪条记录？',
    tool: 'feishu-attendance.my-records',
    args: { from: '2026-11-17', to: '2026-11-17' },
    path: '/open-apis/attendance/v1/user_tasks/query',
    firstData: { open_id: 'ou_user', employee_no: 'E101' },
    data: {
      user_task_results: [
        {
          user_id: 'E101',
          day: 20261117,
          records: [
            {
              check_in_record: { user_id: 'E101', check_time: '1794877200' },
              check_in_result: 'FS_MARKER',
              check_out_result: 'Lack'
            }
          ]
        }
      ]
    }
  },
  {
    group: 'okr',
    prompt: '看看我在飞书 OKR 周期 q4 里的目标，给我列出目标名称。',
    tool: 'feishu-okr.list-objectives',
    args: { cycleId: 'q4' },
    path: '/open-apis/okr/v2/cycles/q4/objectives',
    data: {
      items: [
        {
          id: 'obj1',
          cycle_id: 'q4',
          owner: { owner_type: 'user', user_id: 'ou_user' },
          position: 1,
          content: {
            blocks: [{ paragraph: { elements: [{ text_run: { text: '季度交付 FS_MARKER' } }] } }]
          }
        }
      ],
      has_more: false
    }
  }
] satisfies Array<{
  group: string;
  prompt: string;
  tool: string;
  args: Record<string, unknown>;
  path: string;
  data: Record<string, unknown>;
  firstData?: Record<string, unknown>;
}>;
