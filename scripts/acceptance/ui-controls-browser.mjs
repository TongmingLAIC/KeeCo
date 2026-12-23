// Isolated, client-only control review. Business API requests are rejected.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import http from 'node:http';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
const suffix = randomBytes(8).toString('hex');
const schema = `ui_controls_${suffix}`;
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-ui-controls-'));
const stem = `.ui-controls-${suffix}`;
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
import React, { useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { App, Button, ComponentsProvider as ConfigProvider, Input, InputNumber, Select, Space, CopyButton, SaveButton, Modal, Drawer, Form, FormSection, DatePicker, theme } from '@keeco/components/basic';
import { AgentInputComposer, DesktopDock, ApplicationWindow, ApplicationTitlebar, WindowControls, ChartCanvas } from '@keeco/components/advanced';
import { SessionPluginComposer } from './app/plugins/catalog/SessionPluginComposer';
import { AgentInputRequestCard } from './app/pages/AgentInputRequestCard';
import { AskHumanHelpCard } from '@keeco/plugins/sessions/client/AskHumanHelpCard';
import { ModalForm, DrawerForm } from '@keeco/components/advanced/OverlayForms';
import '@keeco/components/mobile';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { CatalogViewControls } from '@keeco/components/basic/CatalogViewControls';
import { themePackagePalette } from '@keeco/shared/theme';
import { createComponentThemeStyle } from '@keeco/components/basic/themeStyle';
import { applyThemeToDocument } from '@keeco/shared/themeDom';
import './admin/styles.css';
import './app/styles.css';
// Real production composition dialog; local catalog only, all API writes remain blocked.
function PluginCompositionReview() {
 const [open, setOpen] = useState(false);
 const items = Array.from({length:8},(_,i)=>({id:'review-plugin-'+i,name:'插件 '+(i+1),summary:'用于核验真实会话插件组合弹窗的长内容、搜索与移动布局。',abilities:[],selectable:true,selection:{cordis:{sourceNamespace:'ui-review',packageKey:'plugin-'+i},operations:[]}}));
 const [selected, setSelected] = useState([items[0].selection]);
 return <><Button onClick={()=>setOpen(true)}>会话插件组合验收</Button><SessionPluginComposer open={open} onClose={()=>setOpen(false)} items={items} selected={selected} onChange={setSelected} loading={false} onReload={()=>{}}/></>;
}
function OverlayReview() {
 const [kind, setKind] = useState('');
 const [count, setCount] = useState(0);
 const { modal } = App.useApp();
 const content = <><Form.Item label="名称" name="name" initialValue="移动端验收"><Input aria-label="弹窗名称"/></Form.Item><Select aria-label="弹窗选项" defaultValue="one" options={[{value:'one',label:'选项一'},{value:'two',label:'选项二'}]}/>{Array.from({length:24},(_,i)=><p key={i}>第 {i+1} 项：长内容在共享弹窗内部滚动，底部操作保持可见。</p>)}</>;
 return <><Space wrap><Button onClick={()=>setKind('modal')}>宽版弹窗</Button><Button onClick={()=>setKind('drawer')}>详情抽屉</Button><Button onClick={()=>setKind('modalForm')}>表单弹窗</Button><Button onClick={()=>setKind('drawerForm')}>表单抽屉</Button><Button onClick={()=>modal.confirm({title:'命令确认',content:'确认后才执行',onOk:()=>setCount(c=>c+1)})}>命令确认</Button></Space><output aria-label="表单提交次数">{count}</output>
 <Modal open={kind==='modal'} title="宽版内容预览" overlaySize="full" onCancel={()=>setKind('')} onOk={()=>setKind('')}><Form>{content}</Form></Modal>
 <Drawer open={kind==='drawer'} title="详情抽屉预览" overlaySize="wide" onClose={()=>setKind('')} footer={<Button onClick={()=>setKind('')}>完成</Button>}><Form>{content}</Form></Drawer>
 <ModalForm open={kind==='modalForm'} onOpenChange={open=>{if(!open)setKind('')}} title="共享表单弹窗" overlaySize="wide" onFinish={async()=>{setCount(c=>c+1);return true;}}>{content}</ModalForm>
 <DrawerForm open={kind==='drawerForm'} onOpenChange={open=>{if(!open)setKind('')}} title="共享表单抽屉" overlaySize="wide" onFinish={async()=>{setCount(c=>c+1);return true;}}>{content}</DrawerForm>
 </>;
}
function VisualizationReview() {
 const [open,setOpen]=useState(false);
 return <><Button onClick={()=>setOpen(true)}>图表与日期范围验收</Button><Modal title="图表与日期范围" open={open} onCancel={()=>setOpen(false)} footer={<SaveButton onClick={()=>setOpen(false)}/>} overlaySize="standard"><FormSection columns={1}><DatePicker.RangePicker showTime placeholder={['范围开始时间','范围结束时间']}/><ChartCanvas ariaLabel="验收用量趋势" height={240} option={{animation:false,grid:{left:40,right:16,bottom:32,top:24,containLabel:true},tooltip:{trigger:'axis'},xAxis:{type:'category',data:['周一','周二','周三']},yAxis:{type:'value'},series:[{type:'line',data:[2,5,3]}]}}/></FormSection></Modal></>;
}
function InteractionReview() {
 const [open,setOpen]=useState(false),[answer,setAnswer]=useState(''),[submitted,setSubmitted]=useState(0);
 return <><Button onClick={()=>setOpen(true)}>人工输入控件验收</Button><Modal title="人工输入控件" open={open} onCancel={()=>setOpen(false)} footer={null} overlaySize="standard"><section className="collaboration-experience-active"><AgentInputRequestCard request={{id:'review-input',prompt:'请选择处理方式',options:['检查所有应用','检查管理台'],selectionMode:'single'}} value={answer} pending={false} onChange={setAnswer} onSubmit={()=>setSubmitted(n=>n+1)}/><AskHumanHelpCard schema={{version:'1',id:'review-human',title:'补充检查范围',fields:[{id:'scope',type:'multi_select',label:'检查范围',required:true,options:[{value:'light',label:'明亮主题',description:'检查输入、选择和提交状态'},{value:'dark',label:'暗色主题'}]}]}} onSubmit={()=>setSubmitted(n=>n+1)}/><output aria-label="人工输入提交次数">{submitted}</output></section></Modal></>;
}
function DraftQueueReview() {
 const [open,setOpen]=useState(false),[value,setValue]=useState('');
 return <><Button onClick={()=>setOpen(true)}>候选消息队列验收</Button><Modal open={open} title="候选消息队列" onCancel={()=>setOpen(false)} footer={null} overlaySize="standard"><AgentInputComposer value={value} onValueChange={setValue} onSubmit={()=>{}} execution={{busy:true,append:{onSteer:async()=>{},onQueue:async()=>{}}}} features={{voice:false,model:false,permission:false,agents:false,files:false,runtimeModes:false,extensions:false}} /></Modal></>;
}
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
const sidebarReviewQuery = new QueryClient({defaultOptions:{queries:{retry:false}}});
import { MemoryRouter } from 'react-router-dom';
import { AuthProvider } from './components/advanced/auth/AuthProvider';
import { LoginDialog } from './components/advanced/auth/LoginDialog';
import { SidebarLink, SidebarIconButton, SidebarSectionButton, SidebarRow } from '@keeco/components/advanced/SidebarNavigation';
import { MoreHorizontal, Plus, ChevronDown, Search, PanelLeft, GripVertical, SquarePen } from 'lucide-react';
import { ProjectMark } from '@keeco/plugins/projects/client/session/ProjectAppearance';
import './app/session/session.css';
import '@keeco/plugins/projects/client/session/projects.css';
import './components/advanced/auth/LoginPage.css';
import { setupI18n } from './shared/i18n';
setupI18n('zh-CN');
function SidebarLoginReview({dark}) {
 const [loginOpen,setLoginOpen]=useState(false),[selected,setSelected]=useState('first');
 const [expanded, setExpanded] = useState(true);
 return <MemoryRouter><QueryClientProvider client={sidebarReviewQuery}><AuthProvider><Button onClick={()=>setLoginOpen(true)}>登录窗口验收</Button><LoginDialog open={loginOpen} onClose={()=>setLoginOpen(false)} appearance={dark?'dark':'light'}/>
 <div className="sess-root" style={{height:410,maxWidth:650}}><nav className="sess-history" aria-label="侧栏恢复预览" style={{width:280,flexBasis:280}}>
 <div className="sess-history-tools"><SidebarLink kind="shortcut" className="sess-new-session" to="#"><Plus size={15}/>新会话</SidebarLink><SidebarIconButton aria-label="搜索会话"><Search size={16}/></SidebarIconButton><SidebarIconButton aria-label="收起侧栏"><PanelLeft size={16}/></SidebarIconButton></div>
 <div className="sess-project-heading"><h2><SidebarSectionButton>项目 <ChevronDown size={13}/></SidebarSectionButton></h2><SidebarIconButton aria-label="新建项目"><Plus size={16}/></SidebarIconButton></div>
 <div className="sess-project-tree-row" data-selected="true"><button type="button" className="sess-project-tree-name" aria-expanded={expanded} onClick={()=>setExpanded(value=>!value)}><span className="sess-project-tree-mark"><ProjectMark size={15} state={expanded?'expanded':'collapsed'}/></span><span>智能体创建</span></button><div className="sess-project-hover-actions"><SidebarIconButton aria-label="排序"><GripVertical size={14}/></SidebarIconButton><SidebarLink kind="icon" to="#" aria-label="项目新会话"><SquarePen size={14}/></SidebarLink><SidebarIconButton aria-label="项目更多"><MoreHorizontal size={15}/></SidebarIconButton></div></div>
 {expanded && <div className="sess-project-children">{['Agent行业发展报告','Agent行业追踪助手','很长的会话名称应该保留省略并留出更多操作空间'].map((title,index)=><SidebarRow key={title} className="sess-history-row"><SidebarLink className="sess-history-entry" to="#" aria-current={selected===String(index)?'page':undefined} onClick={()=>setSelected(String(index))}><span>{title}</span></SidebarLink><SidebarIconButton reveal aria-label={title+'的更多操作'}><MoreHorizontal size={15}/></SidebarIconButton></SidebarRow>)}</div>}
 <div className="sess-project-heading"><h2><SidebarSectionButton>未归入项目 <ChevronDown size={13}/></SidebarSectionButton></h2></div><section className="sess-history-group"><h2>近 7 天</h2><SidebarRow><SidebarLink to="#"><span>未命名会话</span></SidebarLink><SidebarIconButton reveal aria-label="未命名会话的更多操作"><MoreHorizontal size={15}/></SidebarIconButton></SidebarRow></section>
 </nav></div></AuthProvider></QueryClientProvider></MemoryRouter>;
}

import SessionTimeline from './app/session/SessionTimeline';
import {initialSessionViewState, sessionViewReducer} from './app/session/sessionReducer';
function MessageActionsReview() {
 const [open,setOpen]=useState(false), [marks,setMarks]=useState(0), [branches,setBranches]=useState(0);
 const items=[{itemId:'review-question',sessionId:'review-session',kind:'user_message',parentItemId:null,revision:1,throughCursor:'review-cursor',audience:'members',payload:{text:'检查消息操作图标',inputSeq:1}},{itemId:'review-answer',sessionId:'review-session',kind:'agent_message',parentItemId:null,revision:1,throughCursor:'review-cursor',audience:'members',payload:{text:'复制、收藏、评价和分支应完整可见，保持原有紧凑布局。',answeringInputSeq:1,runId:'review-run'}}];
 const state=sessionViewReducer(initialSessionViewState,{type:'detailLoaded',detail:{session:{id:'review-session',title:'消息操作检查',lifecycle:'open',revision:1,controlRevision:0,policyRevision:1,stopEpoch:0,mainRunId:null,createdAt:'2026-10-13T00:00:00Z',updatedAt:'2026-10-13T00:00:00Z'},role:'owner',liveRun:null,inputs:[],eventHead:2},items});
 return <><Button onClick={()=>setOpen(true)}>消息操作检查</Button><Modal title="消息操作检查" open={open} onCancel={()=>setOpen(false)} footer={<output>收藏 {marks}，分支 {branches}</output>} overlaySize="wide"><div className="sess-root" style={{height:420}}><SessionTimeline state={state} draft={false} onSurfaceApplied={()=>{}} onMarkHighlight={()=>setMarks(n=>n+1)} onBranch={()=>setBranches(n=>n+1)} onRestore={()=>{}}/></div></Modal></>;
}
function Review() {
 const [dark,setDark]=useState(false), [query,setQuery]=useState(''), [count,setCount]=useState(0), [sort,setSort]=useState('default');
 useEffect(() => applyThemeToDocument(createComponentThemeStyle(themePackagePalette('default', dark ? 'dark' : 'light'), dark ? 'dark' : 'light'), dark ? 'dark' : 'light'), [dark]);
 return <ConfigProvider theme={{ algorithm: dark ? theme.darkAlgorithm : theme.defaultAlgorithm, token:{ colorPrimary:'#7c3aed',controlHeight:38,borderRadius:8 } }} button={{color:'default',variant:'text'}}>
 <App><main className={'self-theme '+(dark?'theme-dark':'')} style={{padding:20,minHeight:'100vh',color:dark?'#eee':'#222',background:dark?'#111827':'#fff'}}>
 <h1>KeeCo 共享组件 · basic / advanced</h1><SidebarLoginReview dark={dark}/><MessageActionsReview/><OverlayReview/><PluginCompositionReview/><VisualizationReview/><InteractionReview/><DraftQueueReview/><Button onClick={()=>setDark(!dark)}>切换主题</Button>
 <div style={{display:'grid',gap:16,maxWidth:650}}>
 <Input aria-label="普通输入" placeholder="输入内容"/><Input.Password aria-label="密码" placeholder="密码"/>
 <Input.TextArea aria-label="文本域" placeholder="多行输入" rows={3}/>
 <Input disabled value="禁用输入"/><Input status="error" placeholder="校验错误"/><Input status="warning" placeholder="校验警告"/>
 <InputNumber aria-label="数字" defaultValue={3}/>
 <Select aria-label="可搜索下拉框" showSearch options={[{value:'one',label:'选项一'},{value:'two',label:'选项二'}]} defaultValue="one"/>
 <Select disabled aria-label="禁用下拉框" options={[{value:'one',label:'选项一'}]} value="one"/>
 <CatalogViewControls label="目录" sort={sort} sortOptions={[{value:'default',label:'默认排序'},{value:'name',label:'按名称排序'}]} onSortChange={setSort} layout="list" onLayoutChange={()=>{}}/>
 <UnifiedSearchInput aria-label="即时搜索" value={query} onChange={setQuery}/>
 <UnifiedSearchInput aria-label="提交搜索" value={query} onChange={setQuery} onSearch={()=>setCount(count+1)}/>
 <UnifiedSearchInput aria-label="禁用搜索" disabled value="禁用内容" onSearch={()=>setCount(count+1)}/>
 <Space wrap><CopyButton value="KeeCo 共享组件"/><SaveButton/>
 <ConfirmActionButton onConfirm={()=>setCount(count+1)}>删除条目</ConfirmActionButton>
 <ConfirmActionButton confirmTitle="退出当前账号？" onConfirm={()=>setCount(count+1)}>退出登录</ConfirmActionButton></Space>
 <output aria-label="已确认操作次数">{count}</output>
 </div><h2>高级组件</h2>
 <AgentInputComposer value={query} onValueChange={setQuery} onSubmit={()=>setCount(n=>n+1)} features={{voice:false,model:false,permission:false,agents:false,files:false,runtimeModes:false,extensions:false}} placeholder="共享 Agent 输入组件"/>
 <div className="desktop-workspace" style={{position:'relative',height:350,minHeight:350,marginTop:20,overflow:'hidden'}}>
 <ApplicationWindow windowId="preview" title="组件预览" visible active bounds={{x:0,y:0}} style={{top:12,left:110,right:12,bottom:12}} titlebar={<ApplicationTitlebar name="应用窗口" controls={<WindowControls style="web" closeLabel="关闭预览窗口" minimizeLabel="收起预览窗口" onClose={()=>{}} onMinimize={()=>{}}/>}/> }>
 <p style={{padding:20}}>窗口标题栏、内容和 Dock 由高级组件统一维护。</p></ApplicationWindow>
 <DesktopDock items={[{id:'files',label:'文件',icon:<span>文</span>,active:true,running:true,onActivate:()=>{}},{id:'settings',label:'设置',icon:<span>设</span>,onActivate:()=>{}}]}/>
 </div></main></App></ConfigProvider>;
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
    server.listen(4327, '127.0.0.1', done);
  });
  console.log(JSON.stringify({ url: 'http://127.0.0.1:4327', schema, clientOnly: true }));
} catch (error) {
  console.error(error.message);
  await close();
  process.exitCode = 1;
}
