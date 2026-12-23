import type { WebNativeToolSpec } from '../../../composition/slots/web.native.js';
import { BROWSER_TOOL_WHITELIST } from '../tools.js';

const browserPresentation: Record<string, { operation: string; summary: string }> = {
  'browser.open': { operation: '打开网页', summary: '为任务打开浏览器，访问指定网页。' },
  'browser.observe': { operation: '查看页面', summary: '查看当前页面的内容、可操作元素及截图。' },
  'browser.read': { operation: '读取网页', summary: '读取当前网页的正文和页面信息。' },
  'browser.act': {
    operation: '操作网页',
    summary: '点击、填写、选择或滚动页面。提交表单等操作可能改变外部系统的数据。'
  },
  'browser.tabs': { operation: '管理标签页', summary: '查看、切换和管理任务使用的浏览器标签页。' },
  'browser.wait': { operation: '等待页面', summary: '等待页面加载或指定内容出现。' },
  'browser.files': { operation: '接收下载', summary: '将浏览器完成的下载保存为你可访问的附件。' },
  'browser.upload': { operation: '上传附件', summary: '把你有权使用的附件上传到当前网页。' },
  'browser.diagnostics': {
    operation: '诊断页面',
    summary: '读取页面错误和网络请求概况，帮助排查访问问题。'
  },
  'browser.close': { operation: '关闭浏览器', summary: '结束任务的浏览器使用并释放相关资源。' }
};

/** Invocation identity is assigned by sealed dispatch, never by the model. */
export function browserModelSchema(
  tool: (typeof BROWSER_TOOL_WHITELIST)[number]
): Record<string, unknown> {
  if (tool.id !== 'browser.act') return tool.schema;
  const { invocationId: _trusted, ...properties } = tool.schema.properties as Record<
    string,
    unknown
  >;
  return {
    ...tool.schema,
    properties,
    required: (tool.schema.required as string[]).filter((key) => key !== 'invocationId')
  };
}

/** browser.* whitelist → native tool specs (sideEffect vocabulary mapping). */
export function browserNativeToolSpecs(): readonly WebNativeToolSpec[] {
  return BROWSER_TOOL_WHITELIST.map((tool) => ({
    id: tool.id,
    display: { provider: '浏览器', ...browserPresentation[tool.id]! },
    ...(tool.isIsolatedRead ? { isIsolatedRead: tool.isIsolatedRead } : {}),
    ...(tool.activity ? { activity: tool.activity } : {}),
    description: tool.description,
    schema: browserModelSchema(tool),
    sideEffect: tool.sideEffect === 'read' ? 'none' : 'external-unknown'
  }));
}
