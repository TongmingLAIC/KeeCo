import { z } from 'zod';
import { peerReadFragmentSchema } from './peer-session-fragments.js';
import { projectAppearanceSchema } from './project-appearance.js';
import type { StarmapAgentGroup } from './starmap-agent-groups.js';

const id = z.uuidv7().regex(/^[a-f0-9-]+$/);
const certificate = z.string().min(200).max(8192);
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const fileAction = z.enum([
  'device.status.read',
  'agent-groups.read',
  'project.files.read',
  'task.execute',
  'resource.sync',
  'resource.handoff',
  'session.access'
]);
const retiredKeeSessionActions = new Set(['kee.read', 'kee.contribute', 'kee.guide', 'kee.sync']);

/** Tolerates grants written before the Kee workspace was removed. */
export function omitRetiredKeeGrantFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => omitRetiredKeeGrantFields(item));
  if (!value || typeof value !== 'object') return value;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === 'kee' || key === 'keeIdentity') continue;
    if (key === 'actions' && Array.isArray(child)) {
      next[key] = child.filter((action) => !retiredKeeSessionActions.has(String(action)));
      continue;
    }
    next[key] = omitRetiredKeeGrantFields(child);
  }
  return next;
}

export const PeerSessionScopeSchema = z
  .strictObject({
    sessionIds: z.array(id).min(1).max(32),
    actions: z
      .array(
        z.enum(['read', 'input.submit', 'control.stop', 'approval.respond', 'attachment.submit'])
      )
      .min(1)
      .max(9)
  })
  .refine((scope) => scope.actions.includes('read'), 'Session access requires read')
  .refine(
    (scope) =>
      !scope.actions.includes('attachment.submit') || scope.actions.includes('input.submit'),
    'Sending attachments requires input permission'
  );
export function readStoredPeerSessionScope(value: unknown) {
  return PeerSessionScopeSchema.parse(omitRetiredKeeGrantFields(value));
}
export const PeerSessionBindingSchema = z.strictObject({
  pairingId: id,
  grantId: id,
  revision: z.number().int().positive(),
  deviceId: id,
  sessionId: id
});
export const PeerSessionRequestSchema = z
  .strictObject({
    version: z.literal(1),
    pairingId: id,
    grantId: id,
    targetDeviceId: id,
    sessionId: id,
    method: z.enum(['GET', 'POST']),
    path: z.string().min(1).max(500),
    query: z.record(z.string(), z.string()).default({}),
    readFragment: peerReadFragmentSchema.optional(),
    body: z.unknown().optional()
  })
  .refine((request) => !request.readFragment || request.method === 'GET');
