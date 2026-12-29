import {
  type AssetI18n,
  type PluginCatalogTags,
  type PluginDeclaration,
  parseResourceIcon,
  packageIconSource,
  componentAssetLocalization,
  storedBuiltinPackageName,
  documentAssetLocalization,
  releasePluginDirectoryMetadata,
  pluginClientMembers,
  pluginPublicActions,
  releasePluginDeclaration,
  UnsupportedManifestPluginDeclaration
} from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { standardPluginFailure } from '../plugins/catalog/standardFailure';

type Format = 'agent-plugins' | 'bundle' | 'skill' | 'keeco-manifest';

/** Server-side package diagnostics are English; name each known finding in the UI language. */
const DIAGNOSTIC_MESSAGE_LABELS: Record<string, string> = {
  'Unknown top-level field ignored': '未知顶层字段，已忽略',
  'Non-object extensions ignored': 'extensions 不是对象，已忽略',
  'Invalid display translations; standard fields remain available': '展示翻译无效，仍保留标准字段',
  'Extension namespaces preserved without execution or authority':
    '扩展命名空间已保留，但不授予执行权限',
  'Manifest rejected before component discovery': '清单未通过校验',
  'Skills disabled: expected contained directory': '技能目录位置无效，未读取技能',
  'MCP disabled: expected contained regular file': 'mcp.json 位置无效，未读取 MCP 服务',
  'MCP configuration must be UTF-8 JSON': 'MCP 配置必须使用 UTF-8 JSON',
  'Invalid MCP root configuration; MCP disabled': 'MCP 根配置无效，已停用 MCP',
  'SKILL.md must be UTF-8': 'SKILL.md 必须使用 UTF-8 编码',
  'SKILL.md requires YAML frontmatter': 'SKILL.md 缺少 YAML frontmatter',
  'Invalid SKILL.md YAML': 'SKILL.md 的 YAML 无效',
  'Invalid SKILL.md YAML aliases': 'SKILL.md 的 YAML 别名无效',
  'Skill frontmatter must be a mapping': '技能 frontmatter 必须是映射结构',
  'Skill name must match its directory and naming constraints':
    '技能名称需要与目录名一致并符合命名规则',
  'Invalid skill description': '技能描述无效',
  'Invalid skill license': '技能 license 字段无效',
  'Invalid skill allowed-tools': '技能 allowed-tools 字段无效',
  'Invalid skill compatibility': '技能 compatibility 字段无效',
  'Skill metadata must map strings to strings': '技能 metadata 必须是字符串映射',
  'Unknown server field': 'MCP 服务包含未知字段',
  'Invalid plugin-relative path': '插件相对路径无效',
  'Package path escapes root': '包内路径超出根目录',
  'Invalid package path': '包内路径无效',
  'MCP server must be an object': 'MCP 服务必须是对象',
  'Command must be one executable token': 'command 必须是单个可执行名称',
  'Command must name a file': 'command 必须指向文件',
  'Command must be a bare name or plugin-relative path': 'command 必须是裸名称或插件相对路径',
  'Invalid args': 'args 无效',
  'Invalid or reserved environment entry': '环境变量项无效或使用了保留名称',
  'Invalid cwd': 'cwd 无效',
  'Invalid cwd base': 'cwd 基准目录无效',
  'Invalid MCP URL': 'MCP URL 无效',
  'MCP URL must not contain credentials or fragments': 'MCP URL 不能包含凭据或片段',
  'Non-loopback MCP requires HTTPS': '非本机 MCP 必须使用 HTTPS',
  'Invalid headers': 'headers 无效',
  'Duplicate case-insensitive header': '存在仅大小写不同的重复请求头',
  'Invalid HTTP header': 'HTTP 请求头无效',
  'Unsupported MCP transport': '不支持的 MCP 传输类型'
};
const DIAGNOSTIC_CODE_LABELS: Record<string, string> = {
  invalid_skill: '技能文件无效',
  invalid_mcp_server: 'MCP 服务配置无效',
  invalid_mcp: 'MCP 配置无效，已停用 MCP',
  invalid_skills_location: '技能目录位置无效，未读取技能',
  invalid_mcp_location: 'mcp.json 位置无效，未读取 MCP 服务'
};
const TARGET_WARNING_LABELS: Record<string, string> = {
  运行时要求需要可执行安装包: '运行时要求需要可执行安装包，当前仅支持静态预览。',
  'Agent Plugins 格式无法表示此原生安装包': 'Agent Plugins 格式无法表示此原生安装包。'
};
function pluginDiagnosticMessage(code: string, message: string) {
  const text = message.trim();
  if (/^\p{Script=Han}/u.test(text)) return copy(text);
  const label = DIAGNOSTIC_MESSAGE_LABELS[text] ?? DIAGNOSTIC_CODE_LABELS[code];
  return copy(label ?? '插件包存在需要核对的内容。');
}

