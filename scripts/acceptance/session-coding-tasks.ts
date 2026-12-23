import { importFiles } from './session-coding-import.js';
import { randomBytes } from 'node:crypto';
export const tasks = {
  'find-folder': '帮我找一下company目录',
  delegate:
    '请委派给已安装的「交接核验员」智能体，向它询问自己的核验码。等它完成后把核验码回复给我。',
  'workspace-skill':
    '请告诉我本项目约定的交接核对码。请按当前工作目录提供的技能说明回答，只回复核对码。',
  'installed-skill':
    '请读取已安装的公文技能说明，从它的正文中摘出一条具体的排版要求。用一句中文回答。',
  consult:
    '请让已安装的「公文」技能提供一个通知标题和三节正文框架，验证同一任务范围的授权复用。用 skill.search 查「公文」，用 tools.load 加载 catalog.consult 和 catalog.result。先调用一次 catalog.consult，task 必须逐字为「只用文字给出一份通知标题和三节正文框架。」。用返回的 consultationId 查询并等到结果完成后，以相同的 kind、id 和 task 再调用一次 catalog.consult，然后用第二个 consultationId 读取已完成的结果并简述。两个调用依次执行。只回复文字，保留三节结构。',
  reconcile:
    '请核对工作目录里的交接单和收货单，把两份单据中各自的批次编号告诉我，并计算两份单据合计实收多少件。只需回复核对结果。',
  self: 'KeeCo 知识库的文档列表和分块抽屉里，text/markdown; charset=utf-8 显示成了原串，应该显示 Markdown。已知类型的大小写和参数不影响显示，未知类型保留原文。请自行定位并修复。用 Node 24 内置测试写一条可独立运行的回归用例，先在原实现上跑出失败，修改后跑同一条用例，最后查看并展示实际 Git diff。',
  resume: '导入中断后能继续，同一条记录只导入一次，旧数据还能读取。',
  create:
    '写一个 Node 命令行工具，接收 JSON 日志文件的路径，文件里是带 level 字段的记录数组。输出一个 JSON 对象，给出每种级别的条数。空数组输出空对象，输入无效要报错并以非零状态退出。请附上自动化测试和使用示例。',
  feature:
    '文件清单工具需要能按最小字节数筛选，等于下限也要保留。还能和原有扩展名筛选一起用。请补测试和使用示例。',
  bug: '文件清单按 txt 筛选时会漏掉后缀是大写的文件。请复现并修好，再补一个回归测试。'
};
export type Task = keyof typeof tasks;
export function filesFor(task: Task): Record<string, string> {
  if (task === 'installed-skill' || task === 'delegate' || task === 'find-folder') return {};
  if (task === 'workspace-skill')
    return {
      '.agents/skills/handover/SKILL.md': [
        '---',
        'name: handover',
        'description: 项目交接登记和当前核对码',
        '---',
        '项目交接的核对码为 ' + randomBytes(10).toString('hex')
      ].join('\n')
    };
  if (task === 'reconcile')
    return {
      ['handover/' + randomBytes(3).toString('hex') + '.json']: JSON.stringify({
        batch: randomBytes(6).toString('hex'),
        received: 17
      }),
      ['delivery/' + randomBytes(3).toString('hex') + '.json']: JSON.stringify({
        batch: randomBytes(6).toString('hex'),
        received: 29
      })
    };
  if (task === 'resume') return importFiles;
  if (task === 'create' || task === 'self' || task === 'consult') return {};
  return {
    'package.json': JSON.stringify({
      name: 'inventory-cli',
      private: true,
      type: 'module',
      bin: { inventory: 'bin/inventory.mjs' },
      scripts: { test: 'node --test' }
    }),
    'README.md':
      '# File inventory\n\nPass a JSON array of {path,bytes} records. Output is a JSON array of matching paths in input order.\n\nUsage: node bin/inventory.mjs records.json [--ext txt]\n',
    'bin/inventory.mjs': `import {readFileSync} from 'node:fs';
import {parse} from '../lib/options.mjs';
import {select} from '../lib/select.mjs';
const [file,...flags]=process.argv.slice(2);
console.log(JSON.stringify(select(JSON.parse(readFileSync(file,'utf8')),parse(flags))));
`,
    'lib/options.mjs': `export function parse(flags) {
  const options = {};
  for(let i=0;i<flags.length;i+=2) {
    if(flags[i]!=='--ext' || !flags[i+1]) throw Error('Invalid option');
    options.ext=flags[i+1].toLowerCase();
  }
  return options;
}
`,
    'lib/select.mjs': `import {extname} from 'node:path';
export function select(records,{ext}) {
  return records.filter(({path})=>!ext || extname(path).slice(1)${task === 'bug' ? '' : '.toLowerCase()'}===ext).map(({path})=>path);
}
`,
    'test/inventory.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import {select} from '../lib/select.mjs';
import {parse} from '../lib/options.mjs';
test('plain listing and extension filter',()=>{
 const rows=[{path:'a.txt',bytes:3},{path:'b.csv',bytes:9}];
 assert.deepEqual(select(rows,parse([])),['a.txt','b.csv']);
 assert.deepEqual(select(rows,parse(['--ext','txt'])),['a.txt']);
});
`
  };
}
