import { encodeBase64Text } from '@keeco/contracts/base64';
import {
  videoInputOptions,
  videoFrameTypes,
  videoFrameBase64Limit
} from '@keeco/contracts/model-protocol';
import { useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Alert,
  Button,
  Checkbox,
  ContentState,
  CopyableText,
  Flex,
  Input,
  InputNumber,
  LoadFailure,
  Modal,
  Popconfirm,
  Select,
  Tag
} from '@keeco/components/basic';
import { FilePicker } from '@keeco/components/basic/SpecialFields';
import { apiCommand, apiGet, apiURL } from '@keeco/shared/api/client';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { formatFullDateTime } from '@keeco/shared/format';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { videoJobFailureLabel } from '@keeco/shared/videoJobFailure';
import './ModelExtensionAction.css';

const endpoint = '/api/self/v1/gateway/videos';
interface VideoTask {
  id: string;
  createdAt: string;
  status:
    | 'queued'
    | 'admitting'
    | 'submitting'
    | 'running'
    | 'settling'
    | 'succeeded'
    | 'cancelled'
    | 'failed'
    | 'outcome_unknown';
  progress: number | null;
  canCancel: boolean;
  cancelRequested: boolean;
  delivery: 'pending' | 'ready' | 'unavailable';
  artifactId: string | null;
  lastFrameArtifactId?: string | null;
  errorCode: string | null;
}

function active(task: VideoTask) {
  return (
    task.delivery === 'pending' ||
    !['succeeded', 'cancelled', 'failed', 'outcome_unknown'].includes(task.status)
  );
}

function taskStatus(task: VideoTask) {
  if (task.status === 'succeeded') {
    if (task.delivery === 'pending') return copy('正在交付');
    return task.delivery === 'ready' ? copy('已完成') : copy('视频暂时无法交付');
  }
  if (task.status === 'cancelled') return copy('已取消');
  if (task.status === 'failed') return copy('失败');
  if (task.status === 'outcome_unknown') return copy('结果未知');
  if (task.cancelRequested) return copy('取消中');
  if (task.status === 'queued') return copy('排队中');
  if (task.status === 'running') return copy('运行中');
  return copy('处理中');
}

async function inlineFrame(file: File) {
  return {
    type: 'base64',
    media_type: file.type,
    data: encodeBase64Text(new Uint8Array(await file.arrayBuffer()))
  };
}

export function ModelVideoAction({
  model,
  disabled,
  protocol = 'video.generations'
}: {
  model: string;
  disabled?: boolean;
  protocol?: string;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="text" disabled={disabled} onClick={() => setOpen(true)}>
        {copy('视频任务')}
      </Button>
      {open && !disabled && (
        <VideoDialog
          key={model + protocol}
          model={model}
          protocol={protocol}
          close={() => setOpen(false)}
        />
      )}
    </>
  );
}

