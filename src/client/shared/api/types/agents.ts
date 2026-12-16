import type { AssetDisplayMetadata } from '../../assetLocalization';
import type { AgentReleaseChannel } from '@keeco/shared/api/types/agentLifecycle';
import type {
  AgentConfig,
  AgentLaunchContext,
  AgentLaunchPolicy,
  AgentLaunchQuery,
  AgentPluginPolicy,
  AgentRuntimePolicy,
  AgentVisibilityPolicy,
  GlobalTagView
} from './common';
import type { AssetLocalization } from '@keeco/contracts';

// ---- Agent catalog and grants ----

export type AgentVisibilityScope = 'tenant' | 'private' | 'users';

export type AgentGrantStatus = 'enabled' | 'disabled' | 'suspended';

export type AgentReleaseStatus = 'published' | 'revoked';

// Release channels use the same vocabulary as agent authoring.
export type AgentExperienceSurfaceKind =
  'chat' | 'workspace' | 'api' | 'files' | 'terminal' | 'logs' | 'metrics';

export interface AgentGrantVisibilityPolicy {
  scope: AgentVisibilityScope;
  userIds: string[];
}

export interface AgentExperienceSurface {
  id: string;
  kind: AgentExperienceSurfaceKind;
  title: string;
  serviceName: string;
  path: string;
}

export interface AgentReleaseProjection extends Omit<AssetDisplayMetadata, 'name' | 'description'> {
  releaseId: string;
  agentId: string;
  revisionId: string;
  revisionDigest: string;
  key: string;
  name: string;
  description: string;
  tags: string[];
  channel: AgentReleaseChannel;
  plugins: string[];
  surfaces: AgentExperienceSurface[];
  sandbox: boolean;
  status: AgentReleaseStatus;
  publishedAt: string;
}

