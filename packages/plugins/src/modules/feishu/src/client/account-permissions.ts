import {
  feishuModuleOfOperation,
  type PluginDeclaration,
  type pluginPublicActions
} from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

type Declaration = Extract<PluginDeclaration, { specVersion: '1.1' }>;
type AccountPermission = {
  id: string;
  title: string;
  description: string;
  scopes: string[][];
};

export function isMcpModule(id: string) {
  return id.startsWith('mcp-');
}

// Both message tools accept either grant. Consent must still let a user add the other chat type.
export function messagePermissionChoices(
  group: ReturnType<typeof feishuAccountPermissionGroups>[number]
) {
  if (group.id !== 'mcp-messages') return group;
  const choices = [
    {
      id: 'im:message.p2p_msg:get_as_user',
      title: copy('读取单聊消息'),
      description: copy('按消息 ID 或时间范围读取你有权查看的单聊消息。')
    },
    {
      id: 'im:message.group_msg:get_as_user',
      title: copy('读取群聊消息'),
      description: copy('按消息 ID 或时间范围读取你有权查看的群聊和话题消息。')
    }
  ];
  const entries = choices.flatMap((choice) => {
    const scopes = group.entries[0]?.scopes.filter(
      (grant) =>
        grant.includes(choice.id) &&
        !choices.some((other) => other !== choice && grant.includes(other.id)) &&
        group.entries.every((entry) =>
          entry.scopes.some(
            (alternative) =>
              alternative.length === grant.length &&
              grant.every((scope) => alternative.includes(scope))
          )
        )
    );
    return scopes?.length ? [{ ...choice, scopes }] : [];
  });
  return { ...group, entries };
}

// The legacy calendar route accepts only the original application reader scopes.
const legacyReaders = [
  [
    'feishu-documents-personal.read-document',
    '文档访问权限',
    '阅读文档',
    '读取你有权查看的飞书文档正文。'
  ],
  [
    'feishu-files-personal.list-files',
    '云盘访问权限',
    '浏览文件夹',
    '查看指定文件夹中的文件和子文件夹，包括它们的名称和类型。'
  ],
  [
    'feishu-data-personal.read-sheet-range',
    '电子表格访问权限',
    '读取单元格',
    '查看指定工作表中一段单元格的内容。'
  ],
  [
    'feishu-data-personal.read-base-records',
    '多维表格访问权限',
    '查看数据表记录',
    '读取多维表格中指定数据表的记录，以及每条记录的字段值。'
  ],
  [
    'feishu-todos-personal.read-task',
    '任务访问权限',
    '查看任务详情',
    '查看指定任务的标题、说明、截止时间和完成情况。'
  ],
  [
    'feishu-meetings-personal.read-transcript',
    '妙记访问权限',
    '阅读转写稿',
    '阅读指定妙记的文字记录，按发言人和时间查看发言内容。'
  ],
  [
    'feishu-whiteboards-personal.read-nodes',
    '画板访问权限',
    '查看画板内容',
    '查看指定画板上的元素，例如文字、图形和连线。'
  ]
] as const;

export function feishuAccountPermissionGroups(
  pkg: {
    publicActions?: ReturnType<typeof pluginPublicActions>;
    capabilityGroups?: Declaration['capabilityGroups'];
    declaredCapabilities?: PluginDeclaration['capabilities'];
  },
  language: string,
  legacyCalendarAccount = false
) {
  const capabilities = new Map(pkg.declaredCapabilities?.map((cap) => [cap.id, cap]));
  function userScopes(id: string) {
    const capability = capabilities.get(id);
    return (
      capability?.permissions
        .filter(
          (p) => p.connection === 'feishu' && (!p.identities || p.identities.includes('user'))
        )
        .flatMap((p) => p.scopeAlternatives ?? []) ?? []
    );
  }
  const groups: { id: string; title: string; entries: AccountPermission[] }[] = [];
  for (const [id, title] of [
    ['calendar', copy('日历访问权限')],
    ['documents', copy('文档访问权限')],
    ['document-writing', copy('文档写入权限')],
    ['wiki', copy('知识库访问权限')],
    ['drive', copy('云盘访问权限')],
    ['sheets', copy('电子表格访问权限')],
    ['base', copy('多维表格访问权限')],
    ['tasks', copy('任务访问权限')],
    ['minutes', copy('妙记访问权限')],
    ['whiteboard', copy('画板访问权限')],
    ...(pkg.capabilityGroups ?? [])
      .filter((group) => isMcpModule(group.id))
      .map(
        (group) =>
          [
            group.id,
            group.translations?.[language]?.title ??
              group.translations?.[language.split('-')[0]!]?.title ??
              group.title
          ] as const
      )
  ] as const) {
    if (legacyCalendarAccount && id !== 'calendar') continue;
    const group = pkg.capabilityGroups?.find((item) => item.id === id);
    const entries = (pkg.publicActions ?? [])
      .filter((action) => group?.capabilities.includes(action.id))
      .map((action) => {
        const display =
          action.translations?.[language] ??
          action.translations?.[language.split('-')[0]!] ??
          action;
        return {
          id: action.id,
          title: display.title,
          description: display.description,
          scopes: [action.id, ...(action.implementations ?? [])].flatMap(userScopes)
        };
      })
      .filter((entry) => !isMcpModule(id) || entry.scopes.length);
    if (entries.length) groups.push({ id, title, entries });
  }
  if (!legacyCalendarAccount) return groups;
  for (const [id, title, operation, description] of legacyReaders) {
    const scopes = userScopes(id);
    const cap = capabilities.get(id);
    const module =
      cap?.kind === 'connector' &&
      cap.operation &&
      cap.connector &&
      feishuModuleOfOperation(cap.operation, cap.connector);
    if (module && scopes.length && !groups.some((group) => group.id === module)) {
      groups.push({
        id: module,
        title: copy(title),
        entries: [{ id, title: copy(operation), description: copy(description), scopes }]
      });
    }
  }
  return groups;
}