export const PeerSessionResponseSchema = z.strictObject({
  status: z.number().int().min(200).max(599),
  body: z.unknown()
});
export const PeerHandoffScopeSchema = z.strictObject({
  resourceKind: z.enum(['document', 'artifact', 'memory', 'session']),
  resourceIds: z.array(id).min(1).max(32)
});
export const PeerSyncScopeSchema = z.strictObject({
  resourceKind: z.enum(['session', 'artifact', 'document', 'model-config', 'memory']),
  resourceIds: z.array(id).min(1).max(32),
  includeContent: z.boolean().optional(),
  allowImport: z.boolean(),
  retentionSeconds: z.number().int().min(60).max(86400)
});
export const PeerTaskLimitsSchema = z.strictObject({
  maxCalls: z.number().int().min(1).max(100),
  runDeadlineMs: z.number().int().min(1000).max(3600000),
  budgetCents: z.number().int().min(1).max(1000000000),
  capabilities: z.array(z.string().min(1).max(120)).max(32).optional(),
  respond: z.boolean().optional(),
  approvalMode: z.enum(['on_demand', 'always_ask']).optional()
});
const fileScope = z.strictObject({ projectId: id, pathPrefix: z.string().max(1000) });
const label = z.string().trim().min(1).max(64);
export const PeerInvitationSchema = z.strictObject({
  version: z.literal(1),
  invitationId: id,
  secret,
  deviceId: id,
  certificate,
  endpoint: z.string().max(200),
  expiresAt: z.iso.datetime(),
  label
});
/** Remote invitations never turn an arbitrary URL into a LAN endpoint. */
export const PeerRemoteInvitationSchema = PeerInvitationSchema.extend({
  version: z.literal(2),
  endpoint: z.null(),
  relay: z.strictObject({
    baseUrl: z.string().url().max(300),
    instanceId: id,
    deviceId: id,
    ticket: secret
  })
});
export const PeerAnyInvitationSchema = z.discriminatedUnion('version', [
  PeerInvitationSchema,
  PeerRemoteInvitationSchema
]);
export const PeerCertificateRenewSchema = z.strictObject({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  confirmRePair: z.literal(true)
});
export const PeerRemoteInviteSchema = z.strictObject({
  connectionId: id,
  ttlSeconds: z.number().int().min(60).max(86400),
  autoRenew: z.boolean().optional(),
  label: label.optional()
});
export const PeerRemoteJoinSchema = z.strictObject({
  code: z.string().min(100).max(16000),
  connectionId: id,
  autoRenew: z.boolean().optional(),
  ttlSeconds: z.number().int().min(60).max(86400)
});
export interface PeerNetworkService {
  id: string;
  name: string;
  baseUrl: string;
  instanceId: string;
}
export const PeerPairRequestSchema = z.strictObject({
  version: z.literal(1),
  pairingId: id,
  invitationId: id,
  secret,
  label,
  replyPort: z.number().int().min(1).max(65535).nullable(),
  purpose: z.literal('device-connect')
});
export const PeerPairRefSchema = z.strictObject({ version: z.literal(1), pairingId: id });
export const PeerPairReceiptSchema = z.strictObject({
  version: z.literal(1),
  pairingId: id,
  deviceId: id,
  peerDeviceId: id,
  state: z.enum(['pending', 'paired', 'rejected', 'revoked', 'expired']),
  acknowledged: z.boolean()
});
export const PeerGrantQuerySchema = PeerPairRefSchema.extend({ action: fileAction.optional() });
export const PeerCredentialRequestSchema = PeerPairRefSchema.extend({ grantId: id });
export const PeerResourceRequestSchema = z.strictObject({
  version: z.literal(1),
  resourceId: id,
  action: z.literal('device.status.read')
});
export const PeerPrepareSchema = z.strictObject({
  code: z.string().min(1).max(16000).optional(),
  label: label.optional()
});
export const PeerConfigureSchema = z.strictObject({
  label,
  interfaceName: z.string().min(1).max(128),
  address: z.ipv4(),
  port: z.number().int().min(0).max(65535),
  enabled: z.boolean()
});
export const PeerJoinSchema = z.strictObject({ code: z.string().min(100).max(16000) });
/** Discovery candidates carry no identity; identification only comes from
 * pinned-certificate probes against already-paired devices. */
export const PeerNearbyVerifySchema = z.strictObject({
  candidates: z
    .array(z.strictObject({ address: z.ipv4(), port: z.number().int().min(1).max(65535) }))
    .min(1)
    .max(8)
});
export type PeerNearbyVerify = z.infer<typeof PeerNearbyVerifySchema>;
export interface PeerNearbyIdentification {
  pairingId: string;
  deviceId: string;
  label: string;
  endpoint: string;
  candidate: { address: string; port: number };
}
export const PeerLocalRefSchema = z.strictObject({ pairingId: id });
export const PeerDecisionSchema = PeerLocalRefSchema.extend({
  approve: z.boolean(),
  useOwnerSessions: z.literal(true).optional()
}).refine((input) => input.approve || !input.useOwnerSessions);
export const PeerGrantSchema = PeerLocalRefSchema.extend({
  resourceId: id,
  scope: fileScope.optional(),
  execution: PeerTaskLimitsSchema.optional(),
  sync: PeerSyncScopeSchema.optional(),
  handoff: PeerHandoffScopeSchema.optional(),
  session: PeerSessionScopeSchema.optional(),
  action: fileAction,
  purpose: z.string().trim().min(1).max(120),
  ttlSeconds: z.number().int().min(60).max(86400)
});
export const PeerGrantRevokeSchema = PeerLocalRefSchema.extend({ grantId: id });
export const PeerGrantViewSchema = z.strictObject({
  id,
  pairingId: id,
  resourceId: id,
  scope: fileScope.optional(),
  execution: PeerTaskLimitsSchema.optional(),
  sync: PeerSyncScopeSchema.optional(),
  handoff: PeerHandoffScopeSchema.optional(),
  session: z.preprocess(omitRetiredKeeGrantFields, PeerSessionScopeSchema).optional(),
  action: fileAction,
  purpose: z.string().max(120),
  expiresAt: z.iso.datetime(),
  revision: z.number().int().positive(),
  revoked: z.boolean()
});
export const PeerCredentialSchema = z.strictObject({
  version: z.literal(1),
  token: secret,
  expiresAt: z.iso.datetime(),
  lifetimeMs: z.number().int().nonnegative().optional(),
  grantId: id,
  resourceId: id,
  action: fileAction
});
export const PeerStatusResourceSchema = z.strictObject({
  version: z.literal(1),
  deviceId: id,
  label,
  transport: z.literal('TLSv1.3')
});

