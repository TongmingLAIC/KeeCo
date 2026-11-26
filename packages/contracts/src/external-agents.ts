import type { AssetI18n } from './asset-localization.js';
import type { PluginReference } from './plugin-references.js';
import { z } from 'zod';

/** Native configuration keeps model requests outside the KeeCo model catalog. */
export const EXTERNAL_AGENT_MODEL_CONTENT_POLICY = Object.freeze({
  dlp: 'not-covered',
  modelAuthority: 'external-private'
} as const);
export const EXTERNAL_AGENT_GATEWAY_CONTENT_POLICY = Object.freeze({
  dlp: 'gateway-policy',
  modelAuthority: 'keeco-gateway'
} as const);
export const EXTERNAL_AGENT_DLP_NOTICE =
  'DLP 未覆盖：此智能体使用自有订阅账号或 API Key，模型请求未经过 KeeCo 内容检查。';

/** Provider keys are protocol aliases, never KeeCo entity IDs. */
export const externalAgentProviderSchema = z.enum([
  'codex',
  'claude-code',
  'opencode',
  'cursor',
  'kimi-work',
  'zcode',
  'workbuddy',
  'deepseek-harness',
  'openclaw',
  'hermes-agent'
]);
export type ExternalAgentProvider = z.infer<typeof externalAgentProviderSchema>;
export const externalAgentDirectoryProviderSchema = externalAgentProviderSchema.extract([
  'codex',
  'zcode',
  'workbuddy',
  'deepseek-harness',
  'hermes-agent',
  'cursor',
  'openclaw'
]);
export const externalAgentSelectionSchema = z.union([
  externalAgentProviderSchema,
  z.templateLiteral(['registered:', z.uuidv7()])
]);
export type ExternalAgentSelection = z.infer<typeof externalAgentSelectionSchema>;
export function isRegisteredAgent(value: ExternalAgentSelection): value is `registered:${string}` {
  return value.startsWith('registered:');
}
export function externalAgentRunCapability(selection: ExternalAgentSelection) {
  return isRegisteredAgent(selection) ? 'external.registered.run' : `external.${selection}.run`;
}
const agentName = z.string().trim().min(1).max(160);
export const protocolAgentInputSchema = z.discriminatedUnion('protocol', [
  z.strictObject({
    protocol: z.literal('A2A'),
    cardUrl: z.string().trim().max(4096).url(),
    name: agentName.optional()
  }),
  z.strictObject({
    protocol: z.literal('ACP'),
    name: agentName.optional(),
    command: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .regex(/^[^\0\r\n]+$/),
    args: z
      .array(
        z
          .string()
          .max(8192)
          .regex(/^[^\0]*$/)
      )
      .max(128)
  })
]);
export type ProtocolAgentInput = z.infer<typeof protocolAgentInputSchema>;
export const protocolAgentSummarySchema = z.object({
  id: z.uuidv7(),
  name: agentName,
  protocol: z.enum(['A2A', 'ACP'])
});
export type ProtocolAgentSummary = z.infer<typeof protocolAgentSummarySchema>;

export const externalAgentNames: Record<ExternalAgentProvider, string> = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  'kimi-work': 'Kimi Work',
  zcode: 'ZCode',
  workbuddy: 'WorkBuddy',
  'deepseek-harness': 'DeepSeek Harness',
  openclaw: 'OpenClaw',
  'hermes-agent': 'Hermes Agent'
};
/** Native references are provenance, not KeeCo identity or resource authorization. */
export interface NativeAgentSource {
  provider: ExternalAgentProvider;
  projectPath: string | null;
  sessionRef?: string;
  /** Host adapter supports resumption; execution still requires current grants. */
  resumeSupported?: boolean;
}
export interface NativeAgentHistory {
  state: 'ready' | 'unsupported' | 'unavailable';
  messages: Array<{ role: 'input' | 'agent'; text: string; index: number }>;
  truncated: boolean;
  /** Structured peer facts; protocol references never become KeeCo entity IDs. */
  activities?: ExternalAgentActivity[];
  projected?: boolean;
  /** Adapter-declared read-only observation capability; not a run completion. */
  observation?: {
    mode: 'snapshot';
    state: 'current' | 'partial' | 'unavailable';
    refreshAfterMs: number;
  };
}

