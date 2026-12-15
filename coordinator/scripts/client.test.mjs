import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pluginDataPath } from './orca-cli.mjs';

const clientScript = fileURLToPath(new URL('./client.mjs', import.meta.url));

// Run the child against a disposable release endpoint, including operations that consume stdin.
function writeFixture(file, code) {
  const profile = path.dirname(file), data = pluginDataPath(profile);
  mkdirSync(data, { recursive: true });
  writeFileSync(file, code + `
import { createServer } from 'node:http';
import { writeFileSync as saveEndpoint } from 'node:fs';
process.env.ORCA_USER_DATA_PATH = ${JSON.stringify(profile)};
process.env.ORCA_CLI_COMMAND = 'fixture-orca';
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const { name, input } = JSON.parse(body);
  res.end(JSON.stringify(reply(name, input)));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
server.unref();
saveEndpoint(${JSON.stringify(path.join(data, 'cli-endpoint.json'))}, JSON.stringify({ port: server.address().port, token: '0'.repeat(64) }));
`);
}

test('main-bind queries in its own process without --from and overwrites supplied identity', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'main-bind-client-'));
  const fixture = path.join(dir, 'orca-fixture.mjs');
  writeFixture(fixture, `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
cp.execFileSync = (_exe, args) => {
  if (args[0] === 'orchestration') {
    if (args.includes('--from')) throw Error('chatNotDeclarable');
    return JSON.stringify({ok:true,result:{run:process.env.TEST_NO_RUN ? null : {id:'run_self'}}});
  }
  throw Error('Unexpected Orca command');
};
const reply = (handler, input) => ({ok:true,input,handler});
syncBuiltinESMExports();`);
  try {
    const call = (chat, extra = {}) => execFileSync(process.execPath, ['--import', pathToFileURL(fixture).href, clientScript, 'main-bind', '--check'], {
      encoding: 'utf8', windowsHide: true,
      input: JSON.stringify({runId:'run_self',caller:'forged',currentRunId:'run_forged',token:'test-only'}),
      env: {...process.env, ORCA_AGENT_SESSION_ID:chat ? 'test-chat' : '', ORCA_TERMINAL_HANDLE:'test-terminal', ...extra}, stdio:['pipe','pipe','pipe']
    });
    for (const chat of [true, false]) {
      const {input} = JSON.parse(call(chat));
      assert.equal(input.caller, chat ? 'orca_session_id:test-chat' : 'test-terminal');
      assert.equal(input.currentRunId, 'run_self'); assert.equal(input.checkOnly, true);
    }
    assert.throws(() => call(true, {TEST_NO_RUN:'1'}), /没有协调 Run/);
    const projectLead = (command, input) => JSON.parse(execFileSync(process.execPath,
      ['--import', pathToFileURL(fixture).href, clientScript, command],
      { encoding:'utf8', windowsHide:true, input:JSON.stringify(input), env:{ ...process.env, ORCA_AGENT_SESSION_ID:'project-chat' } }));
    const switchInput = { projectId:'p1', revision:2, mode:'new', agent:'codex', runId:'run_forged' };
    assert.deepEqual(projectLead('project-lead-switch', switchInput), { ok:true, handler:'workspace.projectLead', input:{ ...switchInput, runId:'run_self' } });
    const promotion = { projectId:'p1', revision:2, mode:'promote' };
    assert.deepEqual(projectLead('project-lead-switch', promotion), { ok:true, handler:'workspace.projectLead', input:{ ...promotion, runId:'run_self' } });
    const bindInput = { projectId:'p1', revision:3, requestId:'project-bind', runId:'run_self', token:'test-only' };
    assert.deepEqual(projectLead('project-lead-bind', bindInput), { ok:true, handler:'project.bind', input:{
      ...bindInput, operation:'bind', caller:'orca_session_id:project-chat', currentRunId:'run_self' } });
    const manage = (...args) => JSON.parse(execFileSync(process.execPath,
      ['--import', pathToFileURL(fixture).href, clientScript, ...args], { encoding:'utf8', windowsHide:true, stdio:['pipe','pipe','pipe'],
        env:{ ...process.env, ORCA_AGENT_SESSION_ID:'project-chat' } }));
    const owner = { caller:'orca_session_id:project-chat', runId:'run_self' };
    assert.deepEqual(manage('project-lead-create', 'p1', '--agent', 'codex', '--goal', '完成项目', '--replace'),
      { ok:true, handler:'workspace.manageProjectLead', input:{ ...owner, projectId:'p1', mode:'new', agent:'codex', goal:'完成项目', replace:true } });
    assert.deepEqual(manage('project-lead-bind-existing', 'p1', 'term'),
      { ok:true, handler:'workspace.manageProjectLead', input:{ ...owner, projectId:'p1', mode:'existing', handle:'term', replace:false } });
    assert.deepEqual(manage('project-lead-unbind', 'p1', '--close-terminal'),
      { ok:true, handler:'project.lead.unbind', input:{ ...owner, projectId:'p1', closeTerminal:true } });
    assert.throws(() => manage('main-unbind'), /--confirm/);
    assert.deepEqual(manage('main-unbind', '--confirm'),
      { ok:true, handler:'workspace.agent.unbind', input:{ ...owner, confirm:true, closeTerminal:false } });
    const attachmentId = '24778cb9-0028-4bbd-b12a-90dce6316d51';
    const locate = (...args) => JSON.parse(execFileSync(process.execPath,
      ['--import', pathToFileURL(fixture).href, clientScript, 'feedback-file', 'p1', 'task-1', 'page-check', '2', attachmentId, ...args],
      { encoding:'utf8', windowsHide:true, env:{ ...process.env, ORCA_AGENT_SESSION_ID:'project-chat' } }));
    const lookup = { ok:true, handler:'project.locateFeedbackFile', input:{ projectId:'p1', taskId:'task-1', itemId:'page-check',
      itemRevision:2, attachmentId, caller:'orca_session_id:project-chat', runId:'run_self' } };
    assert.deepEqual(locate(), lookup);
    assert.deepEqual(locate('--decision'), { ...lookup, input: { ...lookup.input, kind: 'decision' } });
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

test('reply-decision uses the native thread and saved feedback after lead takeover', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'business-reply-client-'));
  const fixture = path.join(dir, 'orca-fixture.mjs');
  writeFixture(fixture, `import cp from 'node:child_process';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
const runId = 'run_fixture', id = 'msg_question', from = 'dispatch:ctx_fixture';
const answer = '方案乙', note = '保留原反馈。';
const attachment = { id: '24778cb9-0028-4bbd-b12a-90dce6316d51', name: '补充.txt' };
const withAttachment = process.env.TEST_REPLY === 'attachments';
let runReads = 0;
cp.execFileSync = (_exe, args, options) => {
  assert.equal(args.includes('--from'), false);
  if (args[1] === 'run-current') { assert.equal(++runReads, 1); return JSON.stringify({ok:true,result:{run:{id:runId,consumer_generation:2}}}); }
  assert.deepEqual(args, ['orchestration', 'reply', '--run', runId, '--id', id, '--body-file', '-', '--environment', 'local', '--json', '--full']);
  assert.equal(options.input, answer + '\\n\\n备注\\n' + note + (withAttachment ?
    '\\n\\n附件 · 决定 direction · 第 1 版\\n- 补充.txt（' + attachment.id + '）\\n如需查看，请在原任务记录中打开，或请项目主会话核对。' : ''));
  if (process.env.TEST_REPLY === 'conflict') throw Object.assign(Error('已有答复'), {stdout: JSON.stringify({error:{code:'answer_conflict',message:'已有不同答复'}})});
  return JSON.stringify({ok:true,result:{duplicate:process.env.TEST_REPLY === 'replay',message:{ id:'msg_answer',thread_id:id,run_id:runId,from_handle:'run:'+runId,to_handle:from,body:options.input }}});
};
const reply = (handler, input) => {
  assert.equal(handler,'project.decisionReply');
  assert.deepEqual(input,{projectId:'p1',taskId:'work',decisionId:'direction',caller:'orca_session_id:new-lead',runId});
  const expectedRun = process.env.TEST_REPLY === 'elsewhere' ? 'run_old' : runId;
  return {ok:true,result:{result:{projectId:'p1',taskId:'work',runId,decision:{
    id:'direction',answer,history:[{note,revision:1,...(withAttachment && { attachments: [attachment] })}],orcaQuestions:[{id,from,runId:expectedRun}]
  }}}};
};
syncBuiltinESMExports();`);
  const call = (mode = '') => execFileSync(process.execPath, ['--import', pathToFileURL(fixture).href, clientScript, 'reply-decision', 'p1', 'work', 'direction'],
    { encoding:'utf8', windowsHide:true, env:{ ...process.env, ORCA_AGENT_SESSION_ID:'new-lead', TEST_REPLY:mode } });
  try {
    const receipt = JSON.parse(call());
    assert.deepEqual(receipt.result.replies, [{ questionId:'msg_question', replyId:'msg_answer', duplicate:false }]);
    assert.deepEqual(JSON.parse(call('attachments')).result.replies, receipt.result.replies);
    assert.deepEqual(JSON.parse(call('replay')).result.replies, [{ questionId:'msg_question', replyId:'msg_answer', duplicate:true }]);
    assert.throws(() => call('conflict'), e => JSON.parse(e.stdout).result.replies[0].code === 'answer_conflict');
    assert.throws(() => call('elsewhere'), e => JSON.parse(e.stdout).result.replies[0].runId === 'run_old');
    console.log('原问题答复回执', JSON.stringify(receipt.result.replies[0]));
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

test('main-bind writes both role cards only after a matching receipt and retries file failures safely', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'main-role-client-'));
  const fixture = path.join(dir, 'orca-fixture.mjs');
  const start = '<!-- AgentBoat:workspace-role:start -->', end = '<!-- AgentBoat:workspace-role:end -->';
  writeFixture(fixture, `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const open = fs.openSync;
fs.openSync = (file, ...args) => {
  if (process.env.TEST_ROLE_LOCKED && String(file).includes('.agentboat-role-')) throw Error('模拟目录只读');
  return open(file, ...args);
};
cp.execFileSync = (_exe, args) => {
  if (args[0] === 'orchestration') return JSON.stringify({ok:true,result:{run:{id:'run_self'}}});
  throw Error('Unexpected Orca command');
};
const reply = () => process.env.TEST_ROLE_REJECT ? {ok:false,error:{message:'rejected'}} : {ok:true,result:{result:{runId:'run_self',session:{path: process.env.TEST_ROLE_DIRECTORY, handle:process.env.TEST_ROLE_HANDLE}}}};
syncBuiltinESMExports();`);
  const call = (directory, command = 'main-bind', check = false, env = {}) => JSON.parse(execFileSync(process.execPath,
    ['--import', pathToFileURL(fixture).href, clientScript, command, ...(check ? ['--check'] : [])], {
      encoding: 'utf8', windowsHide: true, input: JSON.stringify({runId:'run_self',token:'fixture',path:dir}),
      env: {...process.env, ORCA_AGENT_SESSION_ID:'test-chat', TEST_ROLE_HANDLE:'orca_session_id:test-chat', TEST_ROLE_DIRECTORY: directory, ...env}
    }));
  try {
    const first = path.join(dir, 'first'), next = path.join(dir, 'next');
    mkdirSync(first); mkdirSync(next);
    const claude = path.join(first, 'CLAUDE.md'), agents = path.join(first, 'AGENTS.md');
    const original = '\uFEFF# 现有 Claude 说明\r\n保留格式';
    const prefix = '# 现有 AGENTS 说明\r\n\r\n', suffix = '\r\n\r\n# 后面的内容';
    const managed = prefix + start + '\r\n旧角色卡\r\n' + end + suffix;
    writeFileSync(claude, original); writeFileSync(agents, managed);
    call(first, 'main-bind', true);
    call(first, 'main-bind', false, {TEST_ROLE_HANDLE:'orca_session_id:different'});
    assert.throws(() => call(first, 'main-bind', false, {TEST_ROLE_REJECT:'1'}), /rejected/);
    call(first, 'project-lead-bind');
    assert.equal(readFileSync(claude, 'utf8'), original);
    assert.equal(readFileSync(agents, 'utf8'), managed);
    assert.match(call(first, 'main-bind', false, {TEST_ROLE_LOCKED:'1'}).result.result.roleCardWarning, /绑定已成功.*目录只读/);
    assert.equal(readFileSync(claude, 'utf8'), original);
    assert.equal(readFileSync(agents, 'utf8'), managed);

    assert.equal(call(first).result.result.roleCardWarning, undefined);
    const updated = readFileSync(claude, 'utf8'), replaced = readFileSync(agents, 'utf8');
    assert.ok(updated.startsWith(original + '\r\n\r\n' + start));
    assert.ok(replaced.startsWith(prefix + start) && replaced.endsWith(end + suffix));
    assert.doesNotMatch(replaced, /旧角色卡/);
    assert.equal(replaced.slice(prefix.length, -suffix.length),
      [start, '先读 `$agentboat-workspace`，用 `main-read` 核对当前绑定。', end].join('\r\n'));
    call(first);
    assert.equal(readFileSync(claude, 'utf8'), updated);
    assert.equal(readFileSync(agents, 'utf8'), replaced);

    call(next);
    assert.deepEqual(readdirSync(next).sort(), ['AGENTS.md', 'CLAUDE.md']);
    for (const name of readdirSync(next)) {
      const card = readFileSync(path.join(next, name), 'utf8');
      assert.equal(card, [start, '先读 `$agentboat-workspace`，用 `main-read` 核对当前绑定。', end, ''].join('\n'));
    }
    assert.equal(readFileSync(claude, 'utf8'), updated);
    assert.equal(readFileSync(agents, 'utf8'), replaced);
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

test('connection and link CLI take message JSON from stdin', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'connection-client-'));
  const fixture = path.join(dir, 'orca-fixture.mjs');
  writeFixture(fixture, 'const reply = (handler, input) => ({ok:true,handler,input});');
  try {
    for (const operation of ['read', 'check', 'send', 'reply']) {
      const input = {name:'Hermes',runId:'mock-main',requestId:'mock-request',contextId:'mock-context',id:'mock-task',text:'模拟日常消息'};
      const value = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(fixture).href, clientScript, 'connection-'+operation, 'Hermes'], {encoding:'utf8',windowsHide:true,input:JSON.stringify(input)}));
      assert.equal(value.handler, 'workspace.connections');
      assert.deepEqual(value.input, ['read','check'].includes(operation) ? {operation,name:'Hermes'} : {...input,operation});
    }
    for (const message of [{ text: '模拟主 agent 消息' }, { files: [path.join(dir, 'fixture.png')] }]) {
      const input = { id: 'local-connection', runId: 'mock-main', requestId: 'mock-message', ...message };
      const value = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(fixture).href, clientScript, 'links-send'], { encoding: 'utf8', windowsHide: true, input: JSON.stringify(input) }));
      assert.deepEqual(value, { ok:true, handler: 'workspace.links', input: { ...input, operation: 'send' } });
    }
    const input = { id:'peer', projectId:'p1', revision:0, requestId:'discard', items:[{taskId:'t',kind:'decision',itemId:'d',result:'discarded'}] };
    const inputFile = path.join(dir, 'feedback.json');
    writeFileSync(inputFile, JSON.stringify(input));
    const value = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(fixture).href, clientScript, 'feedback', inputFile], {encoding:'utf8',windowsHide:true}));
    assert.deepEqual(value, {ok:true,handler:'workspace.linkFeedback', input});
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

