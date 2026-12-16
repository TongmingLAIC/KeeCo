// Quoted examples and excluded clauses are not requests to execute their contents.
const excluded =
  /(?:不要|不用|无需|先别|别再|请勿|(?:^|[，。,\s])别|\b(?:without|do not|don['’]t|hold off on|no need to|skip)\b)(?:[^,，。.!！？?;；\n]|\.(?=\w))*/giu;
function unquoted(query: string) {
  return query
    .normalize('NFKC')
    .replace(/“[^”\n]*”|「[^」\n]*」|"[^"\n]*"|《[^》\n]*》|\x60[^\x60\n]*\x60/gu, ' ');
}
// Only automatic preloading abstains. Explicit discovery remains available.
const discussion =
  /(?:什么是|什么意思|是什么意|什么叫|如何理解|怎么区分|的含义|的概念|的区别|怎么说|有何不同|有什么用|什么区别|有何区别|为什么|解释|讲讲|科普|打个比方|举个例子|怎么理解|用一句话|翻译|翻成|改写|润色|哪[个句种]更|委婉|口语|语气)|\b(?:explain|why|how does .{1,80} work|what is (?:a|an)|definition of|difference between|compare the concepts|how do i|how to|meaning of|what is the purpose of|what (?:is meant|does .{1,80} mean)|in plain (?:english|language)|analogy|example of|translate|proofread|paraphrase|rewrite|rephrase|sounds? (?:better|more)|more polite|which .{0,60} better)\b/iu;
const nonRequest =
  /(?:仅供参考|只是(?:说|告诉|通知|提|跟)|补充.{0,4}背景|不必操作|无需操作|不用操作|不需要.{0,3}操作|说说而已|仅作说明|同步一下(?:情况|背景)|自己.{0,5}好了|改主意|算了|保持现状|不用做|别.{0,4}了[。！!]*$)|\b(?:fyi|context for|for context|just (?:letting|saying|sharing|giving)|no action|never mind|nevermind|changed my mind|leave it|forget it|how (?:are|have) you|just so you know|not asking|no need to act|do nothing)\b/iu;

const explicitRead =
  /^(?:请你?|麻烦你?|先|帮我|再|\s)*(?:查看|读取|打开|查找|搜索|检索|列出|下载|查询)|^\s*(?:(?:please|first|then|also|can you|could you)\s+)*(?:read|open|fetch|download|search|look up|list|query)\b/iu;
export function actionText(raw: string, automatic: boolean) {
  const text = unquoted(raw);
  const query = text.replace(excluded, ' ');
  if (!automatic) return query;
  if (nonRequest.test(text)) return '';
  const suppliedNumbers =
    /\d\D+\d/u.test(query) &&
    /(?:计算|多少|平均|加起来|等于|[+÷×=]|\b(?:average|how much|calculate|sum|total)\b)/iu.test(
      query
    );
  const writing =
    /(?:写|拟|想|推荐).{0,12}(?:句|文案|标语|问候语|欢迎语)|\b(?:suggest|draft|write|compose)\b.{0,50}\b(?:message|greeting|slogan|sentence|paragraph)s?\b/iu.test(
      query
    );
  if (!discussion.test(query) && !suppliedNumbers && !writing) return query;
  return query
    .split(/[,，;；。.!？?\n]|然后|再|\b(?:and then|then)\b/iu)
    .filter((clause) => explicitRead.test(clause) && !discussion.test(clause))
    .join(' ');
}

// Concept aliases are shared across owners and do not select a tool.
const variants = [
  'delete remove discard erase detach disconnect 删除 移除 删掉 移出 解除',
  'find search lookup 搜索 查找 搜搜 检索',
  'connect connection connectivity reach 连接 连上 接上 通信',
  'local 本地 本机',
  'status state progress 进度 进展 状态',
  'pending unresolved unknown 未知 未明 未决',
  'count tally 统计 数量 几项',
  'task job assignment 任务 工作',
  'delegate assign handoff 委托 委派 交给 接手',
  'cancel withdraw abort stop 取消 撤掉 撤回 终止 停止',
  'conversation chat 会话 对话 聊天',
  'document file 文档 文件',
  'source origin 来源 出处',
  'version revision 版本 修订',
  'text verbatim 原文 逐字 正文',
  'raw original 原样 原始',
  'read reading 阅读 读取',
  'object entity 实体 对象',
  'name 名称 名字',
  'column field 字段',
  'table 表格 库表',
  'publish publication 发布',
  'analyze analysis 分析',
  'citation cite 引用',
  'map mapping match 匹配 映射',
  'draft 草稿 起草',
  'retention 保留 留存',
  'close end 结束 关闭',
  'release 释放 放开',
  'approved authorized 授权',
  'export package 打包 导出',
  'record row entry 记录',
  'graph relationship relation 关系',
  'freeze lock 冻结 锁定',
  'create new 新建 创建',
  'update modify change edit rename 修改 更改 改名 调整 更新',
  'link attach 关联 挂到',
  'submit send 提交 交到 发送',
  'verify validate check 核对 校验 验证 检查',
  'embedding vector 向量 嵌入',
  'voice 声音 音色',
  'install 安装 装上',
  'extract extraction 提取 抽取',
  'folder directory 目录',
  'history log 历史',
  'collect cleanup 清理 清掉',
  'settings config configuration 设置 配置'
];
const related = new Map<string, readonly string[]>();
for (const group of variants) {
  const terms = group.split(' ');
  for (const term of terms) related.set(term, terms);
}
export function relatedTerms(terms: ReadonlySet<string>) {
  const result = new Set<string>();
  for (const term of terms) {
    for (const other of related.get(term) ?? []) result.add(other);
    if (term.length > 5 && /(?:ed|ing)$/.test(term)) {
      const root = term.replace(/(?:ed|ing)$/, '');
      result.add(root);
      result.add(root + 'e');
    }
  }
  return result;
}

// Longest aliases win. A shared label cannot choose between its owners.
export function declaredOwners(
  documents: readonly { owner: string; ownerTitles?: readonly string[] }[]
) {
  const aliases = new Map<string, string>();
  function add(alias: string, owner: string) {
    if (!alias) return;
    const known = aliases.get(alias);
    aliases.set(alias, known === undefined || known === owner ? owner : '');
  }
  for (const { owner, ownerTitles } of documents) {
    for (const alias of ownerTitles ?? []) {
      const name = alias.normalize('NFKC').trim().toLowerCase();
      add(name, owner);
      if (name.endsWith(' ' + owner)) add(owner, owner);
    }
  }
  const labels = [...aliases.keys()]
    .filter((a) => aliases.get(a))
    .sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
  const patterns = labels.map((label) => ({
    label,
    owner: aliases.get(label)!,
    pattern: new RegExp(label.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'), 'giu')
  }));
  return (text: string) => {
    const named = new Set<string>();
    let delegate = false;
    const lower = text.toLowerCase();
    for (const { owner, pattern, label: alias } of patterns) {
      if (!lower.includes(alias)) continue;
      text = text.replace(pattern, (label: string, at: number) => {
        const end = at + label.length;
        if (
          (/^[a-z0-9]/i.test(label) && /[a-z0-9]/i.test(text[at - 1] ?? '')) ||
          (/[a-z0-9]$/i.test(label) && /[a-z0-9]/i.test(text[end] ?? ''))
        )
          return label;
        named.add(owner);
        if (
          /(?:让|请|交给|委托|派给|\b(?:have|ask|let|assign|send .{0,60} to))\s*$/iu.test(
            text.slice(Math.max(0, at - 100), at)
          )
        )
          delegate = true;
        return ' ';
      });
    }
    return { named, intent: delegate ? text + ' delegate' : text };
  };
}
