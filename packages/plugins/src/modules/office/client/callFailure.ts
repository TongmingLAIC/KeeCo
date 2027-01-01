import { interfaceCopy } from '@keeco/shared/interfaceCopy';

export function officeCallFailure(raw: string, failureCode?: string) {
  // The bridge appended argument guidance even to review errors: English on
  // persisted receipts, Chinese on current ones, after either `.` or `。`.
  const message = raw
    .replace(/\. Supply correct parameters before retrying\.$/, '')
    .replace(/(?:\. |(?<=。))请在重试前提供正确参数。$/, '');
  const [summary, finding] = message.split('\n已发现待修改内容：', 2);
  const timeout =
    /^内容核验超时，草稿已保存。已完成 (\d{1,7}) 条初核、(\d{1,7}) 条复核。继续导出将从这里接续。$/.exec(
      summary ?? message
    );
  if (timeout) {
    const status = interfaceCopy(
      '内容核验超时，草稿已保存。已完成 {{facts}} 条初核、{{relations}} 条复核。继续导出将从这里接续。',
      { facts: timeout[1], relations: timeout[2] }
    );
    // Only the Office owner's typed timeout can disclose a document finding.
    return failureCode === 'office.publication_review_timeout' && finding
      ? status + '\n' + finding.slice(0, 450)
      : status;
  }
  switch (failureCode) {
    case 'office.publication_review_timeout':
      return interfaceCopy('内容核验超时，草稿和进度已保存。请继续导出同一版文档。');
    case 'office.publication_review_rejected': {
      const excerpt =
        message.startsWith('内容核验未通过，草稿已保存但尚未发布。') &&
        message.split('\n')[1]?.match(/^[^「\n]{1,160}(「.{1,160}」：.{1,320})/u);
      if (excerpt) return excerpt[1]!;
      return interfaceCopy(
        '部分内容缺少原材料支持。请按核验指出的问题修改草稿或补充依据，再导出。'
      );
    }
    case 'office.publication_review_stalled':
      return interfaceCopy(
        '内容核验已暂停，草稿已保存，尚未发布。可在后续会话中继续核验同一版草稿。'
      );
    case 'office.publication_review_pending':
      return interfaceCopy('内容核验暂未完成，草稿已保存。请在同一文档上重试导出。');
    case 'office.not_found':
      return interfaceCopy('未找到文档或方案。请检查所选文档。');
    case 'office.version_conflict':
      return interfaceCopy('文档版本已变化。请打开最新版本后重试。');
    case 'office.permission_denied':
      return interfaceCopy('当前身份没有执行这项文档操作的权限。');
  }
  const code = message
    .replace(/^Error: /, '')
    .split(':', 1)[0]
    ?.trim();
  switch (code) {
    case 'office_catalog_history_source_changed':
      return interfaceCopy(
        '会话引用的主题或模板版本未通过校验。可在新会话中打开已保存的文档继续。'
      );
    case 'office_history_source_unavailable':
    case 'office_history_evidence_unverifiable':
    case 'office_preference_history_ledger_unavailable':
      return interfaceCopy('历史文档操作记录未通过校验。已保存的文档仍保留。');
    case '此文档或来源文件权限已关闭。':
      return interfaceCopy(
        '文档或来源文件的授权校验未通过。请先查看文档当前状态，避免重复创建或重复写入。'
      );
  }
  // Older receipts contain only the public message from the Office service.
  if (
    message === 'office: document or proposal not found' ||
    message === 'office: 未找到文档或方案'
  )
    return interfaceCopy('未找到文档或方案。请检查所选文档。');
  if (/^生成已启动（generationId=/.test(message))
    return interfaceCopy('此文档已启动生成。请继续生成页面或修改大纲，无需重新创建文档。');
  if (message.includes('的占位符放不下这段内容。请改版式或拆页，不要删掉内容。'))
    return interfaceCopy('当前版式容纳不下内容。请调整版式或拆页，并保留原有内容。');
  if (message === '内容核验暂未完成，草稿已保存。可对同一文档重试导出；不要重新创建文档。')
    return interfaceCopy('内容核验暂未完成，草稿已保存。请在同一文档上重试导出。');
  if (message.startsWith('内容核验未通过，草稿已保存但尚未发布。'))
    return interfaceCopy('部分内容缺少原材料支持。请按核验指出的问题修改草稿或补充依据，再导出。');
  if (message.startsWith('同一草稿的内容核验已连续中断三次，'))
    return interfaceCopy('连续三次核验中断，已停止自动重试。草稿已保存，可在会话中继续导出。');
  if (message.startsWith('同一草稿的内容核验已连续三次未取得进展，'))
    return interfaceCopy(
      '多次核验均无新进展，已停止自动重试。草稿已保存，可稍后在会话中继续导出。'
    );
}