/** Package parsers report English messages; name known failures in the UI language. */
const PARSE_MESSAGE_LABELS: Record<string, string> = {
  'invalid SemVer range': '版本范围格式无效',
  'invalid operation version': '操作版本格式无效',
  'invalid manifest URL': '清单地址无效',
  'expected a canonical plugin manifest URL': '清单地址必须是规范的插件清单地址',
  'expected a unique integer order': 'order 必须是唯一整数',
  'expected a string key': '键必须是字符串',
  'expected a fixed endpoint path': '端点路径必须是固定路径',
  'expected a package-relative JavaScript file': '适配器模块必须是包内 JavaScript 文件',
  'expected JavaScript source': '模块必须是 JavaScript 源码',
  'expected an extension adapter': '扩展路由需要声明适配器',
  'expected a transport adapter and manual discovery': '服务需要传输适配器与手动发现',
  'expected a polling-capable route': '轮询路由不支持该配置',
  'expected a schema for each model.* operation': '每个模型操作都需要声明结构',
  'expected openai.models on the openai.chat endpoint': 'openai.chat 端点需要声明 openai.models',
  'expected video paths only for video.generations': '视频路径只能用于 video.generations',
  'expected a SemVer operation version': '操作版本必须是 SemVer',
  'expected an endpoint URL without credentials, query or fragment':
    '端点地址不能包含凭据、查询参数或片段',
  'expected aliases on the declared endpoint origin': '别名必须与声明的端点同源',
  'model.extension belongs to services.extension': '模型扩展应声明在 services.extension 下',
  'only a contained Skill can use a native host entry': '只有被包含的技能可以使用原生宿主入口',
  'only extension routes declare operation schemas': '只有扩展路由可以声明操作结构',
  'only language routes declare parameter profiles': '只有语言路由可以声明参数配置',
  'only language routes support streaming': '只有语言路由支持流式响应',
  'only Skill and Mcp have external component names': '只有 Skill 和 Mcp 支持外部组件名',
  'ownership cycle': '资源包含关系存在循环',
  'publication settings belong to the root': '发布设置只能声明在根资源上',
  'resource must be a finite document within the nesting and size limits': '清单超出嵌套或大小限制',
  'too many resource documents': '资源文档数量超出上限',
  'manifest exceeds the 2 MiB limit': '清单超过 2 MiB 上限',
  'unexpected transport for this service': '服务传输类型不受支持',
  'adapter exceeds the 64 KiB limit': '适配器超过 64 KiB 上限',
  'credential is not declared for the query endpoint': '查询端点未声明该凭据',
  'invalid account operation or conflicting alias': '账号操作无效或别名冲突',
  'invalid language tag': '语言标签无效',
  'a model service requires a release version': '模型服务必须声明发行版本',
  'declare one SemVer release version on the root resource': '根资源必须声明一个 SemVer 发行版本',
  'declare dependencies on the root resource': '依赖只能声明在根资源上',
  'declare runtime requirements on the root resource': '运行时要求只能声明在根资源上',
  'ambiguous short reference; select a local or external member explicitly':
    '引用存在歧义，请显式指定本地或外部成员',
  'duplicate resource': '资源重复',
  'Invalid package path': '包内路径无效',
  'Invalid package inventory': '包内文件清单无效',
  'File is also a directory': '文件与目录同名',
  'Invalid conversation Agent definition': '智能体定义无效',
  'Choose one Cordis patch source: keeco.yaml or package.json':
    '只能在 keeco.yaml 或 package.json 中选择一处 Cordis patch 来源',
  'Duplicate external Bundle declaration': '外部 Bundle 声明重复',
  'Missing generated Bundle declaration': '缺少生成的 Bundle 声明',
  'Generated Cordis patch differs from keeco.yaml': '生成的 Cordis patch 与 keeco.yaml 不一致',
  'Invalid Bundle file inventory': 'Bundle 文件清单无效',
  'Bundle exceeds acquisition limits': 'Bundle 超出获取上限',
  'Bundle package.json is missing': 'Bundle 缺少 package.json',
  'Named and versioned Bundle/Profile metadata is required': 'Bundle 需要名称与版本元数据',
  'Build and review a KeeCo target before installation': '请先构建并审阅 KeeCo 宿主目标',
  'Select a single browser contract': '浏览器契约只能选择一种',
  'Bundle browser read catalog is missing': 'Bundle 缺少浏览器读取目录',
  'Plugin members require a native web client': '插件成员需要原生 Web 客户端',
  'Unsupported Client platform': '不支持的客户端平台',
  'Client export is missing or needs a build': '客户端入口缺失或需要构建',
  'Invalid package resource limit': '包资源上限无效',
  'Missing SKILL.md': '缺少 SKILL.md',
  'Invalid SKILL.md': 'SKILL.md 无效',
  'Invalid skill directory': '技能目录无效',
  'Package file count exceeded': '文件数量超出上限',
  'Package files require named Uint8Array bytes': '包文件内容无效',
  'Duplicate package path': '包内路径重复',
  'Package file size exceeded': '单个文件大小超出上限',
  'Package total size exceeded': '包总大小超出上限',
  'Duplicate package directory': '包内目录重复',
  'Directory count exceeded': '目录数量超出上限',
  'Invalid directory inventory': '目录清单无效',
  'File cannot also be a directory': '文件不能同时是目录',
  'Root plugin.json is missing or unreadable': '根目录缺少可读取的 plugin.json',
  'plugin.json must be UTF-8 JSON': 'plugin.json 必须使用 UTF-8 JSON',
  'plugin.json is not valid JSON': 'plugin.json 不是有效的 JSON',
  'plugin.json must contain an object': 'plugin.json 必须是对象',
  'Unsupported or missing Agent Plugins schema': '缺少或不支持 Agent Plugins schema',
  'Invalid Agent Plugins name': 'Agent Plugins 名称无效',
  'Invalid manifest keywords': '清单 keywords 无效',
  'Invalid manifest author': '清单 author 无效',
  'Manifest rejected before component discovery': '清单未通过校验',
  'SKILL.md must be UTF-8': 'SKILL.md 必须使用 UTF-8 编码',
  'SKILL.md requires YAML frontmatter': 'SKILL.md 缺少 YAML frontmatter',
  'Invalid SKILL.md YAML': 'SKILL.md 的 YAML 无效',
  'Invalid SKILL.md YAML aliases': 'SKILL.md 的 YAML 别名无效',
  'Skill frontmatter must be a mapping': '技能 frontmatter 必须是映射结构',
  'Skill name must match its directory and naming constraints':
    '技能名称需要与目录名一致并符合命名规则',
  'Invalid skill description': '技能描述无效',
  'Invalid skill compatibility': '技能 compatibility 字段无效',
  'Skill metadata must map strings to strings': '技能 metadata 必须是字符串映射',
  'Invalid skill invocation control': '技能调用控制字段无效',
  'Unknown server field': 'MCP 服务包含未知字段',
  'Invalid plugin-relative path': '插件相对路径无效',
  'Package path escapes root': '包内路径超出根目录',
  'MCP server must be an object': 'MCP 服务必须是对象',
  'Command must be one executable token': 'command 必须是单个可执行名称',
  'Command must name a file': 'command 必须指向文件',
  'Command must be a bare name or plugin-relative path': 'command 必须是裸名称或插件相对路径',
  'Invalid args': 'args 无效',
  'Invalid or reserved environment entry': '环境变量项无效或使用了保留名称',
  'Invalid cwd': 'cwd 无效',
  'Invalid cwd base': 'cwd 基准目录无效',
  'Invalid MCP URL': 'MCP URL 无效',
  'MCP URL must not contain credentials or fragments': 'MCP URL 不能包含凭据或片段',
  'Non-loopback MCP requires HTTPS': '非本机 MCP 必须使用 HTTPS',
  'Invalid headers': 'headers 无效',
  'Duplicate case-insensitive header': '存在仅大小写不同的重复请求头',
  'Invalid HTTP header': 'HTTP 请求头无效',
  'Unsupported MCP transport': '不支持的 MCP 传输类型',
  'MCP configuration must be UTF-8 JSON': 'MCP 配置必须使用 UTF-8 JSON',
  'Invalid MCP root configuration; MCP disabled': 'MCP 根配置无效，已停用 MCP',
  'Invalid plugin.json': 'plugin.json 无效',
  'A DSH target belongs to a named and versioned native Bundle':
    'DSH 目标需要带名称与版本的原生 Bundle',
  'A host-provided Skill requires a native Bundle': '宿主提供的技能需要原生 Bundle',
  'Agent Plugins publication name differs from the root resource':
    'Agent Plugins 发布名称与根资源不一致',
  'Agent Plugins publication requires a content target': 'Agent Plugins 发布需要内容目标',
  'plugin.json conflicts with the Agent Plugins publication':
    'plugin.json 与 Agent Plugins 发布冲突',
  'keeco.yaml already exists in the source package': '源包中已存在 keeco.yaml',
  'keeco.runtime.client.requires conflicts with keeco.yaml':
    'keeco.runtime.client.requires 与 keeco.yaml 冲突',
  'Portable export failed reparse validation': '导出内容未通过重新解析校验',
  trusted_service_dependency_closure_invalid: '可信服务依赖关系无效',
  trusted_service_inventory_mismatch: '可信服务清单不一致'
};
const PARSE_MESSAGE_PREFIXES: readonly [string, string][] = [
  ['missing ', '缺少 {{v0}}'],
  ['unknown dependency ', '未知依赖 {{v0}}'],
  ['unknown connection ', '未知连接 {{v0}}'],
  ['unknown credential ', '未知凭据 {{v0}}'],
  ['unknown endpoint ', '未知端点 {{v0}}'],
  ['unknown operation ', '未知操作 {{v0}}'],
  ['unknown public action ', '未知公开操作 {{v0}}'],
  ['unknown scope ', '未知权限范围 {{v0}}'],
  ['already owned by ', '已被以下资源包含：{{v0}}'],
  ['duplicate language ', '语言重复：{{v0}}'],
  ['expected one root resource, found ', '必须恰好声明一个根资源，实际找到 {{v0}}'],
  ['Invalid package path: ', '包内路径无效：{{v0}}'],
  ['Invalid package inventory: ', '包内文件清单无效：{{v0}}'],
  ['File is also a directory: ', '文件与目录同名：{{v0}}'],
  ['Missing package file: ', '缺少包内文件：{{v0}}'],
  ['Expected a SKILL.md file at ', '技能入口必须是 SKILL.md：{{v0}}'],
  ['missing or invalid MCP service ', '缺少或无效的 MCP 服务 {{v0}}'],
  ['missing MCP asset ', '缺少 MCP 资源 {{v0}}'],
  ['Missing or duplicate Cordis entry id: ', 'Cordis 条目 id 缺失或重复：{{v0}}'],
  ['Duplicate effective Cordis entry: ', 'Cordis 条目重复：{{v0}}'],
  ['DSH target package.json is missing: ', 'DSH 目标缺少 package.json：{{v0}}'],
  ['metadata.icon: missing package file ', 'metadata.icon 缺少包内文件 {{v0}}'],
  ['metadata.documentation: missing package file ', 'metadata.documentation 缺少包内文件 {{v0}}'],
  ['unknown owned Cordis entry ', '未知的 Cordis 条目 {{v0}}'],
  ['Missing or invalid declared skill: ', '声明的技能缺失或无效：{{v0}}'],
  ['Missing or invalid declared MCP server: ', '声明的 MCP 服务缺失或无效：{{v0}}'],
  [
    'Declared MCP command or working directory is missing: ',
    '声明的 MCP 命令或工作目录缺失：{{v0}}'
  ],
  ['Invalid skill ', '技能字段无效：{{v0}}'],
  ['Invalid JSON Pointer: ', 'JSON Pointer 无效：{{v0}}'],
  ['Unresolved schema reference: ', '未解析的 schema 引用：{{v0}}'],
  ['Invalid resource namespace for ', '资源命名空间无效：{{v0}}'],
  ['缺少 ', '缺少 {{v0}}'],
  ['未知依赖 ', '未知依赖 {{v0}}'],
  ['未知连接 ', '未知连接 {{v0}}'],
  ['未知凭据 ', '未知凭据 {{v0}}'],
  ['未知端点 ', '未知端点 {{v0}}'],
  ['未知操作 ', '未知操作 {{v0}}'],
  ['未知公开操作 ', '未知公开操作 {{v0}}'],
  ['未知权限范围 ', '未知权限范围 {{v0}}'],
  ['未知身份 ', '未知身份 {{v0}}'],
  ['已被以下资源包含：', '已被以下资源包含：{{v0}}'],
  ['语言重复：', '语言重复：{{v0}}'],
  ['必须恰好声明一个根资源，实际找到 ', '必须恰好声明一个根资源，实际找到 {{v0}}'],
  ['包内路径无效：', '包内路径无效：{{v0}}'],
  ['包内文件清单无效：', '包内文件清单无效：{{v0}}'],
  ['文件与目录同名：', '文件与目录同名：{{v0}}'],
  ['缺少包内文件：', '缺少包内文件：{{v0}}'],
  ['技能入口必须是 SKILL.md：', '技能入口必须是 SKILL.md：{{v0}}'],
  ['缺少或无效的 MCP 服务 ', '缺少或无效的 MCP 服务 {{v0}}'],
  ['缺少 MCP 资源 ', '缺少 MCP 资源 {{v0}}'],
  ['Cordis 条目 id 缺失或重复：', 'Cordis 条目 id 缺失或重复：{{v0}}'],
  ['Cordis 条目重复：', 'Cordis 条目重复：{{v0}}'],
  ['DSH 目标缺少 package.json：', 'DSH 目标缺少 package.json：{{v0}}'],
  ['metadata.icon 缺少包内文件 ', 'metadata.icon 缺少包内文件 {{v0}}'],
  ['metadata.documentation 缺少包内文件 ', 'metadata.documentation 缺少包内文件 {{v0}}'],
  ['未知的 Cordis 条目 ', '未知的 Cordis 条目 {{v0}}'],
  ['声明的技能缺失或无效：', '声明的技能缺失或无效：{{v0}}'],
  ['声明的 MCP 服务缺失或无效：', '声明的 MCP 服务缺失或无效：{{v0}}'],
  ['声明的 MCP 命令或工作目录缺失：', '声明的 MCP 命令或工作目录缺失：{{v0}}'],
  ['技能字段无效：', '技能字段无效：{{v0}}'],
  ['JSON Pointer 无效：', 'JSON Pointer 无效：{{v0}}'],
  ['未解析的 schema 引用：', '未解析的 schema 引用：{{v0}}'],
  ['资源命名空间无效：', '资源命名空间无效：{{v0}}']
];
const PARSE_ERROR_FALLBACK = '清单内容无效，请检查 keeco.yaml。';

