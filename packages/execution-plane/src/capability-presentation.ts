import { localizedAssetField } from '@keeco/contracts';
import { builtinCapabilityProvider } from './capability-plugins.js';
import {
  migrateToolDisplay,
  mergeAssetLocalization,
  type AssetLocalization
} from '@keeco/contracts';
import { workManagementIds } from '@keeco/plugins/work-management';

/** User-facing copy only. Tool prompts, schemas and execution identity stay with
 * their owners. Both personal authorization and enterprise policy use this copy. */
const copy: Record<string, readonly [string, string]> = {
  'catalog.consult': ['委派任务', '将指定资料交给本任务已准入的技能或智能体。'],
  'catalog.search': ['查找能力', '查看插件、技能、MCP 和智能体的可用状态和设置入口。'],
  'tools.load': ['发现可用工具', '让智能体查找完成任务所需的工具，了解当前能使用哪些能力。'],
  'skill.list_installed': [
    '查看已安装技能和可用版本',
    '读取当前用户的技能注册中心，支持按名称或来源查找。'
  ],
  'skill-hub.search': ['查找可安装的技能', '按名称或用途搜索社区目录和公开仓库。'],
  'skill-hub.request_install': [
    '下载并预览技能',
    '在当前会话查看来源、版本和包内容，供你确认安装。'
  ],
  'agent.finish': ['完成任务并交付结果', '核对任务完成情况，向你提交最终答复和成果。'],
  'agent.plan': ['制定与更新任务计划', '把任务拆成步骤，并在执行过程中更新进度。'],
  'agent.result': ['读取任务执行结果', '查看工具已经返回的结果，为后续处理提供依据。'],
  'genui.catalog': ['查找交互组件', '选择用于展示结果、收集输入的界面组件。'],
  'genui.publish': ['展示交互界面', '在会话中展示可操作的表单、卡片或其他交互内容。'],
  'intent.suggest': [
    '推荐会话与项目入口',
    '查找合适的会话或项目，提供由你点击确认的打开或创建建议。'
  ],
  'agenda.events.read': ['读取日程', '读取本机个人日程；外部日历须另有有效授权。'],
  'agenda.events.update': ['修改外部日程', '修改已授权外部日历中已读取的日程；变更会写回原处。'],
  'agenda.events.delete': ['删除外部日程', '删除已授权外部日历中已读取的日程；会影响原始日历。'],
  'agenda.events.create': [
    '创建 KeeCo 日程',
    '在本机创建个人日程；不写入外部日历，不发送会议邀请。'
  ],
  'session.delegation.events': ['查看委托事件', '读取任务事件与待审批操作。'],
  'session.delegation.respond': ['回应委托审批', '回应具体操作的审批请求。'],
  'session.targets': ['查找任务执行设备', '查看已获准的执行设备及授权范围。'],
  'session.delegation.cancel': ['取消委托任务', '请求停止委托任务，结果以执行端回执为准。'],
  'session.delegate': ['分派协作子任务', '将明确的子任务交给其他智能体，沿用当前任务的权限范围。'],
  'session.delegations': ['查看协作任务进度', '查看已分派子任务的状态和已完成的结果。'],
  'session.evidence.read': ['查阅历史操作依据', '读取仍有权访问的历史操作记录，核对原始结果。'],
  'session.prompt': ['了解你的偏好与目标', '在合适的时候向你提问，帮助后续协作更符合你的目标。'],
  'session.resource.link': ['关联会话资料', '将已有且有权访问的资料版本关联到当前会话。'],
  'session.resource.read': ['读取会话资料', '读取已关联到当前会话的资料，保持所引用的版本一致。'],
  'session.surface.publish': ['展示会话交互内容', '在会话里展示表单、图表等内容，支持查看和交互。'],
  'session.title': [
    '自动整理当前会话名称',
    '为当前会话生成简短标题，不会覆盖你已选定或通过管理功能设置的名称。'
  ],
  'office.use': ['处理会话中的办公文档', '读取和编辑当前会话中获准使用的文档及选中内容。'],
  'files.list': ['浏览个人文件', '查看个人资料中的文件和目录，按名称查找资料。'],
  'files.read': ['查看文件信息', '查看文件信息和文本预览，方便选择要处理的资料。'],
  'files.manage': [
    '整理文件与目录',
    '创建、复制、移动、重命名或删除个人资料中的文件和目录。删除目录会同时移除其中的内容。'
  ],
  'project.files.list': [
    '浏览项目文件',
    '列出当前项目的文件列表与目录结构，逐层浏览目录，找到需要读取的文件。'
  ],
  'local.paths.search': [
    '查找本机路径',
    '按名称查找当前桌面用户主目录内的文件和文件夹，返回匹配的路径。'
  ],
  'project.files.read': ['读取项目文件', '读取当前项目内有权访问的文件内容。'],
  'project.files.glob': ['按模式查找项目文件', '按文件名或相对路径模式查找当前项目中的文件。'],
  'project.files.search': ['搜索项目内容', '按关键词查找项目中的文件和内容。'],
  'project.files.observe': [
    '检查项目目录版本',
    '读取文件或目录的当前版本，用于条件移动、复制和删除。'
  ],
  'project.files.mkdir': ['新建项目文件夹', '在当前项目中创建空文件夹，不覆盖已有路径。'],
  'project.files.move': [
    '移动项目文件与目录',
    '移动或重命名当前项目文件和目录，遵守源版本和目标冲突检查。'
  ],
  'project.files.copy': ['复制项目文件与目录', '复制已保存内容及空目录，保留原文件，不覆盖目标。'],
  'shell.run': ['执行本机脚本', '在当前会话的工作范围内执行脚本并保存改动，可申请 HTTPS 访问。'],
  'shell.wait': ['读取命令输出', '读取当前会话命令的输出和退出状态。'],
  'shell.stop': ['停止命令', '停止当前会话中正在运行的脚本。'],
  'project.process.review': [
    '查看项目执行记录',
    '读取命令结果、源码依据和同步状态，不启动或重放命令。'
  ],
  'project.files.remove_node': [
    '删除项目文件与目录',
    '删除指定文件或整个目录及其中内容，遵守源版本与任务确认约束。'
  ],
  'project.files.remove': [
    '删除项目文件',
    '移除指定项目文件；实际执行仍受文件权限和任务确认约束。'
  ],
  'project.git.commit': ['提交项目代码', '将选定的代码变更保存为一次版本提交。'],
  'project.git.review': [
    '检查 Git 操作',
    '读取暂存区、提交范围、分支、冲突或进行中操作的最新状态。'
  ],
  'project.git.index_update': ['调整暂存区', '按已核对的版本暂存或取消暂存指定文件。'],
  'project.git.commit_staged': [
    '提交已暂存内容',
    '按已核对的暂存范围和身份创建提交，不自动暂存或推送。'
  ],
  'project.git.branch_change': [
    '创建与切换分支',
    '按已核对的状态创建或切换本地分支，保留未提交修改。'
  ],
  'project.git.conflict_resolve': ['确认冲突处理', '核对已保存文件并将指定冲突标记为解决。'],
  'project.git.operation': [
    '继续或取消 Git 操作',
    '按最新状态继续或明确取消合并、变基等进行中的操作。'
  ],
  'project.git.diff': ['查看代码变更', '比较文件修改前后的差异。'],
  'project.git.log': ['查看提交历史', '查阅项目的版本提交记录。'],
  'project.git.status': ['查看代码状态', '了解项目中已修改、已暂存和未跟踪的文件。'],
  'project.material.read': ['读取项目资料', '查阅当前任务有权使用的项目参考资料。'],
  'project.sessions.search': ['查找项目会话', '在有权访问的项目范围内查找相关会话。'],
  'memory.read': ['读取已保存的记忆', '查找当前有权使用的记忆，结合已有信息提供帮助。'],
  'memory.write': ['保存与更新记忆', '将适合保留的信息写入记忆，供后续有权访问的任务使用。'],
  'web.search': ['搜索互联网', '按关键词查找公开网页与相关信息。'],
  'web.fetch': ['读取网页内容', '访问指定网页并提取可读取的正文内容。'],
  'research.fetch': ['收集研究资料', '读取研究所需的网页资料，为分析提供来源依据。'],
  'report.html': ['生成网页报告', '把研究结果整理为可查看的网页报告。'],
  'automation.guide': ['读取自动化技能', '读取自动化技能。'],
  'automation.get': ['查看任务详情', '查看任务详情。'],
  'automation.update': ['修改定时任务', '修改定时任务。'],
  'automation.pause': ['暂停定时任务', '暂停定时任务。'],
  'automation.resume': ['恢复定时任务', '恢复定时任务。'],
  'automation.delete': ['删除定时任务', '删除定时任务。'],
  'automation.runs': ['查看运行记录', '查看运行记录。'],
  'automation.catalog': ['查找自动化执行对象', '查看可用于定时任务的智能体和插件方案。'],
  'automation.create': ['创建定时任务', '按确认的时间与执行内容创建自动化任务。'],
  'automation.list': ['查看定时任务', '查阅当前有权访问的自动化任务。'],
  'skill.read': ['读取技能说明', '查看技能的使用方法和要求，帮助智能体正确执行。'],
  'computer.open': ['连接计算机', '连接已配置且获准使用的计算机环境。'],
  'computer.observe': ['查看计算机屏幕', '观察当前计算机屏幕及可操作内容。'],
  'computer.act': ['操作计算机', '通过点击、键盘输入等动作操作获准的计算机。'],
  'computer.close': ['结束计算机连接', '结束当前计算机操作并释放相关资源。']
};
const english: Record<string, readonly [string, string]> = {
  'session.delegation.events': [
    'Read delegation events',
    'Read task events and pending approvals.'
  ],
  'session.delegation.respond': [
    'Respond to delegation approval',
    'Decide a specific pending operation.'
  ],
  'session.targets': [
    'Find task execution devices',
    'Read authorized execution targets and their limits.'
  ],
  'session.delegation.cancel': [
    'Cancel a delegated task',
    'Request cancellation; the target receipt confirms the outcome.'
  ],
  'skill.list_installed': [
    'List installed skills and usable versions',
    'Read the skill registry by name or source.'
  ],
  'skill-hub.search': [
    'Find installable skills',
    'Search community catalogs and public repositories by name or purpose.'
  ],
  'skill-hub.request_install': [
    'Download and preview skills',
    'Review the source, version and package in this conversation before confirming installation.'
  ],
  'catalog.consult': [
    'Consult an installed capability',
    'Delegate the supplied material to the selected local executor.'
  ],
  'catalog.search': ['Find products', 'Find visible plugins, skills, MCP services and agents.'],
  'tools.load': ['Discover tools', 'Find authorized tools by purpose or exact name.'],
  'agent.finish': [
    'Deliver task results',
    'Check task completion and deliver the final answer and artifacts.'
  ],
  'agent.plan': ['Update task plan', 'Organize task steps and update progress during execution.'],
  'agent.result': ['Read task results', 'Read results already returned by tools.'],
  'genui.catalog': [
    'Find interface components',
    'Find components for presenting results and collecting input.'
  ],
  'genui.publish': [
    'Display an interactive interface',
    'Present forms, cards and interactive content in the conversation.'
  ],
  'session.delegate': [
    'Delegate a task',
    'Assign a defined subtask to an agent within the current authorization scope.'
  ],
  'session.delegations': [
    'Read delegated task status',
    'Read the progress and results of delegated tasks.'
  ],
  'session.resource.read': [
    'Read conversation resources',
    'Read the pinned versions of resources attached to this conversation.'
  ],
  'session.resource.link': [
    'Attach a resource',
    'Attach an authorized existing resource version to this conversation.'
  ],
  'office.use': [
    'Work with documents',
    'Read and edit authorized documents and selections in this conversation.'
  ],
  'files.list': ['Browse personal files', 'List files and folders in personal resources.'],
  'files.read': ['Inspect a file', 'Read file metadata and text previews.'],
  'files.manage': [
    'Organize files',
    'Create, copy, move, rename or delete personal files and folders.'
  ],
  'project.files.list': [
    'Browse project files',
    'List the current project files and directory structure before selecting files to read.'
  ],
  'local.paths.search': [
    'Find local paths',
    'Find files and folders by name under the desktop user’s home.'
  ],
  'project.files.read': ['Read a project file', 'Read an authorized file in the current project.'],
  'project.files.glob': [
    'Find project files by pattern',
    'Match file names or path patterns in the current project.'
  ],
  'project.files.search': ['Search project content', 'Find project files and content by keyword.'],
  'project.files.observe': [
    'Inspect project path version',
    'Read the current path version for conditional file operations.'
  ],
  'project.files.mkdir': [
    'Create a project folder',
    'Create an empty project folder without overwriting existing paths.'
  ],
  'project.files.move': [
    'Move project files',
    'Move or rename authorized project files and folders.'
  ],
  'project.files.copy': ['Copy project files', 'Copy authorized project files and folders.'],
  'project.files.delete': [
    'Delete project files',
    'Delete authorized project files or folders subject to execution checks.'
  ],
  'project.material.read': [
    'Read project materials',
    'Read reference materials authorized for the current task.'
  ],
  'project.sessions.search': [
    'Find project conversations',
    'Search conversations in authorized projects.'
  ],
  'memory.read': ['Read saved memories', 'Retrieve memories available to the current task.'],
  'memory.write': ['Save memories', 'Store useful information for future authorized tasks.'],
  'web.search': ['Search the web', 'Find public web pages and information by keyword.'],
  'web.fetch': ['Read a web page', 'Read the accessible content of a specified web page.'],
  'research.fetch': ['Collect research sources', 'Read web sources for research and analysis.'],
  'report.html': ['Create an HTML report', 'Present research findings as a readable web report.'],
  'automation.guide': ['Read automation skill', 'Read automation skill.'],
  'automation.get': ['Read task', 'Read task.'],
  'automation.update': ['Update task', 'Update task.'],
  'automation.pause': ['Pause task', 'Pause task.'],
  'automation.resume': ['Resume task', 'Resume task.'],
  'automation.delete': ['Delete task', 'Delete task.'],
  'automation.runs': ['Read task runs', 'Read task runs.'],
  'automation.catalog': ['Find automation agents', 'Find agents available for scheduled tasks.'],
  'automation.create': [
    'Create a scheduled task',
    'Create an automation with confirmed timing and instructions.'
  ],
  'automation.list': ['List scheduled tasks', 'Read authorized scheduled tasks.'],
  'skill.read': ['Read skill instructions', 'Read how and when to use a skill.'],
  'computer.open': ['Connect to a computer', 'Connect to a configured and authorized computer.'],
  'computer.observe': [
    'Observe the screen',
    'Inspect the current computer screen and available controls.'
  ],
  'computer.act': [
    'Operate the computer',
    'Use clicks and keyboard input on an authorized computer.'
  ],
  'computer.close': [
    'Disconnect from a computer',
    'End the computer interaction and release its resources.'
  ]
};

