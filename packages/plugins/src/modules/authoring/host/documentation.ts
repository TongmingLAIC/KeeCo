import type { DocumentationEntry } from '../../../composition/slots/catalog.documentation.js';

export function authoringDocumentation({ name }: { name: string }): DocumentationEntry {
  const key = name.slice(name.lastIndexOf('/') + 1);
  const root = { module: 'authoring' };
  const references = [
    { path: `skills/${key}/references/workflow.md`, title: '工作流程与结果解读' },
    { path: `skills/${key}/references/limits.md`, title: '权限、预算与限制' }
  ];
  return {
    key,
    guide: {
      root,
      files: [
        { path: 'README.md', title: '插件说明' },
        { path: `skills/${key}/SKILL.md`, title: '技能指令' },
        ...references,
        { path: 'keeco.yaml', title: '插件清单' },
        { path: 'plugin.json', title: 'Agent Plugins' },
        { path: 'configuration.md', title: '配置逻辑与表单' }
      ]
    },
    usage: {
      root,
      files: [
        { path: 'README.md', title: '使用说明' },
        ...references,
        { path: 'configuration.md', title: '任务设置' }
      ]
    }
  };
}
