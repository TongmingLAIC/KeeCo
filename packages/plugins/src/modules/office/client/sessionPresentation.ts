import type { SessionPresentation } from '@keeco/shared/pluginUI/sessionPresentation';
import { officeSessionResources } from './sessionResources';
import { officeRecordedTool } from './sessionCall';
import { officeFilePreviews } from './filePreviews';

export const officeSessionPresentation: SessionPresentation = {
  tools: [officeRecordedTool],
  files: officeFilePreviews,
  resources: officeSessionResources,
  submissionErrors: {
    document_selection_stale: '文档已更新，请重新选择需要修改的内容。修改要求已保留。',
    document_collaboration_unavailable: '无法提交文档修改，请使用默认助手并确认文档工具可用。',
    document_selection_not_authorized: '这份文档已不可访问，请检查文件权限。修改要求已保留。'
  }
};
