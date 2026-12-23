import {
  skillGuide,
  type DocumentationEntry
} from '../../../composition/slots/catalog.documentation.js';

export default {
  order: 30,
  value: [
    {
      key: 'meeting',
      guide: skillGuide(
        ['meeting-review', 'meeting-requirements', 'meeting-issues', 'meeting-actions'],
        true
      ),
      usage: { root: 'module', files: [{ path: 'docs/overview.md', title: '使用说明' }] }
    }
  ] satisfies DocumentationEntry[]
};
