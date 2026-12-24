import type { MonitorEffort } from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { percentage, prices } from './monitorFormat';

const size = (bytes: number) =>
  (bytes / 1024).toLocaleString(interfaceLocale(), { maximumFractionDigits: 1 }) + ' KB';
const tokens = (count: number | null) =>
  count === null ? copy('未记录') : count.toLocaleString(interfaceLocale());

export function resultLabel(result: MonitorEffort['result']) {
  if (!result) return copy('无成果');
  return result.kind === 'reply' ? copy('仅回复') : result.name;
}

export function TaskEffort({ effort, usage }: { effort: MonitorEffort; usage: boolean }) {
  const { toolBytes, inputTokens, cachedTokens, unmetered, confirmations, answers, followUps } =
    effort;
  const rows: { label: string; value: string | number; notes: (string | false | null)[] }[] = [
    {
      label: copy('首个成果'),
      value:
        effort.requestsToResult === null
          ? '—'
          : copy('第 {{n}} 次请求', { n: effort.requestsToResult }),
      notes: [
        resultLabel(effort.result),
        effort.verified !== null && copy(effort.verified ? '改动均已核验' : '有改动未经核验')
      ]
    },
    {
      label: copy('模型请求数'),
      value: effort.requests,
      notes: [
        effort.assistRequests > 0 &&
          copy('另有审查等内部请求 {{count}} 次', { count: effort.assistRequests }),
        usage && !!effort.resends && copy('重发 {{count}} 次', { count: effort.resends })
      ]
    },
    {
      label: copy('收尾请求数'),
      value: effort.closingRequests ?? '—',
      notes: [effort.closingRequests !== null && copy('最后一次工作调用之后')]
    },
    {
      label: copy('工具定义'),
      value: toolBytes ? size(toolBytes.peak) : '—',
      notes: [
        toolBytes &&
          toolBytes.first !== toolBytes.peak &&
          copy('起始 {{size}}', { size: size(toolBytes.first) })
      ]
    },
    ...(usage
      ? [
          {
            label: copy('输入 Token'),
            value: tokens(inputTokens),
            notes: [
              cachedTokens !== null &&
                !!inputTokens &&
                copy('缓存读取') + ' ' + percentage(cachedTokens, inputTokens)
            ]
          },
          {
            label: copy('输出 Token'),
            value: tokens(effort.outputTokens),
            notes: [!!unmetered && copy('{{count}} 次请求用量未知', { count: unmetered })]
          },
          {
            label: copy('费用'),
            value: prices(effort.costs ?? []),
            notes: [
              !!effort.unpricedRequests &&
                copy('{{count}} 次请求未计价', { count: effort.unpricedRequests })
            ]
          }
        ]
      : []),
    {
      label: copy('人工参与'),
      value: confirmations + answers + followUps,
      notes: [
        confirmations + answers + followUps > 0 &&
          copy('确认 {{confirmations}} · 回答 {{answers}} · 补充 {{followUps}}', {
            confirmations,
            answers,
            followUps
          }),
        effort.redone && copy('结果已被回退')
      ]
    }
  ];
  return (
    <div className="mon-distribution mon-effort">
      <div className="mon-inline">
        <h3>{copy('任务开销')}</h3>
        <small>{copy('含子任务和关联续行')}</small>
      </div>
      <dl>
        {rows.map(({ label, value, notes }) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
            {notes.map((note) => note && <dd key={note}>{note}</dd>)}
          </div>
        ))}
      </dl>
    </div>
  );
}
