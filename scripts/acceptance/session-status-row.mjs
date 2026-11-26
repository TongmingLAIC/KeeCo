/* global window, document, innerWidth */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';

// Exercise the status row over the real timeline with isolated in-memory data and the default
// theme; no business API.
const client = resolve('src/client');
const require = createRequire(join(client, 'package.json'));
const { createServer } = await import(require.resolve('vite'));
const output = resolve('.local/session-status-row');
await mkdir(output, { recursive: true });
const fixture = await mkdtemp(resolve('.local/session-status-fixture-'));
// The daily development YAML names a personal data root, which makes the dev server inject a
// script sending every page back to its own gateway origin. This fixture server stands alone.
const apiConfig = join(fixture, 'api.yaml');
await writeFile(apiConfig, 'server:\n  host: 127.0.0.1\n  port: 4311\n');
process.env.KEECO_DEV_API_CONFIG = apiConfig;
const report = { passed: false, cleaned: false, checks: [], errors: [] };
let server, browser, currentPage;
try {
  const entry = join(fixture, 'entry.tsx');
  await writeFile(
    entry,
    `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {ComponentsProvider} from '@keeco/components/basic';
import {setupI18n} from '${client}/shared/i18n.ts';
import SessionTimeline from '${client}/app/session/SessionTimeline.tsx';
import {SessionStatusRow} from '${client}/app/session/SessionStatusRow.tsx';
import {memberActivityRows} from '${client}/app/session/CollaborationActivity.tsx';
import {sessionAgentMembers} from '${client}/app/session/memberConversation.ts';
import {planStatus} from '${client}/app/session/sessionStatusModel.ts';
import {initialSessionViewState, sessionViewReducer} from '${client}/app/session/sessionReducer.ts';
import {projectSessionFixture} from '${client}/shared/test/session-process.ts';
import {projectSessionProcess} from '@keeco/session/process-projection';
import {createAppChromeStyle, resolveAppThemePalette} from '${client}/app/siteConfig.ts';
import {applyThemeToDocument} from '${client}/shared/themeDom.ts';
import '@keeco/components/basic/reset.css';
import '${client}/app/styles.css';
import '${client}/app/session/session.css';
import '${client}/components/mobile/MobileWorkspace.css';
await setupI18n('zh-CN');
applyThemeToDocument(createAppChromeStyle(resolveAppThemePalette('deepsea', '', 'light'), 'light'), 'light');
const minutesAgo=(n)=>new Date(Date.now()-n*60000).toISOString();
const item=(itemId,kind,payload)=>({itemId,kind,payload,sessionId:'fixture',parentItemId:null,revision:1,throughCursor:'fixture',audience:'members',get process(){return projectSessionProcess(this);}});
const delegation=(id,state,extra)=>item('delegation:'+id,'call',{lastEventType:'delegation.updated',delegationId:id,parentRunId:'root',participantKind:'agent',delegationState:state,...extra});
const members=sessionAgentMembers([
  delegation('writer','settled',{childRunId:'c1',memberRole:'撰写员',title:'重写 Word 生成脚本：专项报告、文章、六份项目文档（公文保留）',createdAt:minutesAgo(14),updatedAt:minutesAgo(2)}),
  delegation('reviewer','settled',{childRunId:'c2',memberRole:'审校员',title:'更新技能文档和工具描述里依赖示例稿的段落',createdAt:minutesAgo(12),updatedAt:minutesAgo(8)}),
  delegation('researcher','dispatched',{childRunId:'c3',memberRole:'研究员',title:'摸清牵动面：测试断言、技能文档、验收脚本、缩略图与渲染链路',createdAt:minutesAgo(3)}),
  item('call:c3','call',{runId:'c3',tool:'web.search',status:'running'})
]);
const rows=memberActivityRows(members,initialSessionViewState);
const tasks=[{id:'join',title:'汇总各部分结果',state:'waiting_question',waits:['researcher']}];
const texts=[
  '摸清牵动面：测试断言、技能文档、验收脚本、缩略图与渲染链路',
  '定下新模板的内容规范：待填写写法、命名、页面角色',
  '重写 Word 生成脚本：专项报告、文章、六份项目文档（公文保留）',
  '重写三份 PPT 和 Excel 的生成脚本',
  '可复现的预览图生成脚本（已用旧模板验证保真度）',
  '按新摘要生成缩略图并清理旧图和无人引用的封面配图',
  '版面收尾：列表编号每节重新开始、表后段落间距',
  '更新目录文案：名称、说明、标签、页面用途',
  '更新技能文档和工具描述里依赖示例稿的段落',
  '内置 Word 模板默认不锁结构（目录与服务的小改动）',
  '更新测试断言并运行相关测试套件',
  '更新验收脚本里的旧模板名',
  '格式化、重新构建插件包、跑完整相关测试并做最终核对'
];
// The dev server reloads the page while it optimizes newly opened modules; the URL keeps the phase.
const settled=location.search.includes('settled');
const rounds=Number(new URLSearchParams(location.search).get('rounds')??40);
const steps=texts.map((text,index)=>({text,status:settled||index<11?'completed':index===11?'in_progress':'pending'}));
const planItem=item('plan:run','plan',{runId:'run',answeringInputSeq:rounds,steps,text:'把内置模板换成新版，并完成收尾'});
const plan=planStatus([planItem],settled?undefined:'run');
const transcript=[];
for(let index=1;index<=rounds;index++){
  transcript.push(item('input:'+index,'user_message',{inputSeq:index,excerpt:'第 '+index+' 步：核对第 '+index+' 批材料的来源、口径与签收记录'}));
  transcript.push(item('message:'+index,'agent_message',{runId:'run-'+index,answeringInputSeq:index,status:'succeeded',text:'第 '+index+' 批材料已核对：来源、口径与签收记录一致，没有发现需要退回的条目。',lastEventType:'agent.message.committed'}));
}
transcript.push(planItem);
const state=sessionViewReducer(initialSessionViewState,{type:'detailLoaded',detail:{session:{id:'fixture',title:'会话',lifecycle:'open',revision:1,controlRevision:0,policyRevision:1,stopEpoch:0,mainRunId:null,createdAt:minutesAgo(30),updatedAt:minutesAgo(1)},role:'owner',liveRun:null,inputs:[],eventHead:transcript.length},items:projectSessionFixture(transcript)});
function App(){
  window.__openTasks=0;
  return (
    <main className="sess-root" style={{display:'flex',height:'100vh',maxWidth:980,margin:'auto',flexDirection:'column'}}>
      <div className="sess-conversation" style={{flex:'1 1 auto',minHeight:0}}>
        <SessionTimeline state={state} draft={false} hoistLivePlan onSurfaceApplied={()=>{}} tail={location.search.includes('norow')?undefined:
          <SessionStatusRow plan={plan} members={rows} tasks={tasks} taskCount={rows.length+tasks.length} onOpenMember={()=>{}} onOpenTasks={()=>{window.__openTasks+=1}} />
        } />
        <div className="sess-composer-wrap"><div className="sess-composer" style={{height:88}} /></div>
      </div>
    </main>
  );
}
// The entry is re-evaluated by the dev server while it optimizes; keep one root per document.
const container=document.getElementById('root');
const root=window.__statusRoot??=createRoot(container);
root.render(<ComponentsProvider><App/></ComponentsProvider>);
`
  );
  const html = `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}*{box-sizing:border-box}</style></head><body><div id="root"></div><script type="module" src="/@fs/${entry}"></script></body></html>`;
  server = await createServer({
    configFile: resolve('src/client/vite.config.ts'),
    root: client,
    cacheDir: join(fixture, 'cache'),
    plugins: [
      {
        name: 'session-status-fixture',
        configureServer(vite) {
          vite.middlewares.use('/__status', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await vite.transformIndexHtml('/__status', html));
          });
        }
      }
    ],
    server: {
      host: '127.0.0.1',
      port: 25843,
      strictPort: true,
      watch: null,
      fs: { allow: [resolve('.')] }
    }
  });
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await chromium.launch();
  const fitsViewport = (page) =>
    page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  const near = (a, b, tolerance = 1) => Math.abs(a - b) <= tolerance;
  // How much a computed color lets through: 1 is opaque.
  const alphaOf = (color) => {
    const slash = /\/\s*([\d.]+)\s*\)$/.exec(color);
    if (slash) return Number(slash[1]);
    const legacy = /^rgba\(.+,\s*([\d.]+)\)$/.exec(color);
    return legacy ? Number(legacy[1]) : 1;
  };
  // Where the transcript, the capsules and the scroll button sit, and what answers the
  // pointer in the transparent padding above a capsule.
  const geometry = (page) =>
    page.evaluate(() => {
      const box = (element) => {
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        return {
          top: Math.round(rect.top * 10) / 10,
          bottom: Math.round(rect.bottom * 10) / 10,
          left: Math.round(rect.left * 10) / 10,
          right: Math.round(rect.right * 10) / 10
        };
      };
      const scroll = document.querySelector('.sess-scroll');
      const capsule = document.querySelector('.sess-status-capsule');
      const row = document.querySelector('.sess-status-row');
      const rounds = document.querySelectorAll('.sess-round');
      let underPadding = null;
      let capsuleHit = null;
      let roundBehind = null;
      if (capsule && row) {
        const pill = capsule.getBoundingClientRect();
        const x = (pill.left + pill.right) / 2;
        const padding = document.elementFromPoint(x, row.getBoundingClientRect().top + 3);
        const center = document.elementFromPoint(x, (pill.top + pill.bottom) / 2);
        underPadding = padding ? Boolean(padding.closest('.sess-column')) : null;
        capsuleHit = center ? center.closest('.sess-status-capsule') === capsule : null;
        roundBehind = Array.from(rounds).some((round) => {
          const rect = round.getBoundingClientRect();
          return rect.top < pill.bottom && rect.bottom > pill.top;
        });
      }
      return {
        scroll: box(scroll),
        row: box(row),
        capsule: box(capsule),
        hint: box(document.querySelector('.sess-new-content')),
        composer: box(document.querySelector('.sess-composer-wrap')),
        lastRound: box(rounds[rounds.length - 1]),
        // Inside the timeline's scroll area, after the transcript.
        placed: Boolean(
          document.querySelector('.sess-scroll > .sess-scroll-tail > .sess-status-row')
        ),
        atEnd: scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 1,
        scrollable: scroll.scrollHeight > scroll.clientHeight + 1,
        underPadding,
        capsuleHit,
        roundBehind,
        // What the capsule is painted with over the transcript behind it.
        capsuleSurface: capsule ? getComputedStyle(capsule).backgroundColor : null
      };
    });
  for (const width of [1280, 390, 320]) {
    const context = await browser.newContext({
      viewport: { width, height: 844 },
      deviceScaleFactor: 2
    });
    const page = await context.newPage();
    currentPage = page;
    page.on('pageerror', (error) => report.errors.push(error.message));
    // A module that fails to load reports through the console, never as a page error.
    page.on('console', (message) => {
      if (message.type() === 'error') report.errors.push(message.text());
    });
    page.on('response', (response) => {
      if (response.status() >= 400) report.errors.push(`${response.status()} ${response.url()}`);
    });
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      return url.origin !== origin || url.pathname.startsWith('/api/')
        ? route.abort()
        : route.continue();
    });
    const open = async (query = '', withRow = true) => {
      await page.goto(`${origin}/__status${query}`);
      // A page without a status row is ready once its transcript has mounted.
      await (
        withRow ? page.getByRole('group', { name: '会话状态' }) : page.locator('.sess-scroll')
      ).waitFor({ timeout: 180_000 });
      // A popover animates in, and a frame captured right after navigation can still show a
      // tile of the previous layout; evidence is captured once the document has settled.
      await page.waitForTimeout(1200);
    };
    const group = page.getByRole('group', { name: '会话状态' });
    // Puts an earlier question right behind the capsules by moving the transcript so that the
    // round's top edge sits a little above the viewport's bottom.
    const scrollUp = async (timeout = 30_000) => {
      await page.locator('.sess-scroll').waitFor({ timeout });
      await page.evaluate(() => {
        const scroll = document.querySelector('.sess-scroll');
        const round = scroll.querySelectorAll('.sess-round')[30];
        scroll.scrollTop +=
          round.getBoundingClientRect().top -
          scroll.getBoundingClientRect().top -
          (scroll.clientHeight - 56);
      });
      await page.getByRole('button', { name: '滚动到底部' }).waitFor({ timeout });
      await page.waitForTimeout(600);
    };
    // A fresh cache directory pre-bundles the UI library before the first paint, and whatever
    // first appears, the scroll button included, makes the dev server optimize more modules
    // and reload the page without warning. Show all of it once, repeating a step the reload
    // interrupts, then start the checks from a settled document.
    const showOnce = async (step) => {
      for (let attempt = 0; ; attempt++) {
        try {
          await step();
          return;
        } catch (error) {
          if (attempt === 2) throw error;
        }
      }
    };
    await open();
    await server.waitForRequestsIdle();
    await showOnce(() => scrollUp(10_000));
    await showOnce(async () => {
      await group.getByRole('button').first().click({ timeout: 10_000 });
      await page.getByRole('dialog', { name: '计划' }).waitFor({ timeout: 10_000 });
      await page.keyboard.press('Escape');
    });
    await showOnce(async () => {
      await group.getByRole('button').last().focus({ timeout: 10_000 });
      await page.keyboard.press('ArrowDown');
      await page.getByRole('dialog', { name: '协作活动' }).waitFor({ timeout: 10_000 });
      await page.keyboard.press('Escape');
    });
    await server.waitForRequestsIdle();
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(2000);
    await page.reload();
    await group.waitFor({ timeout: 60_000 });
    await page.waitForTimeout(1200);
    const capture = async (name, detail) => {
      await page.waitForTimeout(1200);
      await page.screenshot({ path: join(output, `${name}.png`) });
      if (detail) await detail.screenshot({ path: join(output, `${name}-detail.png`) });
    };

    // The row floats over the end of the transcript in the timeline's scroll area, so the
    // transcript reaches the composer: no strip of its own between the two.
    const resting = await geometry(page);
    assert.equal(resting.placed, true);
    assert.equal(resting.scrollable, true);
    assert.equal(resting.atEnd, true);
    assert.ok(
      near(resting.scroll.bottom, resting.composer.top),
      `${width}px: transcript meets the composer`
    );
    assert.ok(
      near(resting.row.bottom, resting.scroll.bottom),
      `${width}px: the row rests on the composer edge`
    );
    assert.ok(
      resting.lastRound.bottom <= resting.row.top + 1,
      `${width}px: the last round rests above the capsules`
    );
    await capture(`row-${width}`, group);

    // Scrolled up, the capsules stay in view while earlier content passes underneath, and the
    // transcript under their padding still answers the pointer.
    await scrollUp();
    const scrolled = await geometry(page);
    assert.ok(
      near(scrolled.row.bottom, scrolled.scroll.bottom),
      `${width}px: the row stays in view`
    );
    assert.equal(
      scrolled.underPadding,
      true,
      `${width}px: the transcript shows through above the capsules`
    );
    assert.equal(scrolled.capsuleHit, true, `${width}px: a capsule takes its own clicks`);
    assert.equal(
      scrolled.roundBehind,
      true,
      `${width}px: an earlier round sits behind the capsules`
    );
    // With that round behind them, the capsules stay opaque, hovered included: a clear
    // capsule would let the text behind read through it.
    const surface = () =>
      page.evaluate(
        () => getComputedStyle(document.querySelector('.sess-status-capsule')).backgroundColor
      );
    assert.equal(
      alphaOf(scrolled.capsuleSurface),
      1,
      `${width}px: the capsule is opaque over the transcript (${scrolled.capsuleSurface})`
    );
    await group.getByRole('button').first().hover();
    const hovered = await surface();
    assert.equal(alphaOf(hovered), 1, `${width}px: the hovered capsule is opaque (${hovered})`);
    await page.mouse.move(1, 1);
    await page.waitForTimeout(400);
    // The scroll button ends as far above the capsules as it does above the composer.
    assert.ok(
      scrolled.hint.bottom <= scrolled.capsule.top - 20,
      `${width}px: the scroll button clears the capsules`
    );
    assert.equal(await fitsViewport(page), true);
    await capture(`scrolled-${width}`);
    await page.getByRole('button', { name: '滚动到底部' }).click();
    await page.waitForFunction(() => {
      const scroll = document.querySelector('.sess-scroll');
      return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 1;
    });
    assert.equal(await page.getByRole('button', { name: '滚动到底部' }).count(), 0);

    const plan = group.getByRole('button', { name: '计划 · 进行中 · 11/13' });
    const activity = group.getByRole('button', { name: '协作活动 · 运行中 · 1' });
    assert.equal(await group.getByRole('button').count(), 2);
    assert.equal(await fitsViewport(page), true);

    await plan.click();
    const checklist = page.getByRole('dialog', { name: '计划' });
    await checklist.waitFor();
    assert.equal(await checklist.getByRole('listitem').count(), 13);
    // Opening the detail lands on the step being worked on, wherever it sits.
    const working = checklist.locator('li[data-status="in_progress"]');
    const [workingBox, checklistBox] = await Promise.all([
      working.boundingBox(),
      checklist.boundingBox()
    ]);
    assert.ok(
      workingBox.y >= checklistBox.y - 1 &&
        workingBox.y + workingBox.height <= checklistBox.y + checklistBox.height + 1,
      `${width}px: the working step is in view`
    );
    assert.equal(await fitsViewport(page), true);
    await capture(`plan-${width}`, checklist);

    // The keyboard moves from one capsule to the other detail; only one stays open.
    await activity.focus();
    await page.keyboard.press('ArrowDown');
    const roster = page.getByRole('dialog', { name: '协作活动' });
    await roster.waitFor();
    assert.equal(await plan.getAttribute('aria-expanded'), 'false');
    await page.waitForFunction(() =>
      document.activeElement?.getAttribute('aria-label')?.startsWith('查看')
    );
    // Three agents with their faces, then the delegation that has no agent.
    assert.equal(await roster.locator('li').count(), 4);
    assert.equal(await roster.getByRole('button', { name: /^查看.*的会话$/ }).count(), 3);
    // The task entry counts every delegation, the members' among them.
    assert.match(await roster.getByRole('button', { name: /协作任务/ }).innerText(), /4/);
    const text = await roster.innerText();
    assert.match(text, /撰写员\s*·\s*已完成\s*·\s*12 分 00 秒/);
    assert.match(text, /审校员\s*·\s*已完成\s*·\s*4 分 00 秒/);
    assert.match(text, /研究员\s*·\s*进行中\s*·\s*(\d+ 分 \d\d 秒|\d+ 秒)/);
    assert.match(text, /汇总各部分结果\s*等待答复$/m);
    // A delegation without an agent has no recorded time to count.
    assert.doesNotMatch(text, /等待答复\s*·/);
    assert.equal(await fitsViewport(page), true);
    await capture(`activity-${width}`, roster);

    await page.keyboard.press('Escape');
    await page.waitForFunction(() =>
      document.activeElement?.getAttribute('aria-label')?.startsWith('协作活动')
    );
    assert.equal(await activity.getAttribute('aria-expanded'), 'false');

    await activity.click();
    await roster.getByRole('button', { name: /协作任务/ }).click();
    assert.equal(await page.evaluate(() => window.__openTasks), 1);
    await page.waitForFunction(() => window.__openTasks === 1);

    // A short transcript has nothing to scroll: its end still rests above the capsules.
    await open('?rounds=1');
    const short = await geometry(page);
    assert.equal(short.scrollable, false);
    assert.ok(
      near(short.row.bottom, short.composer.top),
      `${width}px: the short transcript's row rests on the composer`
    );
    assert.ok(
      short.lastRound.bottom <= short.row.top + 1,
      `${width}px: the short transcript rests above the capsules`
    );
    await capture(`short-${width}`);

    // Without a status to show the transcript is as before: the scroll button alone keeps its
    // distance from the composer and adds nothing to the scroll height.
    await open('?norow', false);
    const before = await page.evaluate(() => {
      const scroll = document.querySelector('.sess-scroll');
      scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight - 600;
      return scroll.scrollHeight;
    });
    await page.getByRole('button', { name: '滚动到底部' }).waitFor();
    await page.waitForTimeout(600);
    const bare = await geometry(page);
    assert.equal(bare.row, null);
    assert.ok(
      near(bare.hint.bottom, bare.scroll.bottom - 14),
      `${width}px: the scroll button keeps its distance from the composer`
    );
    assert.equal(
      await page.evaluate(
        (height) => document.querySelector('.sess-scroll').scrollHeight === height,
        before
      ),
      true,
      `${width}px: the scroll button adds nothing to the scroll height`
    );

    // Once the request ends, its checklist stays as the summary and stops claiming work.
    await open('?settled');
    await page.getByRole('button', { name: '计划 · 已完成 · 13/13' }).waitFor({ timeout: 60_000 });
    assert.equal(await page.locator('.sess-status-row').count(), 1);
    assert.equal(await fitsViewport(page), true);
    await capture(`settled-${width}`, group);
    report.checks.push(
      `${width}px: floats over the transcript end, stays in view when scrolled, scroll button clears it, short transcript, unchanged without a status, summary, checklist detail, keyboard focus, one open detail, tasks entry, finished summary`
    );
    await context.close();
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.errors.push(String(error));
  if (currentPage) {
    await writeFile(
      join(output, 'failure.html'),
      await currentPage.evaluate(() => document.body.innerHTML).catch(() => '')
    );
    await currentPage.screenshot({ path: join(output, 'failure.png') }).catch(() => {});
    report.buttons = await currentPage
      .locator('.sess-status-row button')
      .evaluateAll((elements) =>
        elements.map((element) => [
          element.getAttribute('aria-label'),
          Math.round(element.getBoundingClientRect().width)
        ])
      )
      .catch(() => []);
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server?.close();
  await rm(fixture, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
