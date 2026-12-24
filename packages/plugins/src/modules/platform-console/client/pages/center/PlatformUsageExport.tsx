import { useEffect } from 'react';
import { ChartColumn, ChevronRight, TriangleAlert } from 'lucide-react';
import { Button, Disclosure, Drawer, Modal, Switch, theme } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ChartCanvas,
  type UsageInsightExportPayload,
  type UsageCallVolumePeriod,
  formatUsageInsightExportPeriodCaption,
  UsageNaturalPeriodControl,
  usageInsightExportPhaseLabel,
  type UsageInsightExportButtonProps
} from '@keeco/components/advanced';
import { useUsageInsightExport } from '@keeco/components/advanced/UsageInsightExport';
import { USAGE_INSIGHT_METRICS } from '@keeco/components/advanced/UsageInsightBoard';
import { formatTokens, originalCurrencyAmount } from '@keeco/shared/format';

export function UsageDialogTitle({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <span className="platform-detail-heading">
      <ChartColumn size={20} aria-hidden />
      <span>
        <strong>{title}</strong>
        {subtitle && <small>{subtitle}</small>}
      </span>
    </span>
  );
}

function PreviewTrend({
  payload,
  period
}: {
  payload: UsageInsightExportPayload;
  period: UsageCallVolumePeriod;
}) {
  const { token } = theme.useToken();
  if (!payload.trend.length) return null;
  const peak = Math.max(...payload.trend.map((point) => point.totalTokens));
  return (
    <div className="platform-usage-preview-trend">
      Token 用量
      <strong>{formatTokens(payload.summary.totalTokens)} Token</strong>
      <ChartCanvas
        ariaLabel="Token 用量趋势"
        height={112}
        option={{
          animation: false,
          grid: { left: 0, right: 0, top: 12, bottom: 24 },
          tooltip: { trigger: 'axis' },
          xAxis: {
            type: 'category',
            data: payload.trend.map(({ bucket }) =>
              period === 'year'
                ? bucket.slice(0, 7)
                : period === 'day'
                  ? bucket.slice(11, 16)
                  : bucket.slice(5, 10).replace('-', '/')
            ),
            axisLine: { show: false },
            axisTick: { show: false },
            axisLabel: { hideOverlap: true }
          },
          yAxis: { type: 'value', show: false },
          series: [
            {
              type: 'bar',
              barMaxWidth: 20,
              itemStyle: { color: token.colorPrimaryBorder, borderRadius: token.borderRadiusSM },
              data: payload.trend.map((point) =>
                point.totalTokens === peak
                  ? { value: point.totalTokens, itemStyle: { color: token.colorPrimary } }
                  : point.totalTokens
              )
            }
          ]
        }}
      />
    </div>
  );
}

