import { useMutation } from '@tanstack/react-query';
import { Check, X } from 'lucide-react';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { apiCommand } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { KeeActionButton } from './KeeCard';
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
      <KeeActionButton
        label={copy('采纳')}
        icon={<Check size={16} aria-hidden />}
        active={item.rating === 'up'}
        aria-pressed={item.rating === 'up'}
        disabled={feedback.isPending}
        onClick={() => feedback.mutate('up')}
      />
      <KeeActionButton
        label={copy('忽略')}
        icon={<X size={16} aria-hidden />}
        active={item.rating === 'down'}
        aria-pressed={item.rating === 'down'}
        disabled={feedback.isPending}
        onClick={() => feedback.mutate('down')}
      />
      {feedback.isError && (
        <StatusNotice as="span" tone="error">
          {copy('反馈保存失败，请重试。')}
        </StatusNotice>
      )}
    </div>
  );
}
