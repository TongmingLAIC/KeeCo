// Query only the installation's permission state. Never list calendars or trigger an OS prompt.
export async function installedCalendarStatus(page) {
  return page.evaluate(async () => {
    const post = async (url, body) => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (!response.ok) throw new Error(`Calendar request failed (${response.status})`);
      return response.json();
    };
    let installed = await post('/api/v1/standard-plugins/builtins/calendar/install', {});
    if (installed.observedState === 'installed_disabled')
      installed = await post(`/api/v1/standard-plugins/installations/${installed.id}/enable`, {
        expectedControlVersion: installed.controlVersion
      });
    if (installed.observedState !== 'active') throw new Error('Calendar not active');
    const { permission } = await post(
      `/api/v1/plugins/installations/${installed.id}/system-calendar`,
      {
        action: 'status'
      }
    );
    const snapshot = await (await fetch('/api/v1/ui-plugins')).json();
    if (
      !snapshot.bindings.some(
        (binding) => binding.pluginKey === 'keeco.system-calendar' && binding.active
      )
    )
      throw new Error('Calendar launch surface unavailable');
    return { permission };
  });
}
