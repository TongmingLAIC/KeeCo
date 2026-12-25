export function isManifestResourceName(name: string): boolean;
export function assertPluginRequirementRanges(
  declaration: import('@keeco/contracts').PluginDeclaration | undefined,
  client: import('@keeco/contracts').PluginRuntimeMetadata['client']
): void;
export type ResourceKind = 'Plugin' | 'Agent' | 'Workflow' | 'Skill' | 'Mcp' | 'Model';
export type ResourceGroup = 'plugins' | 'agents' | 'workflows' | 'skills' | 'mcps';
export type MemberReference = { name?: string; namespace?: string; dependency?: string };
export function manifestResourceKey(kind: ResourceKind, name: string, namespace?: string): string;
export function manifestMemberKey(
  group: ResourceGroup,
  alias: string,
  ref: MemberReference,
  namespace?: string
): string;
export type ResourceReferences = Partial<Record<ResourceGroup, Record<string, MemberReference>>>;
export type Json = null | boolean | number | string | Json[] | { [name: string]: Json };
export type Fields = { [key: string]: Json };
export type ManifestTags = Record<string, string[]> | Record<string, Fields>;
export function isLocaleTagLists(tags: ManifestTags): tags is Record<string, string[]>;
export interface ManifestDependency {
  package?: string;
  version?: string;
  manifest?: string;
  digest?: string;
}
export type ManifestModelDiscovery =
  { mode: 'manual' } | { mode: 'list'; protocol: string; endpoint?: string };
export interface ManifestModelRoute {
  wire?: import('@keeco/contracts/omniroute/model-service-setup').ModelRouteWire;
  parameterProfiles?: import('@keeco/contracts/omniroute/model-service-setup').RegisteredModelServiceRoute['parameterProfiles'];
  discoverEffort?: true;
  endpoint: string;
  protocol: string;
  adapter?: import('@keeco/contracts/model-operation-schema').ModelAdapterDeclaration;
  setup?: { order: number; suggestedModel?: string };
  operations: Record<string, string>;
  operationSchemas?: Record<
    string,
    import('@keeco/contracts/model-operation-schema').ModelOperationDescription
  >;
  discovery: ManifestModelDiscovery;
}
export interface ManifestModelQuery {
  endpoint: string;
  credential: string;
  protocol: string;
  version: string;
}
export interface ManifestResource {
  apiVersion: 'keeco.dev/v1alpha1';
  kind: ResourceKind;
  metadata: {
    version?: string;
    name: string;
    namespace?: string;
    title?: string;
    description?: string;
    developer?: string;
    source?: string;
    references?: import('@keeco/contracts').PluginReference[];
    icon?: string;
    documentation?: {
      path: string;
      title?: string;
      i18n?: Record<string, Record<string, string>>;
    }[];
    purpose?: string;
    section?: string;
    annotations?: Record<string, string>;
    labels?: Record<string, string>;
    i18n?: Record<string, Record<string, string>>;
    tags?: ManifestTags;
  };
  spec: {
    at?: boolean;
    platforms?: ('ios' | 'android' | 'windows' | 'macos' | 'linux' | 'web')[];
    targets?: { dsh?: { path: string } };
    agentPlugins?: Fields;
    sourceName?: string;
    hostEntry?: string;
    path?: string;
    contains?: ResourceReferences;
    uses?: ResourceReferences;
    dependencies?: Record<string, ManifestDependency>;
    requires?: import('@keeco/contracts').PluginCapabilityRequirement[];
    client?: { requires: import('@keeco/contracts').PluginClientRequirement[] };
    patches?: Record<string, Fields> | Fields[];
    operations?: Record<string, Fields>;
    permissions?: Record<string, Fields>;
    operationGroups?: Record<string, Fields>;
    publicActions?: Record<string, Fields>;
    identities?: Record<string, Fields>;
    connections?: Record<string, Fields>;
    network?: string[];
    credentials?: Record<
      string,
      {
        label: string;
        secret: true;
        kind?: import('@keeco/contracts/model-service-interfaces').ModelCredentialKind;
        purpose?: import('@keeco/contracts/model-service-interfaces').ModelCredentialPurpose;
      }
    >;
    endpoints?: Record<
      string,
      { title?: string; baseUrl: string; aliases?: string[]; credentialOptions: string[] }
    >;
    modelQueries?: Record<string, ManifestModelQuery>;
    usageQueries?: Record<string, ManifestModelQuery>;
    services?: Partial<
      Record<
        | 'language'
        | 'embeddings'
        | 'rerank'
        | 'image'
        | 'audio'
        | 'video'
        | 'extension'
        | 'realtime',
        { routes: Record<string, ManifestModelRoute> }
      >
    >;
  };
}
export function readModelAdapterModules(
  resource: ManifestResource,
  read: (path: string) => Uint8Array
): Record<string, string>;
export interface ManifestParseOptions {
  /** Accept Model service declarations; only the host build registers them. */
  modelServices?: boolean;
}
export function parseManifest(
  source: string,
  options?: ManifestParseOptions
): {
  root: string;
  resources: Map<string, ManifestResource>;
  owners: Map<string, string>;
};
export function checkManifest(
  source: string,
  options?: ManifestParseOptions
): { root: string; resources: number };
