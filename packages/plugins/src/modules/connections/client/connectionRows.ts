import {
  AUTH_METHOD_IDS,
  connectionIndexViewSchema,
  type AuthMethodId,
  type ConnectionIndexView
} from '@keeco/contracts';

import type { ConnectionListRow, ProviderCatalogEntry } from './connectionAttempt';

export const browserAuthMethods = ['oauth-pkce', 'device-code'] as const;
export function isBrowserAuthMethod(method: string): method is (typeof browserAuthMethods)[number] {
  return method === 'oauth-pkce' || method === 'device-code';
}

export function reauthorizationMethod(previous: string, methods?: readonly AuthMethodId[]) {
  if (previous === 'secret-input' && methods && !methods.includes(previous))
    return methods.find(isBrowserAuthMethod);
  return AUTH_METHOD_IDS.find((id) => id === previous);
}

const indexedRowSchema = connectionIndexViewSchema.strip();

/** Legacy service rows also carry connectionId/status; only native rows have these fields. */
export function isIndexedConnection(row: ConnectionListRow): row is ConnectionIndexView {
  return indexedRowSchema.safeParse(row).success;
}

/** Connection permissions are persisted by operation ID, shared across provider connectors. */
export function connectionOperationChoices(provider: ProviderCatalogEntry) {
  const choices = new Map<string, { id: string; label: string }>();
  for (const connector of provider.connectors) {
    for (const operation of connector.operations) {
      if (!choices.has(operation.id)) {
        choices.set(operation.id, { id: operation.id, label: operation.title });
      }
    }
  }
  return [...choices.values()];
}

export function connectionScopes(
  provider: ProviderCatalogEntry,
  enabledOperations: readonly string[] = [],
  grantedScopes: readonly string[] = [],
  authorizationScopes?: readonly string[]
): string[] {
  return [
    ...new Set([
      ...(authorizationScopes ?? provider.manifest.authorizationScopes ?? []),
      ...grantedScopes,
      ...provider.connectors.flatMap((connector) =>
        connector.operations
          .filter(
            (operation) =>
              enabledOperations.length === 0 || enabledOperations.includes(operation.id)
          )
          .flatMap((operation) => operation.requiredScopes)
      )
    ])
  ];
}

export function connectionScopeTitles(provider: ProviderCatalogEntry): Record<string, string> {
  return Object.fromEntries(
    Object.entries(provider.manifest.scopes ?? {}).map(([id, scope]) => [id, scope.title])
  );
}
