import { upstreamModule } from '../compiler/workflow.mjs';
import { lock } from './toolchain.mjs';

export async function observeWorkflow(root, page, args, check) {
  const { collectGraphPage, responseShape } = await upstreamModule(root, lock.adaptation);
  const origin = new URL(page.url()).origin;
  await check();
  const observation = await collectGraphPage(page, args.nodeId, {
    entrances: args.entrances,
    triggers: args.triggers,
    widgets: args.widgets,
    formStates: args.formStates,
    containers: args.containers
  });
  await check();
  if (new URL(page.url()).origin !== origin) throw Error('ORIGIN_CHANGED');
  if (!args.reads?.length) return observation;
  const { requestFor, validateRequest } = await upstreamModule(root, 'runtime/contract.mjs');
  const { decodeResponse, scanPage } = await upstreamModule(root, 'runtime/response.mjs');
  const fetchText = async (path) => {
    await check();
    const text = await page.evaluate(
      async ({ origin, path }) => {
        const target = new URL(path, globalThis.location.href);
        if (globalThis.location.origin !== origin || target.origin !== origin)
          throw Error('ORIGIN_CHANGED');
        const response = await globalThis.fetch(target, {
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          signal: globalThis.AbortSignal.timeout(10000)
        });
        if (!response.ok || !response.body)
          throw Error('Observation read failed: ' + response.status);
        const reader = response.body.getReader(),
          decoder = new globalThis.TextDecoder();
        let bytes = 0,
          text = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return text + decoder.decode();
          bytes += value.length;
          if (bytes > 1_000_000) {
            await reader.cancel();
            throw Error('Observation response too large');
          }
          text += decoder.decode(value, { stream: true });
        }
      },
      { origin, path }
    );
    await check();
    if (new URL(page.url()).origin !== origin) throw Error('ORIGIN_CHANGED');
    return text;
  };
  const network = [];
  for (const { tool, request, arguments: values = {} } of args.reads) {
    validateRequest(request);
    if (request.method !== 'GET' || request.body !== undefined)
      throw Error('Page observation requires a GET read');
    const bound = requestFor({ request }, values);
    let value;
    const scan = bound.response?.scan;
    if (scan) {
      // The list's own pages are walked as the runtime walks them, and one row must match.
      if (!scan.criteria.some((criterion) => criterion.needle !== undefined))
        throw Error('SCAN_CRITERION_MISSING');
      const pageText = (number) => {
        const target = new URL(bound.path, origin);
        target.searchParams.set(scan.page, String(number));
        return fetchText(target.pathname + target.search);
      };
      const first = await page.evaluate(scanPage, {
        text: await pageText(1),
        scan,
        withPages: true
      });
      const max = scan.max ?? 100;
      if (first.pages > max) throw Error('SCAN_PAGES_EXCEEDED: ' + first.pages + '>' + max);
      const matches = [...first.matches];
      for (let number = 2; number <= first.pages; number++)
        matches.push(
          ...(await page.evaluate(scanPage, { text: await pageText(number), scan })).matches
        );
      if (matches.length !== 1)
        throw Error(matches.length ? 'SCAN_MATCH_NOT_UNIQUE' : 'SCAN_MATCH_NOT_FOUND');
      value = matches[0];
    } else
      value = await page.evaluate(decodeResponse, {
        text: await fetchText(bound.path),
        response: bound.response
      });
    network.push({
      kind: 'network',
      id: 'network-' + tool,
      tool,
      method: 'GET',
      path_template: request.path,
      response_shape: responseShape(value)
    });
  }
  return { page: observation, network };
}
