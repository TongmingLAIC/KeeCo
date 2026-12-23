import {
  feishuWorkSources,
  type FeishuWorkSource,
  type FeishuWorkSettings
} from '@keeco/contracts';

export const setupKeys = ['installationId', 'connectionId', 'sources', 'purchase'] as const;
const sources = Object.keys(feishuWorkSources) as FeishuWorkSource[];

export function readSetup(params: URLSearchParams) {
  if (!setupKeys.some((key) => params.has(key))) return;
  const field = (key: string) => (params.getAll(key).length === 1 ? params.get(key)! : '');
  const asked = field('sources').split(',');
  const purchase = field('purchase') === '1';
  return {
    installationId: field('installationId'),
    connectionId: field('connectionId'),
    sources: sources.filter(
      (source) => asked.includes(source) || (source === 'approval' && purchase)
    ),
    purchase
  };
}

export function selectedSources(settings: FeishuWorkSettings, chat: boolean): FeishuWorkSource[] {
  return sources.filter((source) =>
    source === 'chat' ? chat : source === 'mail' ? settings.mail !== 'off' : settings.approvals
  );
}

export function workAuthorization(
  connectionId: string | undefined,
  selected: FeishuWorkSource[],
  purchase: boolean
) {
  const params = new URLSearchParams({ plugin: '@keeco/plugins/feishu', setup: 'work' });
  if (connectionId) params.set('connectionId', connectionId);
  params.set('sources', selected.join(','));
  if (purchase) params.set('purchase', '1');
  return '/market/plugins?' + params;
}

export function emptyPurchase() {
  return {
    connectionId: '',
    definitionCode: '',
    orderField: '',
    amountField: '',
    spreadsheetToken: '',
    range: ''
  };
}

export function newSettings(
  setup: ReturnType<typeof readSetup>,
  original: FeishuWorkSettings | undefined,
  installationId: string,
  connectionId: string,
  defaultModel?: string | null
): FeishuWorkSettings {
  if (original && !setup) return original;
  const same =
    original?.installationId === installationId && original.connectionId === connectionId;
  return {
    installationId,
    connectionId,
    chatIds: same && setup?.sources.includes('chat') ? original.chatIds : [],
    mail: setup?.sources.includes('mail') ? 'unread' : 'off',
    approvals: !!setup?.sources.includes('approval'),
    ...(setup?.purchase
      ? { purchase: same && original.purchase ? original.purchase : emptyPurchase() }
      : {}),
    leadMinutes: original?.leadMinutes ?? 0,
    modelId: original?.modelId ?? defaultModel ?? '',
    notify: original?.notify ?? false,
    timezone: original?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    briefTime: original?.briefTime ?? '09:00'
  };
}
