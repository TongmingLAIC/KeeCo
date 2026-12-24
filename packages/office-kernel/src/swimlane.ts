import { branchConnector } from './branch-connector.js';
import { OfficeError } from './protocol.js';
import { wrapParagraph } from './render-tree.js';
import { escapeXmlText } from './xml.js';

interface Box {
  x: number;
  y: number;
  cx: number;
  cy: number;
}

const emuPerPt = 12700;
export const swimlaneFrame: Box = {
  x: 38 * emuPerPt,
  y: 103 * emuPerPt,
  cx: 644 * emuPerPt,
  cy: 267 * emuPerPt
};

function solid(slot: string, opacity = 100000): string {
  return `<a:solidFill><a:schemeClr val="${slot}"><a:alpha val="${opacity}"/></a:schemeClr></a:solidFill>`;
}

function nativeShape(
  id: number,
  name: string,
  box: Box,
  fill: string,
  line: string,
  body = ''
): string {
  const transform = `<a:xfrm><a:off x="${box.x}" y="${box.y}"/><a:ext cx="${box.cx}" cy="${box.cy}"/></a:xfrm>`;
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${transform}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill}<a:ln w="12700">${line}</a:ln></p:spPr>${body}</p:sp>`;
}

function labelHeight(text: string, width: number, size: number, role: boolean): number {
  const innerWidth = (width - (role ? 0 : 10 * emuPerPt)) / 9525;
  const lines = wrapParagraph(
    { runs: [{ text, fontSizePt: size, bold: role }], align: 'center', level: 0 },
    innerWidth,
    []
  );
  return lines.length * size * 1.35 * emuPerPt;
}

function label(text: string, box: Box, size: number, ink: string, role: boolean): string {
  const inset = role ? 0 : 5 * emuPerPt;
  if (labelHeight(text, box.cx, size, role) > box.cy)
    throw new OfficeError(
      'operationInvalid',
      `泳道中的「${text}」放不下。请用简短的角色名或动作，把详细说明移到备注后重试。`
    );
  return `<p:txBody><a:bodyPr wrap="square" anchor="ctr" lIns="${inset}" rIns="${inset}" tIns="0" bIns="0"/><a:lstStyle/><a:p><a:pPr algn="${role ? 'l' : 'ctr'}"/><a:r><a:rPr lang="zh-CN" sz="${Math.round(size * 100)}" b="${role ? '1' : '0'}">${solid(ink)}<a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/></a:rPr><a:t>${escapeXmlText(text)}</a:t></a:r></a:p></p:txBody>`;
}

/** Each occurrence occupies its own time column. Returning to an owner reuses that owner's row. */
export function swimlaneShapes(frame: Box, blocks: readonly string[]): string {
  if (!blocks.length) return '';
  const steps = blocks.map((block) => {
    const [owner, ...lines] = block.split('\n');
    const action = lines.join(' ').trim();
    if (!owner?.trim() || !action)
      throw new OfficeError(
        'operationInvalid',
        '泳道图每步都需要角色和动作。请用 heading 写角色，用 body 写动作。'
      );
    return { owner: owner.trim(), action };
  });
  const roles = [...new Set(steps.map((step) => step.owner))];
  if (steps.length < 2 || steps.length > 6 || roles.length < 2 || roles.length > 4)
    throw new OfficeError(
      'operationInvalid',
      '泳道图支持 2 到 6 个连续步骤、2 到 4 个不同角色。同一角色再次出现时请沿用原名。'
    );
  const scale = frame.cx / swimlaneFrame.cx;
  const rowHeight = frame.cy / roles.length;
  const roleWidth = Math.round(frame.cx * 0.136);
  const columnWidth = (frame.cx - roleWidth) / steps.length;
  const nodeWidth = Math.round(Math.min(125 * emuPerPt * scale, columnWidth * 0.79));
  let actionSize = (steps.length > 4 ? 14 : 16) * scale;
  const minSize = 12 * scale;
  const maxHeight = Math.floor(rowHeight * 0.84);
  const neededHeight = () =>
    Math.ceil(
      Math.max(...steps.map((step) => labelHeight(step.action, nodeWidth, actionSize, false)))
    );
  while (actionSize > minSize && neededHeight() > maxHeight)
    actionSize = Math.max(minSize, actionSize - scale);
  const nodeHeight = Math.min(
    maxHeight,
    Math.max(Math.round(56 * emuPerPt * scale), neededHeight())
  );
  const shapes: string[] = [];
  const none = '<a:noFill/>';
  for (const [i, role] of roles.entries()) {
    const y = Math.round(frame.y + rowHeight * i);
    const box = {
      x: frame.x,
      y,
      cx: roleWidth - Math.round(8 * emuPerPt * scale),
      cy: Math.round(rowHeight)
    };
    shapes.push(
      nativeShape(
        10 + i,
        'Lane rule ' + (i + 1),
        { ...box, cx: frame.cx, cy: Math.max(1, Math.round(emuPerPt * scale)) },
        solid('dk1', 22000),
        none
      )
    );
    shapes.push(
      nativeShape(
        20 + i,
        'Lane owner ' + (i + 1),
        box,
        none,
        none,
        label(role, box, 15 * scale, 'dk1', true)
      )
    );
  }
  shapes.push(
    nativeShape(
      14,
      'Lane lower edge',
      {
        x: frame.x,
        y: frame.y + frame.cy,
        cx: frame.cx,
        cy: Math.max(1, Math.round(emuPerPt * scale))
      },
      solid('dk1', 22000),
      none
    )
  );
  const nodes = steps.map(({ owner }, i) => ({
    x: Math.round(frame.x + roleWidth + (i + 0.5) * columnWidth - nodeWidth / 2),
    y: Math.round(frame.y + (roles.indexOf(owner) + 0.5) * rowHeight - nodeHeight / 2),
    cx: nodeWidth,
    cy: nodeHeight
  }));
  for (let i = 1; i < nodes.length; i++)
    shapes.push(branchConnector(nodes[i - 1]!, nodes[i]!, 30 + i - 1, 30 + i, 40 + i, 'handoff'));
  steps.forEach(({ action }, i) => {
    const end = i === steps.length - 1;
    const node = nodes[i]!;
    shapes.push(
      nativeShape(
        30 + i,
        'Step ' + (i + 1),
        node,
        solid(end ? 'dk1' : 'lt2'),
        solid(end ? 'dk1' : 'accent1'),
        label(action, node, actionSize, end ? 'lt2' : 'dk1', false)
      )
    );
  });
  return shapes.join('');
}
