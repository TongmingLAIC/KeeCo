export function isManifestResourceName(name: string): boolean;
export type ResourceKind = 'Plugin' | 'Agent' | 'Workflow' | 'Skill' | 'Mcp';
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
    purpose?: string;
    section?: string;
    annotations?: Record<string, string>;
    labels?: Record<string, string>;
    i18n?: Record<string, Record<string, string>>;
    tags?: ManifestTags;
  };
  spec: {
    platforms?: ('ios' | 'android' | 'windows' | 'macos' | 'linux' | 'web')[];
    targets?: { dsh?: { path: string } };
    agentPlugins?: Fields;
    sourceName?: string;
    hostEntry?: string;
    path?: string;
    contains?: ResourceReferences;
    uses?: ResourceReferences;
    dependencies?: Record<string, ManifestDependency>;
    patches?: Record<string, Fields> | Fields[];
    operations?: Record<string, Fields>;
    permissions?: Record<string, Fields>;
    operationGroups?: Record<string, Fields>;
    publicActions?: Record<string, Fields>;
    identities?: Record<string, Fields>;
    connections?: Record<string, Fields>;
  };
}
export function parseManifest(source: string): {
  root: string;
  resources: Map<string, ManifestResource>;
  owners: Map<string, string>;
};
export function checkManifest(source: string): { root: string; resources: number };
