export interface SavedWorkflow {
  name: string;
  scenes: readonly string[];
  steps: string;
  professional?: boolean;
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
