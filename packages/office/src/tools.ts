/** The 16 first-party Office tools (P14-5b), with faithful one-line tool
 *  contracts from runtime/mcpserver/server.go. Schemas are exact per op. */
import { OPERATIONS } from './arguments.js';
import { SLIDE_LAYOUTS } from '@keeco/office-kernel';

export const OFFICE_CREATE_GUIDANCE =
  'Draft to the reader’s question. For a decision, treat the source as a pool of evidence. Exclude separate events and operational instructions unless requested. Separate a proposal from a decision. ' +
  'For new DOCX, XLSX and PPTX without a design request, omit theme, variant and template to keep saved preferences and native defaults. Use a content template when requested or when its structure and scope fit the task. Do not ask the user to specify routine formatting. ' +
  'Office creates managed documents in the document store, not files in the current project directory. A title such as notes.md is a document name, not a filesystem destination; Office create/transact/export receipts do not prove that a project file exists. When the user requests a text, Markdown or source file in the current project, discover and use workspace.files.write (or workspace.files.edit for an existing file), then verify it with workspace.files.read. ' +
  'Choose create.arguments.format explicitly: text for plain text (.txt), markdown for Markdown (.md), code for source files with their actual code extension, docx for Word, xlsx for spreadsheets, pptx for presentations. For example, create {title:"Requirements.txt",format:"text"}; code is not the format for .txt or .md. A failed create returns no document: correct its arguments and retry create; never invent a documentId or use a format name as an ID. Use the exact documentId, version and digest from a successful receipt. Verify the saved body before reporting completion.';

/** Shared model guidance for the plugin and native Session tool surfaces. */
export const OFFICE_REPLY_GUIDANCE =
  'In user-facing progress and final replies refer to documents by filename and saved progress. The version/digest pair is an internal concurrency checkpoint, not a new published edition on each edit. A Run pins its execution contract while the same working document accumulates saves. Document/resource/slide/element IDs, digests, plugin keys and package part names are tool addressing data: copy them unchanged in tool arguments, but do not repeat them in prose or report tables unless the user explicitly requests technical diagnostics. Describe verified page counts, titles and actual text instead. The application provides the file card and download controls; never invent a download URL.';

const PPTX_STORY_GUIDANCE =
  'Plan one point per slide. Use a short finding as the title, with its evidence in one exhibit. Use a native table for exact readings or a chart for magnitudes. Avoid paraphrasing the exhibit in bullets. Move supporting detail to notes. Omit generic agendas, closing slogans and unrelated events. A verbatim quotation can itself be the title on quote, with its source and a short account in bullets. A single important quantity belongs on figure: use the value and unit as the title, and put its meaning and measured/target status next to it in bullets. Show supplied screenshots or objects at a readable scale. Only compare when there are distinct alternatives, and use decision only for an actual decision. No invented policies, results, recommendations or extra final slide. ' +
  'For dependencies, roles or movement that the reader needs to see, use an editable diagram. Swimlane takes two to six ordered heading/body actions across two to four owners, repeating the same heading on return. Architecture, pipeline, cycle, branch and steps take three heading/body blocks; case-study, columns and comparison take two. Use the layout that depicts the actual relationship. Put quantitative comparisons in native charts and qualitative comparisons in filled tables. Exhibit places an authorized image beside a chart or table. ' +
  'To compose an original diagram or annotate evidence, use canvas with native editable drawing layers, cubic paths, text and authorized media. Use headline {x,y,w,h,size} for the native title, image/chart/table.frame {x,y,w,h} for exhibits, and drawing for overlays. Use images for several authorized photographs, illustrations or screenshots on one canvas. Keep images as editable picture objects. Cover can crop toward a specified focal point and sit behind native text; contain retains an entire screenshot. Coordinates are whole-slide percentages. For a standalone diagram use the available area below the title. Keep primary labels readable at presentation size, typically 14 to 20 points; reserve smaller type for sources. Caption each object close to its edge. Use ink and paper from the chosen theme, giving accent colors a meaning. ' +
  'Preserve the selected template. For a fresh deck, use the requested length and authoringGuide in the creation receipt. Only choose a specific slide layout when it suits the evidence. Use only layouts present in the document.';

