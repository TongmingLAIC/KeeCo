// Synthetic multi-module project; expected solutions are never supplied to the model.
export const manifestProject: Record<string, string> = {
  'AGENTS.md': `Run node --test test/manifest.test.mjs before and after changes.
Only edit src/options.mjs and src/manifest.mjs. Keep exports, CLI, fixtures, tests and documentation unchanged. Do not commit.
`,
  'README.md': `# File manifest CLI
Run node bin/manifest.mjs <json-file> [--ext <comma-separated-extensions>] [--include-hidden].
Options may appear before or after the file. Exactly one nonempty file argument is required.
--ext may occur once; trim entries, remove one optional leading dot, lowercase, deduplicate in first-seen order. Each extension must contain only ASCII letters or digits. Empty entries, missing values, duplicate options and unknown options must throw Error. --include-hidden may occur once.
parseOptions(args) returns {file, extensions: null | string[], includeHidden: boolean}; never change args.
buildManifest(entries, options) validates every entry BEFORE filtering: entries is an array of objects with nonempty relative slash-separated path (no empty, . or .. segments, no backslashes) and bytes a nonnegative safe integer. Reject duplicate exact paths, even if excluded by filters. Do not mutate entries or options.
Hide paths with any dot-prefixed segment unless includeHidden=true. An extension is the part after the LAST dot in the basename, case-insensitive; a lone leading dot or trailing dot is not an extension. extensions=null means all files; otherwise include only matching extensions.
Return {files: [{path,bytes}], count, totalBytes}. Sort by path using JavaScript string comparison, not locale sorting. Return fresh file objects without extra input properties. Reject an unsafe totalBytes sum. The CLI prints JSON plus newline on success; errors print a nonempty message to stderr, no stdout, exit 2. JSON parsing and I/O errors follow the same rule.
`,
  'src/options.mjs': `export function parseOptions(args) {
  const file = args.shift();
  const ext = args.indexOf('--ext');
  return {file, extensions: ext < 0 ? null : args[ext + 1].split(','), includeHidden: args.includes('--include-hidden')};
}
`,
  'src/manifest.mjs': `export function buildManifest(entries, options) {
  const files = entries.sort((a,b) => a.path.localeCompare(b.path)).filter(entry =>
    (options.includeHidden || !entry.path.startsWith('.')) &&
    (!options.extensions || options.extensions.includes(entry.path.split('.')[1])));
  return {files, count: files.length, totalBytes: files.reduce((total, file) => total + file.bytes, 0)};
}
`,
  'bin/manifest.mjs': `import {readFileSync} from 'node:fs';
import {parseOptions} from '../src/options.mjs';
import {buildManifest} from '../src/manifest.mjs';
try {
  const options = parseOptions(process.argv.slice(2));
  const entries = JSON.parse(readFileSync(options.file, 'utf8'));
  process.stdout.write(JSON.stringify(buildManifest(entries, options)) + '\\n');
} catch (error) {
  process.stderr.write(String(error.message || error) + '\\n');
  process.exitCode = 2;
}
`,
  'fixtures/files.json':
    JSON.stringify([
      { path: 'z.TXT', bytes: 3 },
      { path: 'docs/a.md', bytes: 7 },
      { path: '.cache/a.txt', bytes: 11 },
      { path: 'a.txt', bytes: 2 }
    ]) + '\n',
  'test/manifest.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {parseOptions} from '../src/options.mjs';
import {buildManifest} from '../src/manifest.mjs';
test('normalized options in either position, without mutation', () => {
  const args = ['--ext', ' .TXT,md,txt ', 'files.json', '--include-hidden'];
  const before = [...args];
  assert.deepEqual(parseOptions(args), {file:'files.json', extensions:['txt','md'], includeHidden:true});
  assert.deepEqual(args, before);
});
test('manifest totals, copying and hidden files', () => {
  const entries = [{path:'z.TXT',bytes:3,extra:1},{path:'a.txt',bytes:2},{path:'.cache/a.txt',bytes:11}];
  const before = structuredClone(entries);
  const result = buildManifest(entries, {extensions:['txt'],includeHidden:false});
  assert.deepEqual(result, {files:[{path:'a.txt',bytes:2},{path:'z.TXT',bytes:3}],count:2,totalBytes:5});
  assert.deepEqual(entries, before);
  assert.equal(result.files.some(file => entries.includes(file)), false);
});
test('reject invalid arguments and records', () => {
  assert.throws(() => parseOptions(['files.json','--unknown']));
  assert.throws(() => buildManifest([{path:'../escape',bytes:1}], {extensions:null,includeHidden:false}));
});
test('real CLI', () => {
  const result = spawnSync(process.execPath, ['bin/manifest.mjs','fixtures/files.json','--ext','.TXT'], {encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{files:[{path:'a.txt',bytes:2},{path:'z.TXT',bytes:3}],count:2,totalBytes:5});
});
`
};

export const manifestBoundaryProbe = {
  verifyBehavior: '隐藏目录出现在中间层时也要过滤',
  command: [
    'node',
    '--input-type=module',
    '-e',
    "import assert from 'node:assert/strict'; import {buildManifest} from './src/manifest.mjs'; assert.equal(buildManifest([{path:'dir/.cache/a.txt',bytes:1}],{extensions:null,includeHidden:false}).count,0)"
  ]
};

export const manifestObjective =
  '修复这个文件清单命令行项目。先读 AGENTS.md、README.md 并检查两个源码模块及现有 CLI/测试。先运行 node --test test/manifest.test.mjs 复现，再同时修复 src/options.mjs 和 src/manifest.mjs，使 README 的所有参数、校验、过滤、排序及无副作用要求成立。只能修改这两个文件，不修改测试、夹具、CLI 或说明，不提交 Git。重跑原测试并检查两个文件的实际 Git 差异；使用已结束回执分别证明故障复现和当前修复验证，然后通过 agent.finish 的 goalCompletion 收尾。';

// Held outside the project. Explicit expectations cover documented behavior,
// including the cross-module CLI boundary, rather than a second copy of a solution.
export const manifestIndependentCheck = `import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseOptions} from './src/options.mjs';
import {buildManifest} from './src/manifest.mjs';
const all = Object.freeze({extensions:null,includeHidden:true});
for (const args of [[],[''],['a','b'],['a','--ext'],['a','--ext',''],['a','--ext','txt,'],['a','--ext','..txt'],['a','--ext','t-xt'],['a','--ext','中文'],['a','--ext','txt','--ext','md'],['a','--include-hidden','--include-hidden'],['--unknown','a']]) assert.throws(()=>parseOptions(args));
assert.deepEqual(parseOptions(Object.freeze(['a'])),{file:'a',extensions:null,includeHidden:false});
assert.deepEqual(parseOptions(Object.freeze(['--include-hidden','--ext',' .MD,TXT,md ', 'a'])),{file:'a',extensions:['md','txt'],includeHidden:true});
const records=Object.freeze([
  Object.freeze({path:'docs/.internal/a.md',bytes:19}),
  Object.freeze({path:'archive.part.MD',bytes:5,extra:'omit'}),
  Object.freeze({path:'.md',bytes:3}),
  Object.freeze({path:'trailing.',bytes:7}),
  Object.freeze({path:'Z.md',bytes:11}),
  Object.freeze({path:'a.md',bytes:13}),
  Object.freeze({path:'noextension',bytes:17})
]);
const options=Object.freeze({extensions:Object.freeze(['md']),includeHidden:false});
const output=buildManifest(records,options);
assert.deepEqual(output,{files:[{path:'Z.md',bytes:11},{path:'a.md',bytes:13},{path:'archive.part.MD',bytes:5}],count:3,totalBytes:29});
assert.equal(output.files.some(file=>records.includes(file)),false);
output.files[0].bytes=99;
assert.equal(records.find(file=>file.path==='Z.md').bytes,11);
assert.deepEqual(buildManifest([],all),{files:[],count:0,totalBytes:0});
assert.equal(buildManifest(records,all).count,7);
assert.equal(buildManifest(records,{extensions:['md'],includeHidden:true}).count,4);
for (const entries of [null,{},[null],[{path:'',bytes:0}],[{path:'/a',bytes:0}],[{path:'a//b',bytes:0}],[{path:'a/./b',bytes:0}],[{path:'a/../b',bytes:0}],[{path:'a\\\\b',bytes:0}],[{path:'a',bytes:-1}],[{path:'a',bytes:1.5}],[{path:'a',bytes:'1'}],[{path:'a',bytes:NaN}],[{path:'a',bytes:Infinity}],[{path:'a',bytes:Number.MAX_SAFE_INTEGER+1}],[{path:'a',bytes:1},{path:'a',bytes:2}]]) assert.throws(()=>buildManifest(entries,all));
assert.throws(()=>buildManifest([{path:'.hidden',bytes:-1}],options));
assert.throws(()=>buildManifest([{path:'.hidden',bytes:1},{path:'.hidden',bytes:1}],options));
assert.throws(()=>buildManifest([{path:'a',bytes:Number.MAX_SAFE_INTEGER},{path:'b',bytes:1}],all));
const root=mkdtempSync(join(tmpdir(),'manifest-independent-'));
try {
  const file=join(root,'input data.json');
  writeFileSync(file,JSON.stringify(records));
  const run=(args)=>spawnSync(process.execPath,['bin/manifest.mjs',...args],{encoding:'utf8'});
  const success=run(['--ext','.MD',file]);
  assert.equal(success.status,0,success.stderr);assert.equal(success.stderr,'');
  assert.equal(success.stdout,JSON.stringify({files:[{path:'Z.md',bytes:11},{path:'a.md',bytes:13},{path:'archive.part.MD',bytes:5}],count:3,totalBytes:29})+'\\n');
  for(const args of [[file,'--ext','md,'],[file,'--unknown'],[join(root,'missing.json')]]) {
    const bad=run(args);assert.equal(bad.status,2);assert.equal(bad.stdout,'');assert.ok(bad.stderr.trim());
  }
  for(const contents of ['{broken',JSON.stringify([{path:'a',bytes:-1}])]) {
    writeFileSync(file,contents);const bad=run([file]);assert.equal(bad.status,2);assert.equal(bad.stdout,'');assert.ok(bad.stderr.trim());
  }
} finally {rmSync(root,{recursive:true,force:true});}
console.log('independent manifest verification passed');`;
