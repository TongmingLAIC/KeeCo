import { OoxmlPackage } from './ooxml-package.js';
import { OfficeArgumentError } from './errors.js';
import { officePlatform } from './platform.js';

const protectedParts = (pack: OoxmlPackage) =>
  pack
    .names()
    .filter((name) => /^word\/(document|header\d+|footer\d+)\.xml$/.test(name))
    .sort();
const containers = (xml: string) =>
  [...xml.matchAll(/<(\/?)(w:(?:p|tbl|tr|tc))(?=[\s/>])[^>]*>/g)].flatMap(([tag, close, name]) =>
    tag.endsWith('/>') ? [name, '/' + name] : [(close ?? '') + name]
  );

/** Labels address paragraph positions; human restructuring invalidates those hints. */
export function wordTemplateStructureFingerprint(content: Uint8Array): string {
  const pack = new OoxmlPackage(content);
  return officePlatform().host.sha256(
    new TextEncoder().encode(
      JSON.stringify(
        protectedParts(pack).map((part) => [
          part,
          containers(new TextDecoder().decode(pack.part(part)))
        ])
      )
    )
  );
}

/** Text/run changes are allowed. Structural containers, paragraph/table/page
 * properties and theme/style parts must survive a protected template edit. */
export function assertWordTemplateStructure(before: Uint8Array, after: Uint8Array): void {
  const original = new OoxmlPackage(before),
    candidate = new OoxmlPackage(after);
  const fail = () => {
    throw new OfficeArgumentError(
      '此文档保留模板结构：本次修改会改变段落、表格、页面设置或样式，已完整撤回，保存修订未变化。请 inspect 后使用现有 blockId 逐处填写，不要 compose 重建正文或追加另一套表格。'
    );
  };
  if (JSON.stringify(protectedParts(original)) !== JSON.stringify(protectedParts(candidate)))
    fail();
  const structure = (xml: string) => {
    const properties =
      xml.match(/<w:(pPr|tblPr|trPr|tcPr|sectPr)\b[^>]*(?:\/>|>[\s\S]*?<\/w:\1>)/g) ?? [];
    return JSON.stringify({ containers: containers(xml), properties });
  };
  for (const part of protectedParts(original))
    if (
      structure(new TextDecoder().decode(original.part(part))) !==
      structure(new TextDecoder().decode(candidate.part(part)))
    )
      fail();
  const styles = (pack: OoxmlPackage) =>
    JSON.stringify(Object.entries(pack.styleDigests()).sort(([a], [b]) => a.localeCompare(b)));
  if (styles(original) !== styles(candidate)) fail();
}
