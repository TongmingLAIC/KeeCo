import type { WebSkillSourceProvider } from '../../../composition/slots/web.skill-source.js';

// The linked publisher has a separate identity and origin policy. Never treat it as a generic token source.
const value: WebSkillSourceProvider = ({ skillHub }) =>
  (skillHub?.sources ?? []).flatMap(({ publishOrigin, ...source }) =>
    source.key === 'community' ? [] : [{ ...source, ...(publishOrigin ? { publishOrigin } : {}) }]
  );
export default { order: 1, value };
