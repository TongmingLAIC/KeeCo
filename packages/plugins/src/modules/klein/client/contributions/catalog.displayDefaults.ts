export const operationLabels: Record<string, string> = {
  'klein.inspect': '查看项目',
  'klein.draft': '任务图草稿',
  'klein.observe': '采集页面证据',
  'klein.validate': '校验任务图',
  'klein.compile': '编译插件',
  'klein.rehearse': '演练',
  'klein.install': '安装插件',
  run_workflow: '正式运行'
};

export default { value: { klein: { operations: operationLabels } } };
