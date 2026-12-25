import { interfaceCopy } from './interfaceCopy';

/** VideoJob.errorCode is the closed gateway vocabulary for a video task. */
const videoJobFailureLabels: Record<string, string> = {
  video_poll_expired: '上游超过 72 小时未确认结果，请核对供应商任务；预留额度仍保留。',
  video_submission_unknown: '提交结果不明，请核对供应商任务，避免重复生成。',
  video_admission_refused: '权限、路由或额度检查未通过。',
  video_poll_retry: '暂时无法查询上游，系统将继续重试。',
  video_cancel_retry: '尚未确认取消，系统将继续重试。',
  video_delivery_retry: '视频下载未完成，系统将继续重试。',
  video_last_frame_delivery_retry: '尾帧下载未完成，视频已可下载，系统将继续重试尾帧。',
  video_output_expired: '视频输出已过期，无法下载；如仍需要，请重新生成。',
  video_recovery_retry: '任务恢复处理中，系统将继续重试。'
};

export function videoJobFailureLabel(code: string): string {
  return interfaceCopy(videoJobFailureLabels[code] ?? '任务需要核对，请查看请求记录。');
}
