import type { DocumentRuntime } from '../../../composition/slots/document.runtime.js';
import { builtinTemplateManifest } from '@keeco/office';
import {
  officeRegistration,
  localOfficeRegistration
} from '../capabilities/office.registration.js';
import { officeBuiltinTools } from '../tools.js';
import { createLocalOfficeUseTool } from '../session-tool-local.js';
import { createOfficeUseTarget } from '../session-tool.js';
import { createOfficePluginExecutorForHost } from '../executor.js';
import { FirstPartyOfficeCatalog } from '../host/catalog.js';
import {
  localTemplateBlobs,
  localOfficeTemplateCatalog,
  membershipVisibleTenants
} from '../template-catalog.js';
const value: DocumentRuntime = {
  register: officeRegistration,
  local: localOfficeRegistration,
  target: createOfficeUseTarget,
  bind: createOfficePluginExecutorForHost,
  templates(db, files) {
    const blobs = localTemplateBlobs(db, files);
    return {
      blobs,
      catalog: localOfficeTemplateCatalog(
        db,
        blobs,
        membershipVisibleTenants(
          async (sql, params) =>
            (await db.query(sql, params as never[])).rows as Record<string, unknown>[],
          'sqlite'
        ),
        builtinTemplateManifest
      )
    };
  },
  tools: (host, engine, invoke, authorize) => [
    ...officeBuiltinTools(host, authorize),
    createLocalOfficeUseTool(engine, invoke, authorize)
  ],
  catalog: (platform, executor, active) =>
    new FirstPartyOfficeCatalog(platform, executor, null, active)
};
export default { order: 0, value };
