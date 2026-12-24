import { utf8Encode } from '../../packages/office-kernel/src/bytes.js';
import { zipFromParts } from '../../packages/office-kernel/src/zip.js';

function xml(lines: string[]): Uint8Array {
  return utf8Encode(lines.join(''));
}

const CONTENT_TYPES = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`,
  `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`,
  `<Default Extension="xml" ContentType="application/xml"/>`,
  `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>`,
  `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>`,
  `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>`,
  `<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
  `<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
  `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>`,
  `</Types>`
]);

const PACKAGE_RELS = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>`,
  `</Relationships>`
]);

const PRESENTATION = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">`,
  `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>`,
  `<p:sldIdLst>`,
  `<p:sldId id="256" r:id="rId2"/>`,
  `<p:sldId id="257" r:id="rId3"/>`,
  `</p:sldIdLst>`,
  `<p:sldSz cx="9144000" cy="5143500"/>`,
  `<p:notesSz cx="6858000" cy="9144000"/>`,
  `</p:presentation>`
]);

const PRESENTATION_RELS = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>`,
  `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>`,
  `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>`,
  `</Relationships>`
]);

function slideXml(titleRuns: string, extraParagraphs: string, ext = ''): Uint8Array {
  return xml([
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">`,
    `<p:cSld><p:spTree>`,
    `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>`,
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>`,
    `<p:sp>`,
    `<p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>`,
    `<p:spPr><a:xfrm><a:off x="685800" y="457200"/><a:ext cx="7772400" cy="1470025"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>`,
    `<p:txBody><a:bodyPr/><a:lstStyle/>`,
    titleRuns,
    extraParagraphs,
    `</p:txBody></p:sp>`,
    `</p:spTree></p:cSld>`,
    ext,
    `</p:sld>`
  ]);
}

const SLIDE1 = slideXml(
  `<a:p><a:r><a:rPr lang="zh-CN" sz="2800"/><a:t>季度</a:t></a:r><a:r><a:rPr lang="zh-CN" sz="2800" b="1"/><a:t>总结</a:t></a:r></a:p>`,
  `<a:p><a:r><a:rPr lang="zh-CN"/><a:t>第二段正文</a:t></a:r></a:p><a:p><a:r><a:rPr lang="zh-CN"/><a:t>第三段保留检查</a:t></a:r></a:p>`,
  `<p:extLst><p:ext uri="{EFA8BA4C-0000-0000-0000-000000000001}"><custom:keep xmlns:custom="http://example.com/keeco-unknown">must-preserve</custom:keep></p:ext></p:extLst>`
);

const SLIDE2 = slideXml(
  `<a:p><a:r><a:rPr lang="zh-CN" sz="2400"/><a:t>未改页面</a:t></a:r></a:p>`,
  `<a:p><a:r><a:rPr lang="zh-CN"/><a:t>共享资源应保持原字节</a:t></a:r></a:p>`
);

const THEME = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office">`,
  `<a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F497D"/></a:dk2><a:lt2><a:srgbClr val="EEECE1"/></a:lt2><a:accent1><a:srgbClr val="4F81BD"/></a:accent1><a:accent2><a:srgbClr val="C0504D"/></a:accent2><a:accent3><a:srgbClr val="9BBB59"/></a:accent3><a:accent4><a:srgbClr val="8064A2"/></a:accent4><a:accent5><a:srgbClr val="4BACC6"/></a:accent5><a:accent6><a:srgbClr val="F79646"/></a:accent6><a:hlink><a:srgbClr val="0000FF"/></a:hlink><a:folHlink><a:srgbClr val="800080"/></a:folHlink></a:clrScheme>`,
  `<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>`,
  `<a:fmtScheme name="Office"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>`,
  `<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>`,
  `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>`,
  `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>`,
  `</a:themeElements></a:theme>`
]);

const MASTER = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">`,
  `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>`,
  `</p:sldMaster>`
]);

const MASTER_RELS = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`,
  `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>`,
  `</Relationships>`
]);

const LAYOUT = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">`,
  `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>`,
  `</p:sldLayout>`
]);

const LAYOUT_RELS = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>`,
  `</Relationships>`
]);

const SLIDE_RELS = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`,
  `</Relationships>`
]);

