import type { CommunityReview } from '@keeco/shared/pluginUI/communityReview';
import { useCommunityTime, canContribute } from '../connection';
import { CommunityPublishConsent } from '../CommunityPublishConsent';

export default {
  value: { useCommunityTime, canContribute, CommunityPublishConsent } satisfies CommunityReview
};
