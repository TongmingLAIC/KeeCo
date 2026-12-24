import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { localizedAssetField } from '@keeco/contracts';
import { parseManifest } from '@keeco/imports/manifest';
import { manifestResourceDisplay } from '@keeco/imports/manifest-assembly';
import { capabilityContexts } from '../packages/execution-plane/src/harness/capability-context.js';

const modules = new URL('../packages/plugins/src/modules/', import.meta.url).pathname;
const shipped = globSync('*/keeco.yaml', { cwd: modules }).flatMap((file) =>
  [...parseManifest(readFileSync(join(modules, file), 'utf8')).resources.values()]
    .filter(({ kind }) => kind === 'Skill')
    .map(({ metadata }) => {
      const display = manifestResourceDisplay(metadata);
      return {
        kind: 'skill' as const,
        id: metadata.name,
        name: localizedAssetField(display, 'name'),
        description: localizedAssetField(display, 'description'),
        keywords: [
          localizedAssetField(display, 'name', 'en'),
          localizedAssetField(display, 'description', 'en')
        ]
      };
    })
);
const idOf = new Map(shipped.map(({ id, name }) => [name, id]));

it.each([
  ['帮我写周报', 'work-report'],
  ['帮我写一下本周的中心周例会汇报', 'work-report'],
  ['按上周汇报延续，改动部分我再确认', 'work-report'],
  ['帮我准备明天的经营分析会', 'work-report'],
  ['Draft the monthly report', 'work-report'],
  ['write my weekly status update', 'work-report'],
  ['明天开会要决定续不续约，帮我写个简报', 'decision-brief'],
  ['给值班同事写个活动执行安排', 'field-brief'],
  ['帮我写封信告诉客户下周闭店', 'customer-letter'],
  ['检查一下这份做好的 PPT 有没有溢出和数字错误', 'finished-check']
])('puts the method for “%s” within the first skills the model sees', (request, id) => {
  const listed = capabilityContexts(shipped, request).find(
    ({ name }) => name === 'available_skills'
  );
  const names = (JSON.parse(listed!.text).available_skills as { name: string }[]).map(({ name }) =>
    idOf.get(name)
  );
  expect(names.slice(0, 5)).toContain(id);
});
