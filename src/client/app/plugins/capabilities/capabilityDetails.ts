import { assetDisplayView } from '@keeco/shared/assetLocalization';
import type { CapabilityItem } from './CapabilityDirectory';

// Product explanations only. Operation-specific effects must not be inferred
// from idempotency (a safe retry can still delete a file or start paid work).
type Explanation = readonly [description: string, impact: string];
const details: Record<string, Explanation> = {
  'session.create': [
    '创建空会话，可指定名称和所属项目。',
    '新会话保留指定名称和项目归属，不会接收当前任务、聊天记录或资料，也不会自动启动任务。'
  ],
  'session.current': [
    '查看当前会话及其所属项目。',
    '会将当前会话和可见的所属项目信息提供给智能体。不会切换会话、移动项目归属，也不会因此开放其他会话的记录。'
  ],
  'session.search': [
    '按名称、项目或归档状态查找会话。',
    '会读取匹配会话的名称和基本信息，不会发送消息或启动任务。搜索范围受你的会话访问权限限制；聊天正文需要通过读取会话记录的能力另行查看。'
  ],
  'session.read': [
    '查看指定会话的名称、状态、所属项目和可用操作。',
    '会把会话的基本信息提供给智能体，不会读取聊天正文，也不会改变会话内容或执行状态。'
  ],
  'session.messages.read': [
    '读取指定会话中已保存的消息。',
    '获准查看的历史消息会进入当前任务的上下文。不会修改原会话，也不会发送新消息；未向你开放的历史、尚未保存的输出和原始工具调用不会返回。'
  ],
  'session.status': [
    '查看任务状态、排队输入和待回答的问题。',
    '只读取执行状态，不会催办、停止或继续任务。没有正在运行的任务，不一定表示你的目标已经完成。'
  ],
  'session.update': [
    '修改指定会话的名称。',
    '会改变会话列表中显示的名称，包括之前人工设置的名称。聊天记录和任务状态不变；如果名称已被其他操作修改，会要求先核对最新版本。'
  ],
  'session.archive': [
    '将会话移入已归档列表。',
    '会话会变为已归档状态，历史记录仍然保留，可以恢复。归档不会代替停止任务，也不能用来中断当前正在执行本次操作的会话。'
  ],
  'session.restore': [
    '将已归档会话恢复到会话列表。',
    '会改变会话的归档状态，保留原有记录。恢复本身不会发送消息或自动重新执行以前的任务。'
  ],
  'session.project.assign': [
    '将会话移入、移出项目，或移动到另一个项目。',
    '会改变会话的项目归属及后续可使用的项目背景。不会复制聊天记录；仍有任务、排队输入或待答问题时不能移动，也不会为移动而自动停止任务。'
  ],
  'project.search': [
    '按名称或说明查找有权管理的项目。',
    '会读取匹配项目的基本信息，可以包含已归档项目。不会修改项目，也不会读取项目中的文件或会话正文。'
  ],
  'project.read': [
    '查看项目名称、说明、状态和当前版本。',
    '会把项目基本信息提供给智能体，不会改动项目或自动打开其中的资料。'
  ],
  'project.create': [
    '创建项目并设置名称与说明。',
    '会新增一个项目。创建项目本身不会创建会话、上传资料或开始执行任务。'
  ],
  'project.update': [
    '修改项目名称或说明。',
    '会改变项目的名称或说明，后续任务可能使用更新后的项目背景。不会修改项目文件；发现版本冲突时会要求先核对最新内容。'
  ],
  'project.archive': [
    '将项目移入已归档列表。',
    '项目会变为已归档状态，资料和会话仍保留。归档不等于删除，也不会停止正在执行的任务。'
  ],
  'project.restore': [
    '恢复已归档项目。',
    '会将项目恢复为可使用状态，不会重新执行旧任务或改写已有资料。'
  ],
  'project.materials.list': [
    '查看项目关联的文档及版本。',
    '会读取资料名称和关联信息，不直接读取正文，也不会增加资料的访问权限。目录最多返回 200 条记录。'
  ],
  'project.materials.add': [
    '将可访问的已有文档关联到项目。',
    '会新增或更新项目中的资料关联，并记录文档版本。原文档不会被复制或修改，关联也不会让无权访问的人获得文档权限。'
  ],
  'project.materials.remove': [
    '移除项目与文档的关联。',
    '会移除项目与这份资料的关联，后续任务不再通过该关联使用它。原始文档仍保留，不会被删除。'
  ],
  'knowledge.bases.search': [
    '查找可访问的知识库及其基本信息。',
    '会把可见知识库的基本信息提供给智能体，不会修改知识库。允许使用这项能力不会获得知识库本身的访问权限。'
  ],
  'knowledge.search': [
    '检索可访问的知识库内容及其来源。',
    '搜索结果和相关内容片段会提供给智能体用于当前任务。不会修改文档，也不会搜索你无权访问的知识库。'
  ],
  'knowledge.sources.read': [
    '读取检索结果引用的原文片段。',
    '会读取相应文档中获准访问的内容，并用于当前任务。不会修改文档，也不会解除原文的访问限制。'
  ],
  'organization.people.search': [
    '按姓名或邮箱查询通讯录。',
    '会把通讯录允许你查看的人员信息提供给智能体。不会联系对方、修改人员资料或开放原本不可见的联系方式。'
  ],
  'organization.teams.search': [
    '查询企业团队信息。',
    '会读取你可见的团队资料，不会改变团队成员、加入团队或向团队发送消息。'
  ],
  'browser.open': [
    '打开任务浏览器并访问网页。',
    '可能建立浏览器连接、打开网页并向网站发起访问请求。可见内容仍取决于网站登录状态和账号权限。'
  ],
  'browser.tabs': [
    '查看任务浏览器的标签页。',
    '会读取当前任务浏览器中标签页的标题和网址，不会切换或关闭页面，也不会列出设备上其他浏览器的标签页。'
  ],
  'browser.observe': [
    '查看网页当前内容和可操作位置。',
    '页面中可见的信息可能通过截图或页面结构提供给智能体，不会因此点击或提交表单。'
  ],
  'browser.act': [
    '点击、输入、选择和滚动网页。',
    '操作可能改变网页及外部系统的数据，包括提交表单、发送内容或触发交易。实际影响取决于访问的网站和执行的动作。'
  ],
  'browser.wait': [
    '等待页面加载或指定状态变化。',
    '会占用一定的任务等待时间，不会主动填写或提交页面内容。'
  ],
  'browser.read': [
    '读取网页文字和信息。',
    '读取到的网页内容会提供给智能体。不会修改网页，也不会绕过网站的登录或内容访问限制。'
  ],
  'browser.files': [
    '将网页下载文件保存为任务附件。',
    '会在 KeeCo 中保存下载文件并占用存储空间，文件内容可能用于后续任务。'
  ],
  'browser.upload': [
    '将获准使用的附件上传到网站。',
    '选中的文件会传送到目标网站，网站将获得文件内容。应结合具体任务和文件的使用权限决定上传范围。'
  ],
  'browser.diagnostics': [
    '查看网页错误和网络请求。',
    '诊断信息可能包含网址、请求状态和页面报错，并提供给智能体分析；不会修复或修改网站。'
  ],
  'browser.close': [
    '结束本次浏览器使用。',
    '会结束本次浏览器使用，后续网页操作可能需要重新连接；不会撤回已经向网站提交的操作。'
  ],
  'computer.open': [
    '连接已配置的计算机。',
    '会建立设备操作连接，仍需具备相应的设备权限。连接本身不会赋予系统管理员权限。'
  ],
  'computer.observe': [
    '查看计算机屏幕和应用窗口。',
    '屏幕上可见的信息可能通过截图提供给智能体，包括当前打开的其他内容。不会主动点击或输入。'
  ],
  'computer.act': [
    '通过鼠标和键盘操作桌面应用。',
    '操作可能改变文件、应用设置或外部服务中的数据，也可能发送内容。实际影响取决于当前应用和执行的动作。'
  ],
  'computer.close': [
    '结束本次计算机连接。',
    '会结束本次设备操作，不会撤回已经执行的点击、输入或文件修改。'
  ]
};

