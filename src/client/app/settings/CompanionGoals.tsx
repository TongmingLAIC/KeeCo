import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';
import { Button, ContentState } from '@keeco/components/basic';
import { personalCompanionApi } from '../session/personalCompanionApi';
import GoalPane from '../session/GoalPane';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

export function CompanionGoals({
  subjectId,
  revision,
  enabled
}: {
  subjectId: string;
  revision: number;
  enabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const contentId = useId();
  const query = useQuery({
    queryKey: ['companion-goal-session', subjectId],
    queryFn: () => personalCompanionApi.read(),
    enabled: open,
    retry: false
  });
  return (
    <div className="companion-goals">
      <Button
        type="text"
        className="companion-goals-toggle"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen((value) => !value)}
      >
        <span>{interfaceCopy(open ? '收起持续目标' : '持续目标')}</span>
        <ChevronDown size={16} aria-hidden="true" />
      </Button>
      <div id={contentId} hidden={!open}>
        {open && !enabled && (
          <StatusNotice as="p" tone="info" role="status">
            {interfaceCopy('请先保存并启用持续推进。已有目标仍可暂停或停止。')}
          </StatusNotice>
        )}
        {open && query.isError && (
          <LoadFailure title={interfaceCopy('持续目标读取失败')} onRetry={query.refetch} />
        )}
        {open && query.isLoading && <ContentState busy title={interfaceCopy('正在读取…')} />}
        {open && query.data && !query.data.companion && (
          <ContentState
            title={interfaceCopy('暂无持续目标')}
            description={interfaceCopy('在陪伴会话中告诉我你想持续推进的事情。')}
          />
        )}
        {open && query.data?.companion && (
          <GoalPane
            sessionId={query.data.companion.sessionId}
            role="owner"
            revision={revision}
            paused={!enabled}
            heading={false}
            companion
          />
        )}
      </div>
    </div>
  );
}
