import { rebaseAdminHref, tenantRoute } from '@keeco/shared/menu/consoleRoutes';

export function catalogFilters(search?: URLSearchParams) {
  const filters: Record<string, string> = {};
  for (const key of [
    'q',
    'provider',
    'status',
    'modelSource',
    'details',
    'page',
    'pageSize',
    'sort',
    'order'
  ]) {
    const value = search?.get(key);
    if (value) filters[key] = value;
  }
  return filters;
}

export function modelCatalogPath(tenantId: string, search?: URLSearchParams): string {
  return tenantRoute(tenantId, 'models', catalogFilters(search));
}

export function modelDetailPath(
  tenantId: string,
  modelId: string,
  search?: URLSearchParams
): string {
  return tenantRoute(tenantId, 'models', { ...catalogFilters(search), id: modelId });
}

/** Open the model advanced detail page in a new browser tab. */
export function openModelDetailInNewTab(tenantId: string, modelId: string): void {
  const path = modelDetailPath(tenantId, modelId, new URLSearchParams(window.location.search));
  window.open(rebaseAdminHref(path, window.location.pathname), '_blank', 'noopener,noreferrer');
}
