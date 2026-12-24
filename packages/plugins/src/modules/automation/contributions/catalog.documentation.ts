import {
  skillGuide,
  type DocumentationEntry
} from '../../../composition/slots/catalog.documentation.js';

export default {
  order: 50,
  value: [
    {
      key: 'automation',
      aliases: ['automation-skills', 'automation-creator'],
      guide: { ...skillGuide(['automation-tasks']), root: 'workspace', englishRoot: 'catalog' },
      usage: { root: 'catalog', files: [{ path: 'usage.md', title: '使用说明' }] }
    }
  ] satisfies DocumentationEntry[]
};
