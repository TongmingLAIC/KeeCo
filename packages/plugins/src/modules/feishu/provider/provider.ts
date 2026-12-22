import { feishuModuleOfOperation, type HostNetworkResolver } from '@keeco/contracts';
import type { Plugin } from '@keeco/cordis';
import {
  createPublicHttpsTransport,
  type AuthorizedFetch,
  type ProviderDefinition,
  type ProviderDefinitionHooks
} from '@keeco/connections';
import { z } from 'zod';
import { createFeishuCalendarConnector } from '../connection/index.js';
import { feishuAppInput, feishuCredential } from '../connection/api.js';
import { createFeishuWorkspaceConnector } from './workspace.js';
import { createFeishuDriveConnector } from './drive.js';
import { createFeishuSheetsConnector } from './sheets.js';
import { createFeishuBaseConnector } from './base.js';
import { createFeishuTaskConnector } from './task.js';
import { createFeishuMinutesConnector } from './minutes.js';
import {
  automaticModule,
  defaultModuleParent,
  feishuMcpCatalog,
  catalogScopeClasses
} from './catalog.js';
import { feishuMcpModules, feishuMcpTools } from './mcp-tools.js';
import { createFeishuMcpConnector } from './mcp.js';
import { createFeishuBotConnector } from './bot-attachment.js';
import { createFeishuWhiteboardConnector } from './whiteboard.js';
import { createFeishuCalendarPlugin } from './calendar.js';
import { FEISHU_TOKEN_URL, parseFeishuOAuthToken, refreshFeishuCredential } from './oauth.js';
import { readFeishuTenant } from './app-facts.js';
import { refreshFeishuAppCredential } from './app-refresh.js';
import { createFeishuApplicationReadersPlugin } from './application-readers.js';
import {
  feishuProviderOrigins,
  feishuMcpEndpoint,
  injectFeishuCredential
} from './mcp-credential.js';

/** Only the original auth owner may supply this context. Optional for existing
 * user OAuth callers until the shared completion contract is fully assembled. */
interface FeishuAuthContext {
  readonly authMethod: string;
  readonly app: { readonly clientId: string } | null;
  readonly grantedScopes: readonly string[];
  readonly expiresAt: string | null;
  readonly signal: AbortSignal;
}
type FeishuCredentialInfo = Parameters<
  NonNullable<ProviderDefinitionHooks['buildCredential']>
>[1] & {
  readonly authMethod?: string;
  readonly grantedScopes?: readonly string[];
  readonly expiresAt?: string | null;
};
const appClientId = z.string().regex(/^cli_[A-Za-z0-9_-]{1,100}$/);
const appToken = z.strictObject({
  token: z
    .string()
    .min(1)
    .max(64 * 1024)
    .regex(/^[A-Za-z0-9._~+/-]+=*$/)
});
function appAuthority(info: {
  app: { readonly clientId: string } | null;
  grantedScopes?: readonly string[];
  expiresAt?: string | null;
}) {
  const clientId = appClientId.parse(info.app?.clientId);
  if (
    !info.grantedScopes?.includes('tenant:tenant:readonly') ||
    typeof info.expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(info.expiresAt)) ||
    Date.parse(info.expiresAt) <= Date.now()
  )
    throw new Error('飞书应用身份授权缺少有效的权限或期限');
  return clientId;
}

function buildFeishuCredential(credential: Record<string, unknown>, info: FeishuCredentialInfo) {
  if (!info.subject || !info.tenantKey) throw new Error('飞书授权结果缺少已核验的账号归属');
  if (info.authMethod === 'client-credentials') {
    const clientId = appAuthority(info);
    if (info.subject !== `app:${clientId}`) throw new Error('飞书应用身份与登记应用不一致');
    return {
      ...appToken.parse(credential),
      subject: info.subject,
      tenant: info.tenantKey,
      label: info.label,
      identity: { kind: 'app', clientId, tenantKey: info.tenantKey }
    };
  }
  // User identities cannot occupy the reserved application subject namespace.
  if (info.subject.startsWith('app:')) throw new Error('飞书用户身份类型不一致');
  return {
    ...parseFeishuOAuthToken(credential).credential,
    subject: info.subject,
    tenant: info.tenantKey,
    label: info.label
  };
}

