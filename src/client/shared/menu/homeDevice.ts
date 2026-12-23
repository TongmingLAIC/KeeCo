export function peerDirectoryView(params: URLSearchParams) {
  const view = params.get('homeView');
  return view === 'projects' || view === 'search' ? view : undefined;
}

export function peerHomePath(device: string, view?: 'projects' | 'search') {
  const params = homeDeviceParams('', device);
  if (view) params.set('homeView', view);
  return '/?' + params.toString();
}

export function homeDeviceParams(search: string | URLSearchParams, device: string) {
  const params = new URLSearchParams(search);
  if (!device || params.get('homeDevice') !== device) params.delete('homeProject');
  if (device) params.set('homeDevice', device);
  else {
    params.delete('homeDevice');
    if (peerDirectoryView(params)) params.delete('homeView');
  }
  return params;
}

/** Only a standalone plugin draft belongs on home. Mixed launch context stays in Session. */
export function isHomePluginDraft(
  state: unknown
): state is { pluginDraft: unknown; launchPrompt: string } {
  return (
    !!state &&
    typeof state === 'object' &&
    'pluginDraft' in state &&
    !!state.pluginDraft &&
    'launchPrompt' in state &&
    typeof state.launchPrompt === 'string' &&
    Object.keys(state).length === 2
  );
}

export function isDesktopHome(location: {
  pathname: string;
  search: string;
  state?: unknown;
}): boolean {
  if (location.pathname === '/' && !location.search && isHomePluginDraft(location.state))
    return true;
  const freshHome =
    location.state !== null &&
    typeof location.state === 'object' &&
    'newConversation' in location.state &&
    location.state.newConversation === true &&
    Object.keys(location.state).length === 1;
  const homeFilters = new Set([
    'homeStart',
    'homeDay',
    'homeTab',
    'homeDone',
    'homeDevice',
    'homeDate',
    'homeSpan',
    'homeView',
    'homeProject',
    'todoConnectionId',
    'todoId'
  ]);
  const hasSessionContext = [...new URLSearchParams(location.search).keys()].some(
    (key) => !homeFilters.has(key)
  );
  if (hasSessionContext || (location.state && !freshHome)) return false;
  return location.pathname === '/desktop' || location.pathname === '/';
}
