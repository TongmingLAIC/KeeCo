/**
 * Centralized TanStack Query key factory. Hierarchical keys so a mutation can
 * invalidate a whole resource (e.g. ['providers']) or a specific view.
 */
export const installedSkillCatalogKey = ['installed-skills'] as const;
export const queryKeys = {
  auth: {
    me: ['auth', 'me'] as const,
    selfProfile: ['auth', 'selfProfile'] as const
  },
  feedback: {
    all: ['self', 'feedback'] as const
  },
  agentCenter: {
    all: ['agentCenter'] as const,
    selfAll: ['self', 'agentCenter'] as const,
    tenantAll: ['tenant', 'agentCenter'] as const,
    releaseCatalog: (params?: unknown) =>
      ['tenant', 'agentCenter', 'releases', params ?? 'all'] as const,
    tenantGrants: (params?: unknown) =>
      ['tenant', 'agentCenter', 'grants', params ?? 'all'] as const,
    selfGrants: (params?: unknown) => ['self', 'agentCenter', 'grants', params ?? 'all'] as const,
    selfAgents: (params?: unknown) => ['self', 'agentCenter', 'agents', params ?? 'all'] as const,
    tenantAgents: (params?: unknown) =>
      ['tenant', 'agentCenter', 'agents', params ?? 'all'] as const
  },
  agentLifecycle: {
    all: ['tenant', 'agentLifecycle'] as const,
    agents: ['tenant', 'agentLifecycle', 'agents'] as const,
    agent: (agentId: string) => ['tenant', 'agentLifecycle', 'agents', agentId] as const,
    draft: (agentId: string) => ['tenant', 'agentLifecycle', 'agents', agentId, 'draft'] as const,
    editor: (agentId: string) => ['tenant', 'agentLifecycle', 'agents', agentId, 'editor'] as const,
    candidateConfiguration: (agentId: string, candidateId: string) =>
      [
        'tenant',
        'agentLifecycle',
        'agents',
        agentId,
        'candidates',
        candidateId,
        'configuration'
      ] as const,
    installationConfiguration: (installationId: string, environmentId: string) =>
      [
        'tenant',
        'agentLifecycle',
        'installations',
        installationId,
        'configuration',
        environmentId
      ] as const,
    construction: (agentId: string, runId: string) =>
      ['tenant', 'agentLifecycle', 'agents', agentId, 'construction', runId] as const,
    constructions: (agentId: string, sourceKind: string) =>
      ['tenant', 'agentLifecycle', 'agents', agentId, 'constructions', sourceKind] as const,
    evidence: (agentId: string, candidateId: string) =>
      [
        'tenant',
        'agentLifecycle',
        'agents',
        agentId,
        'candidates',
        candidateId,
        'evidence'
      ] as const,
    admission: (agentId: string, candidateId: string) =>
      [
        'tenant',
        'agentLifecycle',
        'agents',
        agentId,
        'candidates',
        candidateId,
        'admission'
      ] as const,
    revisions: (agentId: string) =>
      ['tenant', 'agentLifecycle', 'agents', agentId, 'revisions'] as const,
    releases: (agentId: string) =>
      ['tenant', 'agentLifecycle', 'agents', agentId, 'releases'] as const,
    /** T8 调试历史: the signed-in owner's debug conversations for one agent. */
    debugSessions: (agentId: string) =>
      ['tenant', 'agentLifecycle', 'agents', agentId, 'debugSessions'] as const,
    workflows: ['tenant', 'agentLifecycle', 'workflows'] as const,
    workflowAuthorizationMode: [
      'tenant',
      'agentLifecycle',
      'workflows',
      'authorizationMode'
    ] as const,
    plugins: ['tenant', 'agentLifecycle', 'plugins'] as const,
    selfPlugins: ['self', 'agentLifecycle', 'plugins'] as const,
    mcpTools: ['self', 'agentLifecycle', 'mcpTools'] as const,
    selfWorkflows: ['self', 'workflows'] as const,
    workflowInstallations: ['self', 'workflow-installations'] as const,
    workflow: (workflowId: string) =>
      ['tenant', 'agentLifecycle', 'workflows', workflowId] as const,
    workflowDraft: (workflowId: string) =>
      ['tenant', 'agentLifecycle', 'workflows', workflowId, 'draft'] as const,
    workflowEditor: (workflowId: string) =>
      ['tenant', 'agentLifecycle', 'workflows', workflowId, 'editor'] as const
  },
  runtimeExecutions: {
    all: ['runtime', 'executions'] as const,
    list: (params?: unknown) => ['runtime', 'executions', 'list', params ?? 'all'] as const,
    detail: (executionId: string) => ['runtime', 'executions', executionId] as const,
    result: (executionId: string) => ['runtime', 'executions', executionId, 'result'] as const,
    observation: (executionId: string) =>
      ['runtime', 'executions', executionId, 'observation'] as const,
    unknownEffectResolutionCandidate: (executionId: string, effectId: string) =>
      ['runtime', 'executions', executionId, 'effects', effectId, 'resolution-candidate'] as const
  },
  agentExecutions: {
    all: ['runtime', 'agentExecutions'] as const,
    detail: (executionId: string) => ['runtime', 'agentExecutions', executionId] as const,
    result: (executionId: string) => ['runtime', 'agentExecutions', executionId, 'result'] as const,
    plugins: (executionId: string) =>
      ['runtime', 'agentExecutions', executionId, 'plugins'] as const,
    observation: (executionId: string) =>
      ['runtime', 'agentExecutions', executionId, 'observation'] as const
  },
  collaborationPluginCatalog: {
    current: ['self', 'collaborationPluginCatalog'] as const
  },
  sessionPluginCatalog: {
    current: ['session', 'pluginCatalog'] as const
  },
  collaborationRuns: {
    all: ['self', 'collaborationRuns'] as const,
    list: (limit: number, agentId?: string) =>
      ['self', 'collaborationRuns', 'list', limit, agentId ?? ''] as const,
    detail: (collaborationId: string) => ['self', 'collaborationRuns', collaborationId] as const,
    run: (collaborationId: string, runId: string) =>
      ['self', 'collaborationRuns', collaborationId, 'runs', runId] as const,
    plugins: (collaborationId: string, runId: string) =>
      ['self', 'collaborationRuns', collaborationId, 'runs', runId, 'plugins'] as const,
    usage: (collaborationId: string) =>
      ['self', 'collaborationRuns', collaborationId, 'usage'] as const
  },
  matters: {
    all: ['self', 'matters'] as const,
    list: (params: number | import('../api/types').MatterListParams) =>
      ['self', 'matters', 'list', params] as const,
    detail: (matterId: string) => ['self', 'matters', matterId] as const,
    stats: () => ['self', 'matters', 'stats'] as const,
    documents: (matterId: string) => ['self', 'matters', matterId, 'documents'] as const,
    members: (matterId: string) => ['self', 'matters', matterId, 'members'] as const,
    memory: (matterId: string) => ['self', 'matters', matterId, 'memory'] as const,
    events: (matterId: string, after: number) =>
      ['self', 'matters', matterId, 'events', after] as const,
    goalBindings: (matterId: string) => ['self', 'matters', matterId, 'goalBindings'] as const,
    collaborationContext: (collaborationId: string) =>
      ['self', 'matters', 'collaboration', collaborationId] as const
  },
  agentAttachments: {
    detail: (attachmentId: string) => ['self', 'agentAttachments', attachmentId] as const
  },
  tenantSkills: {
    skills: ['tenant', 'skills'] as const,
    skillRevisions: (revisionId: string) => ['tenant', 'skills', 'revisions', revisionId] as const
  },
  selfSkills: {
    skills: ['self', 'skills'] as const,
    standardPackages: ['self', 'skills', 'standard-packages'] as const,
    skill: (id: string) => ['self', 'skills', id] as const,
    skillRevisions: (revisionId: string) => ['self', 'skills', 'revisions', revisionId] as const,
    skillAsset: (digest: string) => ['self', 'skills', 'assets', digest] as const
  },
  skillHub: {
    sources: ['skillHub', 'sources'] as const,
    search: (input: unknown) => ['skillHub', 'search', input] as const,
    detail: (sourceKey: string, remoteAssetId: string) =>
      ['skillHub', 'detail', sourceKey, remoteAssetId] as const,
    filesystem: (sourceKey: string, remoteAssetId: string, version: string) =>
      ['skillHub', 'filesystem', sourceKey, remoteAssetId, version] as const,
    file: (sourceKey: string, remoteAssetId: string, version: string, path: string) =>
      ['skillHub', 'file', sourceKey, remoteAssetId, version, path] as const,
    installed: ['skillHub', 'installed'] as const,
    useFacts: (filter: unknown) => ['skillHub', 'useFacts', filter] as const
  },
  notifications: {
    all: ['self', 'notifications'] as const,
    list: (params?: unknown) => ['self', 'notifications', params ?? 'latest'] as const
  },
  automation: {
    all: ['tenant', 'automation'] as const,
    tasks: () => ['tenant', 'automation', 'tasks'] as const,
    runs: (taskId: string) => ['tenant', 'automation', 'runs', taskId] as const
  },
  conversion: {
    all: ['self', 'conversion'] as const,
    jobs: () => ['self', 'conversion', 'jobs'] as const,
    job: (id: string) => ['self', 'conversion', 'jobs', id] as const
  },
  knowledge: {
    all: ['knowledge'] as const,
    bases: (scope: unknown) => ['knowledge', scope, 'bases'] as const,
    base: (scope: unknown, id: string) => ['knowledge', scope, 'bases', id] as const,
    documents: (scope: unknown, knowledgeBaseId: string) =>
      ['knowledge', scope, 'bases', knowledgeBaseId, 'documents'] as const,
    chunks: (scope: unknown, knowledgeBaseId: string, documentId: string) =>
      ['knowledge', scope, 'bases', knowledgeBaseId, 'documents', documentId, 'chunks'] as const,
    workflowUsage: (scope: unknown, knowledgeBaseId: string) =>
      ['knowledge', scope, 'bases', knowledgeBaseId, 'workflow-usage'] as const
  },
  tenants: ['tenants'] as const,
  users: ['users'] as const,
  loginEvents: {
    all: ['loginEvents'] as const,
    list: (params: unknown) => ['loginEvents', 'table', params] as const
  },
  identityGovernance: {
    members: ['identityGovernance', 'members'] as const,
    roles: ['identityGovernance', 'roles'] as const,
    sso: ['identityGovernance', 'sso'] as const,
    teams: ['identityGovernance', 'teams'] as const
  },
  enterpriseAuth: ['settings', 'enterpriseAuth'] as const,
  tenantEmailDomains: ['settings', 'tenantEmailDomains'] as const,
  defaultInitialPassword: ['settings', 'defaultInitialPassword'] as const,
  platformFeishuOAuth: ['settings', 'platformFeishuOAuth'] as const,
  asrSettings: ['settings', 'asr'] as const,
  loginHosts: {
    all: ['settings', 'loginHosts'] as const,
    detail: (hostId: string) => ['settings', 'loginHosts', hostId] as const,
    oauth: (hostId: string, provider: string) =>
      ['settings', 'loginHosts', hostId, 'oauth', provider] as const
  },
  loginConfig: ['public', 'loginConfig'] as const,
  serviceAccounts: {
    governance: ['serviceAccounts', 'governance'] as const
  },
  providers: ['providers'] as const,
  providerProtocolChecks: (providerId: string) =>
    ['providers', providerId, 'protocolChecks'] as const,
  modelAssets: {
    models: ['modelAssets', 'models'] as const,
    protocols: ['modelAssets', 'protocols'] as const
  },
  platformModelSpecs: {
    all: ['platform', 'modelSpecs'] as const
  },
  catalog: ['catalog'] as const,
  providerRoutes: {
    all: ['providerRoutes'] as const,
    forCatalog: (catalogId: string) => ['providerRoutes', catalogId] as const
  },
  protocolRouteGraph: {
    forCatalog: (catalogId: string) => ['protocolRouteGraph', catalogId] as const,
    self: (modelId: string) => ['self', 'protocolRouteGraph', modelId] as const
  },
  tags: {
    all: ['tags'] as const,
    list: (params?: unknown) => ['tags', params ?? 'all'] as const
  },
  tables: {
    tenants: (params: unknown) => ['tenants', 'table', params] as const,
    users: (params: unknown) => ['users', 'table', params] as const,
    providers: (params: unknown) => ['providers', 'table', params] as const,
    tags: (params: unknown) => ['tags', 'table', params] as const,
    catalog: (params: unknown) => ['catalog', 'table', params] as const
  },
  grants: ['grants'] as const,
  selfModels: ['self', 'models'] as const,
  selfModelsAuthoring: ['self', 'models', 'authoring'] as const,
  selfMaas: {
    all: ['self', 'maas'] as const,
    providers: ['self', 'maas', 'providers'] as const,
    models: ['self', 'maas', 'models'] as const,
    modelSpecs: ['self', 'maas', 'modelSpecs'] as const,
    protocolSpecs: ['self', 'maas', 'protocolSpecs'] as const,
    modelServices: ['self', 'maas', 'modelServices'] as const,
    modelServiceConnections: ['self', 'maas', 'modelServiceConnections'] as const
  },
  gatewayAPIKeys: {
    all: ['self', 'gateway', 'apiKeys'] as const,
    models: ['self', 'gateway', 'apiKeys', 'models'] as const,
    list: ['self', 'gateway', 'apiKeys', 'list'] as const
  },
  gatewaySecurity: {
    policy: ['tenant', 'gateway', 'securityPolicy'] as const
  },
  usage: {
    platform: (params?: unknown) => ['usage', 'platform', params ?? 'current'] as const,
    tenant: (params?: unknown) => ['usage', 'tenant', params ?? 'current'] as const,
    self: (params?: unknown) => ['usage', 'self', params ?? 'current'] as const,
    health: (params?: unknown) => ['usage', 'health', params ?? 'current'] as const,
    exportDetail: (id: string) => ['usage', 'exports', id] as const,
    requestTraces: (params?: unknown) => ['usage', 'requestTraces', params ?? 'current'] as const,
    requestTraceStatistics: (params?: unknown) =>
      ['usage', 'requestTraceStatistics', params ?? 'current'] as const,
    requestTrace: (id: string) => ['usage', 'requestTraces', id] as const,
    selfRequestTrace: (id: string) => ['usage', 'self', 'requestTraces', id] as const,
    llmContext: (id: string, params?: unknown) =>
      ['usage', 'requestTraces', id, 'llmContext', params ?? 'first'] as const
  },
  billing: {
    providerBills: (month?: string) => ['billing', 'providerBills', month ?? 'all'] as const,
    calibrations: (month?: string) => ['billing', 'calibrations', month ?? 'all'] as const,
    exchangeRates: (limit?: number) => ['billing', 'exchangeRates', limit ?? 'latest'] as const
  },
  quota: {
    tenant: ['quota', 'tenant'] as const,
    centerTenant: (id: string) => ['quota', 'centerTenant', id] as const,
    self: (params?: unknown) => ['quota', 'self', params ?? 'current'] as const,
    risks: (month?: string) => ['quota', 'risks', month ?? 'current'] as const
  },
  tenantGovernanceConfig: (id: string) => ['tenants', 'governanceConfig', id] as const,
  observability: {
    all: ['observability'] as const,
    summary: (scope: string) => ['observability', scope, 'summary'] as const,
    channels: (scope: string) => ['observability', scope, 'channels'] as const
  },
  ops: {
    all: ['ops'] as const,
    instancesRuntime: (scope: string) => ['ops', scope, 'instancesRuntime'] as const,
    capacityScheduling: (scope: string) => ['ops', scope, 'capacityScheduling'] as const,
    observabilityAlerts: (scope: string) => ['ops', scope, 'observabilityAlerts'] as const,
    runtimeEvents: (scope: string) => ['ops', scope, 'runtimeEvents'] as const
  },
  sandbox: {
    all: ['sandbox'] as const,
    fleet: (scope: string) => ['sandbox', scope, 'fleet'] as const,
    detail: (scope: string, sandboxId: string) => ['sandbox', scope, 'detail', sandboxId] as const,
    workspaceStatus: ['sandbox', 'workspaceStatus'] as const
  },
  audit: {
    center: ['audit', 'center'] as const,
    centerList: (params?: unknown) => ['audit', 'center', params ?? 'latest'] as const,
    tenant: ['audit', 'tenant'] as const,
    tenantList: (params?: unknown) => ['audit', 'tenant', params ?? 'latest'] as const
  }
};
