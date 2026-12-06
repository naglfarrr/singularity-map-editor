import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const host = 'http://localhost:5178', player = 'http://localhost:5179';
test('部署冒烟用当前协议的建房信封', async () => {
  const smoke = await readFile(join(root, 'deploy', 'smoke.mjs'), 'utf8');
  assert.match(smoke, /v:\s*2/);
  assert.match(smoke, /type:\s*'room\.create'/);
  assert.match(smoke, /payload:\s*\{\s*seats:\s*\[\]\s*\}/);
});
test('single-file build opened from file:// can still push the world to its player window', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ts-file-'));
  try {
    const storage = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: k => m.delete(k) }; };
    globalThis.localStorage = storage(); globalThis.sessionStorage = storage();
    const fileUrl = 'file:///Users/someone/%E5%9C%B0%E5%9B%BE%E7%BC%96%E8%BE%91%E5%99%A8.html';
    globalThis.location = { origin: 'file://', href: fileUrl, search: '' };
    let handlers = []; let opened;
    globalThis.window = { setTimeout: () => 0, setInterval: () => 0, addEventListener: (n, f) => { if (n === 'message') handlers.push(f); }, removeEventListener: () => {}, open: (url) => (opened = { url, closed: false, messages: [], postMessage(data, target) { this.messages.push({ data, target }); } }) };
    globalThis.BroadcastChannel = class { postMessage() {} addEventListener() {} removeEventListener() {} };
    const file = join(dir, 'file.cjs');
    await build({ stdin: { contents: `export * from './src/core/deployment';export * from './src/runtime/sync';export * from './src/core/store';export * from './src/core/defaults';`, resolveDir: root }, outfile: file, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent', define: { 'import.meta.env': JSON.stringify({}) } });
    const api = createRequire(import.meta.url)(file);
    const w = api.emptyWorld(); w.party = [{ id: 'a', name: 'Alice', tags: [], color: '#fff' }];
    const m = api.newMap('test', 'real', 0, 6, 6, 'floor', false); m.autoFog = false; m.fog.fill(1); w.maps = [m]; w.playerMapId = m.id; api.replaceWorld(w);
    api.openPlayerWindow('a');
    api.send({ type: 'world', world: api.getWorld() });
    // 发出去的目标必须是 '*'：拿 'file://' 当 targetOrigin 会被浏览器拒掉（接收窗口的来源是 'null'）。
    assert.equal(opened.messages.at(-1).target, '*');
    // 玩家窗口回话时 e.origin 是 'null'，也要认。
    // file:// 下打开的是本页的相对地址（`?view=player&…`），要带 base 才能解析
    const binding = new URL(opened.url, fileUrl).searchParams.get('binding');
    assert.ok(binding, `玩家窗口地址里要有 binding：${opened.url}`);
    const received = [];
    api.listenAsEditor((msg) => received.push(msg));
    for (const f of handlers) f({ origin: 'null', source: opened, data: { type: 'hello', binding, __ts: 'ts-map', seq: 'h1', from: 'p', inst: 'p', born: 1, to: api.SESSION } });
    assert.equal(received.length, 1, 'null 来源的 hello 也要认');
    // 别的来源仍然要挡住。
    for (const f of handlers) f({ origin: 'file://evil', source: opened, data: { type: 'hello', binding, __ts: 'ts-map', seq: 'h2', from: 'p', inst: 'p', born: 1, to: api.SESSION } });
    assert.equal(received.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('split ports pin origins and bindings, keep player role fixed, and reconnect after refresh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ts-deployment-'));
  try {
    const storage = () => { const m = new Map(); return { getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k) }; };
    globalThis.localStorage=storage();globalThis.sessionStorage=storage();
    globalThis.location={origin:host,href:host+'/',search:''};
    let handlers=[];const broadcasts=[];let opened;
    globalThis.window={setTimeout:()=>0,setInterval:()=>0,addEventListener:(n,f)=>{if(n==='message')handlers.push(f);},removeEventListener:()=>{},open:(url)=>opened={url,closed:false,messages:[],postMessage(data,target){this.messages.push({data,target});}}};
    globalThis.BroadcastChannel=class{postMessage(m){broadcasts.push(m);}addEventListener(){}removeEventListener(){}};
    const bundle = async role => {
      const file=join(dir,role+'.cjs');
      await build({stdin:{contents:`export * from './src/core/deployment';export * from './src/runtime/sync';export * from './src/core/store';export * from './src/core/defaults';`,resolveDir:root},outfile:file,bundle:true,platform:'node',format:'cjs',logLevel:'silent',define:{'import.meta.env':JSON.stringify({VITE_APP_ROLE:role,VITE_HOST_ORIGIN:host,VITE_PLAYER_ORIGIN:player})}});
      return createRequire(import.meta.url)(file);
    };
    const api=await bundle('host');const w=api.emptyWorld();w.party=[{id:'a',name:'Alice',tags:[],color:'#fff'}];
    const m=api.newMap('test','real',0,6,6,'floor',false);m.autoFog=false;m.fog.fill(1);w.maps=[m];w.playerMapId=m.id;api.replaceWorld(w);
    api.openPlayerWindow('a');assert.equal(new URL(opened.url).origin,player);
    api.listenAsEditor(()=>api.send({type:'world',world:api.getWorld()}));
    await new Promise(r=>setTimeout(r,270));
    const binding=new URL(opened.url).searchParams.get('binding');
    const hello=(seq)=>({type:'hello',binding,__ts:'ts-map',seq,from:'p',inst:'p',born:1,to:api.SESSION});
    opened.messages=[];
    for(const f of handlers)f({origin:'http://localhost:9999',source:opened,data:hello('bad-origin')});
    assert.equal(opened.messages.length,0);
    const impostor={postMessage(){throw Error('must not send');}};
    for(const f of handlers)f({origin:player,source:impostor,data:hello('bad-source')});
    assert.equal(opened.messages.length,0);
    for(const f of handlers)f({origin:player,source:opened,data:hello('good')});
    const payload=opened.messages.at(-1);assert.equal(payload.target,player);assert.equal(payload.data.world.viewerId,'a');
    api.send({type:'alive'});assert.equal(opened.messages.at(-1).data.type,'alive');assert.equal(opened.messages.at(-1).target,player);
    assert.ok(!broadcasts.some(m=>m.type==='world'));
    const bindKey=`ts-player-bindings-${api.SESSION}`;
    assert.equal(JSON.parse(sessionStorage.getItem(bindKey)??'{}')[binding],'a');
    opened.closed=true;
    api.send({type:'world',world:api.getWorld()});
    assert.equal(JSON.parse(sessionStorage.getItem(bindKey)??'{}')[binding],undefined);
    const hostSession=api.SESSION;const url=opened.url;
    handlers=[];globalThis.sessionStorage=storage();globalThis.location={origin:player,href:url,search:new URL(url).search};
    const messages=[];globalThis.window.opener={closed:false,postMessage:(data,target)=>messages.push({data,target})};
    const p=await bundle('player');assert.equal(p.isPlayerEntry(),true);assert.equal(p.getWorld().party.length,0);assert.ok(p.getWorld().maps.every(m=>m.objects.length===0));
    globalThis.location.search='?view=editor';assert.equal(p.isPlayerEntry(),true);globalThis.location.search=new URL(url).search;
    const received=[];p.listenAsPlayer(m=>received.push(m));assert.equal(messages[0].target,host);
    messages.length=0;
    p.send({type:'skill-decision',castId:'c1',ok:true});
    assert.equal(messages.at(-1).data.type,'skill-decision');
    assert.equal(messages.at(-1).target,host);
    const deliver=(origin,source,seq)=>{for(const f of handlers)f({origin,source,data:{...payload.data,from:hostSession,seq}});};
    deliver(player,window.opener,'wrong-origin');deliver(host,{},'wrong-opener');assert.equal(received.length,0);
    deliver(host,window.opener,'right');assert.equal(received.at(-1).world.viewerId,'a');
    const again=[];p.listenAsPlayer(m=>again.push(m));deliver(host,window.opener,'refresh');assert.equal(again.at(-1).world.viewerId,'a');
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('只起一个 dev server 时，玩家窗口用同源打开，不跳到没监听的端口', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ts-deployment-single-'));
  try {
    const storage = () => { const m = new Map(); return { getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k) }; };
    globalThis.localStorage=storage();globalThis.sessionStorage=storage();
    globalThis.location={origin:host,href:host+'/',search:''};
    let opened;
    globalThis.window={setTimeout:()=>0,setInterval:()=>0,addEventListener:()=>{},removeEventListener:()=>{},open:(url)=>opened={url,closed:false,messages:[],postMessage(data,target){this.messages.push({data,target});}}};
    globalThis.BroadcastChannel=class{postMessage(){}addEventListener(){}removeEventListener(){}};
    const file = join(dir, 'host-only.cjs');
    // 没有配 VITE_PLAYER_ORIGIN：模拟只跑了 dev:host
    await build({stdin:{contents:`export * from './src/core/deployment';export * from './src/runtime/sync';export * from './src/core/store';export * from './src/core/defaults';`,resolveDir:root},outfile:file,bundle:true,platform:'node',format:'cjs',logLevel:'silent',define:{'import.meta.env':JSON.stringify({VITE_APP_ROLE:'host'})}});
    const api = createRequire(import.meta.url)(file);
    globalThis.location.search='?room=r&invite=i';assert.equal(api.isPlayerEntry(),true);globalThis.location.search='';
    const w = api.emptyWorld(); w.party=[{id:'a',name:'Alice',tags:[],color:'#fff'}];
    const m = api.newMap('test','real',0,6,6,'floor',false); m.autoFog=false; m.fog.fill(1); w.maps=[m]; w.playerMapId=m.id; api.replaceWorld(w);
    api.openPlayerWindow('a');
    // 同源时是相对地址：浏览器会把它解析到当前 dev server，不会跳到 5179
    assert.ok(opened.url.startsWith('?view=player'), opened.url);
    assert.ok(!opened.url.includes('5179'), '不能跳到没监听的端口');
    assert.equal(new URL(opened.url, host + '/').origin, host);
    assert.equal(api.playerWindowOrigin(), host);
    api.listenAsEditor(()=>api.send({type:'world',world:api.getWorld()}));
    await new Promise(r=>setTimeout(r,270));
    opened.messages=[];
    assert.equal(opened.messages.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('同源玩家窗口：?view=player 能进玩家视角，消息来回都发当前来源', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ts-deployment-同源-'));
  try {
    const storage = () => { const m = new Map(); return { getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k) }; };
    globalThis.localStorage=storage();globalThis.sessionStorage=storage();
    // 带 ?view=player，但角色是 host（只起了 dev:host）
    globalThis.location={origin:host,href:host+'/?view=player&session=s&binding=b',search:'?view=player&session=s&binding=b'};
    const messages=[];
    globalThis.window={setTimeout:()=>0,setInterval:()=>0,addEventListener:()=>{},removeEventListener:()=>{},
      opener:{closed:false,postMessage:(data,target)=>messages.push({data,target})}};
    globalThis.BroadcastChannel=class{postMessage(){}addEventListener(){}removeEventListener(){}};
    const file = join(dir, 'same-origin.cjs');
    await build({stdin:{contents:`export * from './src/core/deployment';export * from './src/runtime/sync';`,resolveDir:root},outfile:file,bundle:true,platform:'node',format:'cjs',logLevel:'silent',define:{'import.meta.env':JSON.stringify({VITE_APP_ROLE:'host'})}});
    const api = createRequire(import.meta.url)(file);
    assert.equal(api.isPlayerEntry(), true, '?view=player 在 host 角色里也要进玩家视角');
    assert.equal(api.playerWindowOrigin(), host);
    assert.equal(api.hostOriginForPlayer(), host);
    api.send({ type: 'hello' });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].target, host, '回话应该发当前来源，而不是空地址');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('判定：见证者只宣告不掷，骰子交给玩家', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ts-judge-'));
  try {
    const storage = () => { const m = new Map(); return { getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k) }; };
    globalThis.localStorage=storage();globalThis.sessionStorage=storage();
    globalThis.location={origin:host,href:host+'/',search:''};
    globalThis.window={setTimeout:()=>0,setInterval:()=>0,addEventListener:()=>{},removeEventListener:()=>{}};
    globalThis.BroadcastChannel=class{postMessage(){}addEventListener(){}removeEventListener(){}};
    const file = join(dir, 'judge.cjs');
    await build({stdin:{contents:`export * from './src/rules/judgments';export * from './src/core/store';export * from './src/core/defaults';`,resolveDir:root},outfile:file,bundle:true,platform:'node',format:'cjs',logLevel:'silent',define:{'import.meta.env':JSON.stringify({VITE_APP_ROLE:'host'})}});
    const api = createRequire(import.meta.url)(file);
    const w = api.emptyWorld();
    w.party = [{ id:'a', name:'Alice', tags:[], color:'#fff' }, { id:'b', name:'Bob', tags:[], color:'#000' }];
    api.replaceWorld(w);
    // 没指定角色不能开
    assert.match(api.openJudgment({ title:'观察检定', ruling:'', sides:100, subjectId:'' }) ?? '', /角色/);
    assert.equal(api.openJudgment({ title:'观察检定', ruling:'成功能看到刻痕', sides:100, subjectId:'a' }), null);
    const p = api.getUI().pendingJudgment;
    assert.equal(p.title, '观察检定');
    assert.equal(p.sides, 100);
    assert.equal(p.ruling, '成功能看到刻痕', '裁定在宣告时就锁住');
    assert.equal(p.subjectId, 'a');
    // 同一时间只能开一个
    assert.match(api.openJudgment({ title:'第二个', ruling:'', sides:20, subjectId:'b' }) ?? '', /已经有一个/);
    // 见证者代掷
    assert.equal(api.standInForJudgment(), null);
    assert.equal(api.getUI().pendingJudgment.standIn, true);
    // 见证者能整个取消
    assert.equal(api.cancelJudgment(), null);
    assert.equal(api.getUI().pendingJudgment, null);
    assert.match(api.cancelJudgment() ?? '', /没有待掷/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('玩家窗口回传的掷骰结果不会被当成「复制标签页」丢掉', async () => {
  const src = await readFile(join(root, 'src/runtime/sync.ts'), 'utf8');
  const local = await readFile(join(root, 'src/runtime/transportLocal.ts'), 'utf8');
  // 会话撞车那段守卫必须显式放过 judge-roll：它和主持人带同一个 SESSION，
  // 但它是绑定窗口发回来的，不是第二个编辑器实例。
  const guard = src.split('export function listenAsEditor')[1].split("if (m.type === 'claim'")[0];
  assert.match(guard, /m\.type !== 'judge-roll'/);
  // 回传要直发 opener，不走广播，避免被玩家窗口自己的监听再吃一遍
  assert.match(src, /body\.type === 'judge-roll' \|\| body\.type === 'say'[\s\S]{0,160}transport\.sendToHost/);
  assert.match(src, /body\.type === 'code-submit' \|\| body\.type === 'skill-decision'[\s\S]{0,80}transport\.sendToHost/);
  assert.match(local, /sendToHost\(msg: SyncMsg\): boolean \{[\s\S]{0,160}window\.opener/);
  // 主持人这边要能收
  assert.match(src, /if \(m\.type === 'judge-roll'\) \{ onJudgeRoll\(m, meta\.from \?\? meta\.source\); return; \}/);
});

test('战斗通报只发给当事人，且只带结果不带骰子细节', async () => {
  const hostSession = await readFile(join(root, 'src/runtime/hostSession.ts'), 'utf8');
  const src = await readFile(join(root, 'src/runtime/sync.ts'), 'utf8');
  const body = hostSession.split('function combatNoticeFor')[1].split('/** 只把')[0];
  // 既不是打人的也不是挨打的，就什么都不给
  assert.match(body, /asAttacker[\s\S]{0,80}asTarget/);
  assert.match(body, /if \(!asAttacker && !asTarget\) return null/);
  // 有角色身份，玩家端才能换措辞
  assert.match(body, /role: asAttacker \? 'attacker' : 'target'/);
  // 推给玩家时带上
  assert.match(src, /combatNotice: combatNoticeFor\(p\.pcId\)/);
});

test('玩家窗口回传的消息（掷骰、说话、走一格）都送到见证者那边，不被两道守卫吃掉', async () => {
  const src = await readFile(join(root, 'src/runtime/sync.ts'), 'utf8');
  const local = await readFile(join(root, 'src/runtime/transportLocal.ts'), 'utf8');
  // 走 opener 直发，不走广播
  assert.match(src, /body\.type === 'judge-roll' \|\| body\.type === 'say'[\s\S]{0,160}transport\.sendToHost/);
  // 两道守卫都要放行这三种
  assert.match(local, /CROSS_ORIGIN_FROM_PLAYER = new Set\(\['hello', 'judge-roll', 'say', 'move', 'code-submit', 'skill-decision', 'dice-request'\]\)/);
  assert.match(src, /m\.type !== 'say' && m\.type !== 'move'[\s\S]{0,300}m\.from === SESSION/);
  // 玩家点「同意/不同意」也要放行，否则同源部署下会被当成复制出来的编辑器标签页，触发换号把玩家窗口踢下线。
  assert.match(src, /m\.type !== 'skill-decision'/);
  // 主持人这边要能收，并且用绑定信息认人，不信玩家自报
  const handler = src.split('function onSay')[1].split('export function onMove')[0];
  assert.match(handler, /const binding = bindingOf\(ref\)/);
  assert.match(handler, /playerEntry\(binding\)/);
  assert.match(handler, /p\.pcId/);
  // 掷骰也只认绑给「判定角色」的那个窗口，不信消息里自报的身份
  const judge = src.split('export function onJudgeRoll')[1].split('export function reportJudgmentRoll')[0];
  assert.match(judge, /const binding = bindingOf\(ref\)/);
  assert.match(judge, /entry\.pcId !== p\.subjectId/);
  // 属性检定同样按绑定角色认人，主持端生成骰点。
  const dice = src.split('export function onDiceRequest')[1].split('export function onJudgeRoll')[0];
  assert.match(dice, /const binding = bindingOf\(ref\)/);
  assert.match(dice, /settleDice\(m\.request, 'player', entry\.pcId\)/);
  // 公共小队卡不带账本；只带旧房间能互看的资料。
  const squad = src.split('export function publicSquadOf')[1].split('const transport')[0];
  assert.doesNotMatch(squad, /credits|traumas|ledgerVersion/);
  assert.match(squad, /story: pc\.story/);
  assert.match(squad, /skills: publicSkillsOf\(pc\)/);
});


test('线上广播播放接线：播放走 retry，切回仅主持人先停广播', async () => {
  const player = await readFile(join(root, 'src/components/PlayerView.tsx'), 'utf8');
  const actions = await readFile(join(root, 'src/runtime/actions.ts'), 'utf8');
  // 失败冷却里的再次 play 必须走 retry，否则普通 request 会被 15 秒冷却静默吃掉，永久载入中。
  assert.match(player, /m\.type === 'play'[\s\S]{0,500}requestPlayMedia\(assets\.current, onlineNow, m\.mediaId, m\.blob, m\.url\)/);
  assert.match(player, /export function requestPlayMedia[\s\S]{0,200}receiver\.retry\(\[mediaId\]\)/);
  // stop/换媒体要取消在途请求：旧块/旧 fail 不能落到新一次播放上。
  assert.match(player, /m\.type === 'stop'[\s\S]{0,100}assets\.current\?\.cancel/);
  assert.match(player, /m\.type === 'play'[\s\S]{0,160}assets\.current\?\.cancel/);
  // 广播中切「▶ 仅主持人」先发 stop，allow 才会收走，玩家才停得下来。
  assert.match(actions, /!broadcast && previous\?\.broadcast[\s\S]{0,80}stopMedia\(\)/);
  // 本地读文件是异步的：读完切到线上时不能再把 Blob 发进 ws。
  assert.match(actions, /seq !== playSeq[\s\S]{0,120}isOnlineTransport\(\)\) return/);
});


test('asset 账本随连接换代：reset/换工程清空，register 换新账本，serve 归还捕获实例', async () => {
  const sync = await readFile(join(root, 'src/runtime/sync.ts'), 'utf8');
  const mediaPanel = await readFile(join(root, 'src/components/MediaPanel.tsx'), 'utf8');
  const assets = await readFile(join(root, 'src/runtime/assets.ts'), 'utf8');
  assert.match(sync, /resetPlayerBindings[\s\S]{0,500}assetSessions\.clear\(\)/);
  const reset = sync.split('export function resetPlayerBindings')[1].split('export function registerOnlinePlayer')[0];
  assert.match(reset, /clearPlayerBindings\(\)/);
  assert.match(reset, /assetSessions\.clear\(\)/);
  // reset 和 drop 都必须清排队请求，否则断线/换房间后队列会留到下一次事件。
  assert.match(sync, /export function resetPlayerBindings\(\): void \{[\s\S]{0,600}clearAssetRequestQueues\(\)/);
  assert.match(sync, /function dropPlayerAssets\(binding: string\): void \{\s*clearAssetRequestQueues\(binding\)/);
  assert.match(sync, /registerOnlinePlayer[\s\S]{0,600}assetSessions\.set\(binding, AssetSession\.fresh\(\)\)/);
  // 同一个 requestId 在途时不能再开一条，否则旧 serve 会串到新账上。
  assert.match(sync, /session\.get\(m\.requestId\) > 0[\s\S]{0,120}rejectAssetRequest/);
  // 生产接线：reject 和 beginAssetServe 都要把 binding 传给调度器，否则所有玩家挤在一条钟上。
  assert.match(sync, /rejectAssetRequest[\s\S]{0,400}meta: \(\) => undefined,\r?\n    binding,/);
  assert.match(sync, /beginAssetServe[\s\S]{0,900}void serveAssetRequest\(m, \{\r?\n    binding,/);
  // 每条 binding 最多 2 条在途 request；超额先排队，队列最多 8 条。
  assert.match(sync, /assetFlowHasRoom[\s\S]{0,300}ASSET_MAX_FLOWS/);
  assert.match(sync, /assetFlowHasRoom\(binding\)[\s\S]{0,100}queueAssetRequest/);
  assert.match(sync, /queue\.length >= ASSET_MAX_QUEUED_REQUESTS/);
  assert.match(sync, /if \(!session\?\.cancel\(m\.requestId, m\.key\)\) return;[\s\S]{0,80}cancelAssetFlow\(binding, m\.requestId, m\.key\)/);
  assert.match(sync, /const session = assetSessions\.get\(binding\) \?\? AssetSession\.fresh\(\)/);
  // 整条 flow 的 60 秒空闲 watchdog：到点 cancel + 收账本，serve 自己收尾。
  assert.match(sync, /flowTimeoutMs: ASSET_FLOW_IDLE_TIMEOUT_MS/);
  // 0 是“关掉”，不能被 || 当成默认值；sync 也依赖这个语义。
  assert.match(assets, /opts\.flowTimeoutMs \?\? ASSET_FLOW_IDLE_TIMEOUT_MS/);
  assert.match(sync, /onFlowTimeout: \(\) => \{[\s\S]{0,80}session\.cancel\(m\.requestId\)/);
  assert.match(sync, /tryAcquire\(m\.requestId\)/);
  assert.match(sync, /\.finally\(\(\) => \{ if \(opts\.stats !== false\) endAssetFlow\(binding, m\.requestId\); session\.release\(m\.requestId\); refreshAssetTransferStats\(\); drainAssetRequestQueue\(binding\); \}\)/);
  // 速率按最近 2 秒算；Dock 订阅 150ms 合并一次，别每块重渲染。
  assert.match(sync, /ASSET_RATE_WINDOW_MS = 2_000/);
  assert.match(sync, /flowRate\(flow, now\)/);
  assert.match(sync, /scheduleAssetRateTick/);
  assert.match(mediaPanel, /ASSET_STATS_UI_MS = 150/);
  assert.match(mediaPanel, /const transfer = useThrottledAssetTransferStats\(\)/);
  assert.match(mediaPanel, /DockTransferLine transfer=\{transfer\}/);
  assert.match(mediaPanel, /np\.broadcast && transfer\.players > 0 && <DockTransferLine/);
  assert.match(mediaPanel, /setStats\(latest\.current\.snapshot\(\)\); \}, delayMs/);
  assert.match(mediaPanel, /latest\.current\.subscribe\(/);
  assert.match(mediaPanel, /\}, \[delayMs\]\);/);
  assert.match(sync, /function stopAssetRateTickIfIdle\(\): void \{[\s\S]{0,160}clearTimeout\(assetRateTimer\)/);
  assert.match(sync, /function endAssetFlow[\s\S]{0,320}stopAssetRateTickIfIdle\(\)/);
  assert.match(sync, /if \(assetFlows\.size \|\| assetRateTimer === undefined\) return;/);
  assert.equal((sync.match(/stopAssetRateTickIfIdle\(\)/g) ?? []).length, 8, 'end/reset/换工程/drop/register/离线/释放都要清空闲 ticker');
  assert.match(sync, /export function resetPlayerBindings\(\): void \{[\s\S]{0,600}stopAssetRateTickIfIdle\(\)/);
  assert.match(sync, /assetFlows\.clear\(\); clearAssetRequestQueues\(\); stopAssetRateTickIfIdle\(\)/);
  assert.match(sync, /function dropPlayerAssets\(binding: string\): void \{[\s\S]{0,400}stopAssetRateTickIfIdle\(\)/);
  assert.match(sync, /export function registerOnlinePlayer[\s\S]{0,600}stopAssetRateTickIfIdle\(\)/);
  assert.match(mediaPanel, /if \(timer !== undefined\) window\.clearTimeout\(timer\)/);
  assert.match(mediaPanel, /近 2 秒/);
  // 试玩里只拦 play；stop 必须放行，否则 quiet 延迟的 stop 会卡在 trial 守卫里。
  assert.match(sync, /body\.type === 'play' && getUI\(\)\.trial/);
  assert.doesNotMatch(sync, /\(body\.type === 'play' \|\| body\.type === 'stop'\) && getUI\(\)\.trial/);
});


test('玩家载荷投影搬进 hostSession，sync 只留门面', async () => {
  const hostSession = await readFile(join(root, 'src/runtime/hostSession.ts'), 'utf8');
  const sync = await readFile(join(root, 'src/runtime/sync.ts'), 'utf8');
  for (const fn of ['playerWorld', 'playerMap', 'playerDiceMode', 'judgmentVisible', 'opaqueMemoryId',
    'forPlayer', 'pendingForPlayer', 'pendingFor', 'combatNoticeFor', 'codeForPlayer', 'trialFlagsFor']) {
    assert.match(hostSession, new RegExp(`(?:export )?function ${fn}\\(`), `${fn} 只在 hostSession 定义`);
    assert.doesNotMatch(sync, new RegExp(`function ${fn}\\(`), `${fn} 不能在 sync 复活`);
  }
  assert.match(sync, /import \{[\s\S]{0,400}playerWorld, playerMap, playerDiceMode,[\s\S]{0,400}\} from '\.\/hostSession'/);
  assert.match(sync, /export \{ playerWorld, playerMap, playerDiceMode, pcIdForBinding \};/);
  assert.doesNotMatch(sync, /const players = new Map/);
  for (const fn of ['bindPlayer', 'unbindPlayer', 'clearPlayerBindings', 'playerEntry', 'hasPlayerBinding',
    'playerEntries', 'playerBindingKeys', 'trialBindings', 'pcIdForBinding']) {
    assert.match(hostSession, new RegExp(`export function ${fn}\\(`), `${fn} 只在 hostSession 定义`);
    assert.doesNotMatch(sync, new RegExp(`function ${fn}\\(`), `${fn} 不能在 sync 复活`);
  }
  assert.match(sync, /bindPlayer\(binding, pcId\)/);
  assert.match(sync, /unbindPlayer\(binding\)/);
});

test('主站导入：生产 API 地址固定，角色卡列表有搜索框', async () => {
  const src = await readFile(join(root, 'src/components/SingularityImport.tsx'), 'utf8');
  assert.match(src, /const MAIN_API_BASE = 'https:\/\/singularity7\.fun\/api'/);
  assert.match(src, /saveConfig\(\{ baseUrl: MAIN_API_BASE, token \}\)/);
  assert.match(src, /aria-label="搜索角色卡"/);
  assert.match(src, /cards\.filter\(\(card\) =>/);
});

test('小队面板入口：主持台和玩家端都浮在地图左侧，悬停更新详情', async () => {
  const app = await readFile(join(root, 'src/App.tsx'), 'utf8');
  const player = await readFile(join(root, 'src/components/PlayerView.tsx'), 'utf8');
  const squad = await readFile(join(root, 'src/components/SquadPanel.tsx'), 'utf8');
  const css = await readFile(join(root, 'src/styles.css'), 'utf8');
  assert.match(app, />小队面板<\/button>/);
  assert.match(app, /setUI\(\{ squadOpen: !ui\.squadOpen \}\)/);
  assert.match(app, /map-squad-float[\s\S]{0,120}HostSquadPanel/);
  assert.match(player, /player-dock-label[^\n]*小队/);
  assert.match(player, /player-status-squad/);
  assert.match(squad, /onMouseEnter=\{\(\) => preview\(c\.id\)\}/);
  assert.match(css, /\.player-drawer\.squad \{[\s\S]{0,200}left: 12px/);
  assert.match(css, /\.map-squad-float \{[\s\S]{0,100}left: 12px/);
});