Object.assign(english, {
  'intent.suggest': [
    'Suggest conversations and projects',
    'Find relevant conversations or projects and offer explicit navigation choices.'
  ],
  'session.evidence.read': [
    'Read execution evidence',
    'Read authorized historical operation records and original results.'
  ],
  'session.prompt': [
    'Ask about preferences and goals',
    'Ask questions to understand the user’s preferences and goals.'
  ],
  'session.surface.publish': [
    'Display conversation content',
    'Present interactive forms, charts and other content.'
  ],
  'session.title': [
    'Organize the conversation title',
    'Generate a concise title without replacing an explicitly chosen title.'
  ],
  'shell.run': [
    'Run a local script',
    'Run a shell script in the scope of the session and persist its changes.'
  ],
  'shell.wait': ['Read command output', 'Check the current output and exit status.'],
  'shell.stop': ['Stop command', 'Stop a running script in this session.'],
  'project.process.review': [
    'Read project execution records',
    'Read command results, source evidence and synchronization state without replaying commands.'
  ],
  'project.files.remove_node': [
    'Delete project files and folders',
    'Delete a file or folder tree under version and confirmation checks.'
  ],
  'project.files.remove': [
    'Delete a project file',
    'Remove an authorized file subject to task confirmation requirements.'
  ],
  'project.git.commit': [
    'Commit project changes',
    'Save selected code changes in a version control commit.'
  ],
  'project.git.review': [
    'Inspect Git operations',
    'Read staging, branches, conflicts and operations in progress.'
  ],
  'project.git.index_update': [
    'Update the staging area',
    'Stage or unstage specified files using verified versions.'
  ],
  'project.git.commit_staged': [
    'Commit staged changes',
    'Commit the verified staging area without automatically staging or pushing.'
  ],
  'project.git.branch_change': [
    'Create or switch branches',
    'Create or switch a local branch while preserving uncommitted changes.'
  ],
  'project.git.conflict_resolve': [
    'Confirm conflict resolution',
    'Verify saved files and mark specified conflicts as resolved.'
  ],
  'project.git.operation': [
    'Continue or abort a Git operation',
    'Continue or explicitly abort a merge or rebase using current state.'
  ],
  'project.git.diff': ['Read code changes', 'Compare files before and after edits.'],
  'project.git.log': ['Read commit history', 'Read the project’s version control history.'],
  'project.git.status': ['Read Git status', 'Inspect modified, staged and untracked files.'],
  'office.capabilities': [
    'Inspect document capabilities',
    'Read supported formats and editing operations.'
  ],
  'office.compose': [
    'Compose document content',
    'Organize text, images and other document content.'
  ],
  'office.confirm': [
    'Confirm a document proposal',
    'Confirm a pending proposal under existing authorization checks.'
  ],
  'office.create': ['Create an Office document', 'Create a document, spreadsheet or presentation.'],
  'office.export': ['Export a document', 'Export a document in a supported format.'],
  'office.generatepage': [
    'Generate a presentation slide',
    'Generate one slide from the saved presentation outline.'
  ],
  'office.inspect': [
    'Inspect document content and structure',
    'Read document text, tables, pages and selections.'
  ],
  'office.listproposals': ['List document proposals', 'Read pending document change proposals.'],
  'office.open': ['Open a document', 'Open an authorized document for reading or editing.'],
  'office.propose': [
    'Propose document changes',
    'Prepare a document change proposal for confirmation.'
  ],
  'office.reject': ['Reject document changes', 'Reject a proposal that has not been applied.'],
  'office.render': [
    'Preview document pages',
    'Render page previews to inspect layout and content.'
  ],
  'office.startgeneration': [
    'Start presentation generation',
    'Start a presentation from its confirmed outline.'
  ],
  'office.transact': [
    'Edit a document',
    'Edit the specified scope with version and conflict checks.'
  ],
  'office.undo': ['Undo document changes', 'Undo eligible document changes.'],
  'office.updateoutline': [
    'Update presentation outline',
    'Update the presentation outline without rewriting completed slides.'
  ],
  'skills-admin.create_candidate': [
    'Create a skill candidate',
    'Prepare a skill candidate for evaluation.'
  ],
  'skills-admin.create_evaluation_suite': [
    'Create a skill evaluation suite',
    'Prepare tasks for evaluating skill quality.'
  ],
  'skills-admin.create_skill': ['Create a skill', 'Create a skill record and begin authoring.'],
  'skills-admin.evaluate_candidate': [
    'Evaluate a skill candidate',
    'Run evaluation tasks against a candidate skill.'
  ],
  'skills-admin.get_candidate': ['Read a skill candidate', 'Read candidate content and status.'],
  'skills-admin.get_evaluation_suite': [
    'Read a skill evaluation suite',
    'Read evaluation tasks and assessment requirements.'
  ],
  'skills-admin.get_optimization_report': [
    'Read a skill optimization report',
    'Read optimization progress and results.'
  ],
  'skills-admin.get_skill': [
    'Read skill information',
    'Read a skill’s names, descriptions and profile.'
  ],
  'skills-admin.get_skill_draft': ['Read a skill draft', 'Read unpublished skill content.'],
  'skills-admin.get_skill_revision': [
    'Read a skill revision',
    'Read a specified historical skill version.'
  ],
  'skills-admin.list_evaluation_reports': [
    'List skill evaluation reports',
    'Read existing evaluation records and results.'
  ],
  'skills-admin.list_skills': ['Find skills', 'Find skills available in the authorized scope.'],
  'skills-admin.optimize_skill': [
    'Optimize a skill',
    'Run skill optimization under confirmed requirements.'
  ],
  'skills-admin.request_skill_upgrade': [
    'Request a skill upgrade',
    'Request a version upgrade using the existing confirmation process.'
  ],
  'skills-admin.save_skill_draft': ['Save a skill draft', 'Save unpublished changes to a skill.'],
  'skills-admin.update_skill': [
    'Update skill information',
    'Update the names and descriptions of a skill.'
  ],
  agent_creator_catalog: [
    'Agent · Find creation resources',
    'Find available tools and resources for authoring.'
  ],
  agent_creator_create: [
    'Agent · Save a creation draft',
    'Save creation requirements as an unpublished draft.'
  ],
  agent_creator_prepare_publication: [
    'Agent · Prepare publication confirmation',
    'Prepare publication details for user confirmation.'
  ],
  agent_creator_read: [
    'Agent · Read creation progress',
    'Read draft, test and publication preparation status.'
  ],
  agent_creator_record_requirements: [
    'Agent · Record creation requirements',
    'Record requested behavior, features and scope.'
  ],
  agent_creator_revise: [
    'Agent · Revise a creation draft',
    'Revise the draft according to feedback.'
  ],
  agent_creator_test: [
    'Agent · Test a creation draft',
    'Test a draft and report results without publishing.'
  ],
  agent_optimize_catalog: [
    'Agent · Find optimization resources',
    'Find resources available for optimization.'
  ],
  agent_optimize_configure: [
    'Agent · Configure optimization',
    'Set optimization goals and execution requirements.'
  ],
  agent_optimize_read: [
    'Agent · Read optimization progress',
    'Read optimization status and completed results.'
  ],
  agent_optimize_record_requirements: [
    'Agent · Record optimization requirements',
    'Record the behavior and capabilities to improve.'
  ],
  skill_creator_catalog: [
    'Skill · Find creation resources',
    'Find available tools and resources for authoring.'
  ],
  skill_creator_create: [
    'Skill · Save a creation draft',
    'Save creation requirements as an unpublished draft.'
  ],
  skill_creator_prepare_publication: [
    'Skill · Prepare publication confirmation',
    'Prepare publication details for user confirmation.'
  ],
  skill_creator_read: [
    'Skill · Read creation progress',
    'Read draft, test and publication preparation status.'
  ],
  skill_creator_record_requirements: [
    'Skill · Record creation requirements',
    'Record requested behavior, features and scope.'
  ],
  skill_creator_revise: [
    'Skill · Revise a creation draft',
    'Revise the draft according to feedback.'
  ],
  skill_creator_test: [
    'Skill · Test a creation draft',
    'Test a draft and report results without publishing.'
  ],
  skill_optimize_catalog: [
    'Skill · Find optimization resources',
    'Find resources available for optimization.'
  ],
  skill_optimize_configure: [
    'Skill · Configure optimization',
    'Set optimization goals and execution requirements.'
  ],
  skill_optimize_read: [
    'Skill · Read optimization progress',
    'Read optimization status and completed results.'
  ],
  skill_optimize_record_requirements: [
    'Skill · Record optimization requirements',
    'Record the behavior and capabilities to improve.'
  ],
  'agent-authoring.list': ['Agent · Find drafts', 'Find authorized drafts.'],
  'agent-authoring.read': ['Agent · Read a draft', 'Read configuration and draft version.'],
  'agent-authoring.create': [
    'Agent · Create a draft',
    'Create a draft without automatically publishing or running it.'
  ],
  'agent-authoring.update_draft': [
    'Agent · Edit a draft',
    'Update draft content with version conflict checks.'
  ],
  'agent-authoring.validate': [
    'Agent · Validate a draft',
    'Check the draft specification and report problems.'
  ],
  'workflow-authoring.list': ['Workflow · Find drafts', 'Find authorized drafts.'],
  'workflow-authoring.read': ['Workflow · Read a draft', 'Read configuration and draft version.'],
  'workflow-authoring.create': [
    'Workflow · Create a draft',
    'Create a draft without automatically publishing or running it.'
  ],
  'workflow-authoring.update_draft': [
    'Workflow · Edit a draft',
    'Update draft content with version conflict checks.'
  ],
  'workflow-authoring.validate': [
    'Workflow · Validate a draft',
    'Check the draft specification and report problems.'
  ]
});

