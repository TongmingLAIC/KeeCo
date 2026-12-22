import { connectionSetupOperation, enterpriseAuthoringOperation } from '@keeco/contracts';

import { createClientCorrelationToken } from './idempotency';

const MANAGEMENT_TAB_STORAGE_KEY = 'keeco:management-tab';
let memoryTabSelector: string | undefined;
let selectedTenant: string | undefined;

/**
 * Per-tab selector naming this tab's HttpOnly management credential
 * (`<session>_management_<tab>`). sessionStorage keeps a hard refresh of the
 * SAME tab on its live credential inside the server's 15-minute window — the
 * continuity the single-scope auto re-entry already assumes. Trade-off:
 * browsers that copy sessionStorage when duplicating a tab let the copy share
 * this selector; re-entering a scope there revokes the original tab's
 * credential and the server's periodic recheck folds that tab back to the
 * entry gate. A tab without stored state gets a fresh selector; storage
 * failures fall back to a memory-only selector for this page load.
 */
function managementTabSelector(): string {
  if (memoryTabSelector) return memoryTabSelector;
  const fresh = () => createClientCorrelationToken().slice('client:'.length);
  try {
    const stored = sessionStorage.getItem(MANAGEMENT_TAB_STORAGE_KEY);
    if (stored && /^[a-f0-9]{32}$/.test(stored)) {
      memoryTabSelector = stored;
      return memoryTabSelector;
    }
    memoryTabSelector = fresh();
    sessionStorage.setItem(MANAGEMENT_TAB_STORAGE_KEY, memoryTabSelector);
    return memoryTabSelector;
  } catch {
    memoryTabSelector ??= fresh();
    return memoryTabSelector;
  }
}

export function managementRequestHeaders(path: string, audience: string, enterpriseId: unknown) {
  const headers: Record<string, string> = {};
  if (/^\/api\/v1\/auth\/management-session(?:\/|\?|$)/.test(path) || audience === 'management') {
    headers['X-KeeCo-Management-Tab'] = managementTabSelector();
    if (audience === 'management') {
      const tenant = typeof enterpriseId === 'string' ? enterpriseId : selectedTenant;
      headers['X-KeeCo-Management-Scope'] =
        tenant === undefined ? 'unselected' : tenant ? `tenant/${tenant}` : 'platform';
    }
  }
  return headers;
}

let managementActive = false;
let selectionGeneration = 0;
export const MANAGEMENT_SESSION_EXPIRED = 'keeco:management-session-expired';
export function getManagementGeneration(): number {
  return selectionGeneration;
}
export function setManagementCredentialActive(active: boolean): void {
  selectionGeneration++;
  managementActive = active;
  selectedTenant = undefined;
}
/** A background window's cleanup cannot clear a newer foreground selection. */
export function beginManagementCredentialSelection(tenantId?: string): () => void {
  const generation = ++selectionGeneration;
  managementActive = true;
  selectedTenant = tenantId;
  return () => {
    if (generation === selectionGeneration) {
      selectionGeneration++;
      managementActive = false;
      selectedTenant = undefined;
    }
  };
}
/** Selects a separate HttpOnly cookie; this flag grants no server authority. */
export function credentialAudienceFor(path: string, enterpriseId?: unknown): 'use' | 'management' {
  if (!managementActive) return 'use';
  if (/^\/api\/(?:center\/)?v1\/(?:auth|me)(?:\/|$)/.test(path)) return 'use';
  if (/(?:\/available|\/invoke|\/call|\/execute|\/runs|\/hub)(?:\/|$)/.test(path)) return 'use';
  // Session-facing computer-use reads mirror the server's management-gate
  // carve-out: sessionPrincipal-keyed and read-only, so the use credential
  // reaches them; the enabled toggle and ops stay on the management audience.
  if (/^\/api\/v1\/interactions\/computer-use\/(?:apps|status)$/.test(path)) return 'use';
  if (connectionSetupOperation(path) || /^\/api\/v1\/starmap\/agent-groups(?:\/|$)/.test(path))
    return 'management';
  if (
    enterpriseId &&
    (enterpriseAuthoringOperation(path) || path === '/api/v1/model-services/connections')
  )
    return 'management';
  return path.startsWith('/api/center/v1/') ||
    path.startsWith('/prometheus/') ||
    path === '/api/v1/plugin-harness/lifecycle-status' ||
    /^\/api\/v1\/enterprise-codes(?:\/revoke)?$/.test(path.split('?')[0]!) ||
    /^\/api\/v1\/(?:workflows\/authorization-mode|mcp\/(?:approvals|input-requests|endpoint-addresses)|imports\/ecosystem)(?:\/|$)/.test(
      path
    ) ||
    /^\/api\/v1\/interactions\/(?:ops|enterprise-attach-endpoints|enterprise-devices|computer-use)(?:\/|$)/.test(
      path
    ) ||
    /^\/api\/v1\/(?:identity|users|teams|org|quota|billing|websearch|gateway|gateway-keys|audit|login-events|usage|ops|observability|monitor|sandboxes|settings|enterprise-resource-grants|agent-center|model-specs|model-hub|protocol-specs|a2a-peers|tags|knowledge|model-providers|model-grants|model-routes|models|skills|skill|skill-imports|standard-plugins|plugin-packages|plugin-installations|runtime-plugins|runtime-compositions|plugin-configuration|service-accounts)(?:\/|$)/.test(
      path
    )
    ? 'management'
    : 'use';
}
