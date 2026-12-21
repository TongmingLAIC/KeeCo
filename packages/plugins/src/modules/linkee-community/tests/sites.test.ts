import { describe, expect, it } from 'vitest';
import { communitySites, defaultCommunity } from '../sites.js';

// The hub detail card links out with `site.publicOrigin`, so a wrong fallback
// would send users to the publishing platform instead of the community site.
const detailUrl = (site: { publicOrigin: string }, category: string, id: string) => {
  const url = new URL(`/hub/${category}/detail`, site.publicOrigin);
  url.searchParams.set('id', id);
  return url.href;
};

describe('communitySites origin resolution', () => {
  it('falls a configured site without publicOrigin back to the community origin', () => {
    const [site] = communitySites({
      origin: 'https://community.example.cn',
      publishOrigin: 'https://ops.community.example.cn'
    });
    expect(site.id).toBe('configured');
    expect(site.publicOrigin).toBe('https://community.example.cn');
    expect(site.publishOrigin).toBe('https://ops.community.example.cn');
    expect(detailUrl(site, 'skills', 'cap_1')).toBe(
      'https://community.example.cn/hub/skills/detail?id=cap_1'
    );
  });

  it('keeps the official pair detail links on the community domains', () => {
    const [primary, backup] = communitySites(defaultCommunity);
    expect(primary.publicOrigin).toBe('https://linkee.ac.cn');
    expect(primary.publishOrigin).toBe('https://ops.linkee.ac.cn');
    expect(backup).toMatchObject({ id: 'backup', publicOrigin: 'https://linkee.tlaic.ac.cn' });
    expect(detailUrl(primary, 'plugins', 'cap_1')).toBe(
      'https://linkee.ac.cn/hub/plugins/detail?id=cap_1'
    );
  });
});