/**
 * 提供方声明和原生日历调用；历史连接服务及其授权入口待显式迁移。
 */
export function feishuProviderDefinition(
  resolveSystemProxy?: HostNetworkResolver
): ProviderDefinition {
  const origins = [...feishuProviderOrigins];
  const network = resolveSystemProxy
    ? { systemProxy: { origins, resolve: resolveSystemProxy } }
    : {};
  const api = createPublicHttpsTransport(network);
  const files = createPublicHttpsTransport({
    ...network,
    maxRequestBytes: 20 * 1024 * 1024 + 8192,
    maxResponseBytes: 20 * 1024 * 1024
  });
  // fetch-file can return a 5 MiB attachment encoded as base64 in the JSON-RPC result.
  const media = createPublicHttpsTransport({ ...network, maxResponseBytes: 8 * 1024 * 1024 });
  return {
    id: 'feishu',
    title: '飞书',
    appTypes: ['personal', 'enterprise', 'product'],
    clientTypes: ['confidential'],
    authMethods: ['device-code', 'oauth-pkce', 'client-credentials'],
    authorizationScopes: ['offline_access'],
    authorizationScopesByMethod: {
      'client-credentials': ['tenant:tenant:readonly']
    },
    deviceAuthorizationClientAuth: 'basic',
    redirectPolicy: 'manual',
    transport: {
      prepare(request) {
        if (
          /^https:\/\/open\.feishu\.cn\/open-apis\/(?:drive\/v1\/files\/(?:upload_all|[\w-]+\/download)|im\/v1\/(?:images|files))$/.test(
            request.url
          )
        )
          return files.prepare(request);
        const download =
          request.url === feishuMcpEndpoint &&
          request.headers.get('x-lark-mcp-allowed-tools') === 'fetch-file';
        return (download ? media : api).prepare(request);
      }
    },
    scopes: {
      ...Object.fromEntries(
        Array.from(catalogScopeClasses, ([scope, classes]) => [
          scope,
          { title: scope, dataClasses: [...classes] }
        ])
      ),
      'mail:user_mailbox.message.address:read': {
        title: '读取邮件收发地址',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'mail:user_mailbox.message.body:read': {
        title: '读取邮件正文',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'mail:user_mailbox.message.subject:read': {
        title: '读取邮件主题',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'mail:user_mailbox.message:readonly': {
        title: '读取邮件信息',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'mail:user_mailbox.folder:read': {
        title: '读取邮箱文件夹',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'im:message.send_as_user': {
        title: '以用户身份发送消息',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'im:message:send_as_bot': {
        title: '以应用身份发送消息',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'im:resource:upload': {
        title: '上传消息图片或文件',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'im:resource': {
        title: '获取与上传消息图片或文件',
        dataClasses: [
          'personal-read',
          'enterprise-read',
          'personal-write',
          'enterprise-write',
          'external-write'
        ]
      },
      'im:message': {
        title: '获取与发送单聊和群聊消息',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'im:message.group_msg:get_as_user': {
        title: '以用户身份获取群聊消息',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'im:message.p2p_msg:get_as_user': {
        title: '以用户身份获取单聊消息',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'im:message:readonly': {
        title: '获取单聊和群聊消息',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'search:message': { title: '搜索消息', dataClasses: ['personal-read', 'enterprise-read'] },
      'base:table:create': {
        title: '新增多维表格数据表',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'base:field:create': {
        title: '新增多维表格字段',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'base:record:create': {
        title: '创建多维表格记录',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'sheets:spreadsheet:create': {
        title: '创建电子表格',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'docs:document:copy': {
        title: '复制云文档',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'space:folder:create': {
        title: '创建云盘文件夹',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'task:comment:writeonly': {
        title: '添加任务评论',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'task:personnel:writeonly': {
        title: '修改任务成员',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'task:tasklist:writeonly': {
        title: '修改任务清单',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'calendar:calendar.event:create': {
        title: '创建日程',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'im:chat.members:read': {
        title: '读取群成员',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'calendar:calendar.free_busy:read': {
        title: '查询日历忙闲',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'docs:document.comment:create': {
        title: '添加文档评论',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'vc:meeting.meetingid:read': {
        title: '按会议号查询会议',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'vc:meeting.search:read': {
        title: '搜索视频会议',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'vc:record:readonly': {
        title: '查看会议录制',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'vc:note:read': {
        title: '查看会议纪要',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'board:whiteboard:node:create': {
        title: '创建画板节点',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'docs:document.media:upload': {
        title: '上传文档图片和附件',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'wiki:node:create': {
        title: '创建知识库节点',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'docs:document.comment:read': {
        title: '读取文档评论',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'docs:event:subscribe': {
        title: '订阅云文档事件',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'docs:document.media:download': {
        title: '下载文档图片和附件',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'im:chat:read': { title: '查看群信息', dataClasses: ['personal-read', 'enterprise-read'] },
      'contact:contact.base:readonly': {
        title: '获取通讯录基本信息',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'contact:user:search': {
        title: '搜索用户',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      // 与旧日历连接器的 FEISHU_CALENDAR_SCOPES 对齐，保证增量授权可用。
      'calendar:calendar:read': { title: '读取日历', dataClasses: ['personal-read'] },
      'calendar:calendar.event:read': { title: '读取日历事件', dataClasses: ['personal-read'] },
      'calendar:calendar.event:update': {
        title: '更新日程',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'calendar:calendar.event:delete': {
        title: '删除日程',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      offline_access: { title: '离线访问（刷新令牌）', dataClasses: ['personal-read'] },
      'calendar:calendar': { title: '管理日历', dataClasses: ['external-write'] },
      'calendar:calendar:readonly': { title: '读取日历（只读）', dataClasses: ['personal-read'] },
      'contact:user.base:readonly': { title: '读取基本信息', dataClasses: ['personal-read'] },
      // Platform scopes may touch either source class. Execution uses the
      // installation/resource binding, not this provider-wide scope catalogue.
      'wiki:space:retrieve': {
        title: '查看知识空间列表',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'wiki:node:retrieve': {
        title: '查看知识库目录',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'wiki:node:read': {
        title: '查看知识库节点',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'wiki:wiki:readonly': {
        title: '查看知识库',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'wiki:wiki': {
        title: '查看、编辑和管理知识库',
        dataClasses: [
          'personal-read',
          'enterprise-read',
          'personal-write',
          'enterprise-write',
          'external-write'
        ]
      },
      'docx:document:create': {
        title: '创建新版文档',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'docx:document:readonly': {
        title: '读取文档',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'docx:document': {
        title: '创建及编辑新版文档',
        dataClasses: [
          'personal-read',
          'enterprise-read',
          'personal-write',
          'enterprise-write',
          'external-write'
        ]
      },
      'drive:file:download': {
        title: '下载云盘文件',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'drive:file:readonly': {
        title: '查看和下载云盘文件',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'drive:drive:readonly': {
        title: '查看、评论和下载云空间文件',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'drive:drive': {
        title: '查看、评论、编辑和管理云空间文件',
        dataClasses: [
          'personal-read',
          'enterprise-read',
          'personal-write',
          'enterprise-write',
          'external-write'
        ]
      },
      'docx:document:write_only': {
        title: '修改文档',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'search:docs:read': { title: '搜索可访问的云文档', dataClasses: ['personal-read'] },
      'space:document:retrieve': {
        title: '读取文件夹清单',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'space:document:move': {
        title: '移动文件',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'drive:drive.metadata:readonly': {
        title: '读取文件元数据与异步任务状态',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'sheets:spreadsheet:readonly': {
        title: '读取电子表格',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'sheets:spreadsheet': {
        title: '修改电子表格',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'base:record:retrieve': {
        title: '读取多维表格记录',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'base:record:read': {
        title: '读取多维表格记录',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'base:table:read': {
        title: '读取多维表格数据表',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'base:record:update': {
        title: '修改多维表格记录',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'base:record:delete': {
        title: '删除多维表格记录',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'base:field:read': {
        title: '读取多维表格字段',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'task:task:read': { title: '读取任务', dataClasses: ['personal-read', 'enterprise-read'] },
      'task:tasklist:read': {
        title: '读取任务清单',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'task:task:write': {
        title: '查看、创建、更新和删除任务',
        dataClasses: [
          'personal-read',
          'enterprise-read',
          'personal-write',
          'enterprise-write',
          'external-write'
        ]
      },
      'task:task:writeonly': {
        title: '修改任务',
        dataClasses: ['personal-write', 'enterprise-write', 'external-write']
      },
      'minutes:minutes.transcript:export': {
        title: '读取妙记转写',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'minutes:minutes.search:read': {
        title: '搜索妙记',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'minutes:minutes.basic:read': {
        title: '读取妙记基础信息',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'minutes:minutes.artifacts:read': {
        title: '读取妙记产物',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'board:whiteboard:node:read': {
        title: '读取画板',
        dataClasses: ['personal-read', 'enterprise-read']
      },
      'approval:approval:readonly': {
        title: '读取原生审批（应用身份）',
        dataClasses: ['enterprise-read']
      },
      'approval:approval': {
        title: '查看、创建、更新和删除审批应用相关信息',
        dataClasses: ['enterprise-read', 'enterprise-write', 'external-write']
      },
      'approval:task': {
        title: '处理原生审批任务（应用身份）',
        dataClasses: ['enterprise-write', 'external-write']
      },
      'approval:instance': {
        title: '操作原生审批实例（应用身份）',
        dataClasses: ['enterprise-write', 'external-write']
      },
      'approval:instance.comment': {
        title: '操作原生审批评论（应用身份）',
        dataClasses: ['enterprise-write', 'external-write']
      },
      'tenant:tenant:readonly': {
        title: '读取应用所属企业信息',
        dataClasses: ['enterprise-read']
      },
      'application:application:self_manage': {
        title: '管理应用自身信息',
        dataClasses: ['enterprise-read', 'enterprise-write', 'external-write']
      }
    },
    endpoints: {
      authorize: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize',
      token: FEISHU_TOKEN_URL,
      deviceCode: 'https://accounts.feishu.cn/oauth/v1/device_authorization',
      origins
    },
    hooks: {
      injectCredential: injectFeishuCredential,
      // Existing accounts may have granted docx:document to a read-only integration.
      defaultDisabledModules: [
        'document-writing',
        automaticModule,
        ...feishuMcpModules,
        ...feishuMcpCatalog.map((tool) => tool.id)
      ],
      defaultModuleParent,
      permissionModule: (operation, connectorId) =>
        connectorId === 'feishu-mcp'
          ? feishuMcpTools.find((tool) => tool.id === operation)?.module
          : feishuModuleOfOperation(operation, connectorId),
      credentialIdentityKind: ({ authMethod }) => {
        if (authMethod === 'client-credentials') return 'app';
        // Historical native manual-token completions ran user_info. This is
        // only a migration classification; invocation still refuses that source.
        if (['oauth-pkce', 'device-code', 'secret-input'].includes(authMethod)) return 'user';
        return null;
      },
      credentialReferenceIdentityAllowed: ({
        identityKind,
        clientId,
        subject,
        tenantKey,
        grantedScopes,
        expiresAt
      }) =>
        !!tenantKey &&
        !!expiresAt &&
        (identityKind === 'app'
          ? subject === `app:${clientId}` && grantedScopes.includes('tenant:tenant:readonly')
          : !!subject && !subject.startsWith('app:')),
      // Historical manual tokens have no verified scope/lifetime/app binding.
      // Keep their records for explicit OAuth renewal; refuse them at each
      // invocation authority fence, independently of advertised auth methods.
      credentialSourceAllowed: ({ authMethod }) =>
        authMethod === 'oauth-pkce' ||
        authMethod === 'device-code' ||
        authMethod === 'client-credentials',
      legacyPersonalApplicationConnectors: ['feishu-calendar'],
      legacyPersonalApplication(input) {
        if (input.connectorId !== 'feishu-calendar' || input.authorizationMethod !== 'oauth')
          return null;
        const parsed = feishuCredential.safeParse(input.credential);
        if (!parsed.success) return null;
        const value = parsed.data;
        const app = feishuAppInput.safeParse({
          clientId: value.clientId,
          clientSecret: value.clientSecret
        });
        if (!app.success) return null;
        return {
          ...app.data,
          subject: value.subject,
          tenantKey: value.tenant,
          label: value.label || '飞书用户',
          authMethod: 'device-code'
        };
      },
      refresh(input) {
        if (input.authMethod === 'client-credentials') return refreshFeishuAppCredential(input);
        // An app credential must never be interpreted as a user refresh grant.
        if (
          input.credential &&
          typeof input.credential === 'object' &&
          'identity' in input.credential &&
          input.credential.identity &&
          typeof input.credential.identity === 'object' &&
          'kind' in input.credential.identity &&
          input.credential.identity.kind === 'app'
        )
          return Promise.resolve({ kind: 'unavailable' as const });
        return refreshFeishuCredential(input);
      },
      async accountInfo(fetch: AuthorizedFetch, context?: FeishuAuthContext) {
        if (context?.authMethod === 'client-credentials') {
          const clientId = appAuthority(context);
          const tenant = await readFeishuTenant({
            fetch,
            clientId,
            grantedScopes: context.grantedScopes,
            signal: context.signal
          });
          return {
            subject: `app:${clientId}`,
            label: `飞书应用 ${clientId}`,
            tenantKey: tenant.tenantKey
          };
        }
        // user_access_token 经出站网关注入 Bearer；返回 open_id/姓名。
        const response = await fetch('https://open.feishu.cn/open-apis/authen/v1/user_info', {
          headers: { accept: 'application/json' }
        });
        if (!response.ok) throw new Error(`feishu user_info returned ${response.status}`);
        const body = (await response.json()) as {
          code?: unknown;
          data?: { open_id?: unknown; name?: unknown; tenant_key?: unknown };
        };
        const data = body?.data;
        if (
          !body ||
          body.code !== 0 ||
          !data ||
          typeof data.open_id !== 'string' ||
          !data.open_id ||
          typeof data.tenant_key !== 'string' ||
          !data.tenant_key
        )
          throw new Error('feishu user_info returned no verified identity');
        return {
          subject: data.open_id,
          label: typeof data.name === 'string' && data.name ? data.name : '飞书用户',
          tenantKey: data.tenant_key
        };
      },
      buildCredential: buildFeishuCredential
    }
  };
}

export function createFeishuProviderPlugin(
  options: { api?: Parameters<typeof createFeishuCalendarConnector>[0] } = {}
): Plugin.Object {
  return feishuHostProvider(createFeishuCalendarConnector(options.api));
}

export function createFeishuProviderManifestPlugin(
  resolveSystemProxy?: HostNetworkResolver
): Plugin.Object {
  return feishuHostProvider(undefined, resolveSystemProxy);
}

function feishuHostProvider(
  calendar?: ReturnType<typeof createFeishuCalendarConnector>,
  resolveSystemProxy?: HostNetworkResolver
): Plugin.Object {
  return {
    name: 'keeco-feishu-provider',
    inject: ['connections'],
    async apply(ctx) {
      // Desktop already owns the calendar adapter through its connection service.
      if (calendar) ctx.connections.register(calendar);
      ctx.connections.provider(feishuProviderDefinition(resolveSystemProxy));
      await ctx.plugin(createFeishuCalendarPlugin());
      ctx.connections.connector(createFeishuWorkspaceConnector());
      ctx.connections.connector(createFeishuDriveConnector());
      ctx.connections.connector(createFeishuSheetsConnector());
      ctx.connections.connector(createFeishuBaseConnector());
      ctx.connections.connector(createFeishuTaskConnector());
      ctx.connections.connector(createFeishuMinutesConnector());
      ctx.connections.connector(createFeishuWhiteboardConnector());
      ctx.connections.connector(createFeishuMcpConnector(resolveSystemProxy));
      ctx.connections.connector(createFeishuBotConnector());
      await ctx.plugin(createFeishuApplicationReadersPlugin());
    }
  };
}
