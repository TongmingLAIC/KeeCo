import type {
  ApprovalPresentation,
  CallPresentation
} from '@keeco/shared/pluginUI/callPresentation';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { record, clip, textOf } from '@keeco/shared/pluginUI/callValues';
export const researchApproval: ApprovalPresentation = {
  describe({ tool, view }) {
    if (tool === 'report.html') {
      const report = record(view.input);
      return {
        action: interfaceCopy('保存研究报告'),
        target: textOf(report?.title) || interfaceCopy('HTML 报告'),
        category: 'tool',
        reason: interfaceCopy(
          '批准后将在你的账号下保存一份新的 HTML 报告，并在本会话提供预览和下载链接。'
        ),
        changes: [
          report?.date ? interfaceCopy('报告日期：{{v0}}', { v0: textOf(report.date) }) : '',
          report?.scope
            ? interfaceCopy('研究范围：{{v0}}', { v0: clip(textOf(report.scope), 160) })
            : '',
          report?.summary
            ? interfaceCopy('摘要：{{v0}}', { v0: clip(textOf(report.summary), 200) })
            : ''
        ].filter(Boolean),
        more: 0
      };
    }
  }
};

export const researchCalls: CallPresentation = {
  tools: {
    'research.fetch': { activity: 'webRead' },
    'report.html': {
      preview(fields) {
        if (
          fields?.saved === true &&
          typeof fields.artifactId === 'string' &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
            fields.artifactId
          )
        )
          return {
            name: typeof fields.title === 'string' && fields.title ? fields.title : 'HTML 报告',
            path: '已保存的 HTML 报告',
            links: {
              preview: `/api/v1/reports/${fields.artifactId}/preview`,
              download: `/api/v1/reports/${fields.artifactId}/download`,
              label: '下载 HTML'
            }
          };
      }
    }
  }
};
