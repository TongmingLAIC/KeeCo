import { readStyles } from '../../shared/test/readStyles';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const composerStyles = readStyles(resolve(__dirname, 'AgentInputComposer.css'));

function getRule(selector: string) {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = composerStyles.match(new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`, 's'));
  expect(match, `Missing CSS rule for ${selector}`).toBeTruthy();
  return match?.[1] ?? '';
}

describe('AgentInputComposer add menu', () => {
  it('opens above the input and keeps expanded sections inside the scrollable menu', () => {
    expect(getRule('.agent-home-composer-palette')).toMatch(/bottom\s*:\s*calc\(100% \+ 10px\)/);
    expect(getRule('.agent-home-composer-palette')).toMatch(/overflow-y\s*:\s*auto/);
    const runtimeSections = getRule(
      '.agent-home-composer-palette.is-cascade .agent-home-palette-flyout.is-runtime-mode'
    );
    expect(runtimeSections).toMatch(/position\s*:\s*relative/);
    expect(runtimeSections).toMatch(/width\s*:\s*100%/);
    // 级联文件夹浮层保持绝对定位：滚动的候选区会裁剪行内浮层，悬停桥也依赖它。
    const cascadeFlyout = getRule('.agent-home-palette-flyout');
    expect(cascadeFlyout).toMatch(/position\s*:\s*absolute/);
    expect(cascadeFlyout).toMatch(/inset-inline-start\s*:\s*calc\(100% \+ 6px\)/);
    const bridge = getRule('.agent-home-palette-cascade-item.is-open::after');
    expect(bridge).toMatch(/content\s*:\s*''/);
    expect(bridge).toMatch(/inset-inline-start\s*:\s*100%/);
  });

  it('separates Add menu groups with whitespace and a title instead of rules', () => {
    const groups = getRule(
      '.agent-home-composer-palette.is-add .agent-home-palette-groups > section + section'
    );
    expect(groups).toMatch(/border-top\s*:\s*0/);
    expect(groups).toMatch(/padding-top\s*:\s*0/);
    expect(getRule('.agent-home-composer-palette.is-add > header')).toMatch(
      /border-bottom\s*:\s*0/
    );
  });

  it('keeps the Add title pinned while its candidates scroll within the available height', () => {
    // 标题钉住规则独立成块（锚定宽度规则在前），按全文匹配第二个块。
    expect(composerStyles).toMatch(
      /\.agent-home-composer-palette\.is-cascade\.is-add\s*\{[^}]*grid-template-rows\s*:\s*auto minmax\(0, 1fr\)/
    );
    const candidates = getRule(
      '.agent-home-composer-palette.is-cascade.is-add .agent-home-palette-groups'
    );
    expect(candidates).toMatch(/overflow-y\s*:\s*auto/);
    expect(candidates).toMatch(/min-height\s*:\s*0/);
    expect(getRule('.agent-home-composer-palette.is-cascade')).toContain(
      '--composer-palette-available-height'
    );
  });

  it('keeps the agent picker text fully visible at every width tier (never flex-crushed to 0)', () => {
    // 基座规则：flex-shrink: 0 使按钮宽度随内容自适应（= 文字宽 + chevron + padding），
    // 工具行 flex 收缩不压文字；min-width: 38px 只防极端空态。
    expect(composerStyles).toMatch(
      /\.agent-home-agent-config\s*\{[^}]*min-width\s*:\s*38px[^}]*flex-shrink\s*:\s*0/
    );
    // 文字不换行、不参与任何窄档隐藏——三档都完整显示「智能体」/选中名。
    expect(getRule('.agent-home-agent-config-name')).toMatch(/white-space\s*:\s*nowrap/);
    expect(composerStyles).not.toMatch(
      /\.agent-home-agent-config-name\s*[,{][^}]*display\s*:\s*none/
    );
    // 窄三档不再钉死宽度（钉死会截断文字），塌缩只发生在模型按钮等弹性项上。
    // 按块切片断言（file-spanning 正则会误伤其后的 single-layout 覆盖规则）。
    const tier52 = composerStyles.indexOf('@container agent-composer (max-width: 52rem)');
    const tier45 = composerStyles.indexOf('@container app-content (max-width: 45rem)');
    // 640px 媒体查询在文件更早处还有别块，取紧随 45rem 档之后的那一块。
    const tier640 = composerStyles.indexOf('@media (max-width: 640px)', tier45);
    expect(tier52).toBeGreaterThan(-1);
    expect(tier45).toBeGreaterThan(tier52);
    expect(tier640).toBeGreaterThan(tier45);
    const band52 = composerStyles.slice(tier52, tier45);
    const band45 = composerStyles.slice(tier45, tier640);
    const band640 = composerStyles.slice(tier640, composerStyles.indexOf('\n}\n', tier640));
    expect(band52).not.toContain('.agent-home-agent-config');
    expect(band45).not.toContain('.agent-home-agent-config');
    expect(band640).not.toContain('.agent-home-agent-config');
  });
});

describe('AgentInputComposer draft queue', () => {
  it('keeps candidate actions hover-only on fine pointers', () => {
    expect(composerStyles).toMatch(
      /@media \(hover: hover\)[\s\S]*\.agent-home-draft-queue-actions\s*\{[^}]*opacity\s*:\s*0/
    );
    expect(composerStyles).toMatch(
      /\.agent-home-draft-queue-item:hover \.agent-home-draft-queue-actions[\s\S]*opacity\s*:\s*1/
    );
    expect(composerStyles).not.toMatch(/agent-home-append-action/);
  });
});

describe('AgentInputComposer toolbar clusters', () => {
  it('packs left and right tool clusters so wide desktops do not drop icon buttons', () => {
    const toolbarRule = getRule('.agent-home-composer-actions.agent-composer__toolbar');
    const startRule = getRule(
      '.agent-home-composer-actions > .agent-composer__actions:first-child'
    );
    const endRule = getRule('.agent-home-composer-actions > .agent-composer__actions:last-child');

    expect(toolbarRule).toMatch(/flex-wrap\s*:\s*nowrap/);
    expect(toolbarRule).toMatch(/overflow\s*:\s*visible/);
    expect(startRule).toMatch(/flex\s*:\s*0 1 auto/);
    expect(endRule).toMatch(/flex\s*:\s*1 1 auto/);
    expect(endRule).toMatch(/justify-content\s*:\s*flex-end/);
    expect(endRule).toMatch(/min-width\s*:\s*0/);
  });

  it('collapses permission and model triggers to icons when the composer itself is narrow', () => {
    expect(getRule('.agent-home-composer')).toMatch(
      /container\s*:\s*agent-composer\s*\/\s*inline-size/
    );
    expect(getRule('.agent-home-model-config-icon')).toMatch(/display\s*:\s*none/);
    expect(composerStyles).toMatch(
      /@container agent-composer \(max-width: 52rem\)[\s\S]*\.agent-home-permission-label[\s\S]*display\s*:\s*none/
    );
    expect(composerStyles).toMatch(
      /@container agent-composer \(max-width: 52rem\)[\s\S]*\.agent-home-model-config-name[\s\S]*display\s*:\s*none/
    );
    expect(composerStyles).toMatch(
      /@container agent-composer \(max-width: 52rem\)[\s\S]*\.agent-home-model-config-icon[\s\S]*display\s*:\s*grid/
    );
    expect(composerStyles).toMatch(
      /@container agent-composer \(max-width: 52rem\)[\s\S]*\.agent-home-model-config[\s\S]*width\s*:\s*38px/
    );
  });

  it('keeps session-layout labels only while the composer is at least 30rem wide', () => {
    const scope = '@container agent-composer (min-width: 30rem)';
    const start = composerStyles.indexOf(scope);
    expect(start, 'Missing the guarded session-layout opt-out').toBeGreaterThan(-1);
    const guarded = composerStyles.slice(start, composerStyles.indexOf('\n}\n', start));

    expect(guarded).toMatch(
      /data-layout='single'\]:not\(\[data-mobile\]\) \.agent-home-permission-label[\s\S]*display\s*:\s*inline/
    );
    expect(guarded).toMatch(
      /data-layout='single'\]:not\(\[data-mobile\]\) \.agent-home-model-config\s*\{[^}]*width\s*:\s*auto/
    );
    // The permission label can only clip, so the ellipsizing model name yields first.
    expect(guarded).toMatch(/\.agent-home-permission\s*\{[^}]*flex-shrink\s*:\s*0/);
    // Unguarded, these (0,4,0) rules beat the (0,1,0) collapse rule at every width.
    expect(composerStyles).not.toMatch(
      /\n\.agent-input-composer\[data-layout='single'\]:not\(\[data-mobile\]\) \.agent-home-(?:permission|model-config)[\s\S]{0,80}\{/
    );
  });
});

describe('AgentInputComposer attachment tiles', () => {
  it('keeps pending attachments as compact tiles with hover-only zoom and remove', () => {
    const tileRule = getRule('.agent-home-attachment');
    const listRule = getRule('.agent-home-attachments');
    const thumbRule = getRule('.agent-home-attachment-thumb');
    const actionsRule = getRule('.agent-home-attachment-actions');
    const hoverRule = getRule(
      '.agent-home-attachment:hover .agent-home-attachment-actions,\n.agent-home-attachment:focus-within .agent-home-attachment-actions'
    );

    expect(tileRule).toMatch(/width\s*:\s*48px/);
    expect(tileRule).toMatch(/height\s*:\s*48px/);
    expect(tileRule).toMatch(/border-radius\s*:\s*6px/);
    expect(listRule).toMatch(/padding\s*:\s*0/);
    expect(getRule('.agent-home-composer-context')).toMatch(/padding\s*:\s*0/);
    expect(thumbRule).toMatch(/width\s*:\s*100%/);
    expect(thumbRule).toMatch(/height\s*:\s*100%/);
    expect(actionsRule).toMatch(/opacity\s*:\s*0/);
    expect(hoverRule).toMatch(/opacity\s*:\s*1/);
    expect(composerStyles).not.toMatch(/上传解析中/);
    expect(composerStyles).toMatch(
      /\.agent-home-attachment\.is-error \.agent-home-attachment-progress/
    );
  });

  it('clamps reference chips to the composer width so names truncate at the container edge', () => {
    const chipRule = getRule('.agent-home-attachment.is-reference');
    const iconRule = getRule('.agent-home-attachment.is-reference > svg');
    const nameRule = getRule('.agent-home-attachment.is-reference .agent-home-attachment-name');
    const removeRule = getRule('.agent-home-attachment.is-reference .agent-home-attachment-remove');

    expect(chipRule).toMatch(/max-width\s*:\s*100%/);
    expect(nameRule).toMatch(/min-width\s*:\s*0/);
    expect(nameRule).toMatch(/text-overflow\s*:\s*ellipsis/);
    expect(nameRule).toMatch(/white-space\s*:\s*nowrap/);
    expect(iconRule).toMatch(/flex\s*:\s*none/);
    expect(removeRule).toMatch(/flex\s*:\s*none/);
  });
});
