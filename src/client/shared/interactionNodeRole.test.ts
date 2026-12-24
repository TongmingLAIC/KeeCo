import { describe, expect, it } from 'vitest';
import { interactionNodeRoleLabel } from './interactionNodeRole';

describe('interactionNodeRoleLabel', () => {
  it('names ARIA and native accessibility roles in Chinese', () => {
    expect(interactionNodeRoleLabel('button')).toBe('按钮');
    expect(interactionNodeRoleLabel('textbox')).toBe('文本框');
    expect(interactionNodeRoleLabel('heading')).toBe('标题');
    expect(interactionNodeRoleLabel('AXButton')).toBe('按钮');
    expect(interactionNodeRoleLabel('AXWindow')).toBe('窗口');
    expect(interactionNodeRoleLabel('window')).toBe('窗口');
    expect(interactionNodeRoleLabel('application')).toBe('应用');
    expect(interactionNodeRoleLabel('AXStaticText')).toBe('静态文本');
  });

  it('falls back to Chinese copy for unknown and empty roles', () => {
    expect(interactionNodeRoleLabel('AXUnknownRole')).toBe('控件');
    expect(interactionNodeRoleLabel('some_future_role')).toBe('控件');
    expect(interactionNodeRoleLabel('')).toBe('控件');
    expect(interactionNodeRoleLabel('   ')).toBe('控件');
  });
});