export function c1Presentation(): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': CONTENT_TYPES,
    '_rels/.rels': PACKAGE_RELS,
    'ppt/presentation.xml': PRESENTATION,
    'ppt/_rels/presentation.xml.rels': PRESENTATION_RELS,
    'ppt/slides/slide1.xml': SLIDE1,
    'ppt/slides/_rels/slide1.xml.rels': SLIDE_RELS,
    'ppt/slides/slide2.xml': SLIDE2,
    'ppt/slides/_rels/slide2.xml.rels': SLIDE_RELS,
    'ppt/slideMasters/slideMaster1.xml': MASTER,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': MASTER_RELS,
    'ppt/slideLayouts/slideLayout1.xml': LAYOUT,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': LAYOUT_RELS,
    'ppt/theme/theme1.xml': THEME
  });
}

const PNG = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSjAAAADUlEQVR4nGP4z8DwHwAFAAH/qkwP2AAAAABJRU5ErkJggg=='
  ),
  (char) => char.charCodeAt(0)
);

const DESIGNED_TYPES = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`,
  `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`,
  `<Default Extension="xml" ContentType="application/xml"/>`,
  `<Default Extension="png" ContentType="image/png"/>`,
  `<Default Extension="gif" ContentType="image/gif"/>`,
  `<Default Extension="wmf" ContentType="image/x-wmf"/>`,
  `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>`,
  `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>`,
  `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>`,
  `<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
  `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>`,
  `<Override PartName="/ppt/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`,
  `<Override PartName="/ppt/diagrams/data1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml"/>`,
  `</Types>`
]);

const DESIGNED_PRESENTATION = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">`,
  `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>`,
  `<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst>`,
  `<p:sldSz cx="9144000" cy="5143500"/>`,
  `</p:presentation>`
]);

const DESIGNED_PRESENTATION_RELS = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>`,
  `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>`,
  `</Relationships>`
]);

const DESIGNED_MASTER = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">`,
  `<p:cSld><p:bg><p:bgPr><a:blipFill><a:blip r:embed="rId3"/><a:srcRect l="5000" t="0" r="5000" b="0"/><a:stretch><a:fillRect/></a:stretch></a:blipFill></p:bgPr></p:bg>`,
  `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>`,
  `</p:sldMaster>`
]);

const DESIGNED_MASTER_RELS = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`,
  `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>`,
  `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/bg.png"/>`,
  `</Relationships>`
]);

const DESIGNED_LAYOUT = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">`,
  `<p:cSld><p:spTree>`,
  `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`,
  `<p:pic><p:nvPicPr><p:cNvPr id="3" name="Picture Placeholder 1"/><p:cNvPicPr/><p:nvPr><p:ph type="pic" idx="1"/></p:nvPr></p:nvPicPr>`,
  `<p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>`,
  `<p:spPr><a:xfrm><a:off x="685800" y="2057400"/><a:ext cx="3657600" cy="2057400"/></a:xfrm></p:spPr></p:pic>`,
  `</p:spTree></p:cSld></p:sldLayout>`
]);

const DESIGNED_LAYOUT_RELS = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>`,
  `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/photo.png"/>`,
  `</Relationships>`
]);

