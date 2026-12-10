import { useMutation } from '@tanstack/react-query';
import { Button } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { apiCommand } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { KeeActivityPage } from './workspace';

export function ReminderFeedback({
  item,
  onSave
}: {
  item: KeeActivityPage['items'][number];
  onSave: () => unknown;
}) {
  const feedback = useMutation({
    mutationFn: (rating: 'up' | 'down') =>
      apiCommand(
        `/api/v1/sessions/${encodeURIComponent(item.sessionId)}/items/${encodeURIComponent(item.id)}/feedback`,
        { rating, reasons: ['其他'], details: rating === 'up' ? '采纳提醒' : '忽略提醒' }
      ),
    onSuccess: () => void onSave()
  });
  return (
    <div className="kee-feedback" role="group" aria-label={copy('提醒反馈')}>
      <Button
        size="small"
        aria-pressed={item.rating === 'up'}
        disabled={feedback.isPending}
        onClick={() => feedback.mutate('up')}
      >
        {copy('采纳')}
      </Button>
      <Button
        size="small"
        aria-pressed={item.rating === 'down'}
        disabled={feedback.isPending}
        onClick={() => feedback.mutate('down')}
      >
        {copy('忽略')}
      </Button>
      {feedback.isError && (
        <StatusNotice as="span" tone="error">
          {copy('反馈保存失败，请重试。')}
        </StatusNotice>
      )}
    </div>
  );
}
