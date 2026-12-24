import { useNavigate, useLocation } from 'react-router-dom';
import { ListTree } from 'lucide-react';
import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { monitorPackage } from '@keeco/plugins/monitor/public';
import { marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { MessageActionButton } from '@keeco/components/advanced/MessageActionButton';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type {
  ReplyActionProps,
  TimelinePresentation
} from '@keeco/shared/pluginUI/timelinePresentation';

function ReplyMonitorAction({ target, beforeNavigate }: ReplyActionProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const label = interfaceCopy('查看执行过程');
  return (
    <MessageActionButton
      htmlType="button"
      aria-label={label}
      title={label}
      onClick={() => {
        if (beforeNavigate?.() === false) return;
        const params = new URLSearchParams({ plugin: monitorPackage, ...target });
        navigate(marketPluginsPath + '?' + params, { state: marketDetailOrigin(location) });
      }}
    >
      <ListTree size={15} aria-hidden />
    </MessageActionButton>
  );
}

export const monitorTimeline = {
  replyAction: { id: monitorPackage, View: ReplyMonitorAction }
} satisfies TimelinePresentation;