const DESIGNED_SLIDE = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram">`,
  `<p:cSld><p:spTree>`,
  `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`,
  `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>`,
  `<p:spPr><a:xfrm><a:off x="685800" y="457200"/><a:ext cx="7772400" cy="1470025"/></a:xfrm>`,
  `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></a:blipFill></p:spPr>`,
  `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="2800"/><a:t>智能体记忆研究记录</a:t></a:r></a:p></p:txBody></p:sp>`,
  `<p:pic><p:nvPicPr><p:cNvPr id="3" name="Picture 2"/><p:cNvPicPr/><p:nvPr><p:ph type="pic" idx="1"/></p:nvPr></p:nvPicPr>`,
  `<p:blipFill><a:blip r:embed="rId2"/><a:srcRect l="10000" t="10000" r="20000" b="20000"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr/></p:pic>`,
  `<p:sp><p:nvSpPr><p:cNvPr id="4" name="Custom 4"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>`,
  `<p:spPr><a:xfrm><a:off x="4572000" y="2057400"/><a:ext cx="1828800" cy="1371600"/></a:xfrm>`,
  `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="l" t="t" r="r" b="b"/>`,
  `<a:pathLst><a:path w="21600" h="21600">`,
  `<a:moveTo><a:pt x="10800" y="0"/></a:moveTo><a:lnTo><a:pt x="21600" y="21600"/></a:lnTo>`,
  `<a:lnTo><a:pt x="0" y="21600"/></a:lnTo><a:close/></a:path></a:pathLst></a:custGeom>`,
  `<a:solidFill><a:srgbClr val="C0504D"/></a:solidFill></p:spPr></p:sp>`,
  `<p:sp><p:nvSpPr><p:cNvPr id="5" name="Shadow 5"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>`,
  `<p:spPr><a:xfrm><a:off x="6858000" y="2057400"/><a:ext cx="1371600" cy="1371600"/></a:xfrm>`,
  `<a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="4F81BD"/></a:solidFill>`,
  `<a:effectLst><a:outerShdw blurRad="50800" dist="38100" dir="2700000" algn="tl"><a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw>`,
  `<a:glow rad="50800"><a:srgbClr val="4F81BD"><a:alpha val="60000"/></a:srgbClr></a:glow></a:effectLst>`,
  `</p:spPr></p:sp>`,
  `<p:sp><p:nvSpPr><p:cNvPr id="6" name="Arc 6"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>`,
  `<p:spPr><a:xfrm><a:off x="457200" y="4114800"/><a:ext cx="1371600" cy="685800"/></a:xfrm>`,
  `<a:custGeom><a:pathLst><a:path w="21600" h="21600">`,
  `<a:moveTo><a:pt x="0" y="10800"/></a:moveTo>`,
  `<a:arcTo wR="10800" hR="10800" stAng="10800000" swAng="10800000"/>`,
  `<a:close/></a:path></a:pathLst></a:custGeom>`,
  `<a:solidFill><a:srgbClr val="9BBB59"/></a:solidFill></p:spPr></p:sp>`,
  `<p:sp><p:nvSpPr><p:cNvPr id="7" name="Heart 7"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>`,
  `<p:spPr><a:xfrm><a:off x="2057400" y="4114800"/><a:ext cx="914400" cy="685800"/></a:xfrm>`,
  `<a:prstGeom prst="heart"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="C0504D"/></a:solidFill></p:spPr></p:sp>`,
  `<p:sp><p:nvSpPr><p:cNvPr id="8" name="Tile 8"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>`,
  `<p:spPr><a:xfrm><a:off x="3200400" y="4114800"/><a:ext cx="1371600" cy="685800"/></a:xfrm>`,
  `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>`,
  `<a:blipFill><a:blip r:embed="rId2"/><a:tile sx="25000" sy="25000" algn="tl"/></a:blipFill></p:spPr></p:sp>`,
  `<p:pic><p:nvPicPr><p:cNvPr id="9" name="Gif 9"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>`,
  `<p:blipFill><a:blip r:embed="rId3"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>`,
  `<p:spPr><a:xfrm><a:off x="4800600" y="4114800"/><a:ext cx="685800" cy="685800"/></a:xfrm></p:spPr></p:pic>`,
  `<p:pic><p:nvPicPr><p:cNvPr id="10" name="Wmf 10"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>`,
  `<p:blipFill><a:blip r:embed="rId4"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>`,
  `<p:spPr><a:xfrm><a:off x="5715000" y="4114800"/><a:ext cx="685800" cy="685800"/></a:xfrm></p:spPr></p:pic>`,
  `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="11" name="Chart 11"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>`,
  `<p:xfrm><a:off x="685800" y="2286000"/><a:ext cx="2743200" cy="1371600"/></p:xfrm>`,
  `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rId5"/></a:graphicData></a:graphic></p:graphicFrame>`,
  `<p:sp><p:nvSpPr><p:cNvPr id="13" name="Body 13"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>`,
  `<p:spPr><a:xfrm><a:off x="685800" y="4114800"/><a:ext cx="3200400" cy="685800"/></a:xfrm>`,
  `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>`,
  `<p:txBody><a:bodyPr/><a:lstStyle/>`,
  `<a:p><a:pPr marL="342900"><a:lnSpc><a:spcPct val="108000"/></a:lnSpc>`,
  `<a:buFont typeface="Wingdings"/><a:buChar char="q"/></a:pPr>`,
  `<a:r><a:rPr lang="zh-CN" sz="1900"><a:latin typeface="Arial"/><a:ea typeface="微软雅黑"/></a:rPr>`,
  `<a:t>同一记忆底座</a:t></a:r></a:p></p:txBody></p:sp>`,
  `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="12" name="SmartArt 12"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>`,
  `<p:xfrm><a:off x="3657600" y="2286000"/><a:ext cx="3200400" cy="1371600"/></p:xfrm>`,
  `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram"><dgm:relIds r:dm="rId6"/></a:graphicData></a:graphic></p:graphicFrame>`,
  `</p:spTree></p:cSld></p:sld>`
]);

const DESIGNED_SLIDE_RELS = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
  `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`,
  `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/photo.png"/>`,
  `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/icon.gif"/>`,
  `<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/mark.wmf"/>`,
  `<Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>`,
  `<Relationship Id="rId6" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData" Target="../diagrams/data1.xml"/>`,
  `</Relationships>`
]);

const GIF = Uint8Array.from(
  atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'),
  (char) => char.charCodeAt(0)
);

