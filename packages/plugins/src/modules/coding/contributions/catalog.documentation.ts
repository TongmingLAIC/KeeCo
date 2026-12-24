import {
  skillGuide,
  type DocumentationEntry
} from '../../../composition/slots/catalog.documentation.js';

export default {
  order: 40,
  value: [
    {
      key: 'coding',
      guide: skillGuide([
        'coding-requirements',
        'coding-development',
        'coding-git',
        'coding-review'
      ]),
      usage: { root: 'module', files: [{ path: 'docs/overview.md', title: '使用说明' }] }
    }
  ] satisfies DocumentationEntry[]
};
