import type { ComponentType } from 'react';
import { contributionEntries } from '@keeco/shared/pluginUI/discovery';
import { catalogAccountConnectionHref } from '../plugins/catalog/managementContributions';
import './ProfileConnectionsSection.css';

const sections = contributionEntries<ComponentType<{ href: typeof catalogAccountConnectionHref }>>(
  'profile.devices',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/profile.devices.ts',
    { eager: true, import: 'default' }
  )
);

export default function ProfileDeviceConnections() {
  return sections.map(({ owner, value: Section }) => (
    <Section key={owner} href={catalogAccountConnectionHref} />
  ));
}