export interface AgentGrant {
  installationId?: string | null;
  grantId: string;
  tenantId: string;
  agentId: string;
  currentReleaseId: string;
  ownerUserId: string;
  displayName: string;
  status: AgentGrantStatus;
  visibility: AgentGrantVisibilityPolicy;
  pinned: boolean;
  grantedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface AvailableAgentGrant {
  grant: AgentGrant;
  release: AgentReleaseProjection;
}

export interface CreateAgentGrantRequest {
  displayName?: string;
  visibility: AgentGrantVisibilityPolicy;
  pinned?: boolean;
}

export interface UpdateAgentGrantRequest {
  releaseId?: string;
  status?: Exclude<AgentGrantStatus, 'suspended'>;
  displayName?: string;
  visibility?: AgentGrantVisibilityPolicy;
  pinned?: boolean;
}

export interface UpgradeAgentGrantRequest {
  releaseId: string;
}

export interface AgentCatalogView extends Omit<AssetDisplayMetadata, 'name' | 'description'> {
  executionAvailable?: boolean;
  missing?: string[];
  conversation?: import('@keeco/contracts').ConversationSpec;
  enterpriseProvided?: boolean;
  id: string;
  tenantId?: string;
  tenantAgentId?: string;
  agentDefinitionId?: string;
  agentReleaseId?: string;
  key?: string;
  name: string;
  subtitle: string;
  description: string;
  systemPrompt?: string;
  plugin: string;
  department: string;
  tags: string[];
  listTags: string[];
  tagRefs?: GlobalTagView[];
  listTagRefs?: GlobalTagView[];
  icon: string;
  accent: string;
  rating: number;
  usageCount: number;
  launchMode?: string;
  launchRoute: string;
  launchQuery: AgentLaunchQuery;
  status: string;
  tenantStatus?: string;
  source?: string;
  driverKind?: string;
  publisher?: string;
  avatarUrl?: string;
  config?: AgentConfig;
  ownerUserId?: string;
  visibilityPolicy?: AgentVisibilityPolicy;
  releaseVersion?: string;
  runtimeProvider?: string;
  runtimeClass?: string;
  runtimeProfile?: string;
  plugins?: string[];
  optionalPlugins?: string[];
  availablePlugins?: string[];
  availableSkills?: string[];
  isNew?: boolean;
  isHot?: boolean;
  isRecommended?: boolean;
  isBeta?: boolean;
  lastUsedAt?: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface TenantAgentAdminView extends AgentCatalogView {
  visibilityPolicy: AgentVisibilityPolicy;
  runtimePolicy: AgentRuntimePolicy;
  launchPolicy: AgentLaunchPolicy;
  pluginPolicy: AgentPluginPolicy;
  config: AgentConfig;
  pinned: boolean;
}

export interface TenantSkillView extends Omit<AssetDisplayMetadata, 'name' | 'description'> {
  /** Effective management permission evaluated by the skill owner. */
  canManage?: boolean;
  enterpriseProvided?: boolean;
  origin?: 'builtin' | 'authored' | 'imported' | 'unrecorded';
  localPath?: string;
  createdByCurrentUser?: boolean;
  id: string;
  tenantId: string;
  name: string;
  description: string;
  status: 'active' | 'archived';
  catalogSource?: 'tenant' | 'platform';
  latestRevisionId?: string;
  latestRevisionNumber: number;
  latestRevisionDigest?: string;
  /** Executable publication pin, distinct from the skill manifest digest. */
  latestPublicationDigest?: string;
  latestRevisionStatus?: 'ready' | 'needs_resolution';
  latestRevisionRevoked: boolean;
  /** Stable tenant-unique activation key. Skills only; empty for legacy rows. */
  key?: string;
  providerRevisionId?: string;
  operations?: string[];
  createdAt: string;
  updatedAt: string;
}

/** Agent Plugins skill component and its actual KeeCo publication state. */
export interface StandardPackageSkillView extends Omit<
  AssetDisplayMetadata,
  'name' | 'description'
> {
  packageId: string;
  packageKey: string;
  packageDigest: string;
  componentId: string;
  name: string;
  description: string;
  version: string | null;
  importedAt: string;
  availability: 'package-only' | 'published';
  skillId?: string;
  revisionId?: string;
  /** Digest consumed by Agent candidate dependency resolution. */
  publicationDigest?: string;
}

export interface PluginView extends Omit<AssetDisplayMetadata, 'description'> {
  installationHandle: string;
  packageKey: string;
  packageVersion: string;
  displayName: string;
  description: string;
  projectionDigest: string;
  policyReceiptDigest: string;
  componentKey: string;
  componentKind: 'builtin' | 'mcp_server' | 'http_toolset';
  pluginKey: string;
  definitionRevisionDigest: string;
  interfaceSchemaDigest: string;
  operations: string[];
  protocol: 'builtin' | 'http' | 'mcp';
}

export interface CreateTenantSkillRequest extends Omit<AssetLocalization, 'name' | 'description'> {
  key?: string;
  name: import('@keeco/contracts').AssetText;
  description?: import('@keeco/contracts').AssetText;
  instruction?: string;
}

export type SkillAssetKindView = 'instruction' | 'reference' | 'code';

export interface SkillAssetEntryView {
  path: string;
  kind: SkillAssetKindView;
  mediaType: string;
  contentDigest: string;
  sizeBytes: number;
}

export interface SkillManifestView extends AssetLocalization {
  schemaVersion: 'skill-manifest.tlaic.io/v1' | 'skill-manifest.tlaic.io/v2';
  /** v2 only: logical path of the instruction entry asset. */
  entry?: string;
  /** v1 only: inline entry document. */
  instructionTemplate?: string;
  inputSchemaDigest: string;
  outputSchemaDigest: string;
  pluginKeys?: string[];
  operations: string[];
  /** v2 only: the manifest digest closes over every asset digest. */
  assets?: SkillAssetEntryView[];
}

export interface TenantSkillRevisionView {
  id: string;
  tenantId: string;
  skillId: string;
  revisionNumber: number;
  status: 'ready' | 'needs_resolution';
  manifest?: SkillManifestView;
  manifestDigest?: string;
  sourceDigest?: string;
  reasonCodes?: string[];
  revoked: boolean;
  createdAt: string;
}

export interface SkillConversionDocumentInput {
  name: string;
  mediaType: string;
  content: string;
}

export interface SkillConversionInput {
  description: string;
  documents: SkillConversionDocumentInput[];
}

export interface CreateTenantSkillRevisionRequest {
  expectedLatestRevisionId?: string | null;
  manifest?: SkillManifestView;
  sourceDigest?: string;
  conversion?: SkillConversionInput;
}

export type OpenSkillMarket = string;

export interface OpenSkillMarketView {
  id: string;
  displayName: string;
  supportsSearch: boolean;
  homepage?: string;
}

export interface SearchSkillImportsRequest {
  market: OpenSkillMarket;
  query: string;
  limit?: number;
}

export interface SkillImportRequest {
  expectedSourceDigest?: string;
  market?: OpenSkillMarket;
  owner?: string;
  slug?: string;
  version?: string;
  /** owner/slug or a public skill URL (SkillHub / ClawHub / GitHub / SKILL.md) */
  ref?: string;
}

export interface SkillImportListingView {
  market: string;
  owner?: string;
  slug: string;
  name: string;
  description?: string;
  version?: string;
  sourceUrl?: string;
  tags?: string[];
}

export interface SkillImportReviewFindingView {
  code: string;
  severity: 'block' | 'warn' | 'info';
  message: string;
}

export interface SkillImportDraftView {
  key: string;
  name: string;
  description?: string;
  market: string;
  owner?: string;
  slug: string;
  version?: string;
  sourceUrl?: string;
  tags?: string[];
  operations: string[];
  instruction: string;
  inputSchema?: string;
  outputSchema?: string;
  sourceDigest: string;
  manifestDigest?: string;
  skippedFiles?: string[];
  review: {
    allowed: boolean;
    findings: SkillImportReviewFindingView[];
  };
}

export interface SkillImportPreviewView {
  draft: SkillImportDraftView;
  projectAction: 'create' | 'reuse' | 'update';
  revisionAction: 'create' | 'skip' | 'blocked';
}

export interface SkillImportResultView {
  projectId: string;
  revisionId?: string;
  key: string;
  projectAction: string;
  revisionAction: string;
  manifestDigest?: string;
  sourceDigest: string;
}

export interface SkillAssetMetadataView {
  contentDigest: string;
  mediaType: string;
  sizeBytes: number;
  createdBy?: string;
  createdAt: string;
}

export interface RevokeTenantSkillRevisionRequest {
  reasonCode: string;
}

export interface TenantSkillRevisionRevocationView {
  id: string;
  revisionId: string;
  reasonCode: string;
  createdAt: string;
}

export interface AgentLaunchResult {
  requestId: string;
  agentId: string;
  installationId: string;
  targetId: string;
  targetKind: 'installation';
  launchMode: 'internal_route';
  targetUrl: '/agent-runtime';
  routePath: '/agent-runtime';
  context: AgentLaunchContext;
  status: 'ready';
}

export interface FeedbackRecordView {
  id: string;
  tenantId?: string;
  userId?: string;
  title: string;
  description: string;
  category: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface SubmitFeedbackRequest {
  title: string;
  description: string;
  category?: string;
  source?: string;
  contactEmail?: string;
}
