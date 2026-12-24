export type DesktopLanguage = 'zh-CN' | 'en-US';
export function desktopLanguage(value: string | undefined): DesktopLanguage {
  return value?.toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN';
}
const english: Readonly<Record<string, string>> = {
  友声: 'Yousheng',
  展开友声面板: 'Open the Yousheng panel',
  收起面板: 'Collapse panel',
  收起卡片: 'Dismiss',
  友声回应: 'Yousheng remark',
  拖动: 'Drag to move',
  细看: 'Look closer',
  这类少提醒: 'Fewer like this',
  '好，这类提醒这场不再出现': 'These will stay quiet for this session',
  先安静: 'Stay quiet',
  恢复提醒: 'Resume remarks',
  记下这一刻: 'Flag this moment',
  聊到哪了: 'Where the talk is',
  '听一会儿之后，这里会列出聊过的话题。': 'Topics appear here after a little listening.',
  '正在翻这场的记录…': 'Looking through this session…',
  问友声: 'Ask Yousheng',
  '直接问，比如：刚才说的截止日期是哪天？': 'Ask directly, e.g. which date was the deadline?',
  问: 'Ask',
  完整记录: 'Full record',
  结束聆听: 'Stop listening',
  工作区密钥暂不可用: 'The workspace key is unavailable',
  '请确认当前系统账户可以访问这份资料使用的钥匙库，再重试启动。':
    'Check that your system account has access to the keychain used by this workspace, then try again.',
  '未能定位配置文件。请复制诊断信息，交给配置这台设备的人检查。':
    'The configuration file could not be located. Copy the diagnostic details for the person who set up this device.',
  '在此位置新建文件夹？': 'Create a folder at this location?',
  新建文件夹: 'New folder',
  安装文件不完整: 'Some installation files are missing',
  '请重新安装 KeeCo 的完整版本，然后打开原来的工作区。':
    'Reinstall the full version of KeeCo, then open your existing workspace.',
  无法使用系统钥匙库: 'KeeCo could not access your system keychain',
  '请解锁系统钥匙库，在系统询问时允许 KeeCo 访问，然后重试。':
    'Unlock your system keychain, allow KeeCo access if prompted, then try again.',
  无法读取启动配置: 'The startup configuration could not be read',
  '可以定位配置文件，交给配置这台设备的人检查，修复后再试。':
    'Locate the configuration file and ask the person who set up this device to check it. Try again once it has been corrected.',
  无法写入数据文件夹: 'KeeCo cannot write to the data folder',
  '请确认数据所在的磁盘已连接，且当前账户有写入权限，然后重试。':
    'Make sure the drive is connected and your account has write permissions for the data folder, then try again.',
  找不到指定的数据文件夹: 'The selected data folder could not be found',
  '请使用数据文件夹的完整路径启动 KeeCo。': 'Start KeeCo with the full path to the data folder.',
  缺少工作区界面文件: 'Workspace interface files are missing',
  缺少本地运行组件: 'A component needed to run KeeCo is missing',
  本地服务无法启动: 'The local service could not start',
  '请确认系统允许 KeeCo 运行，然后重试。':
    'Check that your system allows KeeCo to run, then try again.',
  打开工作区超时: 'The workspace took too long to open',
  '本地服务没有及时响应。请稍后重试。':
    'The local service did not respond in time. Wait a moment and try again.',
  工作区未能打开: 'Your workspace could not open',
  'KeeCo 在准备工作区时意外停止了。请再试一次。':
    'KeeCo stopped unexpectedly while preparing your workspace. Try opening it again.',
  'KeeCo 在打开本机资料时意外停止了。请重试启动。':
    'KeeCo stopped while opening your local data. Try opening your workspace again.',
  'KeeCo 在准备内置应用时意外停止了。请重试启动。':
    'KeeCo stopped while preparing built-in apps. Try opening your workspace again.',
  本地服务多次中断: 'The local service keeps stopping',
  '可以复制诊断信息，帮助维护者排查中断的原因。':
    'Copy the diagnostic details to help the maintainers investigate the interruption.',
  启动配置中的地址不一致: 'The addresses in the startup configuration do not match',
  '请让配置这台设备的人检查本地地址和服务端口，修复后再试。':
    'Ask the person who set up this device to check the local address and service port, then try again.',
  无法建立本机连接: 'A local connection could not be established',
  '请稍后重试。如果问题持续，可以反馈诊断信息。':
    'Try again in a moment. If the issue persists, include the diagnostic details in a report.',
  启动选项无效: 'A startup option is invalid',
  '请从应用图标打开 KeeCo，或检查自定义的启动选项。':
    'Open KeeCo from its app icon or check your custom startup options.',
  无法显示工作区: 'The workspace could not be displayed',
  '界面加载中断了。请重新尝试打开工作区。':
    'Loading was interrupted. Try opening your workspace again.',
  可用磁盘空间不足: 'There is not enough disk space',
  '请在存放 KeeCo 数据的磁盘上腾出空间，再重试启动。':
    'Free up space on the drive where your KeeCo data is stored, then try again.',
  工作区正被占用: 'Your workspace is already in use',
  '请退出正在使用同一份资料的另一个 KeeCo，再回到这里重试。':
    'Quit the other instance of KeeCo using this workspace, then try again here.',
  工作区资料只读: 'Your workspace is read-only',
  '请检查资料所在的磁盘和文件夹，让当前账户获得写入权限后重试。':
    'Check the drive and folder permissions. Try again once your account has write access.',
  '这份资料需要更新版本的 KeeCo': 'This workspace needs a newer version of KeeCo',
  '请使用创建或上次打开这份资料的 KeeCo 版本，或安装更新的版本。':
    'Use the version of KeeCo that created or last opened this workspace, or install a newer version.',
  工作区资料未通过检查: 'Your workspace did not pass its data check',
  '请保留原有资料，复制诊断信息并联系维护者确认恢复办法。':
    'Keep the original data and copy the diagnostic details. Share them with the maintainers to discuss recovery.',
  工作区资料升级中断: 'The workspace data upgrade was interrupted',
  '请保留原有资料和备份，复制诊断信息并反馈这次升级问题。':
    'Keep the original data and backups. Copy the diagnostic details to report the upgrade issue.',
  本地连接已被占用: 'Another program is using the local port',
  '请关闭使用同一服务端口的程序，然后重试。':
    'Close the program using the same service port, then try again.',
  'KeeCo 尚未确定中断原因。可以先重试，也可以复制诊断信息获取帮助。':
    'KeeCo could not identify the cause. Try again or copy the diagnostic details to get help.',
  '请通过 TestFlight 或 App Store 更新 KeeCo，再打开工作区。':
    'Update KeeCo through TestFlight or the App Store, then open your workspace.',
  '请更新工作区代码，构建支持这份资料的版本后重试。':
    'Update the project code and build a version that supports this workspace, then try again.',
  '请确认已安装项目依赖，并从项目目录运行 npm run dev 重新构建桌面应用。':
    'Install the project dependencies, then run npm run dev from the project directory to rebuild the desktop app.',
  检查启动环境: 'Checking the startup environment',
  启动本地服务: 'Starting the local service',
  打开本机资料: 'Opening local data',
  准备内置应用: 'Preparing built-in apps',
  加载工作区界面: 'Loading the workspace',
  错误代码: 'Error code',
  启动步骤: 'Startup step',
  发生时间: 'Time',
  启动次数: 'Startup attempt',
  'KeeCo 版本': 'KeeCo version',
  操作系统: 'Operating system',
  正在重新打开工作区: 'Reopening your workspace',
  本机工作区: 'Local workspace',
  启动中断: 'Startup interrupted',
  'KeeCo 启动未完成': 'KeeCo could not finish starting',
  诊断信息: 'Diagnostics',
  本次启动: 'This attempt',
  配置: 'Configuration',
  获取帮助: 'Help',
  重新安装: 'Reinstall',
  返回: 'Back',
  本地服务: 'Local service',
  打开工作区: 'Open workspace',
  正在启动: 'Starting up',
  '共 {{v0}} 行': '{{v0}} lines',
  查找日志内容: 'Find in log',
  上一个匹配: 'Previous match',
  下一个匹配: 'Next match',
  未找到: 'No matches',
  启动进度: 'Startup progress',
  '第 {{v0}} 次启动': 'Attempt {{v0}}',
  已完成: 'Done',
  待开始: 'Pending',
  进行中: 'In progress',
  已中断: 'Interrupted',
  '启动完成后会自动进入原来的工作区。': 'Your workspace will open as soon as it is ready.',
  重试启动: 'Try again',
  '重试未能开始，请再试一次。': 'The retry could not start. Try again.',
  复制诊断信息: 'Copy diagnostic details',
  '已复制，可以粘贴到问题反馈中。': 'Copied. You can paste the details into your issue report.',
  '请选中下方的诊断信息，使用系统复制命令。':
    'Select the diagnostic details and use your system’s Copy command.',
  上一次启动仍在结束: 'The previous startup is still stopping',
  本次启动日志: 'Startup log for this attempt',
  查看本次启动日志: 'View startup log',
  '无法读取本次日志，请复制诊断信息。':
    'The log could not be read. You can still copy the diagnostic details.',
  复制日志: 'Copy log',
  '已复制本次启动日志。': 'Copied the log for this attempt.',
  '请选中日志文字，使用系统复制命令。': 'Select the log text and use your system’s Copy command.',
  '本次输出较长，仅保留最近 1 MiB 的日志。':
    'This attempt produced a long log. The most recent 1 MiB is retained.',
  '日志仅在本机显示。': 'This log is displayed locally.',
  关闭: 'Close',
  '第 {{v0}} 次启动 · {{v1}}': 'Attempt {{v0}} · {{v1}}',
  定位配置文件: 'Show configuration file',
  '请在文件管理器中查看配置文件。':
    'You can now locate the configuration file in your file manager.',
  '配置文件已不可用，可以复制诊断信息。':
    'The configuration file is unavailable. You can still copy the diagnostic details.',
  获取安装包: 'Get the installer',
  '正在打开 KeeCo 下载页面。': 'Opening the KeeCo downloads page in your browser.',
  '无法打开下载页面，请检查默认浏览器。':
    'The downloads page could not open. Check your default browser.',
  查找相同问题: 'Find similar issues',
  '正在浏览器中查找相关问题。': 'Looking up related issues in your browser.',
  '无法打开搜索页面，可以复制错误代码后再查找。':
    'The search page could not open. Copy the error code to search later.',
  '复制诊断并前往 GitHub 反馈': 'Copy details and report on GitHub',
  '请将已复制的诊断信息粘贴到反馈表单的「实际结果与影响」中。':
    'Paste the copied diagnostic details under “Actual result and impact” in the issue form.',
  '无法打开反馈页面。请保留诊断信息，稍后再试。':
    'The issue page could not open. Keep the diagnostic details and try again later.',
  '重试后仍未能打开工作区。可以查找相同问题，或复制诊断信息向维护者反馈。':
    'Your workspace still could not open. Look for similar issues or copy the diagnostic details to report the problem.',
  诊断与帮助: 'Diagnostics and help',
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
  继续: 'Continue',
  '导出副本，请选择新的文件名': 'Export a copy with a new name',
  '使用默认应用打开这份文件？': 'Open this file in the default app?',
  '在系统文件管理器中定位这份文件？': 'Show this file in the system file manager?',
  '其他应用中的编辑可能会改变原文件。': 'Edits in the other app may change the original file.',
  '请在系统界面选择接收方并完成发送。':
    'Choose the recipient and send the file in the system interface.',
  'KeeCo 将在本机显示原文件的位置。':
    'KeeCo will show the location of the original file on this device.',
  '将这份文件作为附件交给邮件应用起草邮件？':
    'Open a draft in your mail app with this file attached?',
  '将这份文件交给系统分享菜单？': 'Open the system share menu for this file?',
  在浏览器打开: 'Open in Browser',
  无法在浏览器打开: 'Could not open in the browser',
  '请确认本机服务可用后重试。': 'Check that the local service is running and try again.',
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
  '仅浏览时，可以预览和定位文件。信任后，还可用默认应用打开原文件，并在确认后新建文件夹。选择适用于此文件夹及其子文件夹。':
    'Browse Only lets you preview and locate files. Trust this folder to open originals in their default apps and create folders after confirmation. This choice covers this folder and its subfolders.',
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
  '安装更新需要重启 KeeCo。请先保存当前工作。':
    'KeeCo needs to restart to install the update. Save your work first.',
  '安装包已保存到下载文件夹，请打开安装包完成更新。':
    'Open the installer saved in Downloads to finish updating.',
  查看安装包: 'Show Installer',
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
  '前往 {{v0}} 更新': 'Update in {{v0}}',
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
  '允许 KeeCo 只读引用这份原文件？': 'Allow KeeCo to read this original file?',
  '当前本机账号将保留对这个路径的只读权限。会话会读取这里的最新文件，包括保存后替换的内容。KeeCo 不会复制原件，也不会获得同一文件夹中其他文件的权限。':
    'The current local account will keep read-only access to this path. Conversations will read the latest file here, including replacements made when saving. KeeCo will not copy the original or gain access to other files in the folder.',
  请再次选择同一份文件以授权读取: 'Select the same file again to grant read access',
  允许读取: 'Allow Read Access',
  '正在启动 KeeCo': 'Opening KeeCo',
  'KeeCo 启动失败': 'KeeCo Startup Failed'
};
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