/** A directory read never grants access; each row retains its original authority. */
export const PeerSessionDirectoryInputSchema = z
  .strictObject({
    devicesOnly: z.literal(true).optional(),
    deviceId: z.uuidv7().optional(),
    cursor: z.string().min(1).max(256).optional()
  })
  .refine((input) => !input.cursor || (input.deviceId && !input.devicesOnly));

export const PeerSessionCreateInputSchema = z.strictObject({
  deviceId: id,
  pairingId: id,
  projectId: id.optional(),
  commandKey: z.string().min(8).max(200)
});
export const PeerSessionCreateResultSchema = z.strictObject({ sessionId: id });

export const peerSessionLiveRunSchema = z.strictObject({
  status: z.enum(['running', 'queued', 'waiting'])
});
export const peerSessionProjectSchema = z.strictObject({
  id: z.uuidv7(),
  name: z.string(),
  appearance: projectAppearanceSchema.optional()
});
export const PEER_SESSION_DIRECTORY_MAX_PROJECTS = 64;
export const PEER_SESSION_DIRECTORY_MAX_BYTES = 192 * 1024;
export type PeerSessionProject = z.infer<typeof peerSessionProjectSchema>;
export const PEER_SESSION_COMPOSER_MAX_MODELS = 64;
export const peerSessionModelIdSchema = z.string().min(1).max(200).regex(/\S/);
const modelTags = z.array(z.string().min(1).max(64)).max(32);
export const peerSessionComposerSchema = z
  .strictObject({
    models: z
      .array(
        z.strictObject({
          modelId: peerSessionModelIdSchema,
          modelCatalogId: peerSessionModelIdSchema.optional(),
          displayName: z.string().min(1).max(200).optional(),
          providerName: z.string().min(1).max(200).optional(),
          providerId: z.string().min(1).max(200).optional(),
          modelTypes: modelTags.optional(),
          modelFeatures: modelTags.optional(),
          contextLength: z.number().int().positive().nullable().optional()
        })
      )
      .max(PEER_SESSION_COMPOSER_MAX_MODELS),
    defaultModelId: peerSessionModelIdSchema.optional(),
    attachments: z.boolean().optional(),
    projectCreation: z.boolean().optional()
  })
  .refine(({ models, defaultModelId }) => {
    const ids = new Set(models.map((model) => model.modelCatalogId ?? model.modelId));
    return ids.size === models.length && (!defaultModelId || ids.has(defaultModelId));
  });
export type PeerSessionComposer = z.infer<typeof peerSessionComposerSchema>;
export const peerSessionScheduleSchema = z.strictObject({
  scheduledTask: z.literal(true),
  scheduledTaskId: id,
  scheduledTaskName: z.string().min(1).max(200).optional(),
  scheduledAt: z.iso.datetime({ offset: true })
});
export const peerSessionOverviewSchema = z
  .strictObject({
    id: z.uuidv7(),
    title: z.string(),
    lifecycle: z.string(),
    updatedAt: z.string(),
    liveRun: peerSessionLiveRunSchema.optional(),
    project: peerSessionProjectSchema.optional(),
    ...peerSessionScheduleSchema.partial().shape
  })
  .refine((row) =>
    row.scheduledTask
      ? !!row.scheduledTaskId && !!row.scheduledAt
      : !row.scheduledTaskId && !row.scheduledAt && !row.scheduledTaskName
  );

export function peerSessionActivity(run: unknown): {
  liveRun?: z.infer<typeof peerSessionLiveRunSchema>;
} {
  if (!run || typeof run !== 'object' || !('status' in run)) return {};
  const status = run.status === 'pending' ? 'queued' : run.status;
  return status === 'running' || status === 'waiting' || status === 'queued'
    ? { liveRun: { status } }
    : {};
}