// The concise catalogue already owns these actions' names and purposes. Add a
// concrete effect for each operation rather than repeating authorization rules.
const impacts: Record<string, string> = {
  'tools.load':
    '会读取可用工具的说明，为接下来的步骤选择工具。查找本身不会执行这些工具，也不会替你开启授权。',
  'agent.finish':
    '会提交最终答复并将本次任务标记为完成或受阻；不会把尚未执行的工作自动做完。可以附上后续任务方式的建议，采纳与否由用户决定。',
  'agent.plan': '会创建或更新当前任务的步骤和进度记录，方便跟踪工作；列入计划不代表操作已经执行。',
  'agent.result': '会将已经保存的执行结果提供给智能体，不会重新执行原来的操作。',
  'genui.catalog': '会读取可用交互组件的说明，不会新增表单或修改业务数据。',
  'genui.publish':
    '会在会话中增加可查看或操作的内容。用户后续提交表单或点击动作时，才会按对应功能处理。',
  'intent.suggest': '会展示打开或创建项目、会话的建议入口。展示建议本身不会创建目标或执行新任务。',
  'session.continuation': '会展示可继续讨论的会话入口，不会自动跳转、创建会话或发送任务。',
  'session.attachment.read': '附件内容会提供给智能体用于当前任务，不会修改或删除原附件。',
  'session.delegate':
    '会启动协作子任务，可能调用模型和工具并产生用量。子任务沿用当前任务的权限上限，不是接管任意已有会话。',
  'session.delegations': '会读取已分派任务的执行状态和结果，不会创建新的子任务或改变它们的状态。',
  'session.evidence.read': '历史操作中仍有权查看的结果会提供给智能体，不会重新执行这些操作。',
  'session.model.embed':
    '输入内容会发送给所选模型服务，并可能产生模型用量；返回的向量可用于检索和相似度比较。',
  'session.model.media': '文本、图片或音频等输入会交给所选模型服务处理，可能产生费用和新附件。',
  'session.prompt': '在会话中展示待回答的问题或选项。',
  'session.question': '任务可能等待你的答复后继续；提问本身不执行所询问的操作。',
  'session.resource.link': '会将已有资料的指定版本关联到当前会话，供后续任务引用，不会改写原资料。',
  'session.resource.read': '关联资料中的获准内容会提供给智能体，不会改变资料的版本或权限。',
  'session.surface.publish': '会在当前会话增加交互界面，可能包含来自任务的文字、图表或操作入口。',
  'session.title': '会更新当前会话的自动名称，不会覆盖人工或管理功能已经设置的名称。',
  'session.office':
    '读取的文档内容会进入任务；编辑操作会改变相应文档，仍按文档版本和编辑范围检查。',
  'project.files.list': '会读取文件名称和目录结构，不会读取所有文件正文或修改文件。',
  'project.files.read': '选中文件的内容会提供给智能体，不会改写文件。',
  'project.files.glob': '仅向智能体返回当前项目内匹配的文件路径。',
  'project.files.search': '匹配的文件位置和内容片段会提供给智能体，不会修改文件。',
  'project.files.write': '会创建或改写指定文件，可能覆盖原有内容；写入仍受文件范围和版本检查约束。',
  'project.files.edit':
    '会把修改应用到指定文件，文件内容会随之改变；不符合预期的原始内容不能被静默覆盖。',
  'project.files.remove':
    '会删除指定项目文件，可能影响依赖它的代码或资料。未保存到版本历史的内容可能无法恢复。',
  'project.process.run':
    '命令可能创建、修改或删除文件，启动进程或访问网络，具体影响取决于执行的命令；也会占用计算资源。',
  'project.git.commit':
    '会在项目的本地版本历史中新增提交，保存选定变更；提交本身不等于推送到远端。',
  'project.git.diff': '会读取修改前后的差异，不会改变工作区或版本历史。',
  'project.git.log': '会读取已有版本提交的信息，不会修改历史记录。',
  'project.git.status': '会读取文件的修改和暂存状态，不会暂存或提交代码。',
  'project.material.read': '可访问的项目参考资料会提供给智能体，不会改动原始资料。',
  'project.sessions.search':
    '会读取项目内相关会话的匹配信息或内容片段，不会继续执行那些会话的任务。',
  'memory.read': '获准读取的记忆会用于当前回答和决策，不会改变已保存的记忆。',
  'memory.write': '会保存或更新记忆，并可能影响后续任务的理解和回答。',
  'web.search': '查询词会发送给搜索服务，返回的网页信息会用于任务；不会替你登录或修改网站。',
  'web.fetch': '会向目标网站发起读取请求，并将可读取的页面内容提供给智能体。',
  'research.fetch': '会请求相关网页并读取资料，网址和请求可能被网站记录。',
  'report.html': '会生成新的网页报告供查看，报告内容来自任务所使用的资料和分析。',
  'automation.catalog': '查看当前用户可用于定时任务的智能体和插件方案。',
  'automation.create':
    '会保存定时任务，之后可按设定时间自动执行并产生模型、工具和存储用量。执行时仍检查各项操作的权限。',
  'automation.list': '会读取现有定时任务的信息，不会更改执行时间或启停任务。',
  'skill.read': '技能说明会进入当前任务，帮助智能体选择步骤；读取本身不会安装、修改或执行技能。'
};
const officeImpacts: Record<string, string> = {
  capabilities: '会读取支持的文档格式与操作说明，不会打开或修改文档。',
  compose: '会组织待写入的文档内容，可能产生新的内容结构；不表示修改已经应用到现有文档。',
  confirm: '确认后，待处理的文档修改方案可以按原有流程应用，可能改变文档内容。',
  create: '会新增文档、表格或演示文稿，并占用存储空间。',
  export: '会生成一份可下载的导出文件，不会自动发送给其他人。',
  generatepage: '会生成指定页面的内容，可能调用模型并产生用量。',
  inspect: '文档正文、表格或结构信息会提供给智能体，不会直接改动文档。',
  listproposals: '会读取已有修改方案及状态，不会批准或应用方案。',
  open: '会打开指定文档以便查看或后续处理，打开本身不会改写文档。',
  propose: '会新增文档修改建议，建议尚不等于已修改原文。',
  reject: '会拒绝指定修改建议，使其不再按该方案应用到文档。',
  render: '会生成页面预览，可能产生预览文件，不会改变原文档的内容。',
  startgeneration: '会开始文档生成工作，可能调用模型、产生用量并创建文档内容。',
  transact: '会实际修改指定文档内容，并形成新的版本；版本冲突时不能直接覆盖。',
  undo: '会撤销符合条件的文档修改，当前内容会随之变化。',
  updateoutline: '会改变文档的大纲或章节安排，影响后续内容组织和生成。'
};
for (const [operation, impact] of Object.entries(officeImpacts))
  impacts[`office.${operation}`] = impact;
