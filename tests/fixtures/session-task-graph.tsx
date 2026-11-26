import { setupI18n } from '../../src/client/shared/i18n';
import { createRoot } from 'react-dom/client';
import { CollaborationTasks } from '../../src/client/app/session/CollaborationActivity';
import type { SessionItemView } from '../../src/client/app/session/types';

const items: SessionItemView[] = ['prepare', 'publish'].map((id, index) => ({
  itemId: 'delegation:' + id,
  sessionId: 'session',
  kind: 'call',
  parentItemId: null,
  revision: 1,
  throughCursor: 'cursor',
  audience: 'members',
  payload: {
    lastEventType: 'delegation.updated',
    delegationId: id,
    title: id,
    delegationState: index ? 'failed' : 'settled',
    ...(index ? { waitFor: ['prepare'], failure: { message: 'Missing attachment' } } : {})
  }
}));
setupI18n('zh-CN');
createRoot(document.getElementById('root')!).render(<CollaborationTasks items={items} />);
