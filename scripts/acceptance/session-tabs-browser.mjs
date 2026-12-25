// Isolated, client-only control review. Business API requests are rejected.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import http from 'node:http';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
const suffix = randomBytes(8).toString('hex');
const schema = `session_tabs_${suffix}`;
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-session-tabs-'));
const stem = `.session-tabs-${suffix}`;
const html = resolve('src/client', `${stem}.html`);
const entry = resolve('src/client', `${stem}.tsx`);
let pool, server, closing;
async function close() {
  if (closing) return closing;
  closing = (async () => {
    server?.closeAllConnections();
    if (server?.listening) await new Promise((done) => server.close(done));
    try {
      if (pool) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await pool?.end();
      rmSync(directory, { recursive: true, force: true });
      rmSync(html, { force: true });
      rmSync(entry, { force: true });
    }
    console.log(JSON.stringify({ cleaned: true, schema }));
  })();
  return closing;
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(0)));
try {
  const config = await loadConfig(resolve('.local/test-database.yaml'));
  if (!config.database) throw new Error('Dedicated test database required');
  pool = createPool({ ...config.database, schema }, () => {});
  await pool.query(`CREATE SCHEMA "${schema}"`);
  writeFileSync(
    html,
    `<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/${stem}.tsx"></script></html>`
  );
  writeFileSync(
    entry,
    `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ComponentsProvider, App } from '@keeco/components/basic';
import { SessionTabs } from './app/session/SessionTabs';
import { useSessionTabs } from './app/session/useSessionTabs';
import { useDocumentSplit } from './app/pages/useDocumentSplit';
import './app/styles.css';
import './app/session/session.css';
function Review() {
 const tabs = useSessionTabs('isolated-review');
 const split = useDocumentSplit(Boolean(tabs.active) && !tabs.full, 'right', true);
 return <ComponentsProvider><App><main className="sess-root" style={{height:'100dvh'}}><div className="sess-main">
 <header className="sess-header"><div className="sess-header-main"><h1>产品方案 · 会话协作</h1></div><div className="sess-header-actions"><button className="sess-icon-button" onClick={()=>tabs.openTool('changes')} aria-label="查看产物">文</button></div></header>
 <section ref={split.ref} className="sess-collaboration" style={split.style} data-document-layout={split.mode} data-full={tabs.full}>
 <div className="sess-workspace agent-document-conversation" style={{flexDirection:'column'}}><div className="sess-conversation"><div className="sess-column"><div className="sess-message" data-role="user"><div className="sess-message-bubble">把发布计划整理成文档，我们一边讨论一边完善。</div></div><div className="sess-message" data-role="agent" style={{marginTop:32}}><div className="sess-message-bubble">我们可以先确定发布范围，再逐项核对文档。右侧标签页会保留打开的文件和工作内容。</div></div></div></div><div className="sess-composer-wrap"><textarea aria-label="对话草稿" placeholder="继续讨论方案…" style={{width:'100%',height:100,border:'1px solid #eee',borderRadius:16,padding:16}}/></div></div>
 <SessionTabs {...tabs} resize={split.resize} onSelect={tabs.select} onClose={tabs.close} onHide={tabs.hide} onToggleFull={tabs.toggleFull} documentPane={null}
 renderTab={tab => <div style={{padding:24}}><h2>{tab.title}</h2><p>此验收仅渲染真实标签页组件，业务 API 已禁用。</p><textarea aria-label={tab.title+'草稿'} placeholder="切换标签页后保留草稿"/></div>}/>
 </section></div></main></App></ComponentsProvider>;
}
createRoot(document.getElementById('root')!).render(<Review/>);

`
  );
  server = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url?.startsWith('/api/')) {
      res.writeHead(403);
      res.end('Business APIs are disabled in this review.');
      return;
    }
    res.setHeader('Set-Cookie', `keeco_${schema}=isolated; Path=/; HttpOnly; SameSite=Lax`);
    const upstream = http.request(
      {
        hostname: '127.0.0.1',
        port: 5173,
        path: req.url === '/' ? `/${stem}.html` : req.url,
        method: 'GET',
        headers: { host: '127.0.0.1:5173' }
      },
      (response) => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(res);
      }
    );
    upstream.on('error', () => {
      res.writeHead(502);
      res.end('Start the workspace Vite server.');
    });
    upstream.end();
  });
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(4328, '127.0.0.1', done);
  });
  console.log(JSON.stringify({ url: 'http://127.0.0.1:4328', schema, clientOnly: true }));
} catch (error) {
  console.error(error.message);
  await close();
  process.exitCode = 1;
}
