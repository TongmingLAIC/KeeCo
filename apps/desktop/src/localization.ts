export type DesktopLanguage = 'zh-CN' | 'en-US';
export function desktopLanguage(value: string | undefined): DesktopLanguage {
  return value?.toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN';
}
const english: Readonly<Record<string, string>> = {
  '在此位置新建文件夹？': 'Create a folder at this location?',
  新建文件夹: 'New folder',
  无法写入数据目录: 'Cannot write to the data folder',
  '请检查所选目录的权限和磁盘空间后重新启动。现有数据不会被自动迁移或删除。':
    'Check folder permissions and disk space, then restart. Existing data will not be moved or deleted automatically.',
  安装文件不完整: 'Installation files are incomplete',
  '请使用完整安装包重新安装 KeeCo，保留原有数据目录。':
    'Reinstall KeeCo using the complete installer and keep the existing data folder.',
  缺少本地运行组件: 'The local runtime is missing',
  '安装版请重新安装完整包；开发环境请从工作区开发入口启动并指定 Node 24。':
    'Reinstall the complete package. For development, start from the workspace development entry with Node 24.',
  缺少本地服务文件: 'Local service files are missing',
  '请重新安装完整版本，保留原有数据目录。':
    'Reinstall the complete version and keep the existing data folder.',
  尚未指定开发运行组件: 'No development runtime was specified',
  '请通过当前工作区的开发入口启动，并使用受支持的 Node 运行时。':
    'Start through the current workspace development entry using a supported Node runtime.',
  本地服务无法启动: 'The local service cannot start',
  '请检查安装是否完整、系统是否允许执行运行组件，再重新启动。':
    'Check that the installation is complete and the system allows the runtime to execute, then restart.',
  本地服务启动超时: 'Local service startup timed out',
  '请检查本地服务日志后重试。不要删除数据库或密钥库。':
    'Check the local service logs, then retry. Keep the database and keychain.',
  '启动在{{v0}}已等待 {{v1}} 秒仍未就绪，请查看日志文件后重试，不要删除数据库或密钥库。':
    'Startup waited {{v1}} s at {{v0}}without becoming ready. Check the log file below and retry. Keep the database and keychain.',
  '日志文件：{{v0}}': 'Log file: {{v0}}',
  '仍在等待：{{v0}}，已 {{v1}} 秒': 'Still waiting: {{v0}}, {{v1}} s elapsed',
  本地服务在启动期间退出: 'The local service exited during startup',
  '请检查本地服务日志并确认安装版本与数据兼容，不要删除数据库或密钥库。':
    'Check local service logs and confirm the installed version is compatible with the data. Keep the database and keychain.',
  本地配置无法读取: 'The local configuration cannot be read',
  '请修复本地配置后重启，保留数据目录与密钥库。':
    'Repair the local configuration and restart. Keep the data folder and keychain.',
  本地配置缺少必要字段: 'Required local configuration fields are missing',
  '请检查本地监听地址、端口和来源配置，保留数据目录与密钥库。':
    'Check the local listen address, port and origin configuration. Keep the data folder and keychain.',
  本地配置不一致: 'The local configuration is inconsistent',
  '请将本地来源地址与服务监听端口保持一致后重启。':
    'Make the local origin match the service port, then restart.',
  启动参数无效: 'Invalid startup arguments',
  '请检查启动参数，或从正常应用入口启动。':
    'Check startup arguments or start from the normal application entry.',
  '可重新启动应用；如果仍然失败，请检查安装文件和本地服务状态。':
    'Restart the app. If it still fails, check installation files and local service status.',
  '请记录下方错误代码并检查本地日志后重试，保留现有数据和密钥库。':
    'Record the error code below and check local logs before retrying. Keep existing data and the keychain.',
  此刻: 'Now',
  资料: 'Files',
  记忆: 'Memory',
  自动化: 'Automations',
  应用: 'Apps',
  应用商店: 'Store',
  通知: 'Notifications',
  日程: 'Calendar',
  我的: 'Profile',
  '退出 KeeCo': 'Quit KeeCo',
  取消: 'Cancel',
  在浏览器打开: 'Open in Browser',
  '操作未完成，请确认本机服务可用后重试。':
    'The action did not complete. Check that the local service is running and try again.',
  '关于 KeeCo': 'About KeeCo',
  '检查更新…': 'Check for Updates…',
  '设置…': 'Settings…',
  服务: 'Services',
  '隐藏 KeeCo': 'Hide KeeCo',
  隐藏其他应用: 'Hide Others',
  显示全部: 'Show All',
  编辑: 'Edit',
  撤销: 'Undo',
  重做: 'Redo',
  剪切: 'Cut',
  复制: 'Copy',
  粘贴: 'Paste',
  粘贴并匹配样式: 'Paste and Match Style',
  全选: 'Select All',
  前往: 'Go',
  视图: 'View',
  实际大小: 'Actual Size',
  放大: 'Zoom In',
  缩小: 'Zoom Out',
  切换全屏: 'Toggle Full Screen',
  开发: 'Development',
  重新加载界面: 'Reload',
  开发者工具: 'Developer Tools',
  窗口: 'Window',
  '显示 KeeCo': 'Show KeeCo',
  最小化: 'Minimize',
  缩放窗口: 'Zoom',
  关闭窗口: 'Close Window',
  前置全部窗口: 'Bring All to Front',
  帮助: 'Help',
  '是否信任此文件夹？': 'Do you trust this folder?',
  '仅浏览时，可以查看文件名并在系统文件管理器中定位文件。信任后，点击文档会用默认应用打开原文件。选择适用于此文件夹及其子文件夹。':
    'Browse Only lets you list and locate files in your file manager. Trust this folder to open documents in their default apps. This choice covers this folder and its subfolders.',
  仅浏览: 'Browse Only',
  信任此文件夹: 'Trust This Folder',
  打开本机文件夹: 'Open Local Folder',
  选择本地项目文件夹: 'Choose Local Project Folder',
  选择项目: 'Choose Project',
  界面加载失败: 'The interface could not load',
  界面无法自动恢复: 'The interface could not recover automatically',
  '自动恢复已停止。可以重启应用，或退出后检查安装和本地日志。已保存的数据和可恢复草稿会保留。':
    'Automatic recovery stopped. Restart the app, or quit and check the installation and local logs. Saved data and recoverable drafts are retained.',
  暂不处理: 'Not Now',
  重新启动: 'Restart',
  退出: 'Quit',
  '发现新版本 {{v0}}': 'Version {{v0}} is available',
  '新版本 {{v0}} 已下载': 'Version {{v0}} has been downloaded',
  当前已是最新版本: 'You are up to date',
  '请通过 TestFlight 或 App Store 更新此应用。':
    'Update this app through TestFlight or the App Store.',
  '此安装包未配置更新通道。': 'No update channel is configured for this installation.',
  开发环境使用工作区代码: 'The development environment uses workspace code',
  '正在下载 {{v0}}%': 'Downloading {{v0}}%',
  '正在检查更新，请稍后重试': 'Checking for updates. Try again shortly',
  正在安装更新: 'Installing update',
  '检查更新失败，请稍后重试': 'Could not check for updates. Please retry',
  'KeeCo 更新': 'KeeCo Update',
  '下载完成后，打开安装包完成更新。':
    'After downloading, open the installer to complete the update.',
  '请先保存当前工作。': 'Save your work first.',
  '当前版本 {{v0}}': 'Current version: {{v0}}',
  下载更新: 'Download Update',
  重启更新: 'Restart to Update',
  稍后: 'Later',
  好: 'OK',
  '更新操作未完成，请重试。': 'The update did not complete. Please retry.',
  '{{v0}} — 启动失败': '{{v0}} — Startup Failed',
  '选择 KeeCo 数据目录': 'Choose KeeCo Data Folder',
  立即重启: 'Restart Now',
  数据目录已更改: 'Data folder changed',
  '新的数据目录将在 KeeCo 重启后生效；当前会话的数据不会被移动或删除。':
    'The new data folder takes effect after KeeCo restarts. Current conversation data will not be moved or deleted.',
  '选择要交给 KeeCo 的文件': 'Choose Files for KeeCo',
  '正在启动 KeeCo': 'Opening KeeCo',
  启动步骤: 'Startup steps',
  准备运行环境: 'Preparing the runtime',
  初始化本地数据: 'Initializing local data',
  初始化内置应用: 'Preparing built-in apps',
  加载界面: 'Loading the interface',
  'KeeCo 启动失败': 'KeeCo Startup Failed',
  'KeeCo 本地服务未能启动': 'KeeCo could not start the local service',
  '错误代码：': 'Error code:',
  '请退出后重试。若问题持续，请查看数据目录下的':
    'Quit and try again. If the problem persists, check the data folder log:',
  '本地服务启动失败，请查看日志。': 'The local service could not start. Check the logs.'
};
/**
 * Localized copy that keeps its {{placeholder}}s: the ring renderer fills them
 * in page JS, where desktopText would blank them out at build time.
 */
export function desktopTemplate(source: string, language: DesktopLanguage): string {
  return language === 'en-US' ? (english[source] ?? source) : source;
}

/** Fixed host copy only; paths, versions and error codes are interpolated unchanged. */
export function desktopText(
  source: string,
  language: DesktopLanguage,
  values: Record<string, string | number | null | undefined> = {}
): string {
  return (language === 'en-US' ? (english[source] ?? source) : source).replace(
    /\{\{(\w+)\}\}/g,
    (_, key: string) => String(values[key] ?? '')
  );
}
