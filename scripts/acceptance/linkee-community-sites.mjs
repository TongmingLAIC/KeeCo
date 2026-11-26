// Run against Linkee-Community's --keeco-preview fixture. Both HTTPS names terminate on loopback.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as httpsServer } from 'node:https';
import { request as forward } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { chromium } from 'playwright';
import { connect } from 'node:tls';
import { setTimeout } from 'node:timers/promises';
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const fixture = JSON.parse(await readFile(process.argv[2], 'utf8'));
assert.match(fixture.local, /^http:\/\/127\.0\.0\.1:\d+$/);
const hosts = { primary: 'ops.linkee.ac.cn', backup: 'ops.linkee.tlaic.ac.cn' };
const dir = await mkdtemp(join(tmpdir(), 'keeco-sites-'));
const original = getGlobalDispatcher();
const suffix = randomBytes(5).toString('hex');
const hostKey = randomBytes(32);
let desktop,
  proxy,
  dispatcher,
  cookie,
  primaryOffline = false;
const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const portProbe = createServer(),
  port = await listen(portProbe);
await new Promise((resolve) => portProbe.close(resolve));
const localOrigin = 'http://127.0.0.1:' + port;
async function startHost() {
  const host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      personal: { dataRoot: join(dir, 'data') },
      artifacts: { directory: join(dir, 'attachments') },
      identity: { mode: 'local-default', localOrigin, cookieName: 'linkee_' + suffix },
      pluginCommunity: { origin: 'https://linkee.ac.cn', identityKeyFile: fixture.identityKeyFile },
      logging: { level: 'error' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'acceptance',
        state: async () => 'available',
        current: async () => ({ keyId: 'acceptance', key: hostKey }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const login = await host.app.inject({
    method: 'POST',
    url: '/api/v1/auth/local-host',
    headers: {
      host: new URL(localOrigin).host,
      origin: localOrigin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof('desktop-session')
    }
  });
  assert.equal(login.statusCode, 200, login.statusCode !== 200 ? login.body : undefined);
  cookie = login.cookies.map((c) => c.name + '=' + c.value).join('; ');
  return host;
}
async function api(path, body) {
  const response = await desktop.app.inject({
    method: body ? 'POST' : 'GET',
    url: '/api/v1/' + path,
    headers: { host: new URL(localOrigin).host, origin: localOrigin, cookie },
    ...(body ? { payload: body } : {})
  });
  assert.ok(
    response.statusCode < 300,
    path + ' HTTP ' + response.statusCode + ' ' + (response.statusCode >= 300 ? response.body : '')
  );
  return response.json();
}
async function ops(site, path, token, body, method = body ? 'POST' : 'GET') {
  const origin = 'https://' + hosts[site];
  const r = await fetch(origin + '/api' + path, {
    method,
    headers: {
      origin,
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'content-type': 'application/json' } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  assert.ok(r.ok, path + ' HTTP ' + r.status);
  return r.json();
}
async function login(site, name) {
  const redirect_uri = 'https://' + hosts[site] + '/oauth/callback';
  const verifier = randomBytes(32).toString('base64url');
  const auth = await ops(site, '/oauth/authorize', null, {
    username: name,
    password: fixture.password,
    redirect_uri,
    client_id: 'admin',
    response_type: 'code',
    state: randomBytes(24).toString('hex'),
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url')
  });
  assert.equal(new URL(auth.redirect_uri).origin, 'https://' + hosts[site]);
  return (
    await ops(site, '/oauth/token', null, {
      grant_type: 'authorization_code',
      client_id: 'admin',
      redirect_uri,
      code: new URL(auth.redirect_uri).searchParams.get('code'),
      code_verifier: verifier
    })
  ).access_token;
}
const link = 'linkee-community',
  accounts = {};
// With a built admin bundle, exercise the real login and consent components on the loopback TLS fixture.
async function browserApproval(url, site) {
  const root = resolve(process.argv[3]);
  const browser = await chromium.launch();
  let page;
  const lifetime = new AbortController();
  try {
    page = await browser.newPage({
      viewport: site === 'backup' ? { width: 390, height: 844 } : { width: 1280, height: 840 }
    });
    page.setDefaultTimeout(20000);
    await page.route('**/*', async (route) => {
      const req = route.request(),
        resource = new URL(req.url());
      if (resource.origin !== url.origin) return route.abort();
      if (resource.pathname.startsWith('/api/')) {
        try {
          const response = await fetch(resource, {
            signal: lifetime.signal,
            method: req.method(),
            headers: { ...req.headers(), origin: url.origin },
            body: req.postDataBuffer() ?? undefined,
            redirect: 'manual'
          });
          if (response.headers.get('content-type')?.startsWith('text/event-stream')) {
            await response.body?.cancel();
            return route.fulfill({ status: 204 });
          }
          return await route.fulfill({
            status: response.status,
            contentType: response.headers.get('content-type') ?? 'application/json',
            body: Buffer.from(await response.arrayBuffer())
          });
        } catch (error) {
          if (!lifetime.signal.aborted) throw error;
          return;
        }
      }
      const path = resolve(root, '.' + resource.pathname);
      if (!path.startsWith(root + sep)) return route.abort();
      if (resource.pathname.startsWith('/admin/'))
        return route.fulfill({ path: join(root, 'index.html'), contentType: 'text/html' });
      try {
        await route.fulfill({ path });
      } catch {
        await route.fulfill({ status: 404, body: '' });
      }
    });
    console.log('Checking browser login on ' + hosts[site]);
    await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('请输入手机号、用户名或邮箱').fill('member');
    await page.getByPlaceholder('请输入密码').fill(fixture.password);
    await page.getByRole('checkbox', { name: '我已阅读隐私政策并同意用户协议' }).check();
    await page.locator('button[type=submit]').click();
    await page.getByRole('heading', { name: '允许 KeeCo 以你的社区账号投稿？' }).waitFor();
    await page.getByRole('button', { name: '允许授权' }).focus();
    await page.keyboard.press('Enter');
    await page.getByText('已授权 KeeCo', { exact: true }).waitFor();
  } catch (error) {
    console.error(
      'Consent page ' + (page ? new URL(page.url()).pathname : 'unavailable'),
      (
        await page
          ?.locator('body')
          .innerText({ timeout: 2000 })
          .catch(() => '')
      )?.slice(-520)
    );
    throw error;
  } finally {
    lifetime.abort();
    await browser.close();
  }
}
async function authorize(site, owner) {
  const request = await api(link + '/authorize', {});
  const url = new URL(request.url);
  assert.equal(url.origin, 'https://' + hosts[site]);
  const path = '/keeco/authorization/' + url.searchParams.get('keeco');
  assert.equal((await ops(site, path, owner)).state, 'pending');
  assert.ok((await api(link)).authorizationRequest);
  if (process.argv[3]) await browserApproval(url, site);
  else await ops(site, path, owner, { decision: 'approved' });
  const linked = await api(link);
  assert.equal(linked.authorizationRequest, null);
  assert.equal(linked.account.username, 'member');
  const row = (await ops(site, '/keeco/connections', owner)).find(
    (x) => !x.revokedAt && 'KeeCo用户<' + x.keecoUserId + '>' === linked.attribution
  );
  assert.ok(row);
  return { row, linked };
}
try {
  const sans = Object.values(hosts)
    .map((host) => 'DNS:' + host)
    .join(',');
  await writeFile(
    join(dir, 'tls.cnf'),
    '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=server\n[dn]\nCN=KeeCo local acceptance\n[server]\nsubjectAltName=' +
      sans +
      '\nbasicConstraints=CA:TRUE\n'
  );
  execFileSync(
    'openssl',
    [
      'req',
      '-new',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      join(dir, 'tls.cnf'),
      '-keyout',
      join(dir, 'key'),
      '-out',
      join(dir, 'cert')
    ],
    { stdio: 'ignore' }
  );
  const cert = await readFile(join(dir, 'cert'));
  proxy = httpsServer({ key: await readFile(join(dir, 'key')), cert }, (req, res) => {
    if (!Object.values(hosts).includes(req.headers.host)) {
      res.writeHead(404).end();
      return;
    }
    if (primaryOffline && req.headers.host === hosts.primary) {
      res.writeHead(503).end();
      return;
    }
    const upstream = forward(
      fixture.local + req.url,
      { method: req.method, headers: req.headers },
      (response) => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      }
    );
    res.on('close', () => upstream.destroy());
    upstream.on('error', () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  const tlsPort = await listen(proxy);
  dispatcher = new Agent({
    connect(opts, callback) {
      if (!Object.values(hosts).includes(opts.hostname)) {
        callback(new Error('Fixture network is limited to the two ops names'));
        return;
      }
      const socket = connect(
        { host: '127.0.0.1', port: tlsPort, servername: opts.hostname, ca: cert },
        () => {
          socket.removeListener('error', failed);
          callback(null, socket);
        }
      );
      const failed = (error) => callback(error);
      socket.once('error', failed);
    }
  });
  setGlobalDispatcher(dispatcher);
  desktop = await startHost();
  for (const site of Object.keys(hosts)) {
    const owner = await login(site, 'member'),
      admin = await login(site, 'admin');
    accounts[site] = owner;
    primaryOffline = site === 'backup';
    const { row, linked } = await authorize(site, owner);
    assert.equal(linked.authorization.state, 'verified');
    assert.equal(linked.authorization.canPublish, true);
    assert.deepEqual(linked.authorization.scopes.toSorted(), [
      'capabilities:submit',
      'skills:publish'
    ]);
    await api(link + '/rotate', {});
    await ops(site, '/keeco/connections/' + row.id + '/renew', owner, {});
    assert.equal((await api(link)).authorization.state, 'verified');
    for (const kind of ['plugin', 'agent']) {
      const body = {
        expectedPublisherId: linked.account.id,
        kind,
        key: 'accept.' + site + '.' + suffix + '.' + kind,
        name: 'Local ' + kind,
        protocol: kind === 'plugin' ? 'native' : 'agent',
        version: '1.0.0',
        summary: 'Local dual-site acceptance'
      };
      const first = await api(link + '/contributions', body);
      const detail = await ops(site, '/capabilities/detail?id=' + first.id, owner);
      assert.equal(detail.author, linked.attribution);
      await ops(site, '/admin/skills/review', admin, {
        id: first.id,
        status: 'approved',
        revision: detail.reviewRevision,
        reason: 'Local verification'
      });
      const next = await api(link + '/contributions', { ...body, version: '1.1.0' });
      assert.equal(next.id, first.id);
      assert.equal(next.reviewStatus, 'pending');
    }
    const skill = await api('skill', {
      key: 'sites-' + site + '-' + suffix,
      name: 'Site ' + site,
      description: 'Local skill',
      instruction: 'Read the input and return a summary of the supplied document.'
    });
    const fields = {
      sourceKey: 'community',
      skillId: skill.id,
      revisionId: skill.latestRevisionId,
      slug: 'sites-' + site + '-' + suffix,
      version: '1.0.0',
      changelog: 'Initial version',
      compatibility: { operatingSystems: ['darwin'], clientTypes: ['desktop'] }
    };
    const preview = await api('skills/hub/contributions', fields);
    const sent = (
      await api('skills/hub/contributions', {
        ...fields,
        confirm: true,
        expectedPublisherId: preview.data.publisherId
      })
    ).data;
    assert.equal(sent.reviewStatus, 'pending');
    assert.equal(
      (await ops(site, '/capabilities/detail?id=' + sent.remoteAssetId, owner)).author,
      linked.attribution
    );
    await ops(site, '/keeco/connections/' + row.id, owner, undefined, 'DELETE');
    const disconnected = await api(link);
    assert.equal(disconnected.account, null);
    assert.equal(disconnected.reconnectRequired, true);
    await api(link + '/disconnect', {});
    console.log(
      'PASS desktop SQLite through TLS ' +
        hosts[site] +
        ' consent/refresh/renewal/skill/plugin/agent/version/revocation'
    );
  }
  primaryOffline = false;
  const { row: old } = await authorize('primary', accounts.primary);
  primaryOffline = true;
  const { row: next } = await authorize('backup', accounts.backup);
  await desktop.close();
  desktop = await startHost();
  assert.equal(new URL((await api(link)).settingsUrl).hostname, hosts.backup);
  primaryOffline = false;
  let revoked = false;
  for (let i = 0; i < 20 && !revoked; i++) {
    await api(link);
    await setTimeout(100);
    revoked = !!(await ops('primary', '/keeco/connections', accounts.primary)).find(
      (item) => item.id === old.id
    )?.revokedAt;
  }
  assert.ok(revoked);
  await api(link + '/disconnect', {});
  let backupRevoked = false;
  for (let i = 0; i < 20 && !backupRevoked; i++) {
    backupRevoked = !!(await ops('backup', '/keeco/connections', accounts.backup)).find(
      (item) => item.id === next.id
    )?.revokedAt;
    if (!backupRevoked) await setTimeout(100);
  }
  assert.ok(backupRevoked);
  console.log(
    'PASS primary outage, desktop restart, original issuer revocation and backup disconnect'
  );
} finally {
  await desktop?.close();
  setGlobalDispatcher(original);
  await dispatcher?.close();
  proxy?.closeAllConnections();
  if (proxy) await new Promise((resolve) => proxy.close(resolve));
  await rm(dir, { recursive: true, force: true });
}
