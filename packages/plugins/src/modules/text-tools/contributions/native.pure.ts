import type { PureOperation } from '../../../composition/slots/native.pure.js';
import {
  TEXT_TOOL_NAME,
  TEXT_ENTRY_ID,
  TEXT_PACKAGE_NAME,
  TEXT_PACKAGE_KEY,
  TEXT_PACKAGE_VERSION,
  inputSchema,
  operationDescription,
  displayName,
  matchesPackage,
  overlay,
  fields,
  defaultValues
} from '../capabilities/native.normalization.js';

const adapter: PureOperation = {
  packageName: TEXT_PACKAGE_NAME,
  packageKey: TEXT_PACKAGE_KEY,
  version: TEXT_PACKAGE_VERSION,
  operation: TEXT_TOOL_NAME,
  entryId: TEXT_ENTRY_ID,
  inputSchema,
  displayName,
  matchesPackage,
  description: operationDescription,
  summary: '原生 Cordis 插件，按安装配置规范化 Unicode、空白和大小写。',
  arguments(input) {
    const text = input['text'];
    return Object.keys(input).length === 1 && typeof text === 'string' && text.length <= 100000
      ? { text }
      : null;
  },
  configuration(asset) {
    const entries = overlay.safeParse(asset);
    return entries.success ? { ...defaultValues, ...entries.data[0]?.config } : null;
  },
  configure(values) {
    return fields.safeParse(values).data ?? null;
  }
};
export default { order: 0, value: adapter };
