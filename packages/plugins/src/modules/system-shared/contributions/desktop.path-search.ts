import type { DesktopPathSearch } from '../../../composition/slots/desktop.path-search.js';
import { localPathSearchGuidance } from '../desktop-files.js';
import { localPathSearchAccess, localPathSearchTool } from '../local-path-search.js';

const value: DesktopPathSearch = {
  guidance: localPathSearchGuidance,
  access: localPathSearchAccess,
  tool: localPathSearchTool
};
export default { order: 0, value };
