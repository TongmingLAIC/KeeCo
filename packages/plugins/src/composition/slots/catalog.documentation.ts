export type DocumentationRoot = 'catalog' | 'module' | 'workspace' | { module: string };

export interface DocumentationGuide {
  root: DocumentationRoot;
  englishRoot?: DocumentationRoot;
  files: readonly { path: string; title: string }[];
}

export interface DocumentationEntry {
  key: string;
  aliases?: readonly string[];
  numberedAliases?: readonly string[];
  guide?: DocumentationGuide;
  usage?: DocumentationGuide;
}

export function skillGuide(skills: readonly string[], overview = false): DocumentationGuide {
  return {
    root: 'module',
    files: [
      { path: 'README.md', title: '插件说明' },
      { path: 'configuration.md', title: '配置逻辑与表单' },
      ...(overview ? [{ path: 'skills/README.md', title: '技能指令' }] : []),
      ...skills.map((skill) => ({ path: `skills/${skill}/SKILL.md`, title: '技能指令' }))
    ]
  };
}
