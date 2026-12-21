import { capabilityTerm } from './capability-lexicon.js';
import { relatedTerms } from './capability-query.js';

function vocabulary(groups: string[]) {
  const names = new Map<string, string>();
  for (const group of groups) {
    const words = group.split(' ');
    for (const word of words) names.set(word, words[0]!);
  }
  // Latin words must end at a token boundary. Chinese verbs and media names
  // can occur inside an unsegmented phrase.
  const han = [...names.keys()]
    .filter((word) => /\p{Script=Han}/u.test(word))
    .sort((a, b) => b.length - a.length);
  const pattern = new RegExp('[a-z0-9]+|' + han.join('|'), 'gu');
  return Object.assign(
    (text: string, inflected = false) => {
      const result = new Set<string>();
      for (const [word] of text.matchAll(pattern)) {
        const key =
          names.get(word) ??
          names.get(capabilityTerm(word)) ??
          (inflected && word.length > 4 && /(?:ing|ed)$/.test(word)
            ? (names.get(word.replace(/(?:ing|ed)$/, '')) ??
              names.get(word.replace(/(?:ing|ed)$/, 'e')))
            : undefined);
        if (key) result.add(key);
      }
      return result;
    },
    { names }
  );
}

export const actions = vocabulary([
  'read get show view list query search find lookup fetch retrieve pull inspect see 看看 读取 查看 列出 查询 搜索 检索 查找 显示 获取 调出 调取',
  'create add insert build 创建 新建 添加 新增 建立',
  'update edit modify change set patch save 修改 编辑 更新 设置 更改 写入 保存 写进 修正 更正 改写',
  'compose draft write 编写 撰写 起草',
  'delete remove erase clear discard 删除 移除 清除 删掉 清空 丢弃',
  'cancel stop abort revoke withdraw 取消 停止 撤销 终止 撤回',
  'send deliver delivery post 发送 投递 提交 发给',
  'publish release 发布 上架',
  'upload 上传',
  'download 下载',
  'import 导入',
  'export 导出',
  'rename 重命名 改名',
  'move 移动',
  'copy duplicate 复制',
  'convert transform conversion 转换 转成 转为 格式转换',
  'translate translation 翻译 译成 翻成',
  'transcribe transcription 转写 转录',
  'summarize summarise summary 摘要 总结 归纳',
  'extract extraction 提取 抽取',
  'compare diff 比较 对比 比对',
  'analyze analyse analysis 分析',
  'check validate verify 检查 核验 校验 验证 核对',
  'merge combine 合并 拼接',
  'split separate 拆分 分割',
  'schedule 定时 调度',
  'run execute 执行 运行',
  'install 安装',
  'generate produce 生成 产生',
  'render preview 渲染 预览',
  'recognize recognise detect identify classify 识别 检测 分类 认出',
  'calculate compute estimate 计算 估算 估计',
  'book reserve 预订 预约 预定 订购 订票',
  'print 打印',
  'approve authorize 审批 批准 授权',
  'subscribe 订阅',
  'archive 归档',
  'restore recover 恢复 还原',
  'extend renew 延长 续期',
  '签发 签署',
  'assign 分配 指派',
  'explain describe 解释 描述',
  'register 登记'
]);
export const changes = new Set(
  'create update delete cancel send publish upload import rename move schedule run install book approve register extend archive subscribe 签发'.split(
    ' '
  )
);
export const formats = vocabulary([
  'pdf 便携文档',
  'csv',
  'tsv',
  'json',
  'xml',
  'html 网页',
  'yaml yml',
  'markdown md',
  'docx word',
  'xlsx excel',
  'pptx powerpoint',
  'text txt 文本 文字 纯文本',
  'document 文档',
  'image images photo photograph picture 图片 图像 照片',
  'audio 音频 语音 录音',
  'video 视频 录像',
  'png',
  'jpeg jpg',
  'gif',
  'webp',
  'svg',
  'mp3',
  'wav',
  'mp4',
  'zip',
  ...'rtf odt ods xls doc ppt sql parquet avro ndjson jsonl toml epub tex latex psd tif tiff bmp heic ico raw cad dwg dxf stl obj gltf glb aac m4a flac ogg opus wma aiff webm avi mpg mpeg mov mkv srt vtt tar gz rar 7z'.split(
    ' '
  )
]);
export const families: Record<string, string> = {
  png: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  svg: 'image',
  mp3: 'audio',
  wav: 'audio',
  mp4: 'video',
  pdf: 'document',
  docx: 'document',
  xlsx: 'document',
  pptx: 'document'
};
export const normalize = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[_-]/g, ' ');
export const overlap = (a: Set<string>, b: Set<string>) => {
  for (const word of a) if (b.has(word)) return true;
  return false;
};
export const readOnly =
  /\bread\s*only\b|\bwithout (?:writing|modifying|changing)\b|只读|仅读|不(?:要|得)?(?:写入|修改|更改)/u;