function le16(value: number): number[] {
  return [value & 255, (value >> 8) & 255];
}

function le32(value: number): number[] {
  return [value & 255, (value >> 8) & 255, (value >> 16) & 255, (value >> 24) & 255];
}

function placeableWmf(records: number[]): Uint8Array {
  const header = [1, 0, 9, 0, 0, 3, ...le32(0), ...le16(1), ...le32(8), 0, 0];
  const eof = [...le32(3), 0, 0];
  const body = [...header, ...records, ...eof];
  const words = Math.ceil((22 + body.length) / 2);
  body[6] = words & 255;
  body[7] = (words >> 8) & 255;
  body[8] = (words >> 16) & 255;
  body[9] = (words >> 24) & 255;
  const placeable = [
    0xd7,
    0xcd,
    0xc6,
    0x9a,
    0,
    0,
    ...le16(0),
    ...le16(0),
    ...le16(100),
    ...le16(100),
    ...le16(96),
    0,
    0,
    0,
    0,
    0,
    0
  ];
  let check = 0;
  for (let index = 0; index < 20; index += 2)
    check ^= placeable[index]! | (placeable[index + 1]! << 8);
  placeable[20] = check & 255;
  placeable[21] = (check >> 8) & 255;
  return Uint8Array.from([...placeable, ...body]);
}

const WMF = placeableWmf([
  ...le32(7),
  ...le16(0x02fc),
  ...le16(0),
  ...le32(0x004d50c0),
  ...le16(0),
  ...le32(4),
  ...le16(0x012d),
  ...le16(0),
  ...le32(10),
  ...le16(0x0324),
  ...le16(3),
  ...le16(10),
  ...le16(80),
  ...le16(50),
  ...le16(10),
  ...le16(90),
  ...le16(80)
]);

const CHART = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`,
  `<c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>季度</a:t></a:r></a:p></c:rich></c:tx></c:title>`,
  `<c:plotArea><c:barChart><c:barDir val="col"/>`,
  `<c:ser><c:tx><c:v>销量</c:v></c:tx>`,
  `<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>Q1</c:v></c:pt><c:pt idx="1"><c:v>Q2</c:v></c:pt></c:strCache></c:strRef></c:cat>`,
  `<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>3</c:v></c:pt><c:pt idx="1"><c:v>5</c:v></c:pt></c:numCache></c:numRef></c:val>`,
  `</c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`
]);

const DIAGRAM = xml([
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
  `<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">`,
  `<dgm:ptLst>`,
  `<dgm:pt type="node"><dgm:t><a:p><a:r><a:t>记忆</a:t></a:r></a:p></dgm:t></dgm:pt>`,
  `<dgm:pt type="node"><dgm:t><a:p><a:r><a:t>检索</a:t></a:r></a:p></dgm:t></dgm:pt>`,
  `<dgm:pt type="doc"/>`,
  `</dgm:ptLst></dgm:dataModel>`
]);

/** A real-world-shaped deck: master photo background, shape picture fill,
 * inherited/cropped picture, custom geometry, and outer shadow. */
export function designedPresentation(): Uint8Array {
  return zipFromParts({
    '[Content_Types].xml': DESIGNED_TYPES,
    '_rels/.rels': PACKAGE_RELS,
    'ppt/presentation.xml': DESIGNED_PRESENTATION,
    'ppt/_rels/presentation.xml.rels': DESIGNED_PRESENTATION_RELS,
    'ppt/slides/slide1.xml': DESIGNED_SLIDE,
    'ppt/slides/_rels/slide1.xml.rels': DESIGNED_SLIDE_RELS,
    'ppt/slideMasters/slideMaster1.xml': DESIGNED_MASTER,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': DESIGNED_MASTER_RELS,
    'ppt/slideLayouts/slideLayout1.xml': DESIGNED_LAYOUT,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': DESIGNED_LAYOUT_RELS,
    'ppt/theme/theme1.xml': THEME,
    'ppt/media/bg.png': PNG,
    'ppt/media/photo.png': PNG,
    'ppt/media/icon.gif': GIF,
    'ppt/media/mark.wmf': WMF,
    'ppt/charts/chart1.xml': CHART,
    'ppt/diagrams/data1.xml': DIAGRAM
  });
}

export function titleElementId(inspect: {
  slides: Array<{ elements: Array<{ name: string; elementId: string }> }>;
}): string {
  const element = inspect.slides[0]?.elements.find((item) => item.name === 'Title 1');
  if (!element) {
    throw new Error('Title 1 was not found in C1 fixture.');
  }
  return element.elementId;
}
