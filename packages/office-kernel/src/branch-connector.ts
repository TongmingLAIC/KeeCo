interface Box {
  x: number;
  y: number;
  cx: number;
  cy: number;
}

export function branchConnector(
  start: Box,
  end: Box,
  startId: number,
  endId: number,
  connectorId: number,
  kind: 'branch' | 'handoff' = 'branch'
): string {
  const x = start.x + start.cx;
  const y = start.y + Math.round(start.cy / 2);
  const endY = end.y + Math.round(end.cy / 2);
  const transform = `<a:xfrm${endY < y ? ' flipV="1"' : ''}><a:off x="${x}" y="${Math.min(y, endY)}"/><a:ext cx="${end.x - x}" cy="${Math.abs(endY - y)}"/></a:xfrm>`;
  // Connection sites 3 and 1 are the right and left edges of DrawingML rectangles.
  return `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${connectorId}" name="${kind === 'handoff' ? 'Handoff' : 'Branch'} ${endId}"/><p:cNvCxnSpPr><a:stCxn id="${startId}" idx="3"/><a:endCxn id="${endId}" idx="1"/></p:cNvCxnSpPr><p:nvPr/></p:nvCxnSpPr><p:spPr>${transform}<a:prstGeom prst="${kind === 'handoff' && y !== endY ? 'bentConnector3' : 'line'}"><a:avLst/></a:prstGeom><a:ln w="25400"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill>${kind === 'handoff' ? '<a:tailEnd type="triangle" w="sm" len="sm"/>' : ''}</a:ln></p:spPr></p:cxnSp>`;
}