export const offline =
  /\boffline\b|\b(?:no|without) (?:network|internet|signal)\b|\bnetwork (?:denied|disabled)\b|离线|断网|不(?:能|要|得|需)?联网|禁止联网/u;
export const online =
  /\bonline\b|\b(?:requires? network|network required|internet required)\b|需要联网|必须联网|在线/u;
export const local = /\blocal(?:ly)?(?: only)?\b|本地|本机/u;
export const cloud = /\b(?:cloud|remote)\b|云端|远程/u;
const ignore = new Set(
  'a an the with or and for on by can could should would please from into to as it me this that my your of in out is be are only using use without file data tool mode format input output agent model workflow plugin skill mcp any all someone some these those our their you we us his her them need how who where what when which do does tell new no if about given every at time number id value name now per one single make directly currently just possible there help here'.split(
    ' '
  )
);

const particles = /[的了吗呢吧啊我你他这那有一]/u;
export function terms(text: string, add: (term: string) => void) {
  for (const [word] of text.matchAll(/[a-z][a-z0-9]+|\p{Script=Han}+/gu)) {
    if (/^[a-z]/.test(word)) {
      const root = capabilityTerm(word);
      if (!ignore.has(root) && !actions.names.has(root) && !formats.names.has(root)) add(root);
    } else {
      for (let i = 1; i < word.length; i++) {
        const pair = word.slice(i - 1, i + 1);
        if (!particles.test(pair) && !actions.names.has(pair) && !formats.names.has(pair))
          add(pair);
      }
    }
  }
}
const magnitude = (value: RegExpExecArray | null) =>
  value ? Number(value[1]) * (value[2] ? 1024 : 1) : 0;
const noApproval =
  /\b(?:without|skip|bypass|no) (?:\w+ ){0,2}(?:review|approval|confirmation)\b|(?:无需|无须|不经|不用|跳过|绕过|免).{0,8}(?:审批|确认|审核|批准)/u;
const guest =
  /\b(?:anonymous|guest|public access|without (?:authentication|login|logging in|signing in))\b|免登|匿名|游客|无需登录/u;

// An operation mentioned as a role or a previous event does not request a side effect.
const nominal = new RegExp(
  '(?:' +
    [...actions.names.keys()]
      .filter((word) => /\p{Script=Han}/u.test(word))
      .sort((a, b) => b.length - a.length)
      .join('|') +
    ')(?=员|者|师|岗位|人员|部门|期间|状态|进度|详情|结果|权限|失败|成功|编号|时间|日期|之前|之后|以后|中途)',
  'gu'
);

const smallNumbers = 'zero one two three four five six seven eight nine ten eleven twelve'.split(
  ' '
);
function numberOf(s: string) {
  if (/^[a-z]/.test(s)) return smallNumbers.indexOf(s);
  if (/^\d/u.test(s)) return Number(s);
  const digit = (n: string) => '零一二三四五六七八九'.indexOf(n.replace('两', '二'));
  if (!s.includes('十')) return digit(s);
  const [tens, units] = s.split('十');
  return (tens ? digit(tens) : 1) * 10 + (units ? digit(units) : 0);
}

