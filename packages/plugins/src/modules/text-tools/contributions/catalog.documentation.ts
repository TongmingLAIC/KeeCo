import type { DocumentationEntry } from '../../../composition/slots/catalog.documentation.js';

export default {
  order: 70,
  value: [
    {
      key: 'text-tools',
      usage: { root: 'catalog', files: [{ path: 'usage.md', title: '使用说明' }] }
    }
  ] satisfies DocumentationEntry[]
};
