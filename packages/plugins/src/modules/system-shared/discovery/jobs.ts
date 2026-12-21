import { jobs as contributions } from './contributions.js';

const printing = /打印|\b(?:print|printing|printed|airprint)\b/iu;
const stopJob = /取消|撤销|停止|终止|\b(?:cancel|abort|stop)\b/iu;
const inspectJob =
  /状态|进度|进展|还要多久|还剩|好[了没]|完[了没]|完成[了没]|成功[了没]|失败|到哪|队列|历史|记录|查[看询下查]|看看|列出|显示|\b(?:check|progress|status|list|queue|finished|done|completed?|history|show|how long)\b/iu;

/** A status or cancellation request cannot fall back to submitting a new job. */
export function jobTools(part: string) {
  const text = part.replace(/https?:\/\/[^\s，。；]+/giu, ' https:// ');
  const cancel = stopJob.test(text);
  const query = inspectJob.test(text);
  const tools: string[] = [];
  if (
    printing.test(text) &&
    !/打印机|打印店|打印格式|打印预览|打印日志|\bprint (?:shop|logs?)\b|\bprint\s*\(/iu.test(text)
  ) {
    if (cancel) tools.push('device.print.cancel', 'device.print.jobs');
    else if (query || /打印(?:任务|作业)|\bprint jobs?\b/iu.test(text))
      tools.push('device.print.jobs');
    else tools.push('device.print.pdf');
  }
  for (const { rule, tools: owned } of contributions)
    tools.push(...rule.match(text, cancel, query).filter((name) => owned.has(name)));
  return tools;
}

export function jobMatches(name: string, jobs: ReadonlySet<string>) {
  if (name.startsWith('device.print.') && [...jobs].some((job) => job.startsWith('device.print.')))
    return jobs.has(name) || name === 'device.print.jobs';
  for (const { rule, tools } of contributions) {
    if (tools.has(name) && [...jobs].some((job) => tools.has(job)))
      return jobs.has(name) || name === 'device.' + rule.status;
  }
  return true;
}
