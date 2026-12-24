import { expect, it } from 'vitest';
import { keePanelHref, keePanelRequest } from './keePanel';

it('translates legacy /kee deep links to the session address', () => {
  expect(keePanelHref('/kee', '')).toBe('/session?kee=overview');
  expect(keePanelHref('/kee', '?view=items')).toBe('/session?kee=items');
  // The retired session view lands on 总览 like every unknown view.
  expect(keePanelHref('/kee', '?view=session')).toBe('/session?kee=overview');
  expect(keePanelRequest('?kee=items')).toEqual({ view: 'items' });
  expect(keePanelRequest('?kee=unknown')).toEqual({ view: 'overview' });
  expect(keePanelRequest('?project=p1')).toBeNull();
});
