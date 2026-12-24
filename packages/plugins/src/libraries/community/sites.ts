export type CommunityOptions = {
  origin: string;
  identityKeyFile?: string | undefined;
  publicOrigin?: string | undefined;
  publishOrigin?: string | undefined;
};
const officialSites = [
  { id: 'primary', origin: 'https://linkee.ac.cn', publishOrigin: 'https://ops.linkee.ac.cn' },
  {
    id: 'backup',
    origin: 'https://linkee.tlaic.ac.cn',
    publishOrigin: 'https://ops.linkee.tlaic.ac.cn'
  }
] as const;
export const defaultCommunity = officialSites[0];
export type CommunitySiteId = 'primary' | 'backup' | 'configured';
type Site = { id: CommunitySiteId; origin: string; publicOrigin: string; publishOrigin: string };

export function communitySites(source: CommunityOptions = defaultCommunity): [Site, ...Site[]] {
  const origin = new URL(source.origin).origin;
  const official = officialSites.find((site) => site.origin === origin);
  const publicOrigin = new URL(source.publicOrigin ?? origin).origin;
  const configuredPublisher = source.publishOrigin && new URL(source.publishOrigin).origin;
  // Older desktop and Web templates named this retired official publishing host.
  const publishOrigin =
    official && configuredPublisher === 'https://admin.linkee.ac.cn'
      ? official.publishOrigin
      : configuredPublisher || official?.publishOrigin || origin;
  if (official && publicOrigin === origin && publishOrigin === official.publishOrigin) {
    const other = officialSites.find((site) => site.id !== official.id)!;
    return [
      { ...official, publicOrigin },
      { ...other, publicOrigin: other.origin }
    ];
  }
  return [{ id: 'configured', origin, publicOrigin, publishOrigin }];
}

export function communitySkillSource(source?: CommunityOptions) {
  const [site] = communitySites(source);
  return { key: 'community', origin: site.origin, publishOrigin: site.publishOrigin };
}
