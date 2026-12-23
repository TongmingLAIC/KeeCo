import { contributionEntries } from '@keeco/shared/pluginUI/discovery';
import type { ReactNode } from 'react';
import type { SessionActivity } from '@keeco/shared/pluginUI/sessionPanels';
import { getSessionDetail } from '../session/sessionApi';

const activities = contributionEntries<SessionActivity>(
  'session.activity',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.activity.ts',
    { eager: true, import: 'default' }
  )
);
const loadSession = (id: string, signal: AbortSignal) => getSessionDetail(id, signal);

export function SessionActivityProvider({
  enabled,
  children
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  return activities.reduceRight<ReactNode>(
    (content, { value: { Provider } }) => (
      <Provider enabled={enabled} getSessionDetail={loadSession}>
        {content}
      </Provider>
    ),
    children
  );
}

export function SessionActivityRow({
  sessionId,
  children
}: {
  sessionId: string;
  children: ReactNode;
}) {
  return activities.reduceRight<ReactNode>(
    (content, { value: { Row } }) => <Row sessionId={sessionId}>{content}</Row>,
    children
  );
}

export function SessionActivityIndicators(props: {
  sessionId?: string;
  projectIds?: readonly string[];
}) {
  return activities.map(({ owner, value: { Indicator } }) =>
    Indicator ? <Indicator key={owner} {...props} /> : null
  );
}
