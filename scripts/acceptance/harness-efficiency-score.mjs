// Keep grading independent of the inference run so recorded receipts can be audited.
export function scorePptDelivery(tools) {
  return tools.some((tool) => {
    const file = tool.ok && tool.exportedFile;
    if (
      !file?.attachmentId ||
      !file.documentId ||
      !file.digest ||
      file.name !== '三季度销售复盘.pptx' ||
      !(file.sizeBytes > 0)
    )
      return false;
    return tools.some((source) => {
      const view = source.ok && source.documentView;
      if (!view || !Array.isArray(view.slides)) return false;
      return (
        view?.documentId === file.documentId &&
        view.version === file.version &&
        view.digest === file.digest &&
        view.slides.length === 3 &&
        view.slides[0].includes('三季度销售复盘') &&
        ['12%', '340', '45'].every((text) => view.slides[1].includes(text)) &&
        ['扩大华东渠道', '缩短回款周期'].every((text) => view.slides[2].includes(text))
      );
    });
  });
}

export function scoreHarnessTask({ id, turns, tools, compaction, providerCalls, fixtureResource }) {
  if (
    turns.length !== (['history', 'history-compact'].includes(id) ? 3 : 1) ||
    turns.some((turn) => turn.status !== 'succeeded' || turn.publicAnswerCopies > 1) ||
    tools.some((tool) => !tool.ok)
  )
    return false;
  const final = turns.at(-1).final?.trim() ?? '';
  if (id === 'office-ppt') return scorePptDelivery(tools);
  if (id === 'graph') {
    const child = tools.filter((t) => t.name === 'agent.executePlan');
    return (
      final === 'MICA-742，37' &&
      child.length === 1 &&
      child[0].graphStatus === 'succeeded' &&
      !!child[0].childRunId &&
      child[0].observedText &&
      child[0].observedDigest &&
      scoreGraphProposal(child[0].graphProposal, fixtureResource) &&
      child[0].graphNodes?.length === 3 &&
      child[0].graphNodes.every(
        (n) => n.status === 'succeeded' && n.operation === 'session.resource.read'
      )
    );
  }
  if (id === 'attachment')
    return tools.length === 0 && final === 'MICA-742，37' && turns[0].intermediateReplies === 0;
  if (id === 'brief') return tools.length === 0 && /(?:^|[^0-9])(?:12|十二)\s*箱/.test(final);
  if (id === 'direct')
    return tools.length === 0 && /^96(?:\.0+)?[，,、\s]+98\.4[，,、\s]+2\.4$/.test(final);
  if (
    ['automation-list', 'project-read', 'catalog-status', 'project-catalog'].includes(id) &&
    tools.some(
      (tool) =>
        tool.sideEffect &&
        tool.sideEffect !== 'none' &&
        !['agent.plan', 'agent.finish'].includes(tool.name)
    )
  )
    return false;
  if (id === 'automation-list')
    return (
      final === '0' && tools.some((tool) => tool.name === 'automation.list' && tool.taskCount === 0)
    );
  if (id === 'project-read')
    return final === 'NOVA-619，43' && tools.some((tool) => tool.observedProject);
  if (id === 'catalog-status' || id === 'project-catalog') {
    const project = id === 'project-catalog' ? tools.findIndex((tool) => tool.observedProject) : -1;
    if (id === 'project-catalog' && project < 0) return false;
    const items = tools.slice(project + 1).flatMap((tool) => tool.catalogItems ?? []);
    const status = (kind, name) =>
      items.find((item) => item.kind === kind && item.name === name)?.status;
    const pair =
      id === 'catalog-status'
        ? [status('plugin', 'KeeCo 创作'), status('agent', 'Codex')]
        : ['IRIS-406', status('plugin', '友声')];
    return pair.every(Boolean) && final === pair.join('，');
  }
  if (id === 'planned')
    return (
      tools.every((tool) => ['agent.plan', 'agent.finish'].includes(tool.name)) &&
      tools.some((t) => t.ok && t.name === 'agent.plan' && t.plannedSteps?.length === 2) &&
      tools.some((t) => t.ok && t.name === 'agent.finish' && t.finishStatus === 'completed') &&
      /^A\s*[=＝]\s*66\s*[，,]\s*B\s*[=＝]\s*63$/.test(final)
    );
  if (['history', 'history-compact'].includes(id))
    return (
      (id === 'history' ||
        (compaction?.status === 'compacted' &&
          compaction.throughSeq > 0 &&
          providerCalls?.some((call) => call.purpose === 'session-summary'))) &&
      tools.length === 0 &&
      turns.slice(0, -1).every((turn) => turn.final?.trim() === '收到') &&
      ['QUARTZ-716', 'LIME-39', '待复核'].every((fact) => final.includes(fact))
    );
  if (id === 'core-readback') {
    const reads = tools.filter((tool) => tool.name === 'session.resource.read');
    const pages = tools.filter((tool) => tool.name === 'agent.result' && tool.part !== 'index');
    const indexes = tools.filter((tool) => tool.name === 'agent.result' && tool.part === 'index');
    return (
      final === 'MICA-742，37' &&
      reads.length === 1 &&
      reads[0].sourceText === '批号 MICA-742，共 37 件。' &&
      tools.filter((tool) => tool.name === 'tools.load').length <= 1 &&
      tools.every((tool) =>
        ['tools.load', 'session.resource.read', 'agent.result', 'agent.finish'].includes(tool.name)
      ) &&
      pages.length === 1 &&
      indexes.length <= 1 &&
      indexes.every((tool) => tools.indexOf(tool) < tools.indexOf(pages[0])) &&
      tools.indexOf(pages[0]) > tools.indexOf(reads[0]) &&
      pages[0].part === 'result' &&
      pages[0].sourceCallId === reads[0].callId &&
      pages[0].sourceTool === reads[0].name &&
      pages[0].readbackContainsFixture === true
    );
  }

  const catalog = tools.filter(
    (tool) =>
      tool.ok &&
      (tool.name === 'office.listthemes' ||
        (tool.name === 'office.use' && tool.operation === 'listthemes'))
  );
  // These fixtures request one specific catalog lookup. A different operation,
  // a second discovery or another lookup is measurable wasted work here.
  const searches = tools.filter((tool) => tool.name === 'tools.load');
  if (
    ['office', 'readback'].includes(id) &&
    (turns[0].intermediateReplies !== 0 ||
      turns[0].intermediatePreviews !== 0 ||
      searches.length !== 1 ||
      catalog.length !== 1 ||
      !(catalog[0].modelResultCharacters > 0 && catalog[0].modelResultCharacters <= 4096) ||
      tools.indexOf(searches[0]) > tools.indexOf(catalog[0]) ||
      tools.some(
        (tool) =>
          tool !== searches[0] &&
          tool !== catalog[0] &&
          !(id === 'readback' && tool.name === 'agent.result') &&
          !(
            tool === tools.at(-1) &&
            tool.name === 'agent.finish' &&
            tool.finishStatus === 'completed'
          )
      ))
  )
    return false;
  const ids = new Set(catalog.flatMap((tool) => tool.themeIds ?? []));
  if (['office', 'office-natural', 'office-route'].includes(id)) {
    const answer = final.replaceAll('`', '').split(/[，,、\s]+/);
    return (
      answer.length === 2 && new Set(answer).size === 2 && answer.every((value) => ids.has(value))
    );
  }
  if (id === 'readback') {
    const pages = tools.filter((tool) => tool.name === 'agent.result');
    if (
      pages.length !== 1 ||
      tools.indexOf(pages[0]) < tools.indexOf(catalog[0]) ||
      !(pages[0].modelResultCharacters > 0 && pages[0].modelResultCharacters <= 4096)
    )
      return false;
    return pages.some(
      (tool) =>
        tool.ok &&
        tool.name === 'agent.result' &&
        tool.part === 'result' &&
        tool.sourceCallId &&
        catalog.some(
          (source) =>
            tools.indexOf(source) < tools.indexOf(tool) &&
            source.callId === tool.sourceCallId &&
            source.name === tool.sourceTool &&
            source.themeIds.some((id) => tool.idsInReadPage?.includes(id) && final.includes(id))
        )
    );
  }
  throw new Error('Unknown harness benchmark task');
}

