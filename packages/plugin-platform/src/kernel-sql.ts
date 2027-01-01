/**
 * Refuses a statement that names a table the plugin does not declare. It catches a mistake, not an
 * attack: only plugins reviewed with a release may send SQL.
 */
export function assertOwnTables(sql: string, tables: ReadonlySet<string>): void {
  const refuse = (why: string): never => {
    throw new TypeError(`插件 SQL ${why}：${sql.slice(0, 80)}`);
  };
  const tokens: string[] = [];
  for (const [token, text, name] of sql.matchAll(/'(?:[^']|'')*'|([a-z_]\w*)|(\S)/gi)) {
    if (text !== undefined) tokens.push(text.toLowerCase());
    else if (name === undefined) tokens.push("''");
    else if (/["`[\];']/.test(name)) refuse('包含带引号的名称或第二条语句');
    else tokens.push(token);
  }
  if (/--|\/\*/.test(sql.replace(/'(?:[^']|'')*'/g, ''))) refuse('包含注释');
  if (!['select', 'with', 'insert', 'update', 'delete'].includes(tokens[0] ?? ''))
    refuse('不是查询或写入');

  const isName = (token: string | undefined): token is string => /^[a-z_]/.test(token ?? '');
  const closing = (from: number) => {
    let depth = 0;
    for (let i = from; i < tokens.length; i++) {
      if (tokens[i] === '(') depth++;
      else if (tokens[i] === ')' && --depth === 0) return i;
    }
    return refuse('存在未闭合的括号');
  };
  const named = new Set<string>();
  if (tokens[0] === 'with')
    for (let i = tokens[1] === 'recursive' ? 2 : 1; isName(tokens[i]);) {
      named.add(tokens[i]!);
      i = tokens[i + 1] === '(' ? closing(i + 1) + 1 : i + 1;
      while (tokens[i] !== '(') if (++i >= tokens.length) refuse('WITH 子句不完整');
      i = closing(i) + 1;
      if (tokens[i] !== ',') break;
      i++;
    }

  const ENDS = new Set(
    'as on where set using join inner left right full cross natural order group having limit offset union except intersect values select default returning window for'.split(
      ' '
    )
  );
  /** Checks the tables listed from `at`; a subquery is checked where its own FROM appears. */
  const checkTables = (at: number) => {
    for (let i = at; ; i++) {
      if (tokens[i] === '(') i = closing(i) + 1;
      else {
        const table = tokens[i];
        if (!isName(table)) return refuse('无法读取表名');
        if (tokens[i + 1] === '.') return refuse('指定了 schema');
        if (tokens[i + 1] === '(' && /^jsonb?_/.test(table)) i = closing(i + 1) + 1;
        else if (tables.has(table) || named.has(table)) i++;
        else return refuse(`使用了未声明的表 ${table}`);
      }
      if (tokens[i] === 'as') i++;
      if (isName(tokens[i]) && !ENDS.has(tokens[i]!)) i++;
      if (tokens[i] !== ',') return;
    }
  };
  tokens.forEach((token, i) => {
    if (token === 'from' && tokens[i - 1] !== 'distinct') checkTables(i + 1);
    else if (token === 'join' || token === 'into') checkTables(i + 1);
    else if (token === 'update' && !['do', 'for'].includes(tokens[i - 1] ?? '')) checkTables(i + 1);
  });
}