export interface PeerSessionDirectoryGroup {
  deviceId: string;
  pairingId: string;
  label: string;
  platform?: 'desktop' | 'mobile' | 'web';
  canCreateSession?: boolean | undefined;
  createPairingId?: string | undefined;
  state: 'checking' | 'available' | 'unavailable' | 'blocked';
  sessionsState?: 'ready' | 'not-shared' | 'empty' | 'partial' | 'unavailable' | undefined;
  nextCursor?: string | undefined;
  projects?: PeerSessionProject[] | undefined;
  composer?: PeerSessionComposer | undefined;
  sessions: {
    id: string;
    title: string;
    lifecycle?: string | undefined;
    updatedAt?: string | undefined;
    project?: PeerSessionProject | undefined;
    liveRun?: z.infer<typeof peerSessionLiveRunSchema> | undefined;
    scheduledTask?: true | undefined;
    scheduledTaskId?: string | undefined;
    scheduledTaskName?: string | undefined;
    scheduledAt?: string | undefined;
    pairingId?: string | undefined;
    grantId: string;
    actions: string[];
  }[];
}

export interface PeerConnectionView {
  id: string;
  invitationId?: string;
  peerDeviceId: string;
  label: string;
  fingerprint: string;
  verificationCode?: string;
  remote?: boolean;
  networkExpiresAt?: string | null;
  networkServiceId?: string | null;
  networkAutoRenew?: boolean;
  networkMutualAutoRenew?: boolean;
  networkNegotiating?: boolean;
  networkStopped?: boolean;
  awaitingReceipt?: boolean;
  connectionMode?: 'lan-only' | 'direct-preferred' | 'relay-only';
  connection?: {
    state: 'connecting' | 'connected' | 'unavailable' | 'blocked';
    path: 'lan' | 'webrtc-direct' | 'wss-relay' | null;
    observedAt: string;
    error: string | null;
  };

  endpoint: string | null;
  direction: 'incoming' | 'outgoing';
  state: 'pending' | 'paired' | 'rejected' | 'revoked' | 'expired';
  acknowledged: boolean;
  useOwnerSessions?: true;
  revocationPending: boolean;
  relayRoutes?: {
    connectionId: string;
    instanceId: string;
    remoteDeviceId: string;
    expiresAt: string;
  }[];
  webRtcExpiresAt?: string | null;
  grants: z.infer<typeof PeerGrantViewSchema>[];
}
export interface PeerConnectionsStatus {
  /** Grant scopes this host can serve. Older desktop hosts expose the full set. */
  agentGroupDirectoryAvailable?: true;
  grantActions?: readonly PeerGrantView['action'][];
  sessionGrantActions?: readonly z.infer<typeof PeerSessionScopeSchema>['actions'][number][];
  defaultDeviceLabel?: string;
  available: boolean;
  remoteAvailable?: boolean;
  directAvailable?: boolean;
  clientOnly?: true;
  ownerSessionAccessAvailable?: true;
  listener: 'off' | 'listening' | 'unavailable';
  error: string | null;
  observedAt?: string;
  endpoint: string | null;
  device: {
    deviceId: string;
    label: string;
    fingerprint: string;
    certificate?: { expiresAt: string; state: 'valid' | 'expiring' | 'expired' };
  } | null;
  settings: { interfaceName: string; address: string; port: number; enabled: boolean } | null;
  pairs: PeerConnectionView[];
}

export const PeerHelloRequestSchema = z.strictObject({
  version: z.literal(1),
  capabilities: z
    .array(
      z.enum([
        'agent-groups.read',
        'project.files.read',
        'material.transfer',
        'task.execute',
        'task.events',
        'task.respond',
        'task.materials',
        'task.continuation',
        'resource.sync',
        'resource.handoff',
        'session.access',
        'session.attachments'
      ])
    )
    .max(13)
    .optional()
});
export const PeerHelloSchema = z.strictObject({
  version: z.literal(1),
  deviceId: id,
  transport: z.literal('TLSv1.3'),
  capabilities: z
    .array(
      z.enum([
        'device.status.read',
        'agent-groups.read',
        'project.files.read',
        'material.transfer',
        'task.execute',
        'task.events',
        'task.respond',
        'task.materials',
        'task.continuation',
        'resource.sync',
        'resource.handoff',
        'session.access',
        'session.attachments'
      ])
    )
    .max(13),
  limits: z.strictObject({
    requestBytes: z.number().int().positive().max(32768),
    responseBytes: z.number().int().positive().max(65536),
    sessionResponseBytes: z.number().int().positive().max(1048576).optional(),
    attachmentRequestBytes: z.number().int().positive().max(393216).optional(),
    concurrency: z.number().int().positive().max(32)
  })
});

