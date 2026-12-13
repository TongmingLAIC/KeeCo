// Loaded by the desktop only after verifying the executable assets of the package.
import { GraphRuntime } from './engine.mjs';

// Runs inside the authorized document. Widget bindings may address an editor
// attached by the site, never DOM ancestry or a browsing context.
function checkFormBinding({ binding, operation }) {
  const visible = (root, selector) => {
    const matches = [...root.querySelectorAll(selector)].filter((el) => el.getClientRects().length);
    if (matches.length !== 1) throw Error('SELECTOR_NOT_UNIQUE: ' + selector);
    return matches[0];
  };
  const form = visible(globalThis.document, binding.form);
  if (operation === 'submit' && binding.driver === 'native-form') {
    const submitter = binding.submitter && visible(form, binding.submitter);
    const target = submitter?.getAttribute?.('formaction') ?? form.getAttribute('action');
    const destination = target ? new URL(target, globalThis.document.baseURI) : globalThis.location;
    if (destination.origin !== globalThis.location.origin) throw Error('ORIGIN_CHANGED');
  }
  for (const field of Object.values(binding.fields ?? {})) {
    if (!field.widget) continue;
    let target = form?.querySelector(field.selector);
    for (const key of field.widget.path) {
      target = target && Object.getOwnPropertyDescriptor(target, key)?.value;
      if (
        !target ||
        typeof target !== 'object' ||
        target instanceof globalThis.Node ||
        target.window === target
      )
        throw Error('WORKFLOW_WIDGET_TARGET_INVALID');
    }
    if ([field.widget.read, field.widget.write].some((key) => key in Object.prototype))
      throw Error('WORKFLOW_WIDGET_METHOD_INVALID');
  }
}
export async function openWorkflow(page, evidenceDir, bundle, initialCheck) {
  const origin = new URL(page.url()).origin;
  const disposables = [];
  const armedForms = new Set();
  const armedTriggers = new Set();
  let check = initialCheck;
  let takeoverRequested = false;
  let closed = false;
  // Upstream's standalone server owns its browser for its lifetime. In KeeCo the
  // tab is borrowed: init scripts and bindings belong only to this workflow.
  function scriptBody(script, arg) {
    if (script.name === 'observeResponses') {
      return (
        'if (!window.__graphFetchObserved) { window.__kleinOriginalFetch = window.fetch; (' +
        script.toString() +
        ')(); window.__kleinObservedFetch = window.fetch; }'
      );
    }
    return typeof script === 'function'
      ? '(' +
          script.toString() +
          ')(JSON.parse(' +
          JSON.stringify(JSON.stringify(arg ?? null)) +
          '))'
      : script;
  }
  const inDocument = 'window===window.top && location.origin===' + JSON.stringify(origin);
  const guarded = async (fn, ...args) => {
    await check();
    return fn(...args);
  };
  const admitted = {
    url: () => page.url(),
    on: (...args) => page.on(...args),
    off: (...args) => page.off(...args),
    async exposeBinding(name, callback) {
      await check();
      disposables.push(
        await page.exposeBinding(name, (source, value) => {
          if (
            !closed &&
            source.frame === page.mainFrame() &&
            new URL(source.frame.url()).origin === origin
          )
            return callback(source, value);
        })
      );
    },
    async addInitScript(script, arg) {
      await check();
      disposables.push(
        await page.addInitScript({
          content: 'if (' + inDocument + ') {' + scriptBody(script, arg) + '\n}'
        })
      );
    },
    async evaluate(script, arg) {
      await check();
      for (const path of [arg?.request?.path, arg?.path])
        if (typeof path === 'string' && new URL(path, origin).origin !== origin)
          throw Error('ORIGIN_CHANGED');
      if (script?.name === 'formOperation' && arg?.operation === 'arm') {
        armedForms.add(arg.binding.form);
        if (arg.binding.driver === 'ajax-button') armedTriggers.add(arg.binding.submitter);
      }
      const verifyForm =
        (arg?.operation === 'submit' && arg.binding?.driver === 'native-form') ||
        Object.values(arg?.binding?.fields ?? {}).some((field) => field.widget)
          ? scriptBody(checkFormBinding, { binding: arg.binding, operation: arg.operation }) + ';\n'
          : '';
      return page.evaluate(
        'if (!(' +
          inDocument +
          ')) throw Error("ORIGIN_CHANGED");\n' +
          verifyForm +
          scriptBody(script, arg)
      );
    },
    goto: (url, opts) =>
      guarded(
        (url, opts) => {
          if (new URL(url).origin !== origin) throw Error('ORIGIN_CHANGED');
          return page.goto(url, opts);
        },
        url,
        opts
      ),
    async waitForFunction(script, arg, opts) {
      await check();
      return page.waitForFunction(
        '(' + inDocument + ') && (' + scriptBody(script, arg) + ')',
        undefined,
        opts
      );
    },
    waitForURL: (...args) => guarded(page.waitForURL.bind(page), ...args),
    locator(selector) {
      const loc = page.locator(selector);
      return {
        isVisible: () => guarded(() => loc.isVisible()),
        waitFor: (opts) => guarded(() => loc.waitFor(opts)),
        click: (opts) => guarded(() => loc.click(opts))
      };
    }
  };
  const runtime = new GraphRuntime({ bundle, page: admitted, evidenceDir });
  const deliverTakeover = () => {
    if (takeoverRequested && runtime.state === 'RUNNING') {
      runtime.requestTakeover();
      takeoverRequested = false;
    }
  };
  const dispose = async () => {
    if (closed) return;
    closed = true;
    try {
      if (runtime.onRequest) page.off('request', runtime.onRequest);
    } finally {
      await Promise.allSettled(disposables.map((d) => d.dispose()));
      await page
        .evaluate(
          ({ owner, origin, forms, triggers }) => {
            if (globalThis.location.origin !== origin) return;
            if (globalThis.__graphOwner !== owner) return;
            for (const selector of triggers)
              for (const element of globalThis.document.querySelectorAll(selector)) {
                element.removeEventListener('click', element.__graphClickListener, true);
                delete element.__graphClickListener;
              }
            for (const selector of forms)
              for (const element of globalThis.document.querySelectorAll(selector)) {
                element.removeEventListener('submit', element.__graphListener, true);
                delete element.__graphListener;
                // A native form also listens for clicks on the whole document.
                globalThis.document.removeEventListener(
                  'click',
                  element.__graphClickListener,
                  true
                );
                delete element.__graphClickListener;
              }
            globalThis.__externalControl?.({ human: true, automation: false, state: 'RELEASED' });
            delete globalThis.__graphOwner;
            delete globalThis.__graphExpectedRequest;
            if (globalThis.fetch === globalThis.__kleinObservedFetch)
              globalThis.fetch = globalThis.__kleinOriginalFetch;
            delete globalThis.__graphFetchObserved;
            delete globalThis.__kleinOriginalFetch;
            delete globalThis.__kleinObservedFetch;
          },
          { owner: runtime.owner, origin, forms: [...armedForms], triggers: [...armedTriggers] }
        )
        .catch(() => {});
      runtime.store.close();
    }
  };
  try {
    await runtime.attach();
  } catch (error) {
    await dispose();
    throw error;
  }
  return {
    dispose,
    get node() {
      return runtime.current?.id ?? null;
    },
    requestTakeover() {
      takeoverRequested = true;
      deliverTakeover();
    },
    // A rehearsal hands over before the first write, and nobody takes the form.
    async advance({ action, input, rehearse }, assertCurrent) {
      if (rehearse) takeoverRequested = true;
      check = async () => {
        await assertCurrent();
        deliverTakeover();
      };
      await check();
      const state =
        action === 'resume'
          ? await runtime.handBack(runtime.handoff.id, runtime.version)
          : await runtime.start(input ?? {});
      if (state.state === 'WAITING_USER' && !rehearse) await runtime.accept(state.handoff.id);
      return {
        status: state.state === 'WAITING_USER' ? 'waiting_user' : 'completed',
        workflowId: state.workflow_id,
        steps: state.nodes.map((node) => ({
          ...node,
          status: node.id === state.handoff?.node ? 'waiting_user' : node.status
        })),
        outputs: state.outputs,
        ...(state.handoff ? { handoff: state.handoff } : {})
      };
    }
  };
}