export interface ExternalActivityResult {
  nativeStatus?: string;
  outcome: 'success' | 'nonzero_exit' | 'error' | 'declined' | 'canceled' | 'unknown';
  exitCode?: number;
}

export interface ExternalAgentActivity {
  evidence?: 'external-agent-reported' | 'keeco-observed';
  threadId: string;
  turnId: string;
  itemRef: string;
  kind: 'message' | 'reasoning' | 'plan' | 'tool' | 'input' | 'turn';
  status: 'running' | 'succeeded' | 'failed' | 'canceled' | 'unknown';
  result?: ExternalActivityResult;
  /** Source turn lifecycle is independent of individual tool results. */
  observation?: 'current' | 'partial' | 'unavailable';
  phase?: 'commentary' | 'final_answer';
  text?: string;
  title?: string;
  toolType?: string;
  input?: string;
  output?: string;
  steps?: Array<{ text: string; status: 'pending' | 'in_progress' | 'completed' }>;
  truncated?: boolean;
}
export interface ExternalAgentAvailability {
  namespace?: string;
  references?: PluginReference[];
  description?: string;
  icon?: string;
  i18n?: AssetI18n;
  /** Declared adapter interface, not evidence of a successful live handshake. */
  connectionProtocol?: string;
  supportedProtocols?: string[];
  modelContentPolicy?:
    typeof EXTERNAL_AGENT_MODEL_CONTENT_POLICY | typeof EXTERNAL_AGENT_GATEWAY_CONTENT_POLICY;
  provider: ExternalAgentProvider;
  name: string;
  aliases: string[];
  installed: boolean;
  available: boolean;
  state:
    | 'not-installed'
    | 'disabled'
    | 'unsupported'
    | 'connection-required'
    | 'configuration-required'
    | 'login-required'
    | 'authorization-required'
    | 'available';
  message: string;
  installationUrl: string;
  authentication: 'not-checked' | 'signed-out' | 'signed-in' | 'configured' | 'error';
}
export interface ExternalAgentSetup {
  authMode?: 'local' | 'oauth' | 'api-key' | 'keeco';
  baseUrl?: string;
  hasApiKey?: boolean;
  model: string;
  models: Array<{ id: string; name: string }>;
  authentication: ExternalAgentAvailability['authentication'];
  login: {
    state: 'idle' | 'pending' | 'completed' | 'failed' | 'cancelled';
    url?: string;
  };
  message?: string;
}
export interface ExternalAgentCatalog {
  agents: ExternalAgentAvailability[];
  pendingIntegrations?: ExternalAgentPendingIntegration[];
}

/** References belong to the external application, never KeeCo entity IDs or grants. */
export interface ExternalAgentLibrary {
  provider: ExternalAgentProvider;
  state: 'ready' | 'not-found' | 'unsupported' | 'unavailable';
  source: 'local-metadata' | 'native-protocol';
  /** Only methods actually verified in this connection, not advertised capability claims. */
  protocol?: { name: string; version: string; verifiedMethods: string[] };
  readOnly: true;
  canResume: false;
  truncated: boolean;
  projects: Array<{ path: string; name: string }>;
  sessions: Array<{
    externalRef: string;
    title: string;
    projectPath: string | null;
    updatedAt: string | null;
  }>;
}
/** Inventory only: these values are deliberately not executable provider IDs. */
export interface ExternalAgentPendingIntegration {
  provider: 'zcode' | 'workbuddy';
  name: string;
  installed: boolean;
  cliDetected: boolean;
  available: false;
  state: 'not-installed' | 'integration-required';
  message: string;
  installationUrl: string;
}
