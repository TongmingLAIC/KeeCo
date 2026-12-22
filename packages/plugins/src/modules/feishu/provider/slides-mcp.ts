import { z } from 'zod';
import { localTool } from './catalog-request.js';
import { token } from './domain-protocol.js';

const path = z.strictObject({ xml_presentation_id: token });
const route = '/open-apis/slides_ai/v1/xml_presentations/{xml_presentation_id}/history/revert';
const resource = (id: string) => 'slides_ai/v1/xml_presentations/' + id + '/history/revert';
const status = z.enum(['running', 'done', 'partial_failed', 'failed']);
const identifier = z.string().max(1024).regex(/^\S+$/);

const revert = localTool(
  {
    name: 'slides.xml_presentation.history.revert',
    title: '回滚演示文稿版本',
    service: 'slides',
    method: 'POST',
    path: route,
    risk: 'high-risk-write',
    scopes: [['slides:presentation:write_only'], ['slides:presentation:update']]
  },
  '用户确认当前文稿、源版本和目标版本后仅提交一次。只有 done 表示成功。running 时按 poll_after_ms 等待后用原 task_id 调用 slides.xml_presentation.history.revert_status 查询，禁止重复回滚。',
  z.strictObject({ path, data: z.strictObject({ history_version_id: identifier }) }),
  ({ path, data }) => ({
    method: 'POST',
    path: resource(path.xml_presentation_id),
    data,
    read(raw) {
      const receipt = z
        .object({
          task_id: identifier,
          status,
          poll_after_ms: z.int().nonnegative().optional(),
          history_version_id: z.literal(data.history_version_id).optional()
        })
        .parse(raw);
      return { ...receipt, completed: receipt.status === 'done' };
    }
  })
);

const progress = localTool(
  {
    name: 'slides.xml_presentation.history.revert_status',
    title: '查询演示文稿回滚进度',
    service: 'slides',
    method: 'GET',
    path: route + '_status',
    risk: 'read',
    scopes: [['slides:presentation:read']]
  },
  '使用原文稿和原回滚任务 ID 查询进度。只有 done 表示成功，partial_failed 需报告失败项，禁止自动重试回滚。',
  z.strictObject({ path, params: z.strictObject({ task_id: identifier }) }),
  ({ path, params }) => ({
    method: 'GET',
    path: resource(path.xml_presentation_id) + '_status',
    params,
    read(raw) {
      const receipt = z
        .object({
          task_id: z.literal(params.task_id).optional(),
          status,
          history_version_id: identifier.optional(),
          failed_block_tokens: z.array(identifier).optional()
        })
        .refine((r) => r.status !== 'done' || !r.failed_block_tokens?.length)
        .parse(raw);
      return { ...params, ...receipt, completed: receipt.status === 'done' };
    }
  })
);

export const slideReverts = [revert, progress];
