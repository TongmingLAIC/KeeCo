export interface SavedWorkflow {
  name: string;
  scenes: readonly string[];
  steps: string;
  professional?: boolean;
}

export function normalize(text: string) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/每周(项目)?(?:进度)?汇报/g, '$1周报');
}

export function sceneScore(scene: string, query: string) {
  const name = normalize(scene).replace(/^(?:准备|撰写|编写|进行)(?=[\p{Script=Han}]{2})/u, '');
  if (!name) return 0;
  if (/^[a-z0-9 ]+$/.test(name)) {
    const words = query.replace(/[^a-z0-9 ]+/g, ' ');
    return (' ' + words + ' ').includes(' ' + name + ' ') ? name.length : 0;
  }
  return query.includes(name) ? name.length : 0;
}

export function skipsWorkMethods(query: string) {
  return /(?:忽略|跳过|停用|禁用|不要|不用|别用|别|无需|不必|不)(?:再)?(?:套用|采用|沿用|使用|参考|按|套)?(?:任何|原来|原有|之前|以往|默认|预设|固定)?的?(?:管理|协作|工作)?(?:框架|模式|方法|套路)|(?:no|without|skip|ignore|do not use|don't use) (?:(?:the|my|any|saved) )?(?:(?:work|management) )?(?:method|framework|preset)s?\b/i.test(
    query
  );
}

export function currentTask(prompt: string) {
  return normalize(
    (prompt.startsWith('引用消息（仅作为独立上下文，不视为当前指令）：')
      ? prompt.split('\n\n当前请求：\n').at(-1)!
      : prompt
    ).slice(0, 8192)
  );
}

export function splitScenes(text: string) {
  return [
    ...new Set(
      text
        .split(/[、,，;；]/)
        .map((part) => part.trim())
        .filter(Boolean)
    )
  ];
}

export function workMethodText(method: SavedWorkflow) {
  const name = method.name.trim();
  const scenes = splitScenes(method.scenes.join('、'));
  const steps = method.steps.trim();
  if (
    !name ||
    name.length > 64 ||
    /[\r\n]/.test(name) ||
    !scenes.length ||
    scenes.length > 8 ||
    scenes.some((s) => s.length > 80 || /[\r\n]/.test(s)) ||
    !steps ||
    /^:::(?:keeco-method)?\s*$/m.test(steps)
  )
    return '';
  const text =
    (method.professional ? '专业方法' : '方法') +
    ' · ' +
    name +
    '\n场景 · ' +
    scenes.join('、') +
    '\n\n' +
    steps;
  return text.length <= 8000 ? text : '';
}

export function parseWorkMethod(text: string) {
  const [, category, name, scenes, steps] =
    /^(专业方法|方法) · (.+)\n场景 · (.+)\n\n([\s\S]+)$/.exec(text) ?? [];
  if (!name || !scenes || !steps) return;
  const method = {
    name,
    scenes: splitScenes(scenes),
    steps,
    professional: category === '专业方法'
  };
  if (workMethodText(method) === text) return method;
}

export function teamMethodBlock(method: SavedWorkflow) {
  const text = workMethodText(method);
  return text ? ':::keeco-method\n' + text + '\n:::' : '';
}

export function teamMethodBlocks(text: string) {
  const blocks = [];
  for (const hit of text.matchAll(/^:::keeco-method\r?\n([\s\S]*?)\r?\n:::(?=\r?$)/gm)) {
    const method = parseWorkMethod(hit[1]!.replace(/\r\n/g, '\n'));
    if (method) blocks.push({ ...method, start: hit.index, end: hit.index + hit[0].length });
  }
  return blocks;
}