const PPTX_PROGRESS_GUIDANCE =
  'The document card tracks pages. Continue routine saves, page generation, layout retries and checks with tool calls alone. In chat, briefly state the chosen angle, then surface a substantive finding, a change to the deliverable or a decision the reader needs to make. Honor requests for detailed updates. Before reporting completion, inspect the saved content and render to check the layout. The saved document is the deliverable; export it only when the user explicitly asks for a file. When done, name the file and its main takeaway; omit the page-by-page recap unless requested.';

export const DOCX_AUTHORING_GUIDANCE =
  'For existing DOCX formatting, inspect once then batch the requested changes. For an entire heading/paragraph use {type:"setRunStyle",blockId,fontSizePt:16,bold:true} WITHOUT start/count; this includes all punctuation. Partial ranges use start/count plus expectedText copied from the inspected range. Paragraph spacing fields belong directly on {type:"setParagraphStyle",blockId,lineSpacingPercent:150,spaceAfterPt:6}, never in a format object. Verify every run against textBaseFormat, not just the paragraph format summary, which may represent only the first run. ' +
  'For fresh Word documents, plan.title supplies the visible title. Use document styles for headings and prose. ' +
  'DOCX create accepts {title,format:"docx",plan?}. Paragraph style uses the document style ID: built-in headings are Heading1, Heading2, Heading3 (no spaces), and Title is the document title. Discover Word capabilities with {operation:"capabilities",arguments:{format:"docx"}}. DOCX compose accepts ONLY {documentId,baseVersion,baseDigest,plan}; never pass replaceExisting, append, title or format at the arguments level. To replace the body set plan.replaceExisting:true; otherwise compose appends. ' +
  'A DOCX plan is {kind:"docx",title:"Document title",blocks:[{type:"paragraph",text,style?},{type:"table",rows:[["Header A","Header B"],["Value A","Value B"]]}]}. Compose table rows are a rectangular array of string cells (nonempty rows with equal cell counts; capacity follows page geometry and processing resources); there is NO columns field. DOCX transact insertTable takes the same rows array for a filled table, or integer rows and columns for an empty grid. ' +
  'DOCX insertParagraph accepts type, text, optional style and optional afterBlockId. Omit afterBlockId to append. For insertion after an existing heading, use its ID for the batch in reading order. For DOCX paragraphs do not pass clientRef. ' +
  'startgeneration, updateoutline and generatepage are PPTX-only. For DOCX use create/compose/transact. Verify the saved draft before delivery. An empty document is not a completed report.';

export const PPTX_INSERT_SLIDE_GUIDANCE =
  'For PPTX insertSlide, layout is optional. When provided it must be one of ' +
  JSON.stringify(SLIDE_LAYOUTS) +
  '. Do not guess another layout name. ' +
  'A shipped theme accepts only the layouts in that file. Content that does not fit is refused. ' +
  'Bulk insertSlide may continue overflowing content onto subsequent slides in order. generatepage instead saves exactly one outline page and refuses content that cannot fit. Never drop content to pass layout checks. ' +
  'setTextBody accepts elementId, paragraphs:[{runs:[{text:"..."}]}] and optional stylePolicy. When filling an empty text box, do not include expectedText. To edit paragraph breaks while retaining rich text, use stylePolicy:"preserveRuns" and expectedText matching the complete inspected text body. ' +
  'replaceText.expectedText must be the exact current non-empty text. ' +
  'Use capabilities to read the current command and template guides. ' +
  PPTX_STORY_GUIDANCE +
  ' ' +
  PPTX_PROGRESS_GUIDANCE;

export const SOURCE_EDIT_GUIDANCE =
  'For code, Markdown and text, a transact command batch may contain one to one hundred replaceSourceText commands, or one to one hundred patchSourceRange commands. All commands refer to the same inspected source revision and must not overlap. Prefer batched exact replacements for multiple edits; find must match the inspected text exactly, including whitespace. Do not guess source offsets: inspect with sourceSearch to obtain Unicode scalar indexes. Do not mix replacement and range commands. Use the version and digest from the latest successful receipt.';

