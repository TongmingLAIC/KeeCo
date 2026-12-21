import {
  mobileDeviceActions,
  mobileDeviceValues,
  mobilePrintSubmission,
  type MobileOperationReceipt
} from '@keeco/contracts/mobile-device';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';

/** A URL path can carry a private identifier. The final review on the phone shows the full link. */
export function downloadPreview(input: unknown) {
  const parsed = mobileDeviceActions['downloads.start'].safeParse(input);
  if (!parsed.success) return;
  return { origin: new URL(parsed.data.url).origin, name: parsed.data.name };
}

type JobState = NonNullable<MobileOperationReceipt['jobState']>;
const states = {
  created: '已创建',
  queued: '已排队',
  started: '正在打印',
  running: '正在下载',
  blocked: '已暂停，等待处理',
  completed: '已完成',
  failed: '任务失败',
  cancelled: '已取消',
  cancel_requested: '已申请取消',
  unavailable: '任务状态不可用'
} satisfies Record<JobState, string>;

export function jobStatus(action: string, state?: JobState) {
  if (action === 'installer.install' && state === 'completed') return copy('已安装');
  if (action === 'print.cancel' || action === 'downloads.cancel') {
    if (state === 'cancelled')
      return copy(action === 'print.cancel' ? '打印任务已取消' : '下载任务已取消');
    return copy(state === 'cancel_requested' ? '已申请取消，等待确认' : '取消结果待核对');
  }
  const submission =
    action === 'print.pdf'
      ? copy('已提交打印任务')
      : action === 'downloads.start'
        ? copy('已提交下载任务')
        : undefined;
  return [submission, state && copy(states[state])].filter(Boolean).join(' · ');
}

const downloadFailures = {
  network: '网络连接失败',
  http: '服务器未返回文件',
  too_large: '文件超过 128 MiB',
  storage: '无法保存文件，请检查存储空间',
  interrupted: '下载已中断',
  invalid_source: '下载来源不可用'
} as const;

function downloadProgress(receivedBytes: number, totalBytes: number | undefined, state: JobState) {
  const format = new Intl.NumberFormat(interfaceLocale());
  const received = format.format(receivedBytes);
  if (!totalBytes) return copy('已下载 {{received}} 字节', { received });
  // All bytes may have arrived while the OS is still saving the file.
  const percent =
    state === 'completed' ? 100 : Math.min(99, Math.floor((receivedBytes * 100) / totalBytes));
  return copy('已下载 {{received}} / {{total}} 字节（{{percent}}%）', {
    received,
    total: format.format(totalBytes),
    percent
  });
}

const jobTools = new Set([
  'device.print.pdf',
  'device.print.jobs',
  'device.print.cancel',
  'device.downloads.start',
  'device.downloads.list',
  'device.downloads.cancel'
]);

/** The tool can successfully return a refusal or a queued job. Keep that separate from dispatch. */
export function deviceJobOutcome(
  tool: string | undefined,
  result: { status?: unknown; data?: unknown } | undefined,
  ref?: unknown,
  language?: string
): { label: string; detail?: string; tone?: 'warning' | 'error' } | undefined {
  if (!tool || !jobTools.has(tool)) return;
  const action = tool.slice('device.'.length);
  const cancel = action === 'print.cancel' || action === 'downloads.cancel';
  const label = (text: string) => copy(text, {}, language);
  const unconfirmed = { label: label('结果待核对'), tone: 'warning' as const };
  if (result?.status === 'cancelled') return { label: label(cancel ? '未提交取消请求' : '已取消') };
  if (result?.status === 'failed') return { label: label('操作失败'), tone: 'error' };
  if (result?.status !== 'completed') return unconfirmed;
  const data = result.data;
  if (action === 'print.pdf' && data === undefined)
    return { label: label('已提交'), detail: jobStatus(action) };
  if (action === 'print.pdf' || action === 'downloads.start' || cancel) {
    const schema = action === 'print.pdf' ? mobilePrintSubmission : mobileDeviceValues[action];
    const job = schema.safeParse(data).data;
    if (!job || (cancel && job.ref !== ref)) return unconfirmed;
    return {
      label: label(states[job.state]),
      detail: jobStatus(action, job.state),
      ...(job.state === 'blocked' || job.state === 'cancel_requested' ? { tone: 'warning' } : {})
    };
  }
  if (action !== 'print.jobs' && action !== 'downloads.list') return;
  const list = mobileDeviceValues[action].safeParse(data).data;
  if (!list) return unconfirmed;
  if (ref === undefined)
    return {
      label: copy(
        list.truncated ? '{{count}} 条，还有更多' : '{{count}} 条',
        {
          count: list.jobs.length
        },
        language
      )
    };
  if (list.truncated || list.jobs.length > 1) return unconfirmed;
  const job = list.jobs[0];
  if (!job || job.ref !== ref) return { label: label('未找到指定任务'), tone: 'warning' };
  const state = label(states[job.state]);
  const tone =
    job.state === 'failed'
      ? 'error'
      : job.state === 'blocked' || job.state === 'unavailable'
        ? 'warning'
        : undefined;
  return {
    label: state,
    ...(tone ? { tone } : {}),
    ...('receivedBytes' in job
      ? {
          detail: [
            state,
            downloadProgress(job.receivedBytes, job.totalBytes, job.state),
            job.reason && copy(downloadFailures[job.reason])
          ]
            .filter(Boolean)
            .join(' · ')
        }
      : {})
  };
}
