import { expect, it } from 'vitest';
import {
  baseStatusLabel,
  documentStatusLabel,
  engineTypeLabel,
  formatBytes,
  knowledgeKindLabel,
  visibilityLabel,
  workflowUsageSourceLabel
} from './knowledgePresentation';

it('rolls a rounded 1024.0 KB knowledge file into megabytes', () => {
  expect(formatBytes(12)).toBe('12 B');
  expect(formatBytes(2048)).toBe('2.0 KB');
  expect(formatBytes(1_048_525)).toBe('1.0 MB');
});

it('names unknown knowledge codes in Chinese instead of leaking them', () => {
  expect(knowledgeKindLabel('future_kind')).toBe('其他知识库类型');
  expect(baseStatusLabel('future_status')).toBe('状态未知');
  expect(documentStatusLabel('future_status')).toBe('状态未知');
  expect(visibilityLabel('future_scope')).toBe('可见范围未知');
  expect(workflowUsageSourceLabel('future_source')).toBe('其他引用方式');
});

it('names a knowledge engine in Chinese instead of leaking an unknown engine code', () => {
  expect(engineTypeLabel('')).toBe('未配置');
  expect(engineTypeLabel('ragflow')).toBe('RAGFlow');
  expect(engineTypeLabel('future_engine')).toBe('其他引擎');
});