export interface OfficeTool {
  name: (typeof OPERATIONS)[number];
  description: string;
  mutation: boolean;
}

const DESCRIPTIONS: Record<(typeof OPERATIONS)[number], string> = {
  capabilities:
    'Discover document formats, commands, built-in usage/template/style guides and fidelity coverage. Optional arguments.format selects docx, xlsx, pptx, pdf, markdown, text or code; omit it for the format-neutral catalog. This reads tool metadata, not a document.',
  compose:
    'Apply an explicit atomic bulk composition plan. ' +
    DOCX_AUTHORING_GUIDANCE +
    ' ' +
    PPTX_STORY_GUIDANCE,
  confirm: 'Apply a stored proposal after the human reviewer has accepted that exact proposal.',
  create:
    'For a new PPT needing a content template, discover office.listtemplates and check available templates. Use a matching templateId only when both the subject and the planned pages fit. Otherwise create a new deck without a content template. ' +
    OFFICE_CREATE_GUIDANCE +
    ' ' +
    'Create a document with an explicit format (docx, xlsx, pptx, markdown, text or code). title sets the filename stem. Optional theme is a shipped theme id. Optional template is {templateId, revisionId?}. Optional variant recolors a shipped theme and is refused for a content template or an unknown id; omit it to keep the file colors. For DOCX, optional plan {kind:"docx",title,blocks:[{type:"paragraph",text}]} saves the complete initial body atomically. Otherwise write the body with compose or transact after creation. ' +
    'For short Word briefs, write the finished prose directly into plan.blocks. Leave routine formatting to the file. Use the selected template for structured records. For PPT use startgeneration next. For XLSX use transact with numeric inputs and formulas.',
  export:
    '用户要成品文件时，将完成的文档或报告导出为 Word、Excel、PPT 文件。\n' +
    'Produce the finished file of the exact current document when the user asks for a file; a saved and verified document is already delivered through its document card. When continuing an interrupted export in a later turn, set resumeReview:true to finish the saved review against its original materials. Omit it for a fresh review against updated materials. A PPTX whose outline still has pages to write is refused: finish them with generatepage, or undo to generation.baseVersion to drop the generation.',
  generatepage:
    'Generate EXACTLY ONE PPTX slide using the saved outline. On a preserved page, plan.slots maps inspected slots[].key to text, repeated card contents, table body rows or native chart data. Use null to remove a slot. Pass a single slide object directly as plan, or put that same object inside plan.slides[0]. Put headline, drawing and chart on that slide. On canvas position local callouts as drawing text. Optional bullets occupy the lower caption area (y=68 to 96); keep the illustration above that area when using it. For quote or figure the outline title is already the main exhibit; put only its source or meaning and status in bullets. Leave out a repetition of the displayed number, quote or measurement status. Always pass generationId from startgeneration/inspect and an explicit one-based pageIndex. Wait for each page to succeed before requesting the next page; do not batch several dependent pages in one model response. Retrying the same page content preserves the saved result; changed content explicitly replaces that page. Theme and designMode belong to the outline, never to an individual slide. Text layouts use available geometry, not a fixed bullet count; agenda supports a two-column directory. There is no automatic pagination in this operation. If content cannot fit, the error identifies the layout or text box. Adjust the pending outline/layout or content grouping, preserving all requested information, and retry the same pageIndex. Inspect existing progress after an interruption; do not recreate completed pages. A page someone edited by hand since it was bound to the outline is not written over: the call fails and names the page. Pass overwrite:true only when the user asked to replace those edits. Inspect again after startgeneration or updateoutline, because a copied page has element ids of its own. ' +
    PPTX_PROGRESS_GUIDANCE,
  inspect:
    '查阅已有文档的内容和版本，检查演示文稿进度。核实 Word 正文或 PPT 各页文字时用 offset:0。\n' +
    'Read by documentId. Optional targetVersion pins a revision. For unscoped DOCX or PPTX, offset:0 reads ordered text. Pass next.input as arguments only for missing text. In DOCX use target:{blockId} for a block or textSearch for a phrase. For edit IDs, styling or generation progress omit offset and use the original receipt if needed.',
  listproposals: 'List immutable proposals and candidate inspect views for human review.',
  open: 'Open an authorized attachment as a working copy. Reopening resumes the saved copy. Edits to the returned documentId preserve the original attachment. Export the edited document for a separate downloadable file.',
  propose:
    'Create a preview proposal ONLY when the user explicitly requests a preview or suggestions.',
  reject: 'Reject a pending proposal.',
  render:
    'Read a native preview. For PPTX pass documentId and a top-level slideId from inspect, NOT target:{slideId}. Omit baseVersion/baseDigest for a normal preview; targetVersion optionally pins a saved revision. PPT returns vector slides and PDF returns original bytes. For a DOCX embedded PNG/JPEG, first inspect its blocks[].images, then pass target:{blockId,imageId}; this requires whole-document read authority and cannot expand a selected-text grant. The returned protected attachment preserves the original image bytes. Optional targetVersion pins a saved revision and cannot be combined with theme/commands preview. Before a presentation exists, pass theme and title only: the result preview.attachmentId is that title on the theme cover, and no document is created. Word and Excel have no drawing on this path. An unknown theme or a title that does not fit the cover is refused.',
  startgeneration:
    'Start a resumable PPTX workflow. Pass documentId and outline:{title,designMode,replaceExisting?,pages:[{title,purpose,templateSlideId?}]}. For a fresh deck with only the initial placeholder cover, set outline.replaceExisting:true with designMode:"newTheme" to avoid a duplicate title page. Preserve existing content otherwise. preserveTemplate pages require inspected templateSlideId and forbid layout, and one template page may serve several outline pages, each use after the first being a copy made for it; newTheme accepts optional layout names and outline.theme. For an ordinary briefing, start with the title, show what the evidence means and end with the actual implication or remaining decision. Omit layout on a page if unsure. Keep purpose short. Do not pass baseVersion/baseDigest here. DOCX uses create and transact. ' +
    PPTX_STORY_GUIDANCE,
  transact:
    'Apply edits atomically with {documentId,baseVersion,baseDigest,commands:[...]} from the current revision. ' +
    'PPTX exact edit: {type:"replaceText",elementId,expectedText,text} replaces one occurrence of nonempty expectedText. Empty box: {type:"setTextBody",elementId,paragraphs:[{runs:[{text}]}]}. ' +
    'PPTX/DOCX exact matches: {type:"replaceAllText",find,replacement,expectedMatches}; scope with slideId or elementId (PPTX) or blockIds (DOCX). DOCX paragraph: {type:"setTextBody",blockId,text}. ' +
    'XLSX: {type:"setTableCell",sheetId,cell,number:120} or value:"Revenue" for text. Formula: {type:"setCellFormula",sheetId,cell,formula:"=B2-B3"}. Batch: {type:"setRangeValues",sheetId,range:"A2:C3",parseFormulas:true,values:[["Revenue","Cost","Net"],[120,80,"=A3-B3"]]}. Keep a new title in A1, use numeric inputs and formulas for derived columns. Never interpret verbatim text as formulas. Use capabilities only for unfamiliar commands.',
  undo: 'Undo the latest document change without deleting history. With targetVersion it restores that revision as a new one; to drop a whole page generation, restore generation.baseVersion.',
  redo: 'Restore a previously undone revision as a new document version without deleting history. Requires documentId, baseVersion, baseDigest and targetVersion; the target must be an existing earlier version. This is the counterpart of undo for conversational editing.',
  updateoutline:
    'Edit the current generation outline without rewriting finished pages. Pages still to write may be added, removed and reordered. Naming a template page that another page already uses gives this page a copy of it; inspect again afterwards for the element ids of copied pages.',
  previewtemplate:
    'Read page previews for one template the current user can use. Fields: template {templateId, revisionId?}, optional variant. Returns the live revision number and, for a presentation, up to 12 page drawings. A theme file with no content slides is drawn once per layout. variant recolors a shipped theme before drawing. Word and Excel return no drawings. A missing or unconfirmed enterprise template is refused. This does not create a document.',
  listtemplates:
    '创建 PPT 演示文稿时，先查可用的幻灯片内容模板，例如周例会汇报、方案提案和季度经营分析报告。' +
    ' List Office templates the current user can use. Optional format (pptx, docx, xlsx), kind (template or theme), tag and source (personal, enterprise, builtin). An empty list means none are available; it does not mean the Office plugin is disabled.',
  listthemes:
    '列出幻灯片、演示文稿可用的主题清单，选择配色与字体。\n' +
    'List Office themes shipped with the plugin and any themes available to the current user. Optional format pptx, docx or xlsx. Each shipped theme includes scenes and variants. A presentation theme also includes layouts. Pass a variant id to create for any of the three formats, or to rearrangeTheme for a presentation. A variant only changes colors. An unknown variant, or a variant on a content template, is refused. Omit variant to keep the file colors. Preview a presentation choice with render, using the user title. Word and Excel have no drawing on that path.',
  savetemplate:
    'Save a personal Office template from an owner-authorized attachment or the current document. Fields: name, format, kind, and either attachmentId or documentId. key is optional; an omitted key is assigned. Purposes stay empty until a person confirms them.',
  confirmtemplate:
    'Record page purposes a person has confirmed for a pending personal template. Fields: revisionId and purposes [{order, purpose}]. This does not replace the template file. Do not invent purposes.',
  revoketemplate:
    'Stop one personal template revision from being used for new documents. Field: revisionId. Shipped templates cannot be revoked. Documents already created from it stay. This is a person action.',
  listbrands:
    'List brand kits the current user can apply. Enterprise kits appear only after they are confirmed.',
  savebrand:
    'Save a personal brand kit. Fields: key, name, and at least one of colors, fonts, attachmentId. colors use #rrggbb slots ink, accent, paper, soft, muted, accent3–accent6. fonts use majorLatin, majorEa, minorLatin, minorEa. attachmentId is an owner-authorized logo.',
  confirmbrand:
    'Confirm one pending enterprise brand kit for this tenant with brandId. An authorized administrator must confirm it before it appears in listbrands and can be applied. Documents already created stay unchanged.',
  revokebrand:
    'Withdraw one saved brand kit with brandId so it is no longer listed or applied to new documents. Documents already using the kit stay unchanged. This is a person action.',
  applybrand:
    'Overlay a saved brand kit onto the current presentation, Word document or workbook. Requires documentId, baseVersion, baseDigest and brandId. Colors and fonts are copied into this document; later changes to the kit do not rewrite it. A PNG or JPEG logo is named BrandMark: every slide master, the odd and even Word headers, or the first Excel sheet. Applying again replaces that mark. Other formats are refused. An empty kit, a missing logo file, a color other than #rrggbb, or an invalid font name is refused.',
  getdefaults:
    'Read the saved default theme and brand for this user. Empty ids mean nothing is saved.',
  setdefaults:
    'Save the default theme and/or brand. themeId is a templateId from listthemes, or a shipped theme id: briefing, launch, defense, civic, studio, plain. A shipped theme id requires an explicit format (docx, xlsx or pptx); an exact templateId already identifies its format. Compatible sibling themes apply to other document formats. brandId is a brandId from listbrands. An empty string clears that default. Omitted fields stay as they are. Later creates without an explicit theme or template use the saved theme, then overlay the saved brand.'
};

export const OFFICE_TOOLS: OfficeTool[] = OPERATIONS.map((name) => ({
  name,
  description: DESCRIPTIONS[name],
  mutation: ![
    'capabilities',
    'inspect',
    'render',
    'listproposals',
    'listtemplates',
    'listthemes',
    'listbrands',
    'getdefaults',
    'previewtemplate'
  ].includes(name)
}));