function parseDetailLabel(text: string): string | undefined {
  const direct = PARSE_MESSAGE_LABELS[text];
  if (direct) return copy(direct);
  const required = /^Instance does not have required property "(.+)"\.$/.exec(text);
  if (required) return copy('缺少必需字段 {{v0}}', { v0: required[1] });
  if (/^Instance .+$/.test(text)) return copy('清单字段不符合结构要求');
  const fieldType = /^Invalid manifest (.+) type$/.exec(text);
  if (fieldType) return copy('清单字段 {{v0}} 类型无效', { v0: fieldType[1] });
  for (const [prefix, label] of PARSE_MESSAGE_PREFIXES)
    if (text.startsWith(prefix)) return copy(label, { v0: text.slice(prefix.length).trim() });
  if (/^\p{Script=Han}/u.test(text)) return copy(text);
  return undefined;
}

function parseLocationLabel(location: string) {
  return location.replace(/^document (\d+)/, '文档 $1');
}

function localizeParseMessage(message: string): string {
  const text = message.trim();
  if (!text) return copy(PARSE_ERROR_FALLBACK);
  if (/^\p{Script=Han}/u.test(text)) return copy(text);
  const direct = parseDetailLabel(text);
  if (direct !== undefined) return direct;
  const dash = /^([^\n]+?) — ([\s\S]+)$/.exec(text);
  if (dash)
    return `${parseLocationLabel(dash[1]!.trim())} — ${parseDetailLabel(dash[2]!.trim()) ?? copy(PARSE_ERROR_FALLBACK)}`;
  const colon = /^([^\s:：]+)[:：] ([\s\S]+)$/.exec(text) ?? /^([^\s:：]+)：([\s\S]+)$/.exec(text);
  if (colon) {
    if (/^[A-Za-z]+Error$/.test(colon[1]!)) return copy('JSON 内容格式无效');
    return `${parseLocationLabel(colon[1]!)} — ${parseDetailLabel(colon[2]!.trim()) ?? copy('文件内容无效')}`;
  }
  if (/\p{Script=Han}/u.test(text)) return copy(text);
  return copy(PARSE_ERROR_FALLBACK);
}