/** Persist both languages with the call; never re-resolve a historical call against today's catalog. */
export function capabilityLocalization(
  id: string,
  display?: Omit<AssetLocalization, 'summary'> & {
    provider: import('@keeco/contracts').AssetText;
    operation: import('@keeco/contracts').AssetText;
    summary?: import('@keeco/contracts').AssetText | undefined;
  },
  _modelInstructions?: string
): AssetLocalization {
  const zh = copy[id];
  const en = english[id];
  const zhDescription = zh?.[1] ?? localizedAssetField(display, 'summary', 'zh-CN');
  const enDescription = en?.[1] ?? localizedAssetField(display, 'summary', 'en');
  const registeredName = (language: string) =>
    localizedAssetField(
      display,
      'name',
      language,
      localizedAssetField(display, 'operation', language, id)
    );
  return mergeAssetLocalization(
    {
      name: registeredName('zh-CN'),
      description:
        enDescription ||
        zhDescription ||
        localizedAssetField(capabilityPresentation(id, display), 'description'),
      i18n: {
        defaultLocale: 'zh-CN',
        translations: {
          'zh-CN': {
            name: zh?.[0] ?? registeredName('zh-CN'),
            ...(zhDescription ? { description: zhDescription } : {})
          },
          en: {
            name: en?.[0] ?? registeredName('en'),
            ...(enDescription ? { description: enDescription } : {})
          }
        }
      }
    },
    display
  );
}
const office: Record<string, readonly [string, string]> = {
  capabilities: ['查看文档处理能力', '了解当前可用的文档格式和编辑操作。'],
  compose: ['编排文档内容', '组织文档的文字、图片及其他内容。'],
  confirm: ['确认文档修改方案', '确认待处理的文档修改方案，沿用原有确认权限。'],
  create: ['新建办公文档', '创建文档、表格或演示文稿。'],
  export: ['导出办公文档', '将文档导出为支持的文件格式。'],
  generatepage: ['生成幻灯片', '根据已保存的演示大纲生成一页幻灯片。'],
  inspect: ['读取文档内容与结构', '查看文档正文、表格、页面和选中范围。'],
  listproposals: ['查看文档修改方案', '查阅文档待确认的修改建议。'],
  open: ['打开办公文档', '打开你有权访问的文档以便查看或处理。'],
  propose: ['提出文档修改方案', '准备文档修改建议，供后续确认和处理。'],
  reject: ['拒绝文档修改方案', '拒绝尚未应用的文档修改建议。'],
  render: ['预览文档页面', '生成文档的页面预览，查看版式与内容。'],
  startgeneration: ['开始生成演示文稿', '根据确定的大纲启动演示文稿生成。'],
  transact: ['编辑办公文档', '按指定范围修改文档，保留版本与冲突检查。'],
  undo: ['撤销文档修改', '撤销符合条件的文档修改。'],
  updateoutline: ['调整演示大纲', '更新演示大纲，保留已完成的幻灯片。']
};
for (const [operation, text] of Object.entries(office)) copy[`office.${operation}`] = text;
const skills: Record<string, readonly [string, string]> = {
  create_candidate: ['创建技能候选版本', '为技能准备一个待评测的候选版本。'],
  create_evaluation_suite: ['创建技能评测集', '整理用于检验技能效果的评测任务。'],
  create_skill: ['新建技能', '创建技能记录并开始编写。'],
  evaluate_candidate: ['评测技能候选版本', '运行评测，检查候选技能的表现。'],
  get_candidate: ['读取技能候选版本', '查看候选版本的内容和状态。'],
  get_evaluation_suite: ['读取技能评测集', '查阅评测任务及评判要求。'],
  get_optimization_report: ['查看技能优化报告', '了解优化过程和已产生的结果。'],
  get_skill: ['查看技能信息', '读取技能的基本信息。'],
  get_skill_draft: ['读取技能草稿', '查看技能当前尚未发布的草稿。'],
  get_skill_revision: ['读取技能历史版本', '查看指定版本的技能内容。'],
  list_evaluation_reports: ['查看技能评测报告', '查阅已有评测结果和记录。'],
  list_skills: ['查找技能', '查找当前资源范围内可管理的技能。'],
  optimize_skill: ['启动技能优化', '根据确定的要求执行技能优化。'],
  request_skill_upgrade: ['申请技能升级', '提交技能版本升级请求，保留原有确认流程。'],
  save_skill_draft: ['保存技能草稿', '保存尚未发布的技能修改。'],
  update_skill: ['修改技能信息', '更新技能的基本信息。']
};
for (const [operation, text] of Object.entries(skills)) copy[`skills-admin.${operation}`] = text;
for (const [kind, label] of [
  ['agent', '智能体'],
  ['skill', '技能']
] as const) {
  for (const [operation, action, summary] of [
    ['catalog', '查找创建资源', `查看创建${label}所需且当前可用的工具与资源。`],
    ['create', '保存创建草稿', `将${label}的创建要求保存为草稿，尚不发布。`],
    ['prepare_publication', '准备发布确认', `整理${label}的发布信息，交由你确认。`],
    ['read', '查看创建进度', `查看${label}草稿、测试和发布准备的状态。`],
    ['record_requirements', '记录创建要求', `整理你对${label}的功能、行为和使用范围的要求。`],
    ['revise', '修订创建草稿', `根据反馈修改${label}创建草稿。`],
    ['test', '测试创建草稿', `测试${label}草稿并返回结果，测试不代表已发布。`]
  ])
    copy[`${kind}_creator_${operation}`] = [`${label} · ${action}`, summary!];
  for (const [operation, action, summary] of [
    ['catalog', '查看优化资源', `查找可用于${label}优化的资源。`],
    ['configure', '配置优化任务', `为${label}设置优化目标与执行条件。`],
    ['read', '查看优化进度', `读取${label}优化任务的进度和已完成结果。`],
    ['record_requirements', '记录优化要求', `整理你希望${label}改善的能力与表现。`]
  ])
    copy[`${kind}_optimize_${operation}`] = [`${label} · ${action}`, summary!];
}
for (const [kind, label] of [
  ['agent', '智能体'],
  ['workflow', '工作流']
] as const) {
  for (const [operation, action, summary] of [
    ['list', `查找${label}草稿`, `查找当前有权管理的${label}。`],
    ['read', `读取${label}草稿`, `查看${label}的配置内容和草稿版本。`],
    ['create', `创建${label}草稿`, `新建${label}草稿，保存后不会自动发布或运行。`],
    ['update_draft', `修改${label}草稿`, `修改${label}的内容，保存时检查版本冲突。`],
    ['validate', `校验${label}草稿`, `检查${label}草稿是否符合规范，并列出需要修正的问题。`]
  ])
    copy[`${kind}-authoring.${operation}`] = [action!, summary!];
}
/** Shown to people when an operation declares no copy of its own. It names no
 * purpose, so it is kept out of model-facing descriptions and discovery text. */
