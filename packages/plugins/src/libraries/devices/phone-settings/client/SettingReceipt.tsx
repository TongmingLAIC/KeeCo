import { handoffOutcome, settingEvidence } from '../../client/deviceHandoff';
import type { ReceiptRenderer, ReceiptFact } from '@keeco/shared/pluginUI/deviceReceipt';

export const setting: ReceiptRenderer = ({ action, status, scope }) => {
  const value = settingEvidence(action, status, scope.feedback, scope.settingKey);
  if (!value) return;
  const facts: ReceiptFact[] = [['设置项', value.name]];
  if (value.previous) facts.push(['操作前', value.previous]);
  facts.push(['当前状态', value.current]);
  if (value.rule) facts.push(['KeeCo 规则', value.rule]);
  if (value.filter) facts.push(['通知过滤方式', value.filter]);
  return { status: handoffOutcome(action, status, scope.feedback), facts };
};
