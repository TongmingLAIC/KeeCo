// The Vite entry may redirect to the owner's persistent host. Keep this page on its test origin.
export async function isolateMobileEntry(context, origin) {
  await context.route(new URL('/**', origin).href, async (route) => {
    if (route.request().resourceType() !== 'document') return route.fallback();
    const response = await route.fetch();
    const body = (await response.text()).replace(
      /<script>if \(location\.origin !== "[^"]+"\) location\.replace\([^<]*<\/script>/,
      ''
    );
    await route.fulfill({ response, body });
  });
}

export async function dismissMobileWelcome(page) {
  const welcome = page.locator('.personal-welcome');
  await welcome.getByRole('button', { name: '关闭', exact: true }).click();
  await welcome.waitFor({ state: 'hidden' });
}
