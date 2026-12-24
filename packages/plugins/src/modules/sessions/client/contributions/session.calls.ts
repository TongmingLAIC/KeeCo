import type { CallPresentation, ToolMetadata } from '@keeco/shared/pluginUI/callPresentation';
import { record } from '@keeco/shared/pluginUI/callValues';
import { resourceVersionLabel } from '@keeco/shared/domain/artifactPayload';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

function resource(read: boolean): ToolMetadata {
  return {
    hideActivityTarget: true,
    contents(input, output, language) {
      const args = record(input);
      const fields = record(output);
      // These tools return owner/ledger envelopes. Only their resource contents
      // and useful version/pagination facts belong in the conversation.
      const resourceInput: Record<string, unknown> = {};
      if (typeof args?.versionRef === 'string')
        resourceInput['版本'] = resourceVersionLabel(args.versionRef);
      if (typeof args?.offset === 'number') resourceInput['读取起点'] = args.offset;
      if (args?.relation === 'working_set')
        resourceInput['用途'] = interfaceCopy('参考资料', {}, language);
      if (args?.relation === 'artifact_delivery')
        resourceInput['用途'] = interfaceCopy('产物', {}, language);
      input = Object.keys(resourceInput).length ? resourceInput : undefined;
      if (read && fields) {
        const contents: Record<string, unknown> = {};
        if (typeof fields.text === 'string') contents['内容'] = fields.text;
        for (const [key, label] of Object.entries({
          contentLength: interfaceCopy('文件大小（字节）', {}, language),
          offset: interfaceCopy('读取起点', {}, language),
          totalCharacters: interfaceCopy('总字符数', {}, language),
          nextOffset: interfaceCopy('后续读取起点', {}, language)
        })) {
          if (typeof fields[key] === 'number') contents[label] = fields[key];
        }
        if (fields.requiresDocumentTool === true)
          contents['阅读方式'] = interfaceCopy('使用文档工具读取', {}, language);
        output = Object.keys(contents).length ? contents : undefined;
      } else if (fields) {
        // The resource notice/artifact card already represents the actual link.
        output = undefined;
      }
      return { input, output };
    }
  };
}

export default {
  value: {
    tools: {
      'session.resource.read': resource(true),
      'session.resource.link': resource(false),
      'session.surface.publish': {
        contents(input, output) {
          const fields = record(input);
          const components = Array.isArray(fields?.components) ? fields.components : [];
          const surfaceStreams = components.flatMap((component) => {
            const value = record(component);
            return value?.component === 'a2ui' && typeof value.jsonl === 'string'
              ? [value.jsonl]
              : [];
          });
          const remaining = components.filter(
            (component) => record(component)?.component !== 'a2ui'
          );
          const actions = Array.isArray(fields?.actions) ? fields.actions : [];
          const summary: Record<string, unknown> = {};
          if (remaining.length) summary['界面内容'] = remaining;
          const surfaceActions = actions.flatMap((action) => {
            const value = record(action);
            return typeof value?.label === 'string'
              ? [
                  {
                    label: value.label,
                    ...(typeof value.ttlMs === 'number' ? { ttlMs: value.ttlMs } : {})
                  }
                ]
              : [];
          });
          input = Object.keys(summary).length ? summary : undefined;
          // The published surface is rendered in the timeline. Its locator and
          // concurrency revision are not another visible result.
          const result = record(output);
          if (result) {
            const contents = Object.fromEntries(
              Object.entries(result).filter(([key]) => !['surfaceId', 'dataRevision'].includes(key))
            );
            output = Object.keys(contents).length ? contents : undefined;
          }
          return { input, output, surfaceStreams, surfaceActions };
        }
      }
    }
  } satisfies CallPresentation
};
