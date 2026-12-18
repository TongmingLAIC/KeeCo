import type { OperationManifest } from './connector-registry.js';

export const feishuModuleOperations = {
  calendar: ['list-calendars', 'read-events', 'update-event', 'delete-event'],
  documents: ['read-document', 'list-document-blocks'],
  'document-writing': ['create-document', 'append-paragraphs', 'replace-text-block'],
  wiki: ['list-wiki-spaces', 'get-wiki-node', 'list-wiki-nodes'],
  drive: ['list-files', 'search-documents'],
  sheets: ['read-sheet-range', 'cells-get', 'list-sheets'],
  base: ['read-base-records', 'table-list', 'field-list'],
  tasks: [
    'read-task',
    'get-my-tasks',
    'get-related-tasks',
    'feishu-task.search',
    'list-tasklists',
    'list-tasklist-tasks',
    'list-subtasks'
  ],
  minutes: ['read-transcript', 'feishu-minutes.search', 'detail', 'artifacts'],
  whiteboard: ['read-nodes', 'export-source']
} satisfies Record<string, string[]>;

export function feishuModuleOfOperation(operation: string, connectorId: string) {
  return Object.entries(feishuModuleOperations).find(
    ([, operations]) =>
      operations.includes(operation) || operations.includes(`${connectorId}.${operation}`)
  )?.[0];
}

export interface FeishuPermissionFeature extends Pick<
  OperationManifest,
  'requiredScopes' | 'requiredScopeAlternatives'
> {
  id: string;
  title: string;
  userAuthorization: boolean;
  appAuthorization: boolean;
}

export interface FeishuPermissionIdentity {
  id: string;
  label: string;
  kind: 'user' | 'app';
  status?: 'active' | 'expired';
  clientId: string;
  tenantKey: string | null;
}

export interface FeishuConsentBinding {
  connectionId: string;
  appId: string;
  authMethod: 'oauth-pkce' | 'device-code' | 'client-credentials';
  grantedScopes: readonly string[];
}

export interface FeishuMcpCatalogItem {
  id: string;
  name: string;
  title: string;
  service: string;
  serviceTitle?: string;
  risk: 'read' | 'write' | 'high-risk-write';
  scopes: string[][];
}

export interface FeishuPermissionReport {
  mcpCatalog?: FeishuMcpCatalogItem[];
  mcpAuto?: boolean;
  mcpCatalogStatus?: { source: 'builtin' | 'online' | 'cached'; checkedAt?: string };
  providerAppId?: string;
  userBinding?: FeishuConsentBinding;
  appBinding?: FeishuConsentBinding;
  legacyConnectionId?: string;
  identities: FeishuPermissionIdentity[];
  selectedId: string | null;
  features: FeishuPermissionFeature[];
  scopeTitles: Record<string, string>;
  account: {
    label: string;
    status: 'active' | 'expired';
    scopes: readonly string[];
    disabledModules?: readonly string[];
  } | null;
  platform:
    | { status: 'unconnected' | 'unavailable' | 'select' }
    | {
        status: 'verified';
        clientId: string;
        checkedAt: string;
        scopes: { scopeName: string; scopeType?: 'user' | 'tenant'; grantStatus: 1 | 2 }[];
      };
}

export type FeishuWebRegistration =
  | { phase: 'starting'; attemptId: string; intervalMs: number }
  | { phase: 'waiting'; attemptId: string; url: string; intervalMs: number }
  | { phase: 'ready'; appId: string };