const skillImpacts: Record<string, string> = {
  create_candidate: '会新增一个待评测版本，不会直接替换已发布技能。',
  create_evaluation_suite: '会保存新的评测任务和判断要求，供后续评测使用。',
  create_skill: '会新增技能记录和编写起点，不代表技能已经发布。',
  evaluate_candidate: '会执行评测并保存报告，可能调用模型、运行工具并产生用量。',
  get_candidate: '会读取候选版本内容和状态，不会执行评测或发布版本。',
  get_evaluation_suite: '会读取评测任务和要求，不会启动评测。',
  get_optimization_report: '会读取已有优化结果，不会重新启动优化。',
  get_skill: '会读取技能基本信息，不会修改或执行技能。',
  get_skill_draft: '会读取尚未发布的草稿内容，不会将它发布或启用。',
  get_skill_revision: '会读取指定历史版本，不会回退当前版本。',
  list_evaluation_reports: '会读取已有评测结果，不会重新执行评测。',
  list_skills: '会读取可管理技能的目录，不会安装或启用其中的技能。',
  optimize_skill: '会启动优化任务，可能产生新的候选版本、评测记录及模型和工具用量。',
  request_skill_upgrade: '会产生版本升级请求，按原有确认流程处理，不代表新版本已经生效。',
  save_skill_draft: '会保存技能草稿的修改，已发布版本不会因此自动改变。',
  update_skill: '会修改技能的基本信息，后续查找和管理会看到更新后的内容。'
};
for (const [operation, impact] of Object.entries(skillImpacts))
  impacts[`skills-admin.${operation}`] = impact;
