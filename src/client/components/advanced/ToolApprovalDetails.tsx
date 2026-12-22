import { Disclosure } from '@keeco/components/basic/Disclosure';
import { ReviewContent } from '@keeco/components/basic/ReviewContent';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { record } from '@keeco/shared/pluginUI/callValues';
import { capabilityName } from '@keeco/shared/pluginUI/capabilityNames';
import { approvalFieldLabels } from '@keeco/shared/pluginUI/permissionControl';

const labels: Record<string, string> = {
  ...approvalFieldLabels,
  name: '名称',
  document: '文档',
  script: '脚本',
  prompt: '任务内容',
  operation: '操作',
  to: '收件人',
  subject: '主题',
  body: '正文'
};

const internalField =
  /(?:^|_)(?:id|ids|ref|refs|digest|sha256)$|(?:Id|Ids|ID|IDs|Ref|Refs|Digest)$/;
const opaqueName =
  /(?:^|[.:-])(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[a-f0-9]{20,})(?:$|[.:-])/i;

export function toolApprovalTitle(tool: string) {
  return capabilityName(tool) ?? (opaqueName.test(tool) ? interfaceCopy('调用工具') : tool);
}

export function ToolApprovalDetails(
  props: {
    tool: string;
    input: unknown;
  } & ({ heading: string } | { previewLabel: string })
) {
  const { tool, input } = props;
  const title = toolApprovalTitle(tool);
  let technical = title !== tool;
  const summarize = (key: string, value: unknown) => {
    if (!internalField.test(key)) return value;
    technical = true;
    return undefined;
  };
  const fields = record(input) ?? { content: input };
  const rows = Object.entries(fields).flatMap(([key, value]) => {
    if (summarize(key, value) === undefined) return [];
    const label = Object.hasOwn(labels, key) ? interfaceCopy(labels[key]!) : key;
    const text = typeof value === 'string' ? value : JSON.stringify(value, summarize, 2);
    return [{ key, text: `${label} · ${text}` }];
  });
  return (
    <>
      {'heading' in props ? (
        <>
          <h4>
            {props.heading}
            {title}
          </h4>
          {rows.map(({ key, text }) => (
            <pre key={key}>{text}</pre>
          ))}
        </>
      ) : (
        rows.length > 0 && (
          <ReviewContent
            label={props.previewLabel}
            sections={[{ content: rows.map(({ text }) => text).join('\n') }]}
          />
        )
      )}
      {technical && (
        <Disclosure>
          <Disclosure.Summary>{interfaceCopy('查看技术详情')}</Disclosure.Summary>
          <pre>
            {tool}
            {'\n'}
            {JSON.stringify(input, null, 2)}
          </pre>
        </Disclosure>
      )}
    </>
  );
}
