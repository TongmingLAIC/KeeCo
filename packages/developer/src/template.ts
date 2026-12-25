import type { ProjectFile } from './problems.js';

export const projectNamePattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** A project that already passes its checks and its case. */
export function projectTemplate(options: {
  name: string;
  title?: string;
  description?: string;
}): ProjectFile[] {
  const { name } = options;
  if (!projectNamePattern.test(name) || name.length > 63)
    throw new Error('项目名称使用小写英文、数字和短横线，以字母开头。');
  const title = JSON.stringify(options.title ?? name);
  const files = {
    'keeco.yaml': `apiVersion: keeco.dev/v1alpha1
kind: Plugin
metadata:
  name: ${JSON.stringify(name)}
  version: 0.1.0
  title: ${title}${options.description ? `\n  description: ${JSON.stringify(options.description)}` : ''}
spec:
  # 代码要访问的网站，例如 https://api.example.com
  network: []
  operations:
    ${name}.hello:
      title: 打招呼
      description: 按名字返回一句问候。
      # none 只读；idempotent 重复执行结果不变；external-unknown 会改动外部内容
      effect: none
      input: { name: string }
      output: { message: string }
`,
    'index.ts': `export default {
  kernel: true,
  name: '${name}',
  inject: ['tools'],
  apply(ctx) {
    ctx.tools.bind('${name}.hello', async ({ name }) => {
      if (!name.trim()) throw new Error('请填写名字');
      return { message: \`你好，\${name}\` };
    });
  }
};
`,
    [`tests/${name}.yaml`]: `- name: 按名字问候
  operation: ${name}.hello
  input: { name: 小明 }
  expect: { message: 你好，小明 }

- name: 名字为空
  operation: ${name}.hello
  input: { name: '' }
  error: 请填写名字
`
  };
  return Object.entries(files).map(([path, text]) => ({
    path,
    content: new TextEncoder().encode(text)
  }));
}