for (const kind of ['agent', 'skill']) {
  const label = kind === 'agent' ? '智能体' : '技能';
  for (const [operation, impact] of Object.entries({
    catalog: `会读取创建${label}可用的资源，不会自动创建或发布。`,
    create: `会保存${label}创建草稿，不会直接发布。`,
    prepare_publication: `会准备发布确认信息，不表示${label}已经发布。`,
    read: `会读取${label}创建进度和已有结果，不会重新执行创建。`,
    record_requirements: `会保存${label}的创建要求，影响后续草稿和测试。`,
    revise: `会改变${label}创建草稿，后续测试将使用修改后的内容。`,
    test: `会运行${label}草稿测试并产生结果，可能消耗模型或工具用量，测试通过不等于已经发布。`
  }))
    impacts[`${kind}_creator_${operation}`] = impact;
  for (const [operation, impact] of Object.entries({
    catalog: `会读取${label}优化可用的资源，不会启动优化。`,
    configure: `会保存${label}优化目标和执行条件，影响后续优化任务。`,
    read: `会读取${label}优化进度和已有结果，不会重新执行优化。`,
    record_requirements: `会保存希望${label}改善的要求，供后续优化使用。`
  }))
    impacts[`${kind}_optimize_${operation}`] = impact;
}
for (const kind of ['agent', 'workflow']) {
  const label = kind === 'agent' ? '智能体' : '工作流';
  for (const [operation, impact] of Object.entries({
    list: `会读取可管理${label}的目录，不会创建或运行它们。`,
    read: `会读取${label}的配置和草稿内容，不会修改或执行。`,
    create: `会新增${label}草稿，保存后不会自动发布或运行。`,
    update_draft: `会改变${label}草稿，保存时检查版本，避免覆盖其他修改。`,
    validate: `会检查${label}草稿并返回问题，不会发布或启动正式任务。`
  }))
    impacts[`${kind}-authoring.${operation}`] = impact;
}

export function capabilityDetails(capability: CapabilityItem) {
  const specific = details[capability.id];
  if (specific) return { description: specific[0], impact: specific[1] };
  // Owners supply the concise operation purpose for both built-ins and plugins.
  const purpose = assetDisplayView(capability).description.replace(
    /^(让智能体|帮助智能体|智能体可以)/u,
    ''
  );
  return {
    description: purpose,
    impact:
      impacts[capability.id] ??
      (capability.sideEffect === 'none'
        ? '读取到的信息会提供给智能体用于任务。这项操作不会直接修改来源数据。'
        : '这项操作可能改变所连接服务中的数据或启动处理任务。具体影响以该工具提供方的说明和实际操作为准。')
  };
}