type Member = {
  key?: string;
  icon?: string;
  name: string;
  description?: string;
  markdown?: string;
  dependency?: { alias: string; source: string };
  i18n?: AssetI18n;
};
export type PreviewGroup = { label: string; members: Member[] };
type PackageView = Member & {
  revision?: { packageKey: string; digest: string };
  name: string;
  description: string;
  publisher?: string;
  localizedTags?: PluginCatalogTags;
  version: string | null;
  groups: PreviewGroup[];
  warnings: string[];
  websiteHosts?: string[];
  assemblyOnly?: boolean;
  standaloneSkill?: boolean;
  /** The kind of the root resource in a keeco.yaml package. */
  rootKind?: string;
};
export type LocalPluginEntry = { path: string; content: Uint8Array };
type Entry = LocalPluginEntry;

function declaredWebsites(declaration?: PluginDeclaration) {
  if (declaration?.specVersion !== '1.1') return [];
  // Use only validated HTTPS origins. Never display authentication URLs or query parameters.
  const origins = (declaration.connections ?? []).flatMap((connection) =>
    'endpoints' in connection ? connection.endpoints.origins : []
  );
  for (const capability of declaration.capabilities) {
    for (const permission of capability.permissions) {
      if (permission.request) origins.push(permission.request.origin);
    }
  }
  return [...new Set(origins.map((origin) => new URL(origin).host))];
}

