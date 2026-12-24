import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { playbackReview } from './devicePlayback';
import type { ReceiptRenderer } from '@keeco/shared/pluginUI/deviceReceipt';

export const playback: ReceiptRenderer = ({ action, status, scope }) => {
  if (status === 'opened') return { status: copy('已交给系统处理') };
  if (status !== 'completed') return;
  const result = playbackReview(scope.command, scope.playback);
  if (!result) return { status: copy('已提交播放控制请求，未核实结果') };
  const command =
    action === 'music.control' && scope.command === 'play' && scope.replaceQueue === true
      ? copy('替换播放队列并播放')
      : result.command;
  return {
    status: result.summary,
    facts: [
      ['本次请求', command],
      ['播放器回报', result.status]
    ]
  };
};
