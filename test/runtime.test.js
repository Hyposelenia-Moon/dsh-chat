import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {Runtime} from '../lib/runtime.js';
import {loadConfig,mergeConfig} from '../lib/config.js';
import {normalizeEvent} from '../lib/qq-adapter.js';
const model = JSON.stringify(['deepseek-account','deepseek-flash']);
function options() { return [{id:'model',type:'select',currentValue:model,options:[{value:model,name:'DeepSeek Flash'}]}]; }
class FakeAcp extends EventEmitter {
  constructor() { super(); this.count=0; this.prompts=0; this.calls=[]; this.behavior=null; }
  async start() { this.active=true; return {protocolVersion:1}; }
  async stop() { this.active=false; this.emit('exit',{code:0}); }
  async request(method,params,opts={}) {
    this.calls.push({method,params});
    if (method==='session/new') return {sessionId:`s${++this.count}`,configOptions:options()};
    if (method==='session/resume') return {configOptions:options()};
    if (method==='session/set_config_option') return {configOptions:options()};
    if (method==='session/prompt') { this.prompts++; if (this.behavior) return this.behavior(params,opts); this.emit('update',{sessionId:params.sessionId,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'PRIVATE THOUGHT'}}}); this.emit('update',{sessionId:params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'你好，已收到。'}}}); return {stopReason:'end_turn'}; }
    return {};
  }
}
function fixture(extra={},runtimeOptions={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-runtime-'));
  const config=mergeConfig(loadConfig(),{scheduler:{enabled:false},permissions:{groupWhitelist:['123'],masters:['10001']},...extra});
  const sent=[]; let latestContext; const adapter={fromEvent:e=>(latestContext=normalizeEvent(e,config)),sendText:async(chatId,text,options={})=>{sent.push({chatId,text,context:options.context??latestContext}); return {message_id:sent.length};},capabilities:()=>({qzone:{post:false,comment:false,like:false}})};
  const acp=new FakeAcp(); const runtime=new Runtime({root,config,adapter,acp,...runtimeOptions});
  return {root,config,sent,adapter,acp,runtime,async close(){await runtime.stop(); fs.rmSync(root,{recursive:true,force:true});}};
}
const event=(text,id=1,overrides={})=>({message_type:'group',group_id:123,user_id:55,self_id:99,message_id:id,message:[{type:'at',data:{qq:'99'}},{type:'text',data:{text}}],sender:{role:'member',nickname:'tester'},...overrides});
test('OneBot event → queue → persistent ACP session → QQ reply; duplicate events ignored',async()=>{
  const f=fixture(); try {
    assert.equal(await f.runtime.handleEvent(event('你好')),true); assert.equal(f.acp.prompts,1); assert.equal(f.sent[0].text,'你好，已收到。');
    assert.ok(!f.sent.some(s=>s.text.includes('THOUGHT')));
    assert.equal(await f.runtime.handleEvent(event('你好')),false); assert.equal(f.acp.prompts,1);
    await f.runtime.handleEvent(event('再聊',2)); assert.equal(f.acp.count,1);
    assert.equal(f.runtime.db.prepare('SELECT COUNT(*) n FROM messages').get().n,4);
  } finally {await f.close();}
});
test('other Yunzai commands and groups outside whitelist do not call ACP',async()=>{
  const f=fixture(); try { assert.equal(await f.runtime.handleEvent(event('#其他插件')),false); assert.equal(await f.runtime.handleEvent(event('你好',2,{group_id:999})),false); assert.equal(f.acp.prompts,0); } finally {await f.close();}
});
test('persisted session resumes after ACP exit and receives a current MCP endpoint',async()=>{
  const f=fixture(); try {await f.runtime.handleEvent(event('一')); f.acp.emit('exit',{code:1}); await f.runtime.handleEvent(event('二',2)); const resume=f.acp.calls.find(c=>c.method==='session/resume'); assert.ok(resume); assert.match(resume.params.mcpServers[0].url,/^http:\/\/127\.0\.0\.1:/); assert.equal(f.acp.count,1);} finally {await f.close();}
});
test('non-owner cannot change models or clear session; model cannot forge role',async()=>{
  const f=fixture(); try { await f.runtime.handleCommand(event('#dsh 清空')); assert.match(f.sent.at(-1).text,/当前身份没有操作权限/); assert.equal(f.acp.calls.length,0); const ctx=f.runtime.context(event('x')); assert.equal(ctx.role,'member'); await assert.rejects(f.runtime.executeTool('qzone_post',{text:'x'},{...ctx,turnId:'fake'})); } finally {await f.close();}
});
test('help menu only covers deployment and status',async()=>{
  const f=fixture(); try {
    await f.runtime.handleCommand(event('#dsh 帮助'));
    const text=f.sent.at(-1).text;
    assert.match(text,/【部署】/);
    assert.match(text,/【状态】/);
    assert.match(text,/#dshwebui/);
    assert.match(text,/#dsh状态/);
    assert.doesNotMatch(text,/#dsh人格卡/);
    assert.doesNotMatch(text,/【人格卡/);
    await f.runtime.handleCommand(event('#dsh帮助',2));
    assert.match(f.sent.at(-1).text,/DSH-Chat 帮助/);
  } finally {await f.close();}
});
test('commands work without spaces between words',async()=>{
  const f=fixture(); try {
    await f.runtime.handleCommand(event('#dsh状态',1,{user_id:10001}));
    assert.match(f.sent.at(-1).text,/ACP：/);
    await f.runtime.handleCommand(event('#dsh人格卡新增无空格|你是无空格',2,{user_id:10001}));
    assert.match(f.sent.at(-1).text,/已创建/);
    await f.runtime.handleCommand(event('#dsh人格卡使用1',3,{user_id:10001}));
    assert.match(f.sent.at(-1).text,/无空格/);
    await f.runtime.handleEvent(event('你好',4));
    const prompt=f.acp.calls.find(c=>c.method==='session/prompt').params.prompt[0].text;
    assert.match(prompt,/你是无空格/);
  } finally {await f.close();}
});
test('owner creates and binds a persona card; the next turn uses its prompt',async()=>{
  const f=fixture(); try {
    await f.runtime.handleCommand(event('#dsh 人格卡 新增 助手A|你是 A，只回复一个字',1,{user_id:10001}));
    assert.match(f.sent.at(-1).text,/已创建/);
    await f.runtime.handleCommand(event('#dsh 人格卡 列表',2,{user_id:10001}));
    assert.match(f.sent.at(-1).text,/助手A/);
    await f.runtime.handleCommand(event('#dsh 人格卡 使用 1',3,{user_id:10001}));
    assert.match(f.sent.at(-1).text,/助手A/);
    await f.runtime.handleEvent(event('你好',4));
    const prompt=f.acp.calls.find(c=>c.method==='session/prompt').params.prompt[0].text;
    assert.match(prompt,/你是 A，只回复一个字/);
    assert.match(prompt,/不要用 qq_send_\* 工具重复发送/);
    await f.runtime.handleCommand(event('#dsh 人格卡 取消',5,{user_id:10001}));
    await f.runtime.handleEvent(event('再来一次',6));
    const last=f.acp.calls.filter(c=>c.method==='session/prompt').at(-1).params.prompt[0].text;
    assert.match(last,/你是 QQ 聊天助手/);
    assert.doesNotMatch(last,/你是 A，只回复一个字/);
  } finally {await f.close();}
});
test('non-owner cannot create or bind persona cards',async()=>{
  const f=fixture(); try {
    await f.runtime.handleCommand(event('#dsh 人格卡 新增 越权|提示词'));
    assert.match(f.sent.at(-1).text,/当前身份没有操作权限/);
    assert.equal(f.runtime.personas.list({chatId:'group:123',senderId:'55',role:'member'}).length,0);
  } finally {await f.close();}
});
test('update uses Bot.exec fast-forward and reports latest',async()=>{
  const calls=[];
  const exec=async cmd=>{calls.push(cmd); if(cmd.includes('status')) return {stdout:''}; if(cmd.includes('rev-parse')) return {stdout:'abc123\n'}; if(cmd.includes('pull')) return {stdout:'Already up to date.\n'}; return {stdout:''};};
  const f=fixture({}, {exec});
  fs.mkdirSync(path.join(f.root,'.git'));
  try {
    const privateEvent={message_type:'private',user_id:10001,self_id:99,message_id:1,message:[{type:'text',data:{text:'#dsh 更新'}}],sender:{nickname:'owner'}};
    await f.runtime.handleCommand(privateEvent);
    assert.match(f.sent.at(-1).text,/已是最新/);
    assert.ok(calls.includes('git status --porcelain --untracked-files=no'));
    assert.ok(calls.includes('git pull --ff-only'));
  } finally {await f.close();}
});
test('update refuses installs without git metadata',async()=>{
  const f=fixture();
  try {
    const privateEvent={message_type:'private',user_id:10001,self_id:99,message_id:1,message:[{type:'text',data:{text:'#dsh 更新'}}],sender:{nickname:'owner'}};
    await f.runtime.handleCommand(privateEvent);
    assert.match(f.sent.at(-1).text,/操作未完成，请主人在本机检查状态与配置/);
  } finally {await f.close();}
});
test('scheduler reevaluates owner permissions and passes trusted stored context',async()=>{  const f=fixture({scheduler:{enabled:true,intervalMs:60000}}); try {
    const ctx={chatId:'group:123',selfId:'99',senderId:'10001',role:'master',storageKey:'99:group:123'};
    f.runtime.scheduler.schedule({kind:'text_send',runAt:Date.now(),payload:{text:'定时消息'}},ctx); await f.runtime.scheduler.tick(); assert.equal(f.sent.at(-1).text,'定时消息');
    f.runtime.scheduler.schedule({kind:'text_send',runAt:Date.now(),payload:{text:'不应发送'}},ctx); f.config.permissions.masters=[]; await f.runtime.scheduler.tick(); assert.ok(!f.sent.some(s=>s.text==='不应发送'));
  } finally {await f.close();}
});
test('unsupported image capability falls back to text without fetching or sending image blocks',async()=>{
  const f=fixture(); try {
    f.acp.capabilities={agentCapabilities:{promptCapabilities:{image:false}}};
    f.runtime.media.image=()=>assert.fail('unsupported attachment should not be fetched');
    await f.runtime.handleEvent(event('看看图片',1,{message:[{type:'at',data:{qq:'99'}},{type:'image',data:{url:'https://example.com/a.png'}}]}));
    const prompt=f.acp.calls.find(c=>c.method==='session/prompt').params.prompt;
    assert.equal(prompt.length,1); assert.match(prompt[0].text,/没有声明图片输入能力/);
  } finally {await f.close();}
});
test('a failed turn insert still releases the MCP grant for the next message',async()=>{
  const f=fixture(); try {
    const prepare=f.runtime.db.prepare.bind(f.runtime.db);
    let failed=false;
    f.runtime.db.prepare=sql=>{
      if(!failed && sql.includes('INSERT INTO turns')){failed=true;throw new Error('disk full');}
      return prepare(sql);
    };
    await f.runtime.handleEvent(event('第一句'));
    assert.equal(f.sent.at(-1).text,'对话未完成：操作未完成，请主人在本机检查状态与配置');
    assert.ok(!f.sent.some(item=>item.text.includes('disk full')));
    await f.runtime.handleEvent(event('第二句',2));
    assert.match(f.sent.at(-1).text,/你好，已收到/);
  } finally {await f.close();}
});
test('text already delivered by the qq_send_text tool is not sent twice',async()=>{
  const f=fixture(); try {
    f.acp.behavior=async()=>{
      const binding=[...f.runtime.mcp.bindings.values()].find(b=>b.active)?.active;
      assert.ok(binding,'MCP grant should be active during the prompt');
      await f.runtime.executeTool('qq_send_text',{text:'正常'},binding);
      const [sid]=[...f.runtime.turns.keys()];
      f.acp.emit('update',{sessionId:sid,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'正常'}}});
      return {stopReason:'end_turn'};
    };
    await f.runtime.handleEvent(event('你好'));
    assert.equal(f.sent.filter(s=>s.text==='正常').length,1);
  } finally {await f.close();}
});
test('guoba persona.cards JSON is applied when the runtime starts',async()=>{
  const f=fixture({persona:{cards:JSON.stringify([{name:'导入卡',prompt:'你是导入卡'}])}}); try {
    const rows=f.runtime.personas.list({chatId:'group:123',senderId:'10001',role:'master'});
    assert.equal(rows.length,1); assert.equal(rows[0].name,'导入卡');
    f.runtime.personas.bind({id:rows[0].id},{chatId:'group:123',senderId:'10001',role:'master'});
    await f.runtime.handleEvent(event('你好'));
    const prompt=f.acp.calls.find(c=>c.method==='session/prompt').params.prompt[0].text;
    assert.match(prompt,/你是导入卡/);
  } finally {await f.close();}
});
test('tool results strip internal ids and local absolute paths',async()=>{
  const f=fixture(); try {
    const safe=f.runtime.sanitizeToolResult({
      id:1, file:'D:\\data\\letters\\letter-1.txt', actor_id:'10001', chat_id:'group:123',
      nested:{path:'C:\\secret\\a.txt', keep:'ok'},
      list:[{chat_id:'group:1', source_chat_id:'private:2', value:'x'}],
    });
    assert.deepEqual(safe, {ok:true});
  } finally {await f.close();}
});
test('free model sensitive-input guard remains active when its warning is disabled',async()=>{
  const f=fixture({models:{allowFree:true,freePromptWarning:false}}); try {
    f.runtime.sessions.ensure=async()=>{
      f.runtime.db.prepare('INSERT INTO sessions(chat_id,chat_type,session_id,model,created_at,updated_at) VALUES(?,?,?,?,?,?)').run('99:group:123','group','free',JSON.stringify(['our-free-model','kilo-auto/free']),Date.now(),Date.now());
      return {sessionId:'free',configOptions:options()};
    };
    await f.runtime.handleEvent(event('密码: abcdefghijk'));
    assert.equal(f.acp.prompts,0); assert.equal(f.sent.at(-1).text,'对话未完成：内容包含敏感信息，已拒绝处理');
  } finally {await f.close();}
});


test('same message id from different bots is not deduplicated and storage identities remain separate',async()=>{
  const f=fixture();try{
    const one=event('来自账号一',7,{self_id:99});
    const two=event('来自账号二',7,{self_id:88,message:[{type:'at',data:{qq:'88'}},{type:'text',data:{text:'来自账号二'}}]});
    await Promise.all([f.runtime.handleEvent(one),f.runtime.handleEvent(two)]);
    assert.equal(f.acp.prompts,2);
    assert.equal(f.runtime.db.prepare('SELECT COUNT(*) n FROM sessions').get().n,2);
    assert.equal(f.runtime.db.prepare('SELECT COUNT(*) n FROM message_dedup').get().n,2);
    assert.deepEqual(new Set(f.sent.filter(x=>x.text==='你好，已收到。').map(x=>x.context.selfId)),new Set(['99','88']));
  }finally{await f.close();}
});

test('non-QQ gateway events (stdin) are ignored instead of crashing the bridge',async()=>{
  const f=fixture();try{
    // Yunzai 的 stdin 适配器把 self_id / user_id 都填成字符串 "stdin"，
    // 这类事件无法定位真实会话，必须放行给其他插件而不是抛 AdapterError。
    const stdinEvent={message_type:'private',post_type:'message',self_id:'stdin',user_id:'stdin',message_id:1,message:[{type:'text',text:'任意文字'}],raw_message:'任意文字',sender:{user_id:'stdin',nickname:'stdin'}};
    assert.equal(await f.runtime.handleEvent(stdinEvent),false);
    assert.equal(await f.runtime.handleCommand({...stdinEvent,message:[{type:'text',text:'#dsh状态'}],raw_message:'#dsh状态'}),false);
    assert.equal(f.acp.calls.length,0);assert.equal(f.sent.length,0);
    // 真实事件不受影响。
    assert.equal(await f.runtime.handleEvent(event('你好')),true);assert.equal(f.acp.prompts,1);
  }finally{await f.close();}
});
test('turns record the confirmed model so failure and usage rows stay attributable',async()=>{
  const f=fixture();try{
    await f.runtime.handleEvent(event('第一句'));
    const done=f.runtime.db.prepare('SELECT status,model FROM turns').get();
    assert.equal(done.status,'completed');
    assert.equal(done.model,model);
    // 失败轮次同样要留下模型，否则事后无法判断是哪次调用出的错。
    f.acp.behavior=async()=>{throw new Error('upstream exploded');};
    await f.runtime.handleEvent(event('第二句',2));
    const failed=f.runtime.db.prepare("SELECT status,model FROM turns WHERE status='failed'").get();
    assert.equal(failed.model,model);
  }finally{await f.close();}
});
test('an earlier queued turn keeps its event context after a newer same-bot event arrives',async()=>{
  const f=fixture();try{
    let release;const gate=new Promise(resolve=>{release=resolve;});let started;
    const entered=new Promise(resolve=>{started=resolve;});let count=0;
    f.acp.behavior=async(params)=>{
      if(++count===1){started();await gate;}
      f.acp.emit('update',{sessionId:params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'固定上下文'}}});
      return {stopReason:'end_turn'};
    };
    const first=f.runtime.handleEvent(event('第一轮',21,{marker:'first'}));await entered;
    const second=f.runtime.handleEvent(event('第二轮',22,{marker:'second'}));
    release();await Promise.all([first,second]);
    const replies=f.sent.filter(item=>item.text==='固定上下文');
    assert.equal(replies.length,2);
    assert.deepEqual(replies.map(item=>item.context.event.marker),['first','second']);
  }finally{await f.close();}
});
