import { z } from 'zod';

const text = z.string().trim().min(1).max(12000);
const evidence = z.strictObject({
  title: text,
  url: z.string().url().max(4000),
  author: z.string().max(500).optional(),
  publishedAt: z.string().max(200).optional()
});
const item = z.strictObject({
  title: text,
  conclusion: text,
  evidence: z.array(evidence).min(1).max(12),
  basis: z.enum(['fact', 'source_claim', 'analysis']),
  uncertainty: z.string().max(8000),
  detail: z.string().max(30000).optional()
});
export const researchReportSchema = z.strictObject({
  title: text,
  date: z.string().max(100),
  scope: text,
  summary: text,
  judgments: z.array(item).max(8),
  sections: z
    .array(z.strictObject({ title: text, collapsed: z.boolean(), items: z.array(item).max(25) }))
    .max(12),
  limitations: z.array(text).max(20)
});
export type ResearchReport = z.infer<typeof researchReportSchema>;
export { REPORT_MEDIA_TYPE } from '../../libraries/evidence/report.js';
const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!
  );
export function reportLinks(report: ResearchReport): string[] {
  return [...report.judgments, ...report.sections.flatMap((section) => section.items)].flatMap(
    (entry) => entry.evidence.map((source) => source.url)
  );
}
/** User/website/model text never becomes markup, script, CSS or an attribute. */
export function renderResearchReport(report: ResearchReport): string {
  const sections = report.sections.filter((section) => section.items.length > 0);
  const paragraph = (value: string) => escape(value).replaceAll('\n', '<br>');
  const card = (entry: ResearchReport['judgments'][number]) =>
    `<article class="card"><span class="badge">${{ fact: '事实描述', source_claim: '来源观点', analysis: '分析判断' }[entry.basis]}</span><h3>${escape(entry.title)}</h3><p>${paragraph(entry.conclusion)}</p>${entry.uncertainty ? `<p class="limit"><strong>边界与不确定性</strong> ${paragraph(entry.uncertainty)}</p>` : ''}${entry.detail ? `<details><summary>展开分析</summary><p>${paragraph(entry.detail)}</p></details>` : ''}<ul class="sources">${entry.evidence.map((source) => `<li><a href="${escape(source.url)}" target="_blank" rel="noopener noreferrer">${escape(source.title)}</a>${source.author ? ` · ${escape(source.author)}` : ''}${source.publishedAt ? ` · 发布 ${escape(source.publishedAt)}` : ''}</li>`).join('')}</ul></article>`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>${escape(report.title)}</title><style>
*{box-sizing:border-box}body{margin:0;background:#f3f5f9;color:#182338;font:17px/1.75 system-ui,-apple-system,sans-serif}main{max-width:1080px;margin:auto;padding:28px 24px 80px}header{padding:18px 0;border-bottom:2px solid #263c73}h1{font-size:clamp(30px,5vw,48px);line-height:1.2;margin:16px 0}h2{font-size:26px;margin-top:40px}h3{line-height:1.45;font-size:21px}p{overflow-wrap:anywhere}a{color:#204fbc;text-underline-offset:4px}a:focus-visible,summary:focus-visible{outline:3px solid #d96e1b;outline-offset:5px}nav{display:flex;flex-wrap:wrap;gap:20px;margin:24px 0}.eyebrow,.badge{color:#375077;font-size:14px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:18px}.card{background:white;border-radius:12px;padding:24px;margin:16px 0;box-shadow:0 3px 16px #18345c09}.core .card{border-top:5px solid #335fb3}.core h3{font-size:24px}.limit{background:#fff5e3;padding:12px;font-size:15px}.sources{padding-left:20px;font-size:14px}summary{cursor:pointer;font-weight:650;padding:12px 0}footer{margin-top:40px;color:#536078;font-size:14px}@media(max-width:600px){main{padding:20px 16px 48px}.card{padding:18px}nav{gap:12px}}@media print{body{background:white}.card{box-shadow:none;break-inside:avoid}details>*{display:block}nav{display:none}}
</style></head><body><main><header><div class="eyebrow">研究报告 · ${escape(report.date)}</div><h1>${escape(report.title)}</h1><details class="overview"><summary>研究范围与本期摘要</summary><p><strong>研究范围</strong> ${paragraph(report.scope)}</p><p>${paragraph(report.summary)}</p></details></header><section id="core" class="core"><h2>核心判断</h2><div class="grid">${report.judgments.map(card).join('') || '<p>当前证据不足，暂不形成判断。</p>'}</div></section><nav aria-label="报告导航"><a href="#core">核心判断</a>${sections.map((section, i) => `<a href="#section-${i}">${escape(section.title)}</a>`).join('')}<a href="#limitations">资料限制</a></nav>${sections.map((section, i) => `<section id="section-${i}">${section.collapsed ? `<details><summary>${escape(section.title)} · ${section.items.length} 项，展开查看</summary>${section.items.map(card).join('')}</details>` : `<h2>${escape(section.title)}</h2>${section.items.map(card).join('')}`}</section>`).join('')}<section id="limitations"><h2>资料限制与后续观察</h2><ul>${report.limitations.map((limit) => `<li>${paragraph(limit)}</li>`).join('')}</ul></section><footer>结论仅基于本期实际获取的资料。发布时间与事件时间应分别核对。</footer></main></body></html>`;
}