export type PeerGrantView = z.infer<typeof PeerGrantViewSchema>;

export interface PeerAgentGroupsView {
  state: 'ready' | 'unsupported' | 'not-shared';
  groups: StarmapAgentGroup[];
}

export interface PeerResourceGrantsView {
  grants: PeerGrantView[];
  ownerSessions?: true;
}

export function peerErrorMessage(code: string): string {
  const messages: Record<string, string> = {
    peer_certificate_busy: '设备连接正在处理其他操作，请稍后重新签发。',
    peer_certificate_changed: '设备证书已变化，请刷新后核对。',
    peer_certificate_invalid: '设备证书无效或已到期，请在设备设置中重新签发并重新配对。',
    peer_local_auth_required: '请重新打开本机应用',
    peer_transfer_busy: '已有两个传输正在进行，请稍后重试',
    peer_rate_limited: '操作过于频繁，请稍后重试',
    peer_transfer_conflict: '源文件版本不一致，请重新选择文件',
    peer_files_unavailable: '此设备不支持本地文件',
    peer_capability_unavailable: '对方不支持文件传输',
    material_not_permitted: '传输已取消、过期或无权访问',
    material_digest_mismatch: '文件校验失败',
    material_conflict: '传输状态冲突',
    material_too_large: '传输空间不足或文件超过 32 MiB',
    material_invalid: '传输参数无效',
    peer_network_unavailable: '请连接 Wi-Fi 后重试',
    peer_same_network_required: '请让两台设备连接同一个 Wi-Fi 后重试',
    peer_interface_unavailable: '网络已变化，请重试',
    peer_listener_required: '请先开启局域网连接',
    peer_listener_unavailable: '监听端口不可用',
    peer_tls_connection_failed: '暂时连不上这台设备，请确认对方已打开 KeeCo 后重试',
    peer_audit_unavailable: '连接记录暂时无法保存，请检查本机存储',
    peer_result_unknown: '连接中断，操作结果待确认。请重新查看当前任务或文件状态，勿重复提交',
    peer_ice_candidate_denied: '对方提供了不允许访问的网络地址，连接已停止',
    peer_ice_server_invalid: '连接服务的直连配置不可用，请联系服务管理员',
    peer_ice_negotiation_expired: '连接设置已改变，请重新连接',
    peer_webrtc_not_approved: '尚未允许直连，请在两台设备的连接方式中设置',
    peer_relay_reconnecting: '连接服务正在恢复，请稍后重试',
    peer_tls_identity_failed: '无法确认对方身份，连接已停止。请重新核对设备',
    peer_remote_upgrade_required: '连接服务需要升级后才能连接不同网络的设备',
    peer_renewal_upgrade_required: '本机已保存设置。请更新另一台设备上的 KeeCo 后再开启自动续期。',
    peer_renewal_unavailable: '无法续期，请确认双方仍允许跨网络连接并使用同一连接服务',
    peer_remote_service_required: '请先连接一个双方都能使用的服务',
    peer_remote_service_mismatch: '两台设备需要选择同一个连接服务',
    peer_relay_unavailable: '连接服务暂不可用，请稍后重试',
    peer_invitation_invalid: '连接码无法识别，请重新复制完整内容',
    peer_certificate_mismatch: '设备身份与连接码不一致，连接已停止',
    peer_invitation_unavailable: '配对邀请无效或已使用',
    peer_invitation_expired: '配对邀请已过期',
    peer_grant_unavailable: '对方未授权或授权已到期',
    peer_not_authorized: '设备未配对或已撤销',
    peer_grant_exists: '已有授权，请先撤销再调整',
    peer_pair_not_pending: '配对申请已处理或过期',
    peer_endpoint_outside_interface: '设备不在所选局域网',
    peer_request_invalid: '输入无效',
    peer_resource_denied: '此操作未获授权',
    peer_endpoint_unavailable: '对端地址不可用',
    peer_pair_conflict: '配对信息冲突',
    peer_local_confirmation_required: '请在本机确认配对'
  };
  return messages[code] ?? '设备连接暂不可用';
}