function publisher(manifest: Record<string, unknown>) {
  const author = manifest.author;
  if (typeof author === 'string') return author;
  if (author && typeof author === 'object' && 'name' in author && typeof author.name === 'string')
    return author.name;
  return undefined;
}

async function inspect(format: Format, files: Entry[]): Promise<PackageView> {
  const parsers = await import('@keeco/imports/local-preview');
  const groups: PreviewGroup[] = [];
  if (format === 'keeco-manifest') {
    const assembly = parsers.assembleManifestPackage(files);
    const { resource } = assembly;
    const iconSource = packageIconSource(files);
    function previewDisplay({ display }: NonNullable<ReturnType<typeof assembly.parts.get>>) {
      const { icon: reference, ...text } = display;
      const icon = parseResourceIcon(reference);
      const src = icon && iconSource(icon);
      return src ? { ...text, icon: src } : text;
    }
    const rootDisplay = previewDisplay(assembly.parts.get(assembly.root)!);
    const labels = {
      Plugin: '插件',
      Agent: '智能体',
      Workflow: '工作流',
      Skill: '技能',
      Mcp: 'MCP 服务'
    };
    for (const [kind, label] of Object.entries(labels)) {
      const members = [...assembly.parts]
        .filter(([, p]) => p.resource.kind === kind && p.owner !== null)
        .map(([key, p]) => ({
          ...previewDisplay(p),
          key
        }));
      if (members.length) groups.push({ label, members });
    }
    const deps = Object.entries(resource.spec.dependencies ?? {}).map(([alias, d]) => ({
      key: alias,
      name: d.package ?? alias,
      description: [d.manifest, d.version].filter(Boolean).join(' · '),
      ...(d.manifest ? { dependency: { alias, source: d.manifest } } : {})
    }));
    if (deps.length) groups.push({ label: '依赖插件', members: deps });
    const operations = [...assembly.parts.values()].flatMap((part) =>
      'contract' in part.asset && part.asset.contract
        ? part.asset.contract.capabilities
            .filter((operation) => operation.kind === 'tool')
            .map((operation) => ({
              name: String(operation.title),
              description: String(operation.description)
            }))
        : []
    );
    if (operations.length) groups.push({ label: '功能', members: operations });
    try {
      const supply = parsers.manifestPackageSupply(files, assembly);
      return {
        ...rootDisplay,
        websiteHosts: declaredWebsites(releasePluginDeclaration(supply)),
        revision: { packageKey: supply.packageKey, digest: supply.digest },
        version: supply.originalVersion,
        groups,
        warnings: [],
        standaloneSkill: resource.kind === 'Skill' && supply.format !== 'keeco-manifest',
        rootKind: resource.kind
      };
    } catch (cause) {
      if (!(cause instanceof parsers.UnsupportedManifestTarget)) throw cause;
      return {
        ...rootDisplay,
        version: null,
        groups,
        assemblyOnly: true,
        warnings: [copy(TARGET_WARNING_LABELS[cause.message] ?? '请先构建并审阅 KeeCo 宿主目标。')]
      };
    }
  }
  if (format === 'bundle') {
    const supply = parsers.toBundlePackageSupply(files);
    const currentName = storedBuiltinPackageName(supply.packageKey);
    if (currentName !== supply.packageKey)
      throw new Error(copy('此插件包已停用，请导入 {{name}}。', { name: currentName }));
    const manifest = supply.originalManifest;
    const declaration = releasePluginDeclaration(supply);
    const latest = declaration?.specVersion === '1.1' ? declaration : undefined;
    const display = documentAssetLocalization(manifest);
    const translations = latest?.translations;
    if (declaration) {
      const actions = pluginPublicActions(declaration.capabilities, latest?.publicActions);
      groups.push({
        label: '功能',
        members: actions.map((c) => ({
          name: c.title,
          description: c.description
        }))
      });
    }
    const views = latest ? pluginClientMembers(latest) : [];
    for (const kind of ['agent', 'workflow'] as const) {
      const members = views.filter((member) => member.kind === kind);
      if (members.length)
        groups.push({
          label: kind === 'agent' ? '智能体' : '工作流',
          members: members.map((member) => ({
            name: member.title,
            description: member.description
          }))
        });
    }
    for (const kind of ['agent-skill', 'mcp-server'] as const) {
      const members = supply.components.filter((component) => component.kind === kind);
      if (members.length)
        groups.push({
          label: kind === 'agent-skill' ? '技能' : 'MCP 服务',
          members: members.map((component) => {
            const display = documentAssetLocalization(component.descriptor.display);
            return { ...display, name: display.name || component.name };
          })
        });
    }
    if (latest?.connections?.length)
      groups.push({
        label: '连接',
        members: latest.connections.map((c) => ({ name: 'title' in c ? c.title : c.providerRef }))
      });
    if (latest?.permissions?.length)
      groups.push({ label: '权限', members: latest.permissions.map((p) => ({ name: p.title })) });
    return {
      ...(declaration
        ? {
            ...releasePluginDirectoryMetadata(supply, declaration),
            ...(translations
              ? {
                  i18n: {
                    defaultLocale: 'und',
                    translations: Object.fromEntries(
                      Object.entries(translations).map(([locale, fields]) => [
                        locale,
                        { name: fields.displayName, description: fields.summary }
                      ])
                    )
                  }
                }
              : {})
          }
        : display),
      websiteHosts: declaredWebsites(declaration),
      name: declaration?.displayName ?? (display.name || supply.packageKey),
      revision: { packageKey: supply.packageKey, digest: supply.digest },
      description: declaration?.summary ?? display.description ?? '',
      publisher: publisher(manifest),
      version: supply.originalVersion,
      groups,
      warnings: []
    };
  }

  let pkg;
  if (format === 'skill') pkg = parsers.parseStandaloneSkillPackage(files);
  else {
    const result = parsers.parseAgentPluginPackage({ market: 'agent-plugins', files });
    if (!result.ok) throw new Error(result.error);
    pkg = result.pkg;
  }
  const manifest = pkg.originalManifest;
  const skills = pkg.skills.map((skill) => {
    const display = componentAssetLocalization(manifest, 'skills', skill.name, skill.metadata);
    return { ...display, name: display.name || skill.name, markdown: skill.body };
  });
  groups.push({ label: '技能', members: skills });
  groups.push({
    label: 'MCP 服务',
    members: pkg.servers.map((server) => {
      const display = componentAssetLocalization(manifest, 'servers', server.name, {
        name: server.name
      });
      return { ...display, name: display.name || server.name };
    })
  });
  groups.push({
    label: '服务',
    members: parsers.trustedServiceComponent(pkg).map((c) => ({ name: c.name }))
  });
  const display = format === 'skill' ? skills[0]! : documentAssetLocalization(manifest);
  return {
    ...display,
    revision: { packageKey: pkg.name, digest: pkg.sourceDigest },
    name: display.name || pkg.name,
    description: display.description ?? '',
    publisher: publisher(manifest),
    version: pkg.originalVersion,
    groups,
    warnings: pkg.diagnostics
      .filter((d) => d.path)
      .map((d) => d.path + ' · ' + pluginDiagnosticMessage(d.code, d.message))
  };
}

