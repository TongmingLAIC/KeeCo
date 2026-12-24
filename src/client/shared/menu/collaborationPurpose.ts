import { applicationCatalog } from '@keeco/shared/applications/catalog';
import type { CollaborationPurpose } from '@keeco/shared/api';

export function parseCollaborationPurpose(value?: string | null): CollaborationPurpose {
  const normalized = value?.trim();
  if (normalized === 'conversion' || normalized === 'automation') return normalized;
  return 'general';
}

export function collaborationPurposeHomePath(purpose: CollaborationPurpose): string {
  if (purpose === 'general') return '/';
  return `/?purpose=${encodeURIComponent(purpose)}`;
}

export function collaborationPurposePath(
  purpose: CollaborationPurpose,
  collaborationId?: string
): string {
  const params = new URLSearchParams();
  if (purpose !== 'general') params.set('purpose', purpose);
  const cid = collaborationId?.trim();
  if (cid) params.set('cid', cid);
  const query = params.toString();
  return query ? `/?${query}` : '/';
}

export function collaborationPurposeLabel(purpose: CollaborationPurpose): string | undefined {
  if (purpose === 'conversion') return applicationCatalog.conversion.name;
  if (purpose === 'automation') return applicationCatalog.automation.name;
  return undefined;
}

export function purposeConversationInitialPrompt(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const prompt = (value as { initialPrompt?: unknown }).initialPrompt;
  return typeof prompt === 'string' && prompt.trim() ? prompt.trim() : undefined;
}
