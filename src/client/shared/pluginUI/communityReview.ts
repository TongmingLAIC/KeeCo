import { optionalContribution } from './discovery';
import type { LinkeeCommunityStatus as CommunityStatus } from '@keeco/contracts';
type HubKind = 'agents' | 'skills' | 'plugins' | 'mcp';

export interface CommunityReview {
  useCommunityTime(): number;
  canContribute(status: CommunityStatus, category: HubKind, now: number): boolean;
  CommunityPublishConsent(props: {
    value?: boolean;
    onChange?: (checked: boolean) => void;
  }): React.ReactNode;
}

export const communityReview = optionalContribution<CommunityReview>(
  'community.review',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/community.review.ts',
    { eager: true, import: 'default' }
  )
);