test('project writes attach the local caller without spawning orca run-current, except bind without runId', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'project-caller-client-')), fixture = path.join(dir, 'orca-fixture.mjs'), inputFile = path.join(dir, 'input.json');
  writeFixture(fixture, `import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';
cp.execFileSync=(_exe, args)=>{
  if (process.env.TEST_ALLOW_RUN_CURRENT && args[0] === 'orchestration' && args[1] === 'run-current') {
    if (process.env.TEST_ALLOW_RUN_CURRENT === 'fail') throw Error('run-current unavailable');
    return JSON.stringify({ok:true,result:{run:{id:'run_current_bind'}}});
  }
  throw Error('ordinary project writes must not spawn orca');
};syncBuiltinESMExports();
const reply = (name, input) => ({ok:true,result:{ok:false},input});`);
  try {
    for (const operation of ['bind', 'submit', 'feedback', 'hide', 'restore', 'delete']) for (const mode of ['chat', 'terminal', 'none']) {
      const input = {projectId:'p1',revision:0,requestId:'r',caller:'forged',...(operation==='bind'?{runId:'run_bound'}:{}),
        ...(operation==='feedback'?{items:[{taskId:'t',kind:'decision',itemId:'d',result:'discarded',note:'用户原话'},{taskId:'t',kind:'blocked',itemId:'t',itemRevision:0,note:'已经做好了'}]}:{})};
      writeFileSync(inputFile, JSON.stringify(input));
      const reply = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(fixture).href, clientScript, operation, inputFile], {encoding:'utf8',windowsHide:true,env:{...process.env,ORCA_AGENT_SESSION_ID:mode==='chat'?'claude_self':'',ORCA_TERMINAL_HANDLE:mode==='terminal'?'terminal-self':''}}));
      assert.equal(reply.input.caller, mode==='none'?undefined:mode==='terminal'?'terminal-self':'orca_session_id:claude_self');
      assert.equal(reply.input.runId, operation==='bind'?'run_bound':undefined);
      if (operation === 'feedback') assert.deepEqual(reply.input.items, input.items);
    }
    writeFileSync(inputFile, JSON.stringify({projectId:'p1',revision:0,requestId:'bind-no-run'}));
    const autoBind = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(fixture).href, clientScript, 'bind', inputFile], {
      encoding:'utf8',windowsHide:true,env:{...process.env,ORCA_AGENT_SESSION_ID:'claude_self',TEST_ALLOW_RUN_CURRENT:'ok'}
    }));
    assert.equal(autoBind.input.caller, 'orca_session_id:claude_self');
    assert.equal(autoBind.input.runId, 'run_current_bind');
    const failedRunBind = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(fixture).href, clientScript, 'bind', inputFile], {
      encoding:'utf8',windowsHide:true,env:{...process.env,ORCA_AGENT_SESSION_ID:'claude_self',TEST_ALLOW_RUN_CURRENT:'fail'}
    }));
    assert.equal(failedRunBind.input.caller, 'orca_session_id:claude_self');
    assert.equal(failedRunBind.input.runId, undefined);
    assert.throws(() => execFileSync(process.execPath, ['--import', pathToFileURL(fixture).href, clientScript, '--workspace-request', 'project.settings'], {
      encoding:'utf8',windowsHide:true,input:'{}',stdio:['pipe','pipe','pipe']
    }), /用法/);
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

