/* global localStorage */
/**
 * People have no menu for these tabs; agents and links open them. Acceptance restores one the way
 * a returning visit does. `scope` is the end of the layout key, such as `session:project:<id>`.
 */
export async function resumeWithTab(page, scope, tab) {
  await page.waitForFunction(
    (end) =>
      Object.keys(localStorage).some(
        (key) => key.startsWith('keeco:workspace-layout:v1:') && key.endsWith(end)
      ),
    scope,
    { timeout: 60_000 }
  );
  await page.evaluate(
    ([end, added]) => {
      const key = Object.keys(localStorage).find(
        (item) => item.startsWith('keeco:workspace-layout:v1:') && item.endsWith(end)
      );
      const layout = JSON.parse(localStorage.getItem(key));
      const tabs = [...layout.tabs.filter((item) => item.key !== added.key), added];
      localStorage.setItem(
        key,
        JSON.stringify({ ...layout, tabs, active: null, lastActive: added.key, full: false })
      );
    },
    [scope, tab]
  );
  await page.reload({ waitUntil: 'domcontentloaded' });
  // First-run guidance returns with every load until setup is finished, at no fixed moment.
  const welcome = page.getByRole('dialog', { name: '欢迎使用 KeeCo', exact: true });
  await page.addLocatorHandler(welcome, () => page.keyboard.press('Escape'));
  await page.getByRole('button', { name: '恢复工作区', exact: true }).click({ timeout: 60_000 });
}

/** The one tool a person starts, because only they can connect their desktop. */
export async function openComputerTool(page) {
  await page.getByRole('button', { name: '打开扩展菜单', exact: true }).click();
  await page.getByRole('option', { name: /^电脑操作/ }).click();
  await page.getByRole('tab', { name: '电脑操作', exact: true }).waitFor();
}
