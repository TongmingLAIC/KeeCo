import type { ComponentType } from 'react';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import { capabilityMarks } from '@keeco/shared/assets/logos/capabilities';
import { discoverContributions, uniqueEntries } from '@keeco/shared/pluginUI/discovery';

export type SessionActionMark =
  | { providers: readonly string[]; src: string; inset?: boolean }
  | { providers: readonly string[]; View: ComponentType }
  | { communication: string; inset: boolean };

const marks = discoverContributions<SessionActionMark>(
  'session.actionMark',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/session.actionMark.ts',
    { eager: true, import: 'default' }
  )
);
const providers = uniqueEntries(
  'session.actionMark',
  marks.flatMap((mark) =>
    'providers' in mark ? mark.providers.map((name) => [name.toLowerCase(), mark] as const) : []
  )
);
const communication = uniqueEntries(
  'session.actionMark.communication',
  marks.flatMap((mark) => ('communication' in mark ? [[mark.communication, mark] as const] : []))
);

export function sessionActionMark(provider: string) {
  const mark = providers.get(provider.toLowerCase());
  if (mark) return mark;
  const logo = resolveCommunicationLogo(provider);
  return {
    src: logo?.src ?? capabilityMarks.plugin,
    inset: logo ? communication.get(logo.key)?.inset : false
  };
}