export function PlatformUsageExport({
  onDownloaded,
  compact,
  ...props
}: UsageInsightExportButtonProps & { onDownloaded: () => void; compact: boolean }) {
  const {
    open,
    phase,
    format,
    setFormat,
    exportPeriod,
    setExportPeriod,
    exportAnchorDate,
    setExportAnchorDate,
    selectedMetrics,
    setSelectedMetrics,
    isBusy,
    ledgerProgress,
    fetchElapsedSec,
    errorMessage,
    previewUrl,
    previewPayload,
    openModal,
    closeModal,
    backToConfig,
    runExport,
    confirmDownloadPreview,
    requestLeave,
    confirmLeave,
    guard
  } = useUsageInsightExport(props);
  useEffect(() => {
    if (phase === 'done') onDownloaded();
  }, [phase, onDownloaded]);
  const excel = format === 'excel';
  const title = isBusy ? '正在导出用量' : excel ? '导出 Excel' : '导出 PNG 长图';
  const periodLabel = formatUsageInsightExportPeriodCaption(exportPeriod, exportAnchorDate);
  const canStart = selectedMetrics.length > 0;
  const failure = phase === 'error';
  const cancel = isBusy ? requestLeave : failure ? backToConfig : closeModal;
  const progressLabel = ledgerProgress ? '汇总进度' : '读取进度';
  return (
    <>
      {guard}
      <Button
        type={compact ? 'default' : 'primary'}
        variant={compact ? 'filled' : 'solid'}
        disabled={isBusy}
        onClick={() => openModal('excel')}
      >
        导出{compact && <ChevronRight size={16} aria-hidden />}
      </Button>
      {phase === 'preview' && previewUrl && previewPayload ? (
        <Drawer
          open
          overlaySize="prompt"
          rootClassName="keeco-platform-drawer"
          title={
            <UsageDialogTitle title="用量长图预览" subtitle={props.subject.name + '用量洞察'} />
          }
          onClose={backToConfig}
          footer={
            <div className="platform-usage-dialog-actions">
              <Button color="primary" variant="filled" onClick={backToConfig}>
                重新选择
              </Button>
              <Button type="primary" onClick={confirmDownloadPreview}>
                确认下载
              </Button>
            </div>
          }
        >
          <p className="platform-usage-note">已生成预览，下载前请核对统计周期。</p>
          {selectedMetrics.includes('tokens') && (
            <PreviewTrend payload={previewPayload} period={exportPeriod} />
          )}
          <dl className="platform-fields platform-usage-facts">
            <div>
              <dt>统计周期</dt>
              <dd>{periodLabel}</dd>
            </div>
            {selectedMetrics.includes('tokens') && (
              <div>
                <dt>Token 用量</dt>
                <dd>{formatTokens(previewPayload.summary.totalTokens)}</dd>
              </div>
            )}
            {selectedMetrics.includes('cost') && (
              <div>
                <dt>已计价</dt>
                <dd>
                  {previewPayload.summary.costByCurrency
                    ?.map((item) => item.currency + ' ' + originalCurrencyAmount(item))
                    .join(' · ') || '—'}
                </dd>
              </div>
            )}
            {selectedMetrics.includes('requests') && (
              <div>
                <dt>请求次数</dt>
                <dd>{previewPayload.summary.requestCount.toLocaleString()}</dd>
              </div>
            )}
            {Boolean(previewPayload.breakdown?.length) && (
              <div>
                <dt>企业分布</dt>
                <dd>
                  {previewPayload.breakdown
                    ?.slice(0, 3)
                    .map((row) => row.label)
                    .join(' · ')}
                  {(previewPayload.breakdown?.length ?? 0) > 3 && '…'}
                </dd>
              </div>
            )}
            <div>
              <dt>文件格式</dt>
              <dd>PNG 长图</dd>
            </div>
          </dl>
          <Disclosure className="platform-usage-more">
            <Disclosure.Summary>查看完整长图</Disclosure.Summary>
            <img className="platform-usage-image" src={previewUrl} alt="用量洞察导出预览" />
          </Disclosure>
        </Drawer>
      ) : (
        <Modal
          centered
          overlaySize="prompt"
          className="platform-usage-modal"
          title={<UsageDialogTitle title={title} />}
          open={open && phase !== 'done'}
          destroyOnHidden
          onCancel={cancel}
          footer={
            <>
              <Button color="primary" variant="filled" onClick={cancel}>
                {isBusy ? '离开' : failure ? '重新选择' : '取消'}
              </Button>
              <Button
                type="primary"
                disabled={!canStart || isBusy}
                loading={isBusy}
                onClick={() => void runExport()}
              >
                {isBusy ? '导出中' : failure ? '重试' : excel ? '开始导出' : '生成预览'}
              </Button>
            </>
          }
        >
          {isBusy ? (
            <div role="status" aria-live="polite">
              <p className="platform-usage-note">
                {ledgerProgress?.section
                  ? `正在汇总${ledgerProgress.section}，请勿刷新页面。`
                  : usageInsightExportPhaseLabel(phase, format)}
              </p>
              <dl className="platform-fields platform-usage-facts">
                <div>
                  <dt>文件格式</dt>
                  <dd>{excel ? 'Excel 工作簿' : 'PNG 长图'}</dd>
                </div>
                <div>
                  <dt>统计周期</dt>
                  <dd>{periodLabel}</dd>
                </div>
                <div>
                  <dt>{progressLabel}</dt>
                  <dd className="platform-usage-progress">
                    <progress
                      aria-label={progressLabel}
                      value={ledgerProgress?.completed}
                      max={ledgerProgress?.total}
                      aria-valuetext={
                        ledgerProgress && `${ledgerProgress.completed} / ${ledgerProgress.total} 条`
                      }
                    />
                    {ledgerProgress ? (
                      <span>
                        {Math.floor((ledgerProgress.completed * 100) / ledgerProgress.total)}%
                      </span>
                    ) : fetchElapsedSec > 0 ? (
                      <span>{fetchElapsedSec} 秒</span>
                    ) : null}
                  </dd>
                </div>
              </dl>
            </div>
          ) : failure ? (
            <StatusNotice tone="error">{errorMessage || '导出失败，请稍后重试。'}</StatusNotice>
          ) : (
            <>
              <p className="platform-usage-note">{props.subject.name} · 用量洞察</p>
              <dl className="platform-fields platform-usage-facts">
                <div>
                  <dt>切换格式</dt>
                  <dd>
                    <Button
                      className="platform-usage-format"
                      type="link"
                      onClick={() => setFormat(excel ? 'png' : 'excel')}
                    >
                      {excel ? '导出 PNG' : '导出 Excel'}
                      <ChevronRight size={16} aria-hidden />
                    </Button>
                  </dd>
                </div>
                <div>
                  <dt>导出范围</dt>
                  <dd>
                    <UsageNaturalPeriodControl
                      period={exportPeriod}
                      anchorDate={exportAnchorDate}
                      onAnchorDateChange={setExportAnchorDate}
                      onPeriodChange={setExportPeriod}
                    />
                  </dd>
                </div>
                {USAGE_INSIGHT_METRICS.map(({ value, label }) => {
                  const selected = selectedMetrics.includes(value);
                  return (
                    <div key={value}>
                      <dt>{label}</dt>
                      <dd>
                        <Switch
                          className="platform-usage-toggle"
                          aria-label={label}
                          checked={selected}
                          onChange={(checked) =>
                            setSelectedMetrics(
                              USAGE_INSIGHT_METRICS.map((item) => item.value).filter((key) =>
                                key === value ? checked : selectedMetrics.includes(key)
                              )
                            )
                          }
                        />
                        {selected ? '开启' : '关闭'}
                      </dd>
                    </div>
                  );
                })}
              </dl>
              <StatusNotice tone={canStart ? 'info' : 'warning'}>
                {!canStart
                  ? '请至少选择一个指标'
                  : excel
                    ? '按所选周期重新读取数据，包含企业、供应商和 API Key 分布。'
                    : '先生成长图预览，确认后下载。生成时请留在此页。'}
              </StatusNotice>
            </>
          )}
        </Modal>
      )}
      <Modal
        centered
        className="platform-usage-modal platform-usage-leave"
        title={
          <span className="platform-detail-heading">
            <TriangleAlert size={20} aria-hidden />
            <strong>放弃本次导出？</strong>
          </span>
        }
        open={Boolean(confirmLeave)}
        okText="放弃导出"
        cancelText="继续导出"
        cancelButtonProps={{ color: 'primary', variant: 'filled' }}
        onOk={() => confirmLeave?.(true)}
        onCancel={() => confirmLeave?.(false)}
      >
        离开后导出进度会丢失，下次需要重新开始。
      </Modal>
    </>
  );
}
