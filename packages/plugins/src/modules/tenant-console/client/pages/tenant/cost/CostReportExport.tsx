import { ChartColumn } from 'lucide-react';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useContext, useEffect, useRef, useState } from 'react';
import { Alert, Modal, Select } from '@keeco/components/basic';
import { downloadBlob } from '@keeco/components/advanced/usageInsightExportBuilders';
import {
  fetchCostReport,
  moneyLabel,
  type CostGroup,
  type CostRange,
  type CostReport
} from './costReport';
import { CostRangeFields } from './CostRangeFields';

type Cell = string | number;
function reportSheets(report: CostReport, range: CostRange) {
  const columns = [
    '请求数',
    '成功',
    '失败',
    '输入 Tokens',
    '输出 Tokens',
    '总 Tokens',
    '隐式缓存命中',
    '显式缓存读取',
    '显式缓存创建',
    '费用（原币种）',
    '费用未返回的请求',
    'Token 未返回的请求',
    '缺少汇率的请求',
    '缺少汇率的币种',
    '提供方直接结算的请求'
  ];
  const cells = (row: CostGroup): Cell[] =>
    [
      row.requests,
      row.success,
      row.failure,
      row.input,
      row.output,
      row.tokens,
      row.implicitRead,
      row.explicitRead,
      row.cacheWrite,
      moneyLabel(row),
      row.missingCost,
      row.missingTokens,
      row.missingRate ?? 0,
      row.missingRateCurrencies?.join('、') ?? '',
      row.directBilling
    ].map((value) => value ?? '未返回');
  const group = (sheet: string, key: string, rows: CostGroup[]) => ({
    sheet,
    data: [
      [key, ...columns],
      ...rows.map((row) => [row.label ?? row.id ?? '未归因', ...cells(row)])
    ]
  });
  return [
    {
      sheet: '汇总',
      data: [
        ['企业 ID', report.tenantId],
        ['日期范围', range.start + ' — ' + range.end],
        ['读取时间', report.generatedAt],
        columns,
        ...(report.summary ? [cells(report.summary)] : [['暂无调用记录']])
      ]
    },
    group('趋势', '时间', report.trend),
    group('智能体分布', '智能体', report.byAgent),
    group('模型用量', '模型', report.byModel)
  ];
}

async function reportImage(sheets: ReturnType<typeof reportSheets>) {
  const { toBlob } = await import('html-to-image');
  const host = document.createElement('div');
  host.className = 'keeco-cost-export-host';
  const content = document.createElement('article');
  content.className = 'keeco-cost-export-sheet';
  host.append(content);
  for (const sheet of sheets) {
    const heading = document.createElement('h2');
    heading.textContent = sheet.sheet;
    content.append(heading);
    const summary = sheet.sheet === '汇总';
    if (summary) {
      const meta = document.createElement('p');
      meta.textContent = sheet.data
        .slice(0, 3)
        .map(([field, value]) => field + ' ' + value)
        .join(' · ');
      content.append(meta);
    }
    const headerIndex = summary ? 3 : 0;
    const headers = sheet.data[headerIndex]!;
    for (const row of sheet.data.slice(headerIndex + 1)) {
      const record = document.createElement('section');
      if (!summary || row.length === 1) {
        const name = document.createElement('strong');
        name.textContent = String(row[0]);
        record.append(name);
      }
      if (row.length > 1) {
        const fields = document.createElement('dl');
        for (let index = summary ? 0 : 1; index < row.length; index++) {
          const field = document.createElement('div');
          const label = document.createElement('dt');
          label.textContent = String(headers[index]);
          const value = document.createElement('dd');
          value.textContent = String(row[index]);
          field.append(label, value);
          fields.append(field);
        }
        record.append(fields);
      }
      content.append(record);
    }
  }
  document.body.append(host);
  try {
    await document.fonts.ready;
    const image = await toBlob(content, { pixelRatio: 1 });
    if (!image) throw new Error('长图未生成');
    return image;
  } finally {
    host.remove();
  }
}

export function CostReportExport({
  initialRange,
  tenantId,
  billing,
  onGenerated,
  onClose
}: {
  initialRange: CostRange;
  tenantId: string;
  billing: CostReport['billingPeriod'];
  onGenerated: (receipt: { format: string; range: CostRange }) => void;
  onClose: () => void;
}) {
  const enterprise = useContext(ManagementToolbarContext)?.name;
  const [range, setRange] = useState(initialRange);
  const [format, setFormat] = useState<'Excel' | 'PNG'>('Excel');
  const [phase, setPhase] = useState<'ready' | 'loading' | 'building'>('ready');
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const busy = phase === 'loading' || phase === 'building';
  async function generate() {
    if (controller.current) return;
    const request = new AbortController();
    controller.current = request;
    setPhase('loading');
    setError('');
    try {
      const result = await fetchCostReport(tenantId, range, request.signal);
      request.signal.throwIfAborted();
      setPhase('building');
      const sheets = reportSheets(result, range);
      const file =
        format === 'Excel'
          ? await (await import('write-excel-file/browser')).default(sheets).toBlob()
          : await reportImage(sheets);
      request.signal.throwIfAborted();
      downloadBlob(
        file,
        '用量分析_' + range.start + '_' + range.end + (format === 'Excel' ? '.xlsx' : '.png')
      );
      onGenerated({ format, range });
    } catch (reason) {
      if (!request.signal.aborted) {
        setError(reason instanceof Error ? reason.message : '文件生成失败');
        setPhase('ready');
      }
    } finally {
      controller.current = null;
    }
  }
  return (
    <Modal
      open
      overlaySize="standard"
      className="keeco-usage-export"
      title={
        <span className="keeco-usage-export-title">
          <span className="enterprise-detail-icon">
            <ChartColumn size={20} aria-hidden />
          </span>
          导出用量
        </span>
      }
      onCancel={onClose}
      cancelText={busy ? '取消导出' : '取消'}
      cancelButtonProps={{ color: 'primary', variant: 'outlined' }}
      okText={
        phase === 'loading' ? '正在读取' : phase === 'building' ? '正在生成' : '导出 ' + format
      }
      confirmLoading={busy}
      onOk={() => void generate()}
    >
      <div className="keeco-cost-stack keeco-usage-export-body">
        <p>{enterprise && enterprise + ' · '}可导出 Excel 或 PNG</p>
        {error && <Alert type="error" title="导出未完成" description={error} showIcon />}
        <label className="keeco-cost-field">
          <span>格式</span>
          <Select
            aria-label="格式"
            disabled={busy}
            value={format}
            onChange={setFormat}
            options={['Excel', 'PNG'].map((value) => ({ value, label: value }))}
          />
        </label>
        <CostRangeFields range={range} onChange={setRange} billing={billing} disabled={busy} />
        <dl className="keeco-cost-facts">
          <dt>包含内容</dt>
          <dd>汇总、趋势、智能体分布、模型用量</dd>
        </dl>
        <StatusNotice tone="info" as="div" role="note">
          仅导出当前账号在本企业可查看的数据。
        </StatusNotice>
      </div>
    </Modal>
  );
}
