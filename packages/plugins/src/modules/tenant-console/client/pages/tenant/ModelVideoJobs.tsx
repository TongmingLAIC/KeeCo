import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useQuery, useMutation } from '@tanstack/react-query';
import { Alert, App, Button, Space, Table, Tag } from '@keeco/components/basic';
import { apiQuery, apiCommand, apiResponse, apiErrorFromResponse } from '@keeco/shared/api/client';

type VideoJob = {
  id: string;
  status: string;
  progress: number | null;
  canCancel: boolean;
  cancelRequested: boolean;
  delivery: string;
  billing: string;
  errorCode: string | null;
  createdAt: string;
};
const labels: Record<string, string> = {
  queued: '等待处理',
  admitting: '检查额度',
  submitting: '正在提交',
  running: '生成中',
  settling: '正在结算',
  succeeded: '已生成',
  failed: '失败',
  cancelled: '已取消',
  outcome_unknown: '提交结果待核对'
};
const statusColors: Record<string, string> = {
  succeeded: 'success',
  failed: 'error',
  outcome_unknown: 'warning'
};
const failures: Record<string, string> = {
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
export function ModelVideoJobs({ modelId }: { modelId: string }) {
  const { message, modal } = App.useApp();
  const path = `/api/v1/models/${encodeURIComponent(modelId)}/video-jobs`;
  const query = useQuery({
    queryKey: ['model-video-jobs', modelId],
    queryFn: ({ signal }) => apiQuery<{ data: VideoJob[] }>(path, { signal }),
    refetchInterval: 5000
  });
  const cancel = useMutation({
    mutationFn: (id: string) => apiCommand(`${path}/${encodeURIComponent(id)}/cancel`, {}),
    onSuccess: () => {
      message.success('已提交取消请求');
      void query.refetch();
    },
    onError: () => message.error('未能提交取消请求，请重试。')
  });
  const download = useMutation({
    mutationFn: async (id: string) => {
      const response = await apiResponse(`${path}/${encodeURIComponent(id)}/content`);
      if (!response.ok) throw await apiErrorFromResponse(response);
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `video-${id}.mp4`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    },
    onError: () => message.error('下载失败，请重试。')
  });
  return (
    <Space orientation="vertical" style={{ width: '100%' }}>
      <Button variant="outlined" onClick={() => void query.refetch()} loading={query.isFetching}>
        刷新
      </Button>
      {query.isError && (
        <Alert
          type="error"
          showIcon
          title="视频任务加载失败"
          action={<Button onClick={() => void query.refetch()}>重试</Button>}
        />
      )}
      <Table<VideoJob>
        rowKey="id"
        dataSource={query.data?.data ?? []}
        loading={query.isPending}
        scroll={{ x: 760 }}
        pagination={{ pageSize: 10 }}
        locale={{ emptyText: query.isError ? '无法读取任务' : '暂无视频任务' }}
        columns={[
          {
            title: '创建时间',
            dataIndex: 'createdAt',
            render: (value: string) => new Date(value).toLocaleString()
          },
          {
            title: '状态',
            render: (_, job) => (
              <Space orientation="vertical">
                <Tag bordered={false} color={statusColors[job.status] ?? 'default'}>
                  {labels[job.status] ?? job.status}
                  {job.cancelRequested && job.status !== 'cancelled' ? ' · 已请求取消' : ''}
                </Tag>
                {job.status === 'running' && job.progress != null && (
                  <span className="model-video-progress">已生成 {job.progress}%</span>
                )}
                {job.errorCode && (
                  <StatusNotice as="span" tone="info">
                    {failures[job.errorCode] ?? '任务需要核对，请查看请求记录。'}
                  </StatusNotice>
                )}
              </Space>
            )
          },
          {
            title: '用量',
            render: (_, job) =>
              job.billing === 'unconfirmed'
                ? '待核对，保留额度'
                : job.billing === 'recorded'
                  ? '已入账'
                  : '待结算'
          },
          {
            title: '结果',
            render: (_, job) =>
              job.delivery === 'ready' ? (
                <Button
                  loading={download.isPending && download.variables === job.id}
                  onClick={() => download.mutate(job.id)}
                >
                  下载视频
                </Button>
              ) : job.delivery === 'unavailable' ? (
                '视频不可用'
              ) : job.status === 'succeeded' ? (
                '正在保存视频'
              ) : (
                '—'
              )
          },
          {
            title: '操作',
            render: (_, job) =>
              job.canCancel ? (
                <Button
                  disabled={job.cancelRequested}
                  loading={cancel.isPending && cancel.variables === job.id}
                  onClick={() =>
                    modal.confirm({
                      title: '取消这个视频任务？',
                      content: '取消请求提交后无法撤回，供应商确认后任务停止。',
                      okText: '取消任务',
                      okButtonProps: { danger: true },
                      cancelText: '保留任务',
                      onOk: () => cancel.mutate(job.id)
                    })
                  }
                >
                  {job.cancelRequested ? '等待取消确认' : '取消任务'}
                </Button>
              ) : job.status === 'running' ? (
                '供应商不支持取消'
              ) : (
                '—'
              )
          }
        ]}
      />
    </Space>
  );
}
