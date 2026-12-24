import { record } from '@keeco/shared/pluginUI/callValues';
import type { TimelinePresentation } from '@keeco/shared/pluginUI/timelinePresentation';
import SkillUpgradeItem from './SkillUpgradeItem';

export const skillsTimeline: TimelinePresentation = {
  renderNotice(item, onChanged) {
    const requestId = record(item.payload)?.skillUpgradeId;
    if (typeof requestId !== 'string' || !requestId) return;
    return <SkillUpgradeItem item={item} requestId={requestId} onChanged={onChanged} />;
  }
};