export const UNDECLARED_CAPABILITY_DESCRIPTION =
  '使用已安装工具提供的能力；调用时仍需满足资源权限和当前会话规则。';

export function capabilityPresentation(
  id: string,
  display?: Omit<AssetLocalization, 'summary'> & {
    provider: import('@keeco/contracts').AssetText;
    operation: import('@keeco/contracts').AssetText;
    summary?: import('@keeco/contracts').AssetText | undefined;
  }
) {
  if (copy[id]) return { title: copy[id][0], description: copy[id][1] };
  if (display?.summary && workManagementIds.has(id))
    return { title: localizedAssetField(display, 'operation'), description: display.summary };
  // Browser and future owners can supply product copy without duplicating it.
  if (display?.summary)
    return {
      title: `${localizedAssetField(display, 'provider')} · ${localizedAssetField(display, 'operation')}`,
      description: display.summary
    };
  return {
    title: display
      ? `${localizedAssetField(display, 'provider')} · ${localizedAssetField(display, 'operation')}`
      : '扩展工具',
    description: UNDECLARED_CAPABILITY_DESCRIPTION
  };
}

/** Fill only owned tools with declared catalog copy; unknown external tools retain their own identity. */
export function capabilityDisplay(
  id: string,
  display?: Omit<AssetLocalization, 'summary'> & {
    provider: import('@keeco/contracts').AssetText;
    operation: import('@keeco/contracts').AssetText;
  },
  description?: string
) {
  const provider = builtinCapabilityProvider({ name: id, ...(display ? { display } : {}) });
  const base =
    display ??
    (copy[id] && provider
      ? { provider: provider.name, operation: english[id]?.[0] ?? copy[id][0] }
      : undefined);
  const providerEnglish: Record<string, string> = {
    会话与任务协作: 'Sessions and tasks',
    会话管理: 'Sessions',
    项目文件: 'Project files',
    项目管理: 'Projects',
    命令执行: 'Command execution',
    计算机: 'Computer',
    浏览器: 'Browser',
    办公文档: 'Office documents',
    记忆: 'Memory',
    网页检索: 'Web search'
  };
  return base
    ? migrateToolDisplay({
        ...base,
        ...(providerEnglish[localizedAssetField(base, 'provider')]
          ? {
              provider: {
                zh: localizedAssetField(base, 'provider'),
                en: providerEnglish[localizedAssetField(base, 'provider')]
              }
            }
          : {}),
        ...(copy[id] && english[id] ? { operation: { zh: copy[id][0], en: english[id][0] } } : {}),
        ...capabilityLocalization(id, display, description)
      })
    : undefined;
}
