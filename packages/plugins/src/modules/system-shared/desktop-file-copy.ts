export const localPathSearchId = 'local.paths.search';

export const desktopFileOperations = {
  'os.files.inspect':
    'Inspect metadata and the current version of one file in the local directory selected for this session. No file contents are returned.',
  'os.files.open':
    'Ask the desktop owner to confirm opening a file from the selected local directory in a native application. Check the returned status. Revealing a file does not open it.',
  'os.files.reveal':
    'Ask the desktop owner to confirm showing a file from the selected local directory in the system file manager.',
  'os.share.file':
    'Ask the desktop owner to confirm sharing a file from the selected local directory. The owner chooses the recipient in the system share sheet or email draft. Opening it does not confirm sending or delivery.'
} as const;

export type DesktopFileToolId = keyof typeof desktopFileOperations;
export const desktopFileToolIds = Object.freeze(
  Object.keys(desktopFileOperations) as DesktopFileToolId[]
);
export function isDesktopFileTool(id: string): id is DesktopFileToolId {
  return Object.hasOwn(desktopFileOperations, id);
}

export const desktopFileCopy = {
  zh: {
    [localPathSearchId]: [
      '查找本机路径',
      '按名称查找当前桌面用户主目录内的文件和文件夹，返回匹配的路径。'
    ],
    'os.files.inspect': [
      '检查本机文件信息',
      '查看本次会话所选本机目录中一个文件的版本和基本信息，不返回文件内容。'
    ],
    'os.files.open': ['用本机应用打开文件', '由你在本机确认后，用系统应用打开所选目录中的文件。'],
    'os.files.reveal': [
      '在文件管理器中定位',
      '由你在本机确认后，在系统文件管理器中显示所选目录中的文件。'
    ],
    'os.share.file': [
      '通过系统分享本机文件',
      '由你在本机确认文件并选择接收方。打开分享菜单或邮件草稿无法确认送达。'
    ]
  },
  en: {
    [localPathSearchId]: [
      'Find local paths',
      'Find files and folders by name under the desktop user’s home.'
    ],
    'os.files.inspect': [
      'Inspect a local file',
      'Check the metadata and version of one file in the selected local folder without returning its contents.'
    ],
    'os.files.open': [
      'Open a file in a local app',
      'Confirm on this computer to open a file from the selected folder in a system application.'
    ],
    'os.files.reveal': [
      'Show a file in the file manager',
      'Confirm on this computer to locate a file from the selected folder in the system file manager.'
    ],
    'os.share.file': [
      'Share a local file',
      'Confirm the file and choose a recipient on this computer. Opening the share menu or email draft cannot confirm delivery.'
    ]
  }
} as const;

export function desktopFileFailure(
  identity: string,
  error: unknown,
  code: string | undefined,
  isAuthorizationFailure: (error: unknown, code?: string) => boolean
) {
  if (
    identity === localPathSearchId &&
    (isAuthorizationFailure(error, code) ||
      error === 'local_path_search_desktop_owner_required' ||
      code === 'local_path_search_desktop_owner_required')
  )
    return {
      message: 'KeeCo 未能确认这次查找的权限，我还没查到文件的位置。',
      localFileAction: '浏览本机文件'
    };
}

export interface DesktopToolDisplay {
  provider: { zh: string; en: string };
  operation: string;
}