function VideoDialog({
  model,
  close,
  protocol
}: {
  model: string;
  close(): void;
  protocol: string;
}) {
  const options = videoInputOptions(protocol);
  const [fileReset, setFileReset] = useState(0);
  const [first, setFirst] = useState<File>();
  const [last, setLast] = useState<File>();
  const validFrames =
    [first, last].every((file) => !file || videoFrameTypes.some((type) => type === file.type)) &&
    [first, last].reduce((bytes, file) => bytes + 4 * Math.ceil((file?.size ?? 0) / 3), 0) <=
      videoFrameBase64Limit;

  const [prompt, setPrompt] = useState('');
  const [seconds, setSeconds] = useState<number | null>(4);
  const [size, setSize] = useState('1280x720');
  const [lastFrame, setLastFrame] = useState(false);
  const submission = useRef<{ input: string; key: string } | null>(null);
  const list = useQuery({
    queryKey: [...queryKeys.selfMaas.models, model, 'videos'],
    queryFn: ({ signal }) =>
      apiGet<{ data: VideoTask[] }>(endpoint, {
        query: { model },
        signal,
        inheritTenantScope: false
      }),
    gcTime: 0,
    retry: false,
    refetchInterval: ({ state }) =>
      state.status === 'success' && state.data?.data.some(active) ? 5000 : false
  });
  const command = useMutation({
    gcTime: 0,
    networkMode: 'always',
    retry: false,
    mutationFn: async (action: { create: true } | { cancel: string }) => {
      if ('cancel' in action)
        return apiCommand<VideoTask>(
          endpoint + '/' + encodeURIComponent(action.cancel) + '/cancel',
          {}
        );
      const body = {
        model,
        prompt: prompt.trim(),
        seconds,
        size,
        ...(first && { image: await inlineFrame(first) }),
        ...(last && { lastFrame: await inlineFrame(last) }),
        ...(lastFrame && { returnLastFrame: true })
      };
      const input = JSON.stringify(body);
      if (submission.current?.input !== input)
        submission.current = { input, key: createClientIdempotencyKey('model-video') };
      return apiCommand<VideoTask>(endpoint, body, {
        headers: { 'Idempotency-Key': submission.current.key }
      });
    },
    onSuccess: async (_task, action) => {
      if ('create' in action) {
        submission.current = null;
        setPrompt('');
        setFirst(undefined);
        setLast(undefined);
        setFileReset((n) => n + 1);
      }
      await list.refetch();
    }
  });
  const busy = command.isPending;
  const validSize = options.sizes?.has(size) ?? /^\d{3,4}x\d{3,4}$/.test(size);
  const valid =
    validFrames &&
    prompt.trim() &&
    validSize &&
    seconds &&
    Number.isInteger(seconds) &&
    seconds >= options.minSeconds &&
    seconds <= options.maxSeconds;
  return (
    <Modal
      open
      title={copy('视频任务')}
      onCancel={close}
      footer={null}
      closable={!busy}
      keyboard={!busy}
      mask={{ closable: !busy }}
    >
      <div className="model-extension-operation">
        <div>
          {copy('模型 ID')} <CopyableText code value={model} />
        </div>
        <Input.TextArea
          aria-label={copy('视频描述')}
          placeholder={copy('视频描述')}
          maxLength={26000}
          rows={3}
          value={prompt}
          disabled={busy}
          onChange={(event) => setPrompt(event.target.value)}
        />
        <Flex wrap align="end" gap="middle">
          <Flex vertical gap="small">
            <span>{copy('时长（秒）')}</span>
            <InputNumber
              aria-label={copy('时长（秒）')}
              min={options.minSeconds}
              max={options.maxSeconds}
              precision={0}
              value={seconds}
              disabled={busy}
              onChange={setSeconds}
            />
          </Flex>
          <Flex vertical gap="small" flex={1}>
            <span>{copy('视频尺寸')}</span>
            {options.sizes ? (
              <Select
                aria-label={copy('视频尺寸')}
                disabled={busy}
                value={size}
                onChange={setSize}
                options={[...options.sizes].map(([value, ratio]) => ({
                  value,
                  label: value + ' · ' + ratio
                }))}
              />
            ) : (
              <Input
                aria-label={copy('视频尺寸')}
                placeholder="1280x720"
                maxLength={9}
                value={size}
                disabled={busy}
                status={validSize ? undefined : 'error'}
                onChange={(event) => setSize(event.target.value)}
              />
            )}
          </Flex>
        </Flex>
        {options.firstFrame && (
          <Flex wrap gap="middle">
            <FilePicker
              key={fileReset}
              aria-label={copy('首帧（可选）')}
              disabled={busy}
              accept={videoFrameTypes.join(',')}
              onChange={(event) => {
                setFirst(event.target.files?.[0]);
                if (!event.target.files?.length) setLast(undefined);
              }}
            />
            {first && options.lastFrame && (
              <FilePicker
                aria-label={copy('尾帧（可选）')}
                disabled={busy}
                accept={videoFrameTypes.join(',')}
                onChange={(event) => setLast(event.target.files?.[0])}
              />
            )}
            {first && (
              <Button
                type="text"
                disabled={busy}
                onClick={() => {
                  setFirst(undefined);
                  setLast(undefined);
                  setFileReset((n) => n + 1);
                }}
              >
                {copy('清除图片')}
              </Button>
            )}
          </Flex>
        )}
        {!validFrames && (
          <Alert
            type="error"
            title={copy('请选择 JPEG、PNG 或 WebP，图片经 Base64 编码后合计最多 8 MiB。')}
          />
        )}
        {options.lastFrame && (
          <Checkbox
            checked={lastFrame}
            disabled={busy}
            onChange={(event) => setLastFrame(event.target.checked)}
          >
            {copy('同时生成尾帧')}
          </Checkbox>
        )}
        <span>{copy('创建任务将向模型供应商发送视频描述和所选图片，可能产生费用。')}</span>
        <Button
          type="primary"
          loading={busy && 'create' in command.variables}
          disabled={busy || !valid || !list.isSuccess}
          onClick={() => command.mutate({ create: true })}
        >
          {copy('创建视频任务')}
        </Button>
        {command.isError && (
          <Alert
            type="error"
            showIcon
            title={copy('操作未确认，请刷新状态后重试。')}
            description={command.error.message}
          />
        )}
        <Flex align="center" justify="space-between">
          <strong>{copy('任务列表')}</strong>
          <Button type="text" loading={list.isFetching} onClick={() => list.refetch()}>
            {copy('刷新')}
          </Button>
        </Flex>
        {list.isError ? (
          <LoadFailure title={copy('任务列表读取失败')} onRetry={list.refetch} />
        ) : list.isPending ? (
          <ContentState busy title={copy('读取中')} />
        ) : !list.data.data.length ? (
          <ContentState title={copy('暂无视频任务')} />
        ) : (
          list.data.data.map((task) => {
            const path = endpoint + '/' + encodeURIComponent(task.id);
            return (
              <Flex key={task.id} vertical gap="small">
                <Flex wrap align="center" gap="small">
                  <Tag>{taskStatus(task)}</Tag>
                  {task.status === 'running' && task.progress != null && (
                    <span>{task.progress}%</span>
                  )}
                  <time dateTime={task.createdAt}>{formatFullDateTime(task.createdAt)}</time>
                  {task.canCancel && !task.cancelRequested && (
                    <Popconfirm
                      title={copy('取消任务')}
                      disabled={busy}
                      onConfirm={() => command.mutate({ cancel: task.id })}
                    >
                      <Button type="text" disabled={busy}>
                        {copy('取消任务')}
                      </Button>
                    </Popconfirm>
                  )}
                  {task.artifactId && (
                    <Button type="link" download href={apiURL(path + '/content')}>
                      {copy('下载视频')}
                    </Button>
                  )}
                  {task.lastFrameArtifactId && (
                    <Button type="link" download href={apiURL(path + '/last-frame')}>
                      {copy('下载尾帧')}
                    </Button>
                  )}
                </Flex>
                <div>
                  {copy('任务 ID')} <CopyableText code value={task.id} />
                </div>
                {task.errorCode && <span>{videoJobFailureLabel(task.errorCode)}</span>}
              </Flex>
            );
          })
        )}
      </div>
    </Modal>
  );
}