function readBytes(file: File): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(copy('无法读取所选文件，请重新选择。')));
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.readAsArrayBuffer(file);
  });
}

/** The bytes of a picked directory, each named by its path inside the package. */
export async function readLocalEntries(files: File[], signal: AbortSignal) {
  if (
    files.length > 4096 ||
    files.some((f) => f.size > 8 * 1024 * 1024) ||
    files.reduce((sum, f) => sum + f.size, 0) > 64 * 1024 * 1024
  )
    throw new Error(copy('最多选择 4096 个文件，每个不超过 8 MiB，总大小不超过 64 MiB。'));
  const paths = files.map((f) =>
    f.webkitRelativePath ? f.webkitRelativePath.split('/').slice(1).join('/') : f.name
  );
  const entries: Entry[] = [];
  for (const [index, file] of files.entries()) {
    signal.throwIfAborted();
    entries.push({ path: paths[index]!, content: await readBytes(file) });
  }
  return entries;
}

/** Read a package of already loaded bytes, as an editor does after every change to its manifest. */
export async function inspectLocalEntries(format: Format, entries: Entry[]) {
  try {
    const view = await inspect(format, entries);
    const readme = entries.find((file) => /^readme\.md$/i.test(file.path));
    return {
      format,
      files: entries,
      view,
      readme: readme && new TextDecoder().decode(readme.content)
    };
  } catch (cause) {
    if (cause instanceof UnsupportedManifestPluginDeclaration)
      throw new Error(standardPluginFailure(cause.reason), { cause });
    throw new Error(
      copy('无法解析安装包：{{reason}}', {
        reason: localizeParseMessage(cause instanceof Error ? cause.message : String(cause))
      }),
      { cause }
    );
  }
}

export async function readLocalPlugin(files: File[], skillOnly: boolean, signal: AbortSignal) {
  const entries = await readLocalEntries(files, signal);
  const paths = entries.map((entry) => entry.path);
  const format: Format | null =
    !skillOnly && paths.includes('keeco.yaml')
      ? 'keeco-manifest'
      : !skillOnly && paths.includes('plugin.json')
        ? 'agent-plugins'
        : !skillOnly && paths.includes('package.json')
          ? 'bundle'
          : paths.includes('SKILL.md')
            ? 'skill'
            : null;
  if (!format)
    throw new Error(
      copy(
        skillOnly
          ? '请选择 SKILL.md 文件或包含它的技能目录。'
          : '请选择包含 keeco.yaml、plugin.json、package.json 或 SKILL.md 的目录。'
      )
    );
  return inspectLocalEntries(format, entries);
}

export type LocalPluginPreview = Awaited<ReturnType<typeof readLocalPlugin>>;