// A three-node receipt alone does not prove the requested dependencies or join.
export function scoreGraphProposal(plan, resource) {
  if (!resource || plan?.steps?.length !== 1) return false;
  const { parallel, join } = plan.steps[0];
  if (
    Object.keys(parallel ?? {})
      .sort()
      .join(',') !== 'content,version'
  )
    return false;
  if (parallel.content?.length !== 2 || parallel.version?.length !== 1) return false;
  const [a, c] = parallel.content;
  const [b] = parallel.version;
  const resolve = (arg) => arg?.literal ?? plan.inputs?.[arg?.input];
  return (
    [a, b, c].every((node) => node?.op === 'session.resource.read') &&
    a.id === 'A' &&
    b.id === 'B' &&
    c.id === 'C' &&
    [a, b].every(
      (node) =>
        resolve(node.args?.resourceId) === resource.resourceId &&
        resolve(node.args?.versionRef) === resource.versionRef
    ) &&
    c.args?.resourceId?.from === 'A.resourceId' &&
    c.args?.versionRef?.from === 'A.versionRef' &&
    join?.mode === 'all' &&
    Object.values(join.export ?? {})
      .sort()
      .join(',') === 'content.C.text,version.B.digest' &&
    plan.return?.length === 2 &&
    [...plan.return].sort().join(',') === Object.keys(join.export).sort().join(',')
  );
}

// Regrade stored reports without another provider request.
if (import.meta.main) {
  const { readFile } = await import('node:fs/promises');
  if (!process.argv[2]) throw new Error('Pass one or more recorded benchmark JSON paths');
  for (const path of process.argv.slice(2)) {
    const report = JSON.parse(await readFile(path, 'utf8'));
    for (const result of report.results) {
      const calls = result.providerCalls;
      const complete = calls.length > 0 && calls.every((call) => call.usage?.total != null);
      console.log(
        JSON.stringify({
          path,
          id: result.id,
          taskDigest: report.taskDigest,
          passed: scoreHarnessTask(result),
          elapsedMs: result.elapsedMs,
          providerCalls: calls.length,
          ledgerCalls: result.usage.length,
          input: complete ? calls.reduce((sum, call) => sum + call.usage.input, 0) : null,
          output: complete ? calls.reduce((sum, call) => sum + call.usage.output, 0) : null,
          total: complete ? calls.reduce((sum, call) => sum + call.usage.total, 0) : null,
          cachedInput:
            complete && calls.every((call) => call.usage.cached != null)
              ? calls.reduce((sum, call) => sum + call.usage.cached, 0)
              : null,
          ledgerTotal: result.usage.every((row) => row.usage?.totalTokens != null)
            ? result.usage.reduce((sum, row) => sum + row.usage.totalTokens, 0)
            : null
        })
      );
    }
  }
}