test('submit emits the hook receipt only for the exact saved write and preserves the bridge reply', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'project-submit-client-'));
  const fixture = path.join(dir, 'orca-fixture.mjs'), input = path.join(dir, 'input.json');
  writeFixture(fixture, `import {createHash} from 'node:crypto';
    const reply = (name, input) => {
      if(name !== 'project.agent.submit') throw Error('expected compact submission');
      const raw = JSON.stringify(input);
      const fingerprint=process.env.TEST_UNMATCHED?'wrong':createHash('sha256').update(raw).digest('hex');
      const archived=!!process.env.TEST_ARCHIVED, task={...input.task,runId:'run_self',revision:2,pendingAcceptance:!archived,pendingDecision:false,decisionQuestionIds:[]};
      if(process.env.TEST_RECEIPT === 'wrong-run') task.runId='other';
      if(process.env.TEST_RECEIPT === 'wrong-revision') task.revision++;
      return {ok:true,result:{result:{submitted:task,project:{
        ref:{id:input.projectId},revision:2,runId:'run_self',
        requests:[{id:input.requestId,fingerprint}]
      }}}};
    };`);
  const submittedAt = '2026-12-03T02:03:04.000Z', executions = [{ runId: 'run_self', taskId: 'orca-task', dispatchId: 'ctx_task', agent: 'codex' }];
  writeFileSync(input, JSON.stringify({ projectId: 'p1', revision: 1, runId: 'run_self', requestId: 'one', task: { id: 't1', phase: 'ready', submittedAt, executions } }));
  try {
    const call = (unmatched, archived = false, mode = '') => execFileSync(process.execPath, ['--import', pathToFileURL(fixture).href, clientScript, 'submit', input], {
      encoding: 'utf8', windowsHide: true, stdio: ['ignore','pipe','pipe'], env: { ...process.env, TEST_UNMATCHED: unmatched ? '1' : '', TEST_ARCHIVED: archived ? '1' : '', TEST_RECEIPT: mode }
    });
    const raw = call(false), reply = JSON.parse(raw);
    assert.match(raw, /^\{"submission":\{[^\n]+?\},"ok":true,/);
    assert.deepEqual(reply.submission, { projectId: 'p1', runId: 'run_self', revision: 2, requestId: 'one', taskId: 't1', phase: 'ready', submittedAt, executions, pendingAcceptance: true, pendingDecision: false });
    assert.deepEqual(reply.result.result.project, { ref: { id: 'p1' }, revision: 2, runId: 'run_self' });
    assert.throws(() => call(true), e => e.status === 1 && !e.stdout && /^[^\n]*read "p1" --task "t1"[^\n]*\n$/.test(e.stderr));
    for (const mode of ['wrong-run', 'wrong-revision']) assert.throws(() => call(false, false, mode), e => e.status === 1 && !e.stdout && /提交回执待核对/.test(e.stderr));
    const archived = JSON.parse(call(false, true));
    assert.deepEqual(archived.submission, { ...reply.submission, pendingAcceptance: false });
    assert.equal(archived.result.result.submitted, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('brief and single-task reads preserve the bridge envelope and omit unrelated state', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'compact-client-')), fixture = path.join(dir, 'orca-fixture.mjs');
  writeFixture(fixture, `import {projectRead, taskRead, briefOverview} from ${JSON.stringify(new URL('../src/cli-projection.mjs', import.meta.url).href)};
const ref={id:'p1',name:'示例',path:'/private/path',repoId:'repo',hostId:'local',workspace:'id:workspace'}, counts={working:2};
const backup={phase:'taking'};
const project={ref, revision:3, runId:'run_project',roles:{design:'codex',code:'codex',review:'codex'},leadAgents:{primary:{agent:'codex'},backup:null}, backup, requests:[], deliveries:[{state:'sent',body:'live'}],
  tasks:[{id:'t1',title:'一',phase:'ready',updatedAt:'today',decisions:[{id:'d',artifactIds:['5'],history:['current']},{id:'closed',answer:null,artifactIds:['2']}],
    acceptance:[{id:'a',status:'pending',artifactIds:['1']},{id:'old',status:'discarded',artifactIds:['2']},{id:'done',status:'passed',artifactIds:['8']}],
    artifacts:['页面','旧文档','说明','图标','页面','页面','参考图','参考图'].map((label,i)=>({id:String(i+1),label,...(i===7&&{expired:true})})),executions:[1,2,3,4]},
    {id:'t2',title:'二',phase:'working',acceptance:[],decisions:[],artifacts:[],executions:[]}],
  events:[{id:'unlinked',source:'workspace',receivedAt:'today',text:'x'.repeat(200)},{id:'linked',taskId:'t1',text:'linked text'}]};
const overview={workspace:{runId:'main',backup},links:['private'],attention:[{title:'待决定',fingerprint:'digest'}],questions:[{id:'msg_1'}],projects:[{ref,counts,revision:3,bound:false,agents:1}]};
const reply = (name, input) => {
if(name==='workspace.overview.brief') return {ok:true,id:'fixture',result:{result:briefOverview(overview)}};
if(name==='project.agent.read' && input.taskId) {
const task=project.tasks.find(t=>t.id===input.taskId);
return task?{ok:true,id:'fixture',result:{result:taskRead(project,task,input.full)}}:{ok:false,error:{message:'找不到任务 '+input.taskId}};
}
if(name==='project.agent.read' && !input.full) return {ok:true,id:'fixture',result:{result:projectRead(project,{backup})}};
return {ok:true,id:'fixture',result:{result:name==='workspace.overview'?overview:name==='workspace.agent'?overview.workspace:name==='project.lead'?{binding:{backup}}:{project,lead:{backup}}}};};
`);
  const call = (...args) => JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(fixture).href, clientScript, ...args],
    { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
  try {
    assert.deepEqual(call('overview', '--brief'), { ok: true, id: 'fixture', result: { result: {
      attention: [{ title: '待决定' }], questions: [{ id: 'msg_1' }], projects: [{ id: 'p1', name: '示例', counts: { working: 2 }, revision: 3, bound: false }]
    } } });
    const full = call('overview').result.result;
    assert.equal(full.workspace.runId, 'main');
    assert.equal(full.attention[0].fingerprint, 'digest');
    const summary = call('read', 'p1').result.result;
    assert.deepEqual(summary.project, { ref:{id:'p1',name:'示例',path:'/private/path',repoId:'repo',hostId:'local',workspace:'id:workspace'}, revision:3,
      runId:'run_project',roles:{design:'codex',code:'codex',review:'codex'},leadAgents:{primary:{agent:'codex'},backup:null},tasks:[
      {id:'t1',title:'一',state:'decision',updatedAt:'today',pendingAcceptance:['a'],pendingDecisions:['d']},
      {id:'t2',title:'二',state:'working',pendingAcceptance:[],pendingDecisions:[]}
    ], events:[{id:'unlinked',source:'workspace',receivedAt:'today',text:'x'.repeat(120)}] });
    assert.equal(summary.hint, undefined);
    const detail = call('read', 'p1', '--task', 't1').result.result;
    assert.equal(detail.revision, 3);
    assert.equal(detail.task.id, 't1');
    assert.deepEqual(detail.task.artifacts.map(a => a.id), ['1','5']);
    assert.equal(detail.task.omittedArtifacts, 6);
    assert.deepEqual(detail.task.executions, [2,3,4]);
    assert.equal(detail.task.omittedExecutions, 1);
    const all = call('read', 'p1', '--task', 't1', '--full').result.result.task;
    assert.deepEqual(all.artifacts.map(a => a.id), ['1','2','3','4','5','6','7','8']);
    assert.deepEqual(all.executions, [1,2,3,4]);
    const read = call('read','p1','--full').result.result;
    for (const binding of [read.project, read.lead, summary.lead, call('overview').result.result.workspace,
      call('main-read').result.result, call('project-lead','p1').result.result.binding]) {
      assert.deepEqual(binding.backup, {phase:'taking'});
    }
    assert.deepEqual(read.project.deliveries, [{state:'sent',body:'live'}]);
    assert.throws(() => call('read', 'p1', '--task', 'absent'), /找不到任务 absent/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('write receipts identify the affected project or message and omit unrelated records', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'write-receipt-'));
  const fixture = path.join(dir, 'host.mjs'), file = path.join(dir, 'request.json');
  writeFixture(fixture, `import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';
cp.execFileSync=(_exe,args)=>'{"ok":true,"result":{"run":{"id":"run_self"}}}';
const reply = () => JSON.parse(process.env.TEST_RECEIPT);
syncBuiltinESMExports();`);
  const call = (command, view, input, stdin = false) => {
    writeFileSync(file, JSON.stringify(input));
    const raw = execFileSync(process.execPath, ['--import', pathToFileURL(fixture).href, clientScript, command, ...(stdin ? [] : [file])], {
      encoding: 'utf8', windowsHide: true, input: JSON.stringify(input),
      env: { ...process.env, ORCA_AGENT_SESSION_ID: 'test', TEST_RECEIPT: JSON.stringify({ ok: true, result: { result: view } }) }
    });
    assert.doesNotMatch(raw, /private-marker/);
    return JSON.parse(raw).result.result;
  };
  try {
    const project = { ref: { id: 'p1', name: 'Example' }, revision: 3, runId: 'run_self' };
    const session = { handle: 'handle' };
    const view = { project: { ...project, tasks: ['private-marker'] }, projects: ['private-marker'], lead: { session } };
    const base = { project, projectId: 'p1', revision: 3 };
    const request = { projectId: 'p1', requestId: 'req', token: 'fixture' };
    for (const op of ['bind', 'project-lead-bind', 'restore', 'hide']) {
      view.project.hidden = op === 'hide';
      assert.deepEqual(call(op, view, request, op === 'project-lead-bind'), { ...base, bound: true, hidden: view.project.hidden, session });
    }
    const items = [{ taskId: 't', kind: 'decision', itemId: 'd', answer: 'private-marker' },
      { taskId: 't', kind: 'acceptance', itemId: 'a', result: 'passed' }];
    const statuses = [{ taskId: 't', kind: 'decision', itemId: 'd', status: 'answered' }, { taskId: 't', kind: 'acceptance', itemId: 'a', status: 'passed' }];
    assert.deepEqual(call('feedback', view, { ...request, items }), { ...base, items: statuses });
    const delegated = { ...request, id: 'peer', items };
    for (const state of ['submitted', 'uncertain', 'rejected']) {
      const peerReply = { requestId: request.requestId, state };
      assert.deepEqual(call('feedback', peerReply, delegated), state === 'submitted' ? { ...peerReply, projectId: 'p1', items: statuses } : peerReply);
    }
    const message = call('message', view, request);
    assert.equal(message.revision, 3);
    assert.equal(message.queued, false);
    assert.equal(message.autoLaunch, undefined);
    assert.deepEqual(call('links-send', { revision: 3, peers: [{ id: 'private-marker' }, { id: 'peer', pendingMessages: 0 }] },
      { id: 'peer', requestId: 'req' }, true), { id: 'peer', requestId: 'req', revision: 3, pendingMessages: 0 });
    const task = { id: 't', contextId: 'c', status: { state: 'TASK_STATE_COMPLETED' }, history: ['private-marker'] };
    const a2a = { revision: 6, entries: [{ id: 'req', direction: 'outgoing', task }, { id: 'in', direction: 'incoming', replyId: 'req', task: { ...task, id: 'in' } }] };
    for (const op of ['connection-send', 'connection-reply']) {
      assert.deepEqual(call(op, { a2a }, { requestId: 'req', id: 'in' }, true),
        { revision: 6, requestId: 'req', taskId: op === 'connection-send' ? 't' : 'in', contextId: 'c', state: 'TASK_STATE_COMPLETED' });
    }
    // Compact receipts returned directly by the Worker pass through without requiring full snapshots.
    assert.deepEqual(call('bind', { projectId: 'p1', revision: 3, bound: true, hidden: false, session }, request),
      { projectId: 'p1', revision: 3, bound: true, hidden: false, session });
    assert.deepEqual(call('hide', { projectId: 'p1', revision: 4, bound: true, hidden: true }, request),
      { projectId: 'p1', revision: 4, bound: true, hidden: true });
    assert.deepEqual(call('feedback', { projectId: 'p1', revision: 4 }, { ...request, items }),
      { projectId: 'p1', revision: 4, items: statuses });
    assert.deepEqual(call('links-send', { id: 'peer', requestId: 'req', revision: 3, pendingMessages: 0 }, { id: 'peer', requestId: 'req' }, true),
      { id: 'peer', requestId: 'req', revision: 3, pendingMessages: 0 });
    assert.deepEqual(call('feishu-reply', { eventId: 'event', requestId: 'req', revision: 4, state: 'sent' }, { eventId: 'event', requestId: 'req' }),
      { eventId: 'event', requestId: 'req', revision: 4, state: 'sent' });
    for (const op of ['connection-send', 'connection-reply']) {
      const compact = { requestId: 'req', revision: 6, taskId: 't', contextId: 'c', state: 'TASK_STATE_COMPLETED' };
      assert.deepEqual(call(op, compact, { requestId: 'req', id: 'in' }, true), compact);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the bridge explains approval and reload errors while keeping unrelated validation errors', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'client-reload-'));
  const fixture = path.join(dir, 'orca-fixture.mjs');
  writeFixture(fixture, 'const reply = () => JSON.parse(process.env.FIXTURE_REPLY);');
  const run = error => execFileSync(process.execPath, ['--import', pathToFileURL(fixture).href, clientScript, 'overview'],
    { encoding: 'utf8', windowsHide: true, stdio: ['ignore','pipe','pipe'], env: { ...process.env, FIXTURE_REPLY: JSON.stringify({ok:false,error}) } });
  try {
    for (const error of [
      {code:'approval_required'},
      {code:'invalid_argument',message:'local.project-coordinator is not approved and enabled, so its worker cannot run.'},
      {code:'plugin_request_failed',data:{requestCode:'unavailable'}}
    ]) assert.throws(() => run(error), /插件正在重载或等待批准/);
    assert.throws(() => run({code:'invalid_argument',message:'the caller used malformed JSON'}), /the caller used malformed JSON/);
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

test('release-layout CLI requests worker projections once and preserves receipt fields without fallback', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'compact-release-')), fixture = path.join(dir, 'host.mjs');
  const packaged = path.join(dir, 'package'), scripts = path.join(packaged, 'coordinator/scripts');
  mkdirSync(scripts, { recursive: true });
  for (const name of ['client', 'cli-bridge', 'orca-cli', 'main-role-card']) cpSync(new URL(`./${name}.mjs`, import.meta.url), path.join(scripts, `${name}.mjs`));
  writeFileSync(path.join(packaged, 'setup.mjs'), '');
  writeFileSync(path.join(packaged, 'orca-plugin.json'), '{"version":"0.0.0"}');
  const log = path.join(dir, 'calls.json'), file = path.join(dir, 'message.json');
  const request = { projectId: 'p1', requestId: 'same-payload', runId: 'run_main', text: '原话' };
  writeFileSync(file, JSON.stringify(request));
  writeFixture(fixture, `import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {projectRead, taskRead, briefOverview, messageReceipt} from ${JSON.stringify(new URL('../src/cli-projection.mjs', import.meta.url).href)};
const calls=[], project={ref:{id:'p1',name:'示例'},revision:3,runId:'run_project',roles:{},events:[],tasks:[{id:'t1',decisions:[],acceptance:[],artifacts:[],executions:[]} ]};
const overview={workspace:{},attention:[{title:'决定',fingerprint:'digest'}],projects:[{ref:project.ref,counts:{working:1},revision:3,bound:true}]};
const reply=(name,input)=>{
calls.push({name,input}); writeFileSync(${JSON.stringify(log)},JSON.stringify(calls));
if (name.startsWith('workspace.message')) assert.deepEqual(input, ${JSON.stringify(request)});
if (process.env.TEST_MODE==='uncertain') return {ok:false,error:{code:'plugin_request_failed',message:'通知结果待核对'}};
if (process.env.TEST_MODE==='rejected') return {ok:false,error:{code:'invalid_request',message:'未知的 AgentBoat 请求'}};
const result=name==='workspace.overview.brief'?briefOverview(overview):name==='workspace.overview'?overview:
name==='project.agent.read'?(input.taskId?taskRead(project,project.tasks[0],input.full):input.full?{project}:projectRead(project,{})):name==='workspace.message.receipt'?messageReceipt(project):{project};
if (process.env.TEST_MODE==='native') result.nativeMail={sourceId:'workspace-agent:source',runId:'run_project',messageId:'msg_native',uncertain:false};
if (process.env.TEST_MODE==='native-unknown') result.nativeMail={sourceId:'workspace-agent:source',runId:'run_project',requestId:'12345678-1234-1234-1234-123456789abc',uncertain:true};
return {ok:true,id:'receipt',result:{pluginKey:'alayaella.agentboat',name,result}};
};`);
  const call = (mode, ...args) => {
    const raw = execFileSync(process.execPath, ['--import', pathToFileURL(fixture).href, path.join(scripts, 'client.mjs'), ...args],
      { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TEST_MODE: mode } });
    return JSON.parse(raw);
  };
  try {
    for (const args of [['read','p1'], ['read','p1','--full'], ['read','p1','--task','t1'], ['read','p1','--task','t1','--full'], ['overview','--brief'], ['message',file]]) {
      const compact = call('compact', ...args), compactCalls = JSON.parse(readFileSync(log));
      assert.equal(compactCalls.length, 1);
      assert.equal(compact.id, 'receipt');
      assert.equal(compact.result.pluginKey, 'alayaella.agentboat');
      if (args[0] === 'message') assert.deepEqual(compactCalls[0].input, request);
      if (args[0] === 'read') {
        assert.equal(compactCalls[0].name, 'project.agent.read');
        assert.equal(compactCalls[0].input.full, args.includes('--full'));
      }
    }
    assert.deepEqual(call('native', 'message', file).result.result.nativeMail,
      {sourceId:'workspace-agent:source',runId:'run_project',messageId:'msg_native',uncertain:false});
    assert.equal(call('native-unknown', 'message', file).result.result.nativeMail.uncertain,true);
    assert.equal(JSON.parse(readFileSync(log)).length,1);
    assert.throws(() => call('uncertain', 'message', file), /通知结果待核对/);
    assert.equal(JSON.parse(readFileSync(log)).length, 1);
    assert.throws(() => call('rejected', 'message', file), /未知的 AgentBoat 请求/);
    assert.equal(JSON.parse(readFileSync(log)).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('兜底命令在目标会话自动建 Run、读取一次绑定并回传，无需手工输入身份', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentboat-auto-'));
  const fixture = path.join(dir, 'orca-fixture.mjs');
  writeFixture(fixture, `import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
let created = 0, reads = 0;
cp.execFileSync = (_, args) => {
  if (args.includes('--from')) throw Error('cannot declare chat');
  if (args[1] === 'run-create') created++;
  else if (args[1] !== 'run-current') throw Error('unexpected operation');
  return JSON.stringify({ok:true,result:{run:{id:'run_auto'}}});
};
const reply = (name, input) => {
  if (input.operation === 'bind') return {ok:true, created, reads, name, input};
  reads++;
  const binding = { revision:7, takeover:{target:{handle:'orca_session_id:self'}} };
  return {ok:true,result:{result:name === 'project.lead' ? {binding} : binding}};
};
syncBuiltinESMExports();`);
  try {
    for (const project of [true, false]) {
      const token = 'A'.repeat(43);
      const args = project ? ['project-lead-bind', '--auto', 'p1', token] : ['main-bind', '--auto', token];
      const { created, reads, name, input } = JSON.parse(execFileSync(process.execPath,
        ['--import', pathToFileURL(fixture).href, clientScript, ...args],
        { encoding:'utf8', windowsHide:true, env:{ ...process.env, ORCA_AGENT_SESSION_ID:'self' } }));
      assert.equal(created, 1); assert.equal(reads, 1);
      assert.equal(name, project ? 'project.bind' : 'workspace.agent');
      assert.equal(input.projectId, project ? 'p1' : undefined);
      assert.equal(input.revision, 7); assert.equal(input.token, token);
      assert.equal(input.runId, 'run_auto'); assert.equal(input.currentRunId, 'run_auto');
      assert.equal(input.caller, 'orca_session_id:self'); assert.ok(input.requestId);
    }
  } finally { rmSync(dir, { recursive:true, force:true, maxRetries:3 }); }
});