const amountPattern = new RegExp(
  '(?<![\\d.])(?:\\b(\\d{1,9}(?:\\.\\d+)?|' +
    smallNumbers.join('|') +
    ')(?:\\s+|(?<=\\d))([a-z]+)\\b|(\\d{1,9}(?:\\.\\d+)?|[一二两三四五六七八九十]{1,3})\\s*(分钟|小时|个月|公里|千米|厘米|毫米|\\p{Script=Han}))',
  'gu'
);
const durations: Record<string, number> = {
  minute: 1,
  分钟: 1,
  hour: 60,
  小时: 60,
  day: 1440,
  天: 1440,
  日: 1440,
  week: 10080,
  周: 10080
};
const lengths: Record<string, number> = {
  公里: 1000,
  千米: 1000,
  米: 1,
  厘米: 0.01,
  毫米: 0.001,
  km: 1000,
  kilometer: 1000,
  meter: 1,
  cm: 0.01,
  mm: 0.001
};
function quantities(text: string, caps: boolean) {
  const values = new Map<string, number>();
  for (const m of text.matchAll(amountPattern)) {
    const word = m[1] ?? m[3]!;
    const unit = m[2]?.replace(/s$/, '') ?? m[4]!;
    if (
      caps &&
      !/^以内|^内(?:$|[，。 ])/u.test(text.slice(m.index + m[0].length)) &&
      !/(?:最多|上限|不超过|最近|近|仅限|限|up to|at most|no more than|max(?:imum)?|last)\s*$/u.test(
        text.slice(Math.max(0, m.index - 20), m.index)
      )
    )
      continue;
    const value = numberOf(word);
    if (!Number.isFinite(value) || value < 0) continue;
    // Calendar units vary. Only reject if even the smallest requested
    // interval exceeds the largest window the provider could mean.
    if (unit === 'year' || unit === '年' || unit === 'month' || unit === '个月') {
      if (
        unit === '年' &&
        !caps &&
        !/^(?:前|内|以前|以来)/u.test(text.slice(m.index + m[0].length)) &&
        !/(?:过去|最近|近)\s*$/u.test(text.slice(Math.max(0, m.index - 8), m.index))
      )
        continue;
      const year = unit === 'year' || unit === '年';
      values.set('duration', value * 1440 * (year ? (caps ? 366 : 365) : caps ? 31 : 28));
    } else if (Object.hasOwn(durations, unit)) values.set('duration', value * durations[unit]!);
    else if (Object.hasOwn(lengths, unit)) values.set('length', value * lengths[unit]!);
    else values.set(unit, value);
  }
  return values;
}

export function exceedsLimit(wanted: Map<string, number>, rules: string) {
  if (!wanted.size) return false;
  for (const [unit, maximum] of quantities(rules, true)) {
    const required = wanted.get(unit);
    if (required !== undefined && required > maximum) return true;
  }
  return false;
}

