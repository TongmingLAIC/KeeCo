export const operationLabels: Record<string, string> = {
  'appweave.capture': '网站录制',
  'appweave.database.probe': '只读结构探查',
  'appweave.database.import': '导入数据库结构',
  'appweave.context.prepare': '提取业务概念',
  'appweave.semantic.prepare': '实体映射',
  'appweave.skills.prepare': '技能开发',
  'appweave.tasks.list': '协作任务',
  'appweave.task.inspect': '查看任务',
  'appweave.task.read': '读取任务材料',
  'appweave.task.write': '提交任务材料',
  'appweave.task.collect': '收卷',
  'appweave.task.cancel': '取消任务',
  'appweave.evidence.read': '调用证据',
  'appweave.skills.export': '导出技能',
  'appweave.skills.install': '安装技能'
};

export default {
  value: { appweave: { operations: { 'appweave.setup': '准备可用工具', ...operationLabels } } }
};
