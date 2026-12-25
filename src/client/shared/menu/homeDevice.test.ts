import { describe, expect, it } from 'vitest';
import { homeDeviceParams, isDesktopHome } from '@keeco/shared/menu/homeDevice';

describe('desktop home routing', () => {
  it('keeps a project draft on its selected device only', () => {
    const search = '?homeDevice=mac&homeProject=draft';
    expect(isDesktopHome({ pathname: '/', search })).toBe(true);
    expect(homeDeviceParams(search, 'mac').get('homeProject')).toBe('draft');
    expect(homeDeviceParams(search, 'other').has('homeProject')).toBe(false);
    expect(homeDeviceParams(search, '').has('homeProject')).toBe(false);
  });
  it('opens old todo and calendar bookmarks on home unless they include a session prompt', () => {
    const search =
      '?homeView=todos&todoId=019a55b0-0000-7000-8000-000000000001&homeDate=2026-11-05&homeSpan=week';
    expect(isDesktopHome({ pathname: '/', search })).toBe(true);
    expect(isDesktopHome({ pathname: '/', search: search + '&prompt=hello' })).toBe(false);
  });
  it('keeps homepage filters on home while preserving mixed session deep links', () => {
    const search = '?homeStart=2026-10-25&homeDay=2026-10-28&homeTab=todos&homeDone=1';
    expect(isDesktopHome({ pathname: '/', search })).toBe(true);
    expect(isDesktopHome({ pathname: '/desktop', search })).toBe(true);
    expect(isDesktopHome({ pathname: '/', search: search + '&prompt=hello' })).toBe(false);
  });
  it('preserves collaboration deep links and navigation context', () => {
    expect(isDesktopHome({ pathname: '/', search: '', state: null })).toBe(true);
    expect(isDesktopHome({ pathname: '/', search: '', state: { newConversation: true } })).toBe(
      true
    );
    expect(
      isDesktopHome({
        pathname: '/',
        search: '',
        state: { newConversation: true, mentionAgent: { id: 'a1' } }
      })
    ).toBe(false);
    for (const search of ['?cid=c1', '?purpose=automation', '?prompt=hello', '?id=a1'])
      expect(isDesktopHome({ pathname: '/', search })).toBe(false);
    expect(
      isDesktopHome({ pathname: '/', search: '', state: { mentionAgent: { id: 'a1' } } })
    ).toBe(false);
    expect(isDesktopHome({ pathname: '/agent', search: '' })).toBe(false);
  });
  it('accepts a standalone plugin draft on local home without swallowing mixed launches', () => {
    const state = { pluginDraft: { pluginId: 'documents', value: {} }, launchPrompt: '起草' };
    expect(isDesktopHome({ pathname: '/', search: '', state })).toBe(true);
    expect(isDesktopHome({ pathname: '/', search: '?homeDevice=peer', state })).toBe(false);
    expect(
      isDesktopHome({ pathname: '/', search: '', state: { ...state, purpose: 'other' } })
    ).toBe(false);
  });
  it('recognizes the relocated desktop home at /desktop only in its bare form', () => {
    expect(isDesktopHome({ pathname: '/desktop', search: '', state: null })).toBe(true);
    expect(isDesktopHome({ pathname: '/desktop', search: '?section=files' })).toBe(false);
    expect(isDesktopHome({ pathname: '/desktop', search: '', state: { restore: true } })).toBe(
      false
    );
    // Bare / is the only legacy path still treated as the desktop home; the
    // router redirects it to the assistant before the workspace renders.
    expect(isDesktopHome({ pathname: '/files', search: '' })).toBe(false);
  });
});

it('keeps a selected remote device on the home list', () => {
  expect(isDesktopHome({ pathname: '/', search: '?homeDevice=computer' })).toBe(true);
  expect(isDesktopHome({ pathname: '/', search: '?homeDevice=computer&cid=session' })).toBe(false);
});
