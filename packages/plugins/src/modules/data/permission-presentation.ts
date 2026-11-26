import type { DataApplicationPermission } from './application.js';

/** Authorization copy for people; model instructions remain in the tool descriptions. */
export const dataPermissionDescriptions: Record<DataApplicationPermission, string> = {
  'data.addText': '将指定文本保存为本机资料，并接入 DataMind。',
  'data.import.records': '将指定的结构化记录保存为本机资料，并接入 DataMind。',
  'data.methods.search': '查找自己已保存的方法名称和说明。',
  'data.methods.read': '读取自己已保存方法的内容；不会因此启用技能或增加工具权限。',
  'data.directory.sync':
    '检查并接入指定项目目录的资料变化，撤回已删除文件的接入记录；不修改原文件，数据版本需另行发布。',
  'data.index.status': '查看指定资料的索引进度、覆盖范围和模型配置。',
  'data.index.remove': '删除指定资料和模型配置的检索索引；不删除原文，可重新建立。',
  'data.index': '使用已配置且获准的模型建立资料检索索引，可能产生模型费用。',
  'data.search.semantic':
    '使用已配置且获准的模型检索资料内容，可能产生模型费用；结果受索引覆盖范围限制。',
  'data.graph.replace': '保存或替换指定资料提取的实体关系；不修改原资料。',
  'data.graph.forget': '撤回指定资料提供的关系记录；保留其他来源支持的关系和原资料。',
  'data.sql': '对有权读取的已接入表格执行只读查询和统计。',
  'data.sources': '查看并查找有权访问的已接入资料及其版本信息。',
  'data.read': '读取有权访问的已接入资料原文及对应位置。',
  'data.search': '按关键词检索有权访问的已接入资料。',
  'data.table.describe': '查看有权访问的表格字段和结构。',
  'data.table.rows': '读取有权访问的表格记录。',
  'data.graph.schema': '查看有权访问的实体和关系类型。',
  'data.graph.entities': '查找有权访问的实体及其来源依据。',
  'data.graph.traverse': '沿已接入的关系查找关联实体和来源依据。',
  'data.workspace.prepare':
    '准备包含所选资料的数据版本；未选中的旧资料会从新版本移除，原文件保留。',
  'data.build.status': '查看数据构建的状态和发布结果。',
  'data.build.verify': '核对构建中的资料内容、版本和当前读取权限。',
  'data.build.freeze': '固定已核验构建的内容；原资料后续更新不改变此构建，发布时仍检查权限。',
  'data.build.abort': '废弃未发布的数据构建并释放保留引用；不删除已发布版本。',
  'data.workspace.export':
    '将有权读取的数据版本导出为本机文件，包含文档、表格和关系；不包含记忆、技能或模型缓存。',
  'data.workspace.export.release': '释放导出对原版本和导出文件的保留引用；不会直接删除文件。',
  'data.workspace.restore': '从自己的导出文件恢复数据构建；需另行发布，不直接替换当前版本。',
  'data.workspace.publish': '将已准备的数据构建发布为当前集合版本；发布前仍核对来源和权限。',
  'data.workspace.history': '查看当前数据集合的发布和清理历史；历史版本不延续已撤销的读取权限。',
  'data.workspace.rollback': '将数据集合切回仍保留的历史版本；不改变已开始读取的版本。',
  'data.workspace.protect': '设置或取消数据版本保护；受保护版本不会被历史清理删除。',
  'data.workspace.retention': '调整数据历史的保留策略；不会立即删除历史。',
  'data.workspace.collect':
    '预览或执行历史清理，删除不再保留的版本及无引用数据；保留当前、受保护和正在读取的版本，不删除原文件。',
  'data.read.begin': '在本次读取中固定一个已发布版本，并在读取期间保留该版本。',
  'data.read.close': '结束固定版本的读取并释放保留引用；不直接删除数据。',
  'data.collection.create': '创建自己的数据集合；不会因此取得集合中原资料的读取权限。',
  'data.collection.list': '查看自己创建的数据集合。',
  'data.status': '查看当前已接入的资料及其来源信息。',
  'data.remove': '撤回指定资料的当前接入记录和派生关系；不删除原文件或已发布版本。',
  'data.ingest': '接入指定的会话附件、文档或项目文件用于分析；读取仍受原资料权限约束。',
  'data.query': '分析有权读取的已接入资料并生成引用和计算结果；使用获准模型时可能产生费用。'
};