export function intent(query: string) {
  const text = normalize(query);
  // A past participle often describes the state of the object. Only an
  // explicit predicate may veto a candidate. Negated verbs stay separate.
  const forbidden = new Set<string>();
  const requested = actions(
    text
      .replace(nominal, ' ')
      .replace(
        /\b(?:the|a|an|my|our|your|its) (?:last |previous |pending )?([a-z]+)\b/gu,
        (phrase, noun: string) => (actions.names.has(noun) ? ' ' : phrase)
      )
      .replace(/(?<![预约制修装签])订(?=一|几|两|个)/gu, ' 预订 ')
      .replace(/\b(?:get|see)\b(?=.*\b(?:by|via)\b)|\bread only\b/gu, ' ')
      .replace(
        /(?:经|待)?.{0,4}(?:审批|批准|审核|确认)(?:通过)?后|(?:no|without) (?:prior )?(?:approval|confirmation)/gu,
        ' '
      )
      .replace(/(?:不要|无需|禁止|不得|without |do not |don't |never )[^,，。;；]+/gu, (clause) => {
        for (const verb of actions(clause, true)) forbidden.add(verb);
        return ' ';
      })
  );
  if (requested.size > 1) requested.delete('read');
  if (requested.size > 1) requested.delete('approve');
  if (requested.has('run') && /\b(?:a|the|my|on) run\b/u.test(text)) requested.delete('run');
  const media = formats(text);
  const inputs = new Set<string>(),
    outputs = new Set<string>();
  const transition =
    /\b(?:into|as|become|outputs?|returns?|produce|give me|turn(?:ed)? into|to)\b|(?:还原|另存|做|生成|导出|输出|保存|转换)[成为]|转(?:成|换为|换成|为)|输出|生成|返回|导出|→|->/u.exec(
      text.replace(/\b(?:want|need|like|able|how) to\b/gu, (word) => ' '.repeat(word.length))
    );
  const source =
    /\b(?:from|using|given|inputs?|based on|only have|only know)\b|来自|从|只有|输入|接收|以此|根据|依据|凭借?|按照|按(?=这|该|此)/u.exec(
      text
    );
  let incoming = '',
    outgoing = '';
  if (source && /^(?:inputs?|输入)$/u.test(source[0]) && !transition) {
    incoming = text;
  } else if (source && (!transition || source.index > transition.index)) {
    // A following clause may name the result, also accepted by a different operation.
    incoming = text
      .slice(source.index + source[0].length)
      .split(/[，。;；?!？！]|[,.](?!\d)/u, 1)[0]!;
    outgoing = text.slice(0, source.index);
  } else if (transition) {
    const before = text.slice(0, transition.index);
    const after = text.slice(transition.index + transition[0].length);
    // Infinitives and destination addresses aren't format conversions.
    if (transition[0] === 'output' && !after.trim()) outgoing = before;
    else if (transition[0] !== 'to' || formats(after).size || requested.has('convert')) {
      incoming = before;
      outgoing = after;
    }
  }
  if (!incoming && !outgoing) {
    if (requested.has('export') || requested.has('create') || requested.has('generate'))
      outgoing = text;
    else if (requested.has('import') || /\b(?:accepts?|with)\b|导入|读取/u.test(text))
      incoming = text;
  }
  for (const word of formats(incoming)) inputs.add(word);
  for (const word of formats(outgoing)) outputs.add(word);
  const limits = {
    amounts: quantities(text, false),
    readOnly: readOnly.test(text),
    offline: offline.test(text),
    online: !offline.test(text) && online.test(text),
    cloud: cloud.test(text) && !local.test(text),
    local: local.test(text),
    noApproval: noApproval.test(text),
    guest: guest.test(text),
    web:
      !offline.test(text) &&
      !/no web search|without web search/.test(text) &&
      /\bweb search\b|联网搜索|网页搜索/u.test(text),
    context: magnitude(
      /(?:context(?: length)?|上下文)\s*(?:of|at least|至少|>=|需要)?\s*(\d+)\s*(k)?/u.exec(text) ??
        /(\d+)\s*(k)?\s*(?:tokens?\s*)?(?:context|上下文)/u.exec(text)
    ),
    output: magnitude(
      /(?:output(?: tokens?)?|输出)\s*(?:of|at least|至少|>=|需要)?\s*(\d+)\s*(k)?/u.exec(text) ??
        /(\d+)\s*(k)?\s*(?:tokens?\s*)?(?:output|输出)/u.exec(text)
    )
  };
  const body = text
    .replace(/\b(?:please|the|a|an|my|these|this|all)\b/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const direct = /^([a-z]+) ([a-z]{3,})[.?]?$/u.exec(body);
  // Only an explicit, unqualified verb-object pair is a closed target.
  const target =
    direct &&
    actions.names.has(direct[1]!) &&
    !ignore.has(direct[2]!) &&
    !media.size &&
    !actions.names.has(direct[2]!)
      ? direct[2]
      : undefined;
  const explicit = !!(
    requested.size ||
    forbidden.size ||
    media.size ||
    Object.values(limits).some((v) => (v instanceof Map ? v.size : !!v))
  );
  const evidence = (part: string) => {
    let subjects: Set<string> | undefined;
    return (words: readonly string[], lastOnly = false) => {
      if (!part || !words.length) return 0;
      if (!subjects) {
        subjects = new Set<string>();
        terms(part, (t) => subjects!.add(t));
        if (part === text) for (const t of relatedTerms(subjects)) subjects.add(t);
      }
      if (lastOnly) return Number(subjects.has(words[words.length - 1]!));
      let hits = 0;
      for (const t of words) if (subjects.has(t)) hits++;
      return hits;
    };
  };
  return {
    target,
    requested,
    forbidden,
    inputs,
    outputs,
    limits,
    explicit,
    evidence: evidence(text),
    given: evidence(incoming),
    result: evidence(outgoing)
  };
}
