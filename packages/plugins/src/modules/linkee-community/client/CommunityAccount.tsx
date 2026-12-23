import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { CommunityAuthorization } from './CommunityAuthorization';
import { CommunityCapabilityContribution } from './CommunityCapabilityContribution';
import { useState } from 'react';
import { Button, Drawer, Space } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { SkillCommunityContribution } from './SkillCommunityContribution';
import { type Connection, type HubKind, canContribute, useCommunityTime } from './connection';

export function CommunityAccount({
  category,
  status,
  reload
}: {
  category: HubKind;
  status: Extract<Connection, { enabled: true }>;
  reload: () => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [publisherId, setPublisherId] = useState<string>();
  const now = useCommunityTime();
  const allowed = canContribute(status, category, now);
  // A permanent grant keeps the far-future sentinel out of the expiry notice.
  const remaining = status.permanent
    ? Infinity
    : status.expiresAt
      ? Date.parse(status.expiresAt) - now
      : Infinity;
  const expiry = status.expiresAt ? new Date(status.expiresAt).toLocaleDateString() : null;
  return (
    <Space wrap>
      {status.reconnectRequired && (
        <StatusNotice as="span" tone="warning" role="status">
          {copy('社区授权已失效，请重新授权。')}
        </StatusNotice>
      )}
      {remaining <= 7 * 86400000 && (
        <StatusNotice as="span" tone="info" role="status">
          {copy(
            remaining <= 0 ? '灵玑授权已到期，请重新授权。' : '灵玑授权即将到期，可在社区续期。'
          )}{' '}
          {expiry}
        </StatusNotice>
      )}
      <Button onClick={() => setOpen(true)}>
        {status.account ? status.account.username : copy('关联社区账号')}
      </Button>
      {allowed && category === 'skills' && (
        <SkillCommunityContribution
          key={JSON.stringify([status.account?.id, status.settingsUrl])}
          attribution={status.attribution}
          submissionsUrl={status.submissionsUrl}
        />
      )}
      {allowed && (category === 'plugins' || category === 'agents') && (
        <Button onClick={() => setPublisherId(status.account?.id)}>{copy('向社区投稿')}</Button>
      )}
      <Drawer
        open={open}
        overlaySize="standard"
        title={copy('灵玑社区账号')}
        onClose={() => setOpen(false)}
      >
        {open && (
          <CommunityAuthorization
            key={JSON.stringify([status.attribution, status.account?.id, status.settingsUrl])}
            status={status}
            now={now}
            reload={reload}
          />
        )}
      </Drawer>
      {category === 'plugins' || category === 'agents' ? (
        <CommunityCapabilityContribution
          key={status.settingsUrl}
          kind={category}
          publisherId={publisherId ?? ''}
          attribution={status.attribution}
          submissionsUrl={status.submissionsUrl}
          open={!!publisherId && publisherId === status.account?.id && allowed}
          onClose={() => setPublisherId(undefined)}
          onError={reload}
        />
      ) : null}
    </Space>
  );
}
