import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientPath, roleRegistryPath } from '../../coordinator/scripts/orca-cli.mjs';

test('Claude role hooks scope actions by Orca identity and fail open', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'agentboat-hook-')), main = path.join(temp, 'main'),
    project = path.join(temp, 'project'), home = path.join(temp, 'home'), transcript = path.join(temp, 'transcript.jsonl');
  const env = { ...process.env, ORCA_USER_DATA_PATH: temp, AGENTBOAT_HOME: home, TEMP: temp, NODE_OPTIONS: '' };
  const registry = roleRegistryPath(process.platform, env);
  const sessions = {
    'orca_session_id:10000000-0000-4000-9000-000000000001': { role: 'workspace-main', directory: main, bot: true },
    'orca_session_id:10000000-0000-4000-9000-000000000002': { role: 'workspace-main', directory: main },
    'orca_session_id:claude_workspace': { role: 'workspace-main', directory: main, summary: '工作间待处理 1 组' },
    'orca_session_id:claude_project': { role: 'project-lead', projectId: 'p1', runId: 'run_fixture', summary: '待验收 1 项' },
    'orca_session_id:codex_workspace': { role: 'workspace-main', directory: main, summary: '工作间待处理 1 组' },
    'orca_session_id:codex_project': { role: 'project-lead', projectId: 'p1', runId: 'run_fixture', summary: '待验收 1 项' },
    'orca_session_id:10000000-0000-4000-9000-000000000003': { role: 'project-lead', agent: 'antigravity', projectId: 'p1', runId: 'run_fixture' },
    'orca_session_id:10000000-0000-4000-9000-000000000004': { role: 'project-lead', agent: 'antigravity', projectId: 'p1', runId: 'run_fixture', standby: true }
  };
  const hook = fileURLToPath(new URL('./hook.mjs', import.meta.url));
  const run = (id, input, flags = id.startsWith('codex_') ? ['--codex'] : []) => {
    const p = spawnSync(process.execPath, [hook, ...flags], { encoding: 'utf8', input: typeof input === 'string' ? input : JSON.stringify({ cwd: main, ...input }),
      env: { ...env, ORCA_AGENT_SESSION_ID: id }, windowsHide: true });
    assert.equal(p.status, 0, p.stderr);
    return { decision: p.stdout ? JSON.parse(p.stdout) : null, stderr: p.stderr };
  };
  const pre = (tool, input, id = 'claude_workspace', extra = {}) => run(id, { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, ...extra }).decision?.hookSpecificOutput?.permissionDecision;
  const cmd = (command, tool = 'Bash') => pre(tool, { command });
  const stop = (active = false, id = 'claude_project') => run(id, { hook_event_name: 'Stop', transcript_path: transcript, stop_hook_active: active }).decision?.decision;
  const user = text => ({ type: 'user', message: { role: 'user', content: text } });
  const done = { ...user('──── From: WORKER (worker_1) (worker_done) ────\nSubject: fixture'),
    uuid: 'fixture-message-uuid', turnOrigin: 'sdk', promptSource: 'sdk', turnPosition: { promptIndex: 0, turnIndex: 18 } };
  const client = clientPath.replaceAll('\\', '/');
  const assistant = (id, command) => ({ type: 'assistant', cwd: main, message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', id, input: { command } }] } });
  const result = (id, content, is_error = false) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error, content }] } });
  const setTranscript = (...rows) => writeFileSync(transcript, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const receipt = (phase, projectId = 'p1', pendingAcceptance = phase === 'ready', pendingDecision = false) => JSON.stringify({
    submission: { projectId, runId: 'run_fixture', revision: 2, requestId: 'request', taskId: 't1', phase, pendingAcceptance, pendingDecision, submittedAt: '2026-11-19T00:01:00.000Z', executions: [] }, ok: true,
    result: { result: { projectId, revision: 2, project: { ref: { id: projectId }, revision: 2, runId: 'run_fixture' } } }
  });
  try {
    for (const dir of [main, project, path.join(home, 'memory'), path.dirname(registry)]) mkdirSync(dir, { recursive: true });
    assert.equal(run('claude_workspace', '{}').stderr.trim().split('\n').length, 1);
    assert.equal(run('claude_workspace', '{}').decision, null);
    writeFileSync(registry, 'broken');
    assert.equal(run('claude_workspace', '{}').decision, null);
    writeFileSync(registry, JSON.stringify({ version: 1, sessions }));
    for (const command of ['orca automations list', 'orca bot reply', 'orca computer list-apps',
      'orca bot item add --title test --for bot:other', 'orca bot item set 1 --status needs-you --environment remote',
      'orca bot item list --bot other', 'orca bot item add --title test --chat elsewhere', 'orca bot item set 1 --file profile.json']) {
      assert.equal(pre('Bash', { command }, '10000000-0000-4000-9000-000000000001'), 'deny');
      assert.equal(pre('Bash', { command }, '10000000-0000-4000-9000-000000000002'), undefined);
    }
    for (const command of ['orca bot item list --here --json', 'orca bot item show 1 --json',
      'orca bot item add --title decision --done-means answered --json', 'orca bot item set 1 --status needs-you --ask "选择哪项?" --json']) {
      assert.equal(pre('Bash', { command }, '10000000-0000-4000-9000-000000000001'), undefined);
      assert.equal(pre('Bash', { command }, 'codex_workspace'), undefined);
    }
    for (const source of ['startup', 'resume', 'compact', 'clear']) {
      const session = id => run(id, { hook_event_name: 'SessionStart', source }).decision?.hookSpecificOutput?.additionalContext;
      assert.match(session('claude_workspace'), /工作间管理员.*同一待验收或待决定沿用原事项[\s\S]+工作间待处理 1 组/);
      assert.match(session('claude_project'), /项目管理员.*等待已有事项的后续任务沿用原项[\s\S]+待验收 1 项/);
      assert.equal(session('claude_worker'), undefined);
    }
    const redirect = run('claude_workspace', { hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command: 'npm run build' } }).decision.hookSpecificOutput;
    assert.equal(redirect.permissionDecision, 'deny');
    assert.match(redirect.permissionDecisionReason, /核对项目身份.*client\.mjs message.*项目主会话安排执行/);
    assert.doesNotMatch(redirect.permissionDecisionReason, /dispatch|worker-start/);
    const ordinary = '请继续补上这个设置的保存提示';
    const prompt = { hook_event_name: 'UserPromptSubmit', prompt: ordinary };
    const codexContext = run('codex_project', prompt).decision.hookSpecificOutput.additionalContext;
    assert.match(codexContext, /用户原话.*原任务.*submit.*返修沿用原验收编号/);
    assert.match(codexContext, /无需触发词[\s\S]+submit[\s\S]+run-current 核对 Run run_fixture[\s\S]+read p1/);
    assert.match(codexContext, /禁用 Computer Use.*按实际差异归并.*后续任务沿用原项.*回复原问题[\s\S]+先读 \$orca-project-coordinator/);
    assert.equal(run('codex_ordinary', prompt).decision, null);
    assert.equal(run('codex_project', { ...prompt, agent_id: 'worker' }).decision, null);
    const resume = run('codex_project', { hook_event_name: 'SessionStart', source: 'resume' }).decision.hookSpecificOutput.additionalContext;
    assert.match(resume, /沿用已有 Run[\s\S]+待验收 1 项/);
    const agyContext = (id, invocationNum) => run('10000000-0000-4000-9000-00000000000' + id,
      { invocationNum, lastUserInput: ordinary }, ['--antigravity']).decision.injectSteps?.[0].systemMessage.systemMessage;
    assert.equal(agyContext(3, 0), codexContext);
    assert.equal(agyContext(3, 1), undefined);
    assert.match(agyContext(4, 0), /当前待命/);
    assert.equal(agyContext(5, 0), undefined);
    assert.equal(run('claude_workspace', 'bad input').decision, null);
    assert.equal(pre('Write', { file_path: path.join(main, 'new/subfile.txt') }), undefined);
    assert.equal(pre('Edit', { file_path: path.join(home, 'memory/log.md') }), undefined);
    for (const file_path of ['memory/.git/config', '.ClAuDe/settings.json', '.CODEX\\config.toml', 'nested/../.git/config', '.git']) {
      assert.equal(pre('Write', { file_path }), 'deny', file_path);
    }
    mkdirSync(path.join(main, '.git'));
    symlinkSync(path.join(main, '.git'), path.join(main, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(pre('Edit', { file_path: 'alias/config' }), 'deny');
    assert.equal(pre('Edit', { file_path: '.gitignore' }), undefined);
    for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
      const item = { [tool === 'NotebookEdit' ? 'notebook_path' : 'file_path']: path.join(project, 'code.txt') };
      assert.equal(pre(tool, item), 'deny', tool);
      assert.equal(pre(tool, item, 'claude_project'), undefined);
      assert.equal(pre(tool, item, 'claude_worker'), undefined);
      assert.equal(pre(tool, item, 'claude_workspace', { agent_id: 'native-subagent' }), undefined);
    }
    symlinkSync(project, path.join(main, 'shortcut'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(pre('Write', { file_path: path.join(main, 'shortcut/new.txt') }), 'deny');

    for (const command of ['ls', 'rg --line-number todo', 'find . -name "*.md" -print', 'orca orchestration check --json',
      'orca orchestration worker-start --spec "execute delegated work"', 'git status --short', 'git log --oneline',
      'node "' + client + '" overview', 'node "' + client + '" message input.json', 'node "' + client + '" main-bind < input.json',
      "printf '%s' '{\"text\":\"message\"}' | node \"" + client + '" links-send',
      'git -C "' + path.join(home, 'memory').replaceAll('\\', '/') + '" add notes.md',
      'git -C "' + path.join(home, 'memory').replaceAll('\\', '/') + '" commit -m "notes"']) assert.equal(cmd(command), undefined, command);
    for (const command of ['npm run build', 'node -e "42"', 'node ./outside.mjs', 'orca terminal send --text "npm run build"', 'find . -delete',
      'rg --pre=sh todo', 'git diff --output=save.txt', 'git -C "' + project.replaceAll('\\', '/') + '" add code.txt',
      'ls && npm run build', 'ls; npm run build', 'ls | npm run build', 'cat "$(command)"']) assert.equal(cmd(command), 'deny', command);
    for (const command of ['Get-ChildItem -LiteralPath .', 'Get-Content -Raw input.json | node "' + client + '" main-bind',
      'git -C "$env:AGENTBOAT_HOME/memory" add notes.md', "'{\"text\":\"note\"}' | node \"" + client + '" links-send']) assert.equal(cmd(command, 'PowerShell'), undefined, command);
    for (const command of ['Set-Content code.txt "write"', 'Get-Content input.txt; Set-Content code.txt new',
      'Get-Content "$(Invoke-Expression code)"', 'Get-ChildItem | Remove-Item']) assert.equal(cmd(command, 'PowerShell'), 'deny', command);
    const overview = 'node "' + client + '" overview --brief';
    const outside = fileURLToPath(new URL('../', import.meta.url)).replaceAll('\\', '/');
    const scratch = path.join(outside, 'fake-scratch');
    for (const command of [overview + ' | grep pending | head -n 2 > overview.txt',
      overview + " | jq -r '.projects[] | .name' >> overview.txt",
      overview + ' | grep "literal | < > & ;" > "' + path.join(temp, 'out.txt').replaceAll('\\', '/') + '"',
      overview + ' > "$AGENTBOAT_HOME/overview.json"',
      'orca orchestration reply --id msg_test --body "引号 \\" 和 | ; > < &"']) assert.equal(cmd(command), undefined, command);
    for (const command of [overview + " | jq 'system(\"npm run build\")'", overview + " | jq -nf filter.jq",
      overview + " | jq 'include \"remote\"; .'", overview + ' | rg --pre cmd', overview + ' | head | tee output.txt',
      overview + ' > "' + outside + 'out.txt"', overview + ' > ../elsewhere.txt', overview + ' > file.txt 2>&1',
      overview + ' > "$(command)"', overview + ' 2> output.txt', overview + ' | | head',
      'orca orchestration reply --id msg_test --body "没闭合 | head']) assert.equal(cmd(command), 'deny', command);
    assert.equal(cmd(overview + ' | ConvertFrom-Json | Select-Object result | Select-String "data >" >> "$env:AGENTBOAT_HOME/out.txt"', 'PowerShell'), undefined);
    assert.equal(cmd(overview + ' | findstr "pending" > overview.txt', 'PowerShell'), undefined);
    assert.equal(cmd(overview + ' > "$env:TEMP/overview.txt"', 'PowerShell'), undefined);
    assert.equal(cmd("orca orchestration reply --id msg_test --body '正文 ''括号'' 仍是 “资料” | ; > < &'", 'PowerShell'), undefined);
    assert.equal(cmd(overview + ' | Select-Object @{Expression={Set-Content . write}}', 'PowerShell'), 'deny');
    assert.equal(cmd(overview + ' > "C:/a/*/elsewhere.txt"', 'PowerShell'), 'deny');
    assert.equal(pre('Bash', { command: overview + ' > "' + path.join(scratch, 'out.txt').replaceAll('\\', '/') + '"' }, 'claude_workspace', { scratchpad_dir: scratch }), undefined);
    const send = 'orca orchestration send --subject "hook fixture" --body ';
    for (const tool of ['Bash', 'PowerShell']) {
      for (const quote of ["'", '"']) for (const body of [
        '请核对示例任务\n见 orca orchestration reply、node -e 和 overview --brief。',
        '示例反馈\r\nnode client.mjs main-read | node -e ...\n2>&1 | head -2；重定向 > D:/Example/x.json',
        'client.mjs main-read 的输出交给 node -e 解析\norca orchestration reply 后面接 head'
      ]) assert.equal(cmd(send + quote + body + quote, tool), undefined);
      assert.equal(cmd(send + '"正文\n没有封口', tool), 'deny');
      assert.equal(cmd(send + "'正文\n没有封口", tool), 'deny');
      assert.equal(cmd(send + '"正文\n$(echo outside)"', tool), 'deny');
      assert.equal(cmd(send + '"正文"\nnode -e "42"', tool), 'deny');
    }
    assert.equal(cmd(send + '"正文\n`echo outside`"'), 'deny');
    assert.equal(cmd(send + '"正文\n$AGENTBOAT_HOME/memory"'), 'deny');
    assert.equal(cmd(send + '"路径 D:\\Example\n正文"'), undefined);
    assert.equal(cmd('for id in msg_example; do orca orchestration reply --id $id --body "回复"; done'), 'deny');
    symlinkSync(outside, path.join(main, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(cmd(overview + ' > outside/out.txt'), 'deny');
    assert.equal(cmd('npm run build', 'Monitor'), 'deny');
    for (const command of ['orca plugin list --json', 'orca plugin logs local.project-coordinator', 'orca plugin update alayaella.agentboat', 'orca plugin update alayaella.agentboat --json']) {
      assert.equal(cmd(command), undefined);
      assert.equal(pre('Bash', { command }, 'codex_workspace'), undefined);
    }
    for (const command of ['orca plugin update alayaella.agentboat --approve', 'orca plugin update other.plugin',
      'orca plugin update alayaella.agentboat --json --approve', 'orca plugin uninstall alayaella.agentboat',
      'orca plugin install .', 'orca plugin enable local.project-coordinator'])
      assert.equal(pre('Bash', { command }, 'codex_workspace'), 'deny');

    assert.match(run('codex_workspace', { hook_event_name: 'SessionStart', source: 'startup', transcript_path: transcript, session_id: 'native-fixture' }).decision.hookSpecificOutput.additionalContext, /工作间管理员/);
    assert.equal(run('codex_worker', { hook_event_name: 'SessionStart' }).decision, null);
    assert.equal(pre('Bash', { command: 'npm run build' }, 'codex_workspace'), 'deny');
    assert.equal(pre('Bash', { command: 'npm run build' }, 'codex_project'), undefined);
    assert.equal(pre('Bash', { command: 'npm run build' }, 'codex_worker'), undefined);
    const patch = (...instructions) => ({ command: ['*** Begin Patch', ...instructions, '*** End Patch'].join('\n') });
    assert.equal(pre('apply_patch', patch('*** Add File: ok.txt', '+ok'), 'codex_workspace'), undefined);
    assert.equal(pre('apply_patch', patch('*** Delete File: ' + path.join(project, 'no.txt')), 'codex_workspace'), 'deny');
    assert.equal(pre('apply_patch', patch('*** Update File: ok.txt', '*** Move to: ' + path.join(project, 'no.txt'), '@@', '-a', '+b'), 'codex_workspace'), 'deny');
    assert.equal(pre('apply_patch', patch('*** Delete File: ' + path.join(project, 'no.txt')), 'codex_worker'), undefined);

    setTranscript(user('normal message with worker_done mentioned'));
    assert.equal(stop(), undefined);
    setTranscript(done);
    assert.equal(stop(), 'block');
    assert.equal(stop(true), undefined);
    assert.equal(stop(false, 'claude_workspace'), undefined);
    assert.equal(stop(false, 'claude_worker'), undefined);
    const submit = assistant('call', 'node "' + client + '" submit input.json');
    for (const reply of [receipt('ready', 'p2'), '{"ok":false}', '提交回执待核对，请用 read "p1" --task "t1" 核对。']) {
      setTranscript(done, submit, result('call', reply));
      assert.equal(stop(), 'block');
    }
    setTranscript(done, submit, result('call', receipt('ready'), true));
    assert.equal(stop(), 'block');
    setTranscript(done, submit, result('call', '{"submission":{incomplete},"ok":true}'));
    assert.equal(stop(), 'block');
    setTranscript(done, submit, result('call', receipt('ready')));
    assert.equal(stop(), undefined);
    setTranscript(done, submit, result('call', 'Exit code 0\n' + receipt('completed').split(',"result":')[0] + ',"result":{... truncated ...'));
    assert.equal(stop(), undefined);
    setTranscript(done, submit, result('call', receipt('ready')), { ...done, uuid: 'new-message-uuid' });
    assert.equal(stop(), 'block');
    setTranscript(done, user('new turn'));
    assert.equal(stop(), undefined, 'legacy notifications do not block a later owner turn');
    const legacyDispatch = { ...done, message: { ...done.message, content: done.message.content.replace('(worker_1)', '(dispatch:ctx_legacy)') } };
    setTranscript(legacyDispatch, user('next owner turn'));
    assert.equal(stop(), undefined, 'old Dispatch-only mail remains reviewable without blocking the next turn');
    const check = assistant('check', 'orca orchestration check --json');
    const checked = (id = 'msg_done') => result('check', JSON.stringify({ ok: true, result: { messages: [{ id, type: 'worker_done' }] } }));
    setTranscript(user('check'), check, checked());
    assert.equal(stop(), 'block');
    const composite = { ...assistant('compound', `receipt=receipt.json; node "${client}" submit "$receipt" | head -1`), uuid: 'assistant-message-uuid' };
    const compoundOutput = { ...result('compound', 'summary: ' + receipt('working') + '\nfinished'), uuid: 'tool-message-uuid', sourceToolAssistantUUID: composite.uuid, toolUseResult: { stdout: receipt('working'), stderr: '', interrupted: false } };
    const injected = { ...done, type: 'system', isMeta: true, messageId: 'msg_done' };
    setTranscript(injected, composite, compoundOutput, { type: 'api-request-blob', message: done.message, hash: 'cached mirror' }, check, checked());
    assert.equal(stop(), undefined);
    setTranscript(injected, composite, compoundOutput, check, checked('msg_new_done'));
    assert.equal(stop(), 'block');
    setTranscript(done, composite, compoundOutput, done);
    assert.equal(stop(), undefined);
    setTranscript(user('──── From: Worker (dispatch:fixture) (status) ────\n引用之前的消息：\n' + done.message.content));
    assert.equal(stop(), undefined);
    const question = (id = 'msg_owner', body = '请主人在浏览器登录面板。') => user(
      `──── From: Worker (dispatch:fixture) (question) ────\nSubject: Question\n\n${body}\n\n[Reply: orca orchestration reply --id ${id} --body "..."]`);
    setTranscript(question('msg_code', '测试文件放在哪？'));
    assert.equal(stop(), undefined);
    setTranscript(question());
    assert.match(run('claude_project', { hook_event_name: 'Stop', transcript_path: transcript }).decision.reason,
      /先用 read.*orca orchestration reply.*沿用原项.*另做操作时，用 submit/);
    assert.equal(stop(true), undefined);
    for (const [reply, blocked] of [[receipt('working'), true], [receipt('blocked', 'p2'), true],
      [receipt('blocked'), false], [receipt('working', 'p1', false, true), false]]) {
      setTranscript(question(), submit, result('call', reply));
      assert.equal(stop(), blocked ? 'block' : undefined);
    }
    const reply = (id = 'msg_owner', body = '--body "处理好了 | > ;"') => assistant('reply', `orca orchestration reply --id ${id} ${body} --json`);
    const accepted = '{"ok":true,"result":{"messageId":"msg_reply_receipt"}}';
    for (const [kind, reference] of [['验收', 'car-render / check-render（第 1 版）'], ['决定', 'choose-style / style']]) {
      const awaiting = question('msg_owner', `请主人处理${kind}后继续。`);
      setTranscript(awaiting, submit, result('call', receipt('paused')));
      assert.equal(stop(), 'block');
      setTranscript(awaiting, submit, result('call', receipt('paused')),
        reply('msg_owner', `--body "等待原${kind} ${reference} 处理后继续。"`), result('reply', accepted));
      assert.equal(stop(), undefined);
    }
    for (const [id, output, failed, blocked] of [['msg_wrong', accepted, false, true], ['msg_owner', '{"ok":false}', false, true],
      ['msg_owner', accepted, true, true], ['msg_owner', accepted, false, false], ['msg_owner', 'Replied msg_reply_receipt', false, false]]) {
      setTranscript(question(), reply(id), result('reply', output, failed));
      assert.equal(stop(), blocked ? 'block' : undefined);
    }
    for (const [args, expected] of [['--body-file "long reply.txt"', undefined], ['--body-file -', undefined],
      ['--body "重试" --retry-request req_fixture', undefined], ['--body-file - --unknown value', 'block']]) {
      setTranscript(question(), reply('msg_owner', args), result('reply', accepted));
      assert.equal(stop(), expected, args);
    }
    setTranscript(question(), question('msg_second'), reply(), result('reply', accepted));
    assert.equal(stop(), 'block');
    const business = question('msg_business', '[业务决定] 选择发布顺序？');
    const registered = (questionId, runId = 'run_fixture') => JSON.stringify({ submission: {
      projectId: 'p1', runId, requestId: 'register', taskId: 'work', phase: 'working', pendingDecision: true, decisionQuestionIds: [questionId]
    }, ok: true });
    setTranscript(business, submit, result('call', registered('msg_other')));
    assert.equal(stop(), 'block');
    setTranscript(business, submit, result('call', registered('msg_business', 'run_unrelated')));
    assert.equal(stop(), 'block');
    setTranscript(business, submit, result('call', registered('msg_business')), business);
    assert.equal(stop(), undefined);
    setTranscript(business, question(), submit, result('call', registered('msg_business')));
    assert.equal(stop(), 'block');
    setTranscript(question(), done, submit, result('call', receipt('blocked')));
    assert.equal(stop(), undefined);
    setTranscript(user('查看收件箱'), assistant('q', 'orca orchestration check --json'), result('q',
      '{"ok":true,"result":{"messages":[{"id":"msg_owner","type":"question","body":"请主人扫码"}]}}'));
    assert.equal(stop(), 'block');
    const rollout = payload => ({ type: 'response_item', timestamp: '2026-11-19T00:00:00.000Z', payload });
    const codexMail = rollout({ type: 'message', role: 'user', id: 'msg_codex', content: [{ type: 'input_text', text: done.message.content }] });
    const codexCheck = rollout({ type: 'function_call', name: 'exec_command', call_id: 'codex-check', arguments: '{"cmd":"orca orchestration check --json"}' });
    const codexResult = (id, output) => rollout({ type: 'function_call_output', call_id: id, output });
    const report = { type: 'worker_done', id: 'msg_specific', run_id: 'run_fixture', created_at: '2026-11-19T00:00:00.000Z', payload: { taskId: 'orca-task', dispatchId: 'ctx_fixture' } };
    const structuredMail = codexResult('codex-check', JSON.stringify({ ok: true, result: { messages: [report] } }));
    const codexSubmit = rollout({ type: 'function_call', name: 'exec_command', call_id: 'codex-submit', arguments: JSON.stringify({ cmd: 'prefix; node client.mjs submit fixture.json' }) });
    const codexReceipt = (taskId, submittedAt, phase = 'working') => codexResult('codex-submit', JSON.stringify({ submission: {
      projectId: 'p1', runId: 'run_fixture', revision: 2, requestId: 'req-1', taskId, phase, submittedAt, pendingAcceptance: false, pendingDecision: false,
      executions: [{ runId: 'run_fixture', taskId, dispatchId: 'ctx_fixture', agent: 'codex' }]
    }, ok: true, result: { result: { projectId: 'p1', revision: 2, project: { ref: { id: 'p1' }, revision: 2, runId: 'run_fixture' } } } }));
    setTranscript(codexMail);
    assert.equal(stop(false, 'codex_project'), 'block');
    setTranscript(codexCheck, structuredMail, codexSubmit, codexReceipt('other-task', '2026-11-19T00:01:00.000Z'));
    assert.equal(stop(false, 'codex_project'), 'block');
    setTranscript(codexCheck, structuredMail, codexSubmit, codexReceipt('orca-task', '2026-11-18T23:59:00.000Z'));
    assert.equal(stop(false, 'codex_project'), 'block');
    setTranscript(codexCheck, structuredMail, codexSubmit, codexReceipt('orca-task', '2026-11-19T00:01:00.000Z'));
    assert.equal(stop(false, 'codex_project'), undefined);
    setTranscript(codexCheck, structuredMail, codexSubmit, codexReceipt('other-task', '2026-11-19T00:01:00.000Z', 'blocked'));
    assert.equal(stop(false, 'codex_project'), 'block');
    setTranscript(codexCheck, structuredMail, rollout({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next turn' }] }));
    assert.equal(stop(false, 'codex_project'), 'block', 'identified reports still require their matching registration');
    // Isolated replay of the observed custom_tool_call/input_text shape; all identifiers and paths are fixtures.
    const execInput = command => `text((await tools.exec_command({cmd:${JSON.stringify(command)},"workdir":${JSON.stringify(main)},"max_output_tokens":4500})).output);\n`;
    const execSubmit = rollout({ type: 'custom_tool_call', name: 'exec', status: 'completed', call_id: 'exec-submit',
      input: execInput(`node "${client}" submit fixture.json`) });
    const persisted = JSON.parse(codexReceipt('orca-task', '2026-11-19T00:01:00.000Z').payload.output);
    Object.assign(persisted.result, { pluginKey: 'alayaella.agentboat', name: 'project.agent' });
    const execReceipt = value => rollout({ type: 'custom_tool_call_output', call_id: 'exec-submit', output: [
      { type: 'input_text', text: 'Script completed\nWall time 0.5 seconds\nOutput:\n' },
      { type: 'input_text', text: JSON.stringify(value) }
    ] });
    const replay = (call = execSubmit, output = execReceipt(persisted), ...after) => {
      setTranscript(codexCheck, structuredMail, call, output, ...after);
      return stop(false, 'codex_project');
    };
    assert.equal(replay(), undefined, 'actual single-shell wrapper and complete persisted receipt');
    const upgraded = structuredClone(persisted);
    upgraded.result.name = 'project.agent.submit';
    upgraded.submission.executions[0].submittedAt = upgraded.submission.submittedAt;
    assert.equal(replay(execSubmit, execReceipt(upgraded)), undefined, 'paired client and hook accept the compact handler');
    const progressOnly = structuredClone(upgraded);
    progressOnly.submission.executions = [];
    assert.equal(replay(execSubmit, execReceipt(progressOnly)), 'block', 'same business task progress does not acknowledge A');
    const oldExecution = structuredClone(upgraded);
    oldExecution.submission.executions[0].submittedAt = '2026-11-18T23:59:00.000Z';
    assert.equal(replay(execSubmit, execReceipt(oldExecution)), 'block', 'a newer task timestamp cannot advance a retained execution proof');
    const assignedInput = `const r=await tools.exec_command({cmd:${JSON.stringify(`node "${client}" submit fixture.json`)},max_output_tokens:1600});text(r.output);`;
    const assignedCall = input => rollout({ ...execSubmit.payload, input });
    assert.equal(replay(assignedCall(assignedInput)), undefined, 'literal assignment and output of the same shell result');
    assert.equal(replay(assignedCall(assignedInput.replace('text(r.output)', 'text(other.output)'))), 'block', 'output must use the assigned variable');
    assert.equal(replay(assignedCall(assignedInput.replace('text(r.output)', 'await tools.exec_command({cmd:"other"});text(r.output)'))), 'block', 'a second shell call leaves output provenance ambiguous');
    assert.equal(replay(assignedCall('const r=await tools.exec_command({cmd:command});text(r.output);')), 'block', 'assigned command must be literal');
    const nativeEnvelope = rollout({ type: 'message', role: 'user', id: 'msg_envelope', content: [{ type: 'input_text',
      text: done.message.content + '\n[Payload: {"taskId":"orca-task","dispatchId":"ctx_fixture","outcome":"succeeded"}]' }] });
    setTranscript(nativeEnvelope, execSubmit, execReceipt(persisted));
    assert.equal(stop(false, 'codex_project'), undefined, 'native bracketed payload uses the matching registration');
    const otherDispatch = structuredClone(persisted);
    otherDispatch.submission.executions[0].dispatchId = 'ctx_other';
    setTranscript(nativeEnvelope, execSubmit, execReceipt(otherDispatch));
    assert.equal(stop(false, 'codex_project'), 'block', 'native envelope cannot use another Dispatch registration');
    const patchedSubmit = rollout({ ...execSubmit.payload, input: `text(await tools.apply_patch(${JSON.stringify('*** Begin Patch\n*** Add File: fixture.json\n+{}\n*** End Patch')}));\n` + execSubmit.payload.input });
    const patchedReceipt = execReceipt(persisted);
    patchedReceipt.payload.output.splice(1, 0, { type: 'input_text', text: '{}' });
    assert.equal(replay(patchedSubmit, patchedReceipt), undefined, 'observed patch then submit keeps each output in order');
    const fullResultCall = call => rollout({ ...call.payload,
      input: call.payload.input.replace('text((await tools.exec_command(', 'text(await tools.exec_command(').replace(')).output)', '))') });
    const shellResult = value => ({ chunk_id: 'fixture', wall_time_seconds: 1.03, exit_code: 0, original_token_count: 267, output: JSON.stringify(value) + '\n' });
    const fullResultReceipt = value => execReceipt(shellResult(value));
    assert.equal(replay(fullResultCall(execSubmit), fullResultReceipt(persisted)), undefined, 'literal full exec result is unwrapped after shell completion');
    const patchedFullResult = structuredClone(patchedReceipt);
    patchedFullResult.payload.output.at(-1).text = JSON.stringify(shellResult(upgraded));
    assert.equal(replay(fullResultCall(patchedSubmit), patchedFullResult), undefined, 'literal patch followed by full exec result');
    assert.equal(replay(fullResultCall(execSubmit), fullResultReceipt(progressOnly)), 'block', 'full result progress without executions retains the report');
    assert.equal(replay(execSubmit, fullResultReceipt(persisted)), 'block', 'output-only wrapper cannot claim a full result');
    assert.equal(replay(fullResultCall(execSubmit), execReceipt(persisted)), 'block', 'full result wrapper requires a shell completion proof');
    for (const [label, mutate] of [
      ['missing exit code', value => { delete value.exit_code; }],
      ['nonzero exit code', value => { value.exit_code = 1; }],
      ['string exit code', value => { value.exit_code = '0'; }],
      ['running session', value => { value.session_id = 42; }],
      ['session field', value => { value.session_id = null; }],
      ['explicit shell error', value => { value.error = 'failed'; }],
      ['shell is_error', value => { value.is_error = true; }],
      ['shell isError', value => { value.isError = true; }],
      ['missing output', value => { delete value.output; }],
      ['nonstring output', value => { value.output = persisted; }],
      ['truncated output', value => { value.output = '{"submission":'; }]
    ]) {
      const value = shellResult(persisted);
      mutate(value);
      assert.equal(replay(fullResultCall(execSubmit), execReceipt(value)), 'block', label);
    }
    assert.equal(replay(patchedSubmit, execReceipt(persisted)), 'block', 'missing patch output cannot establish shell output provenance');
    assert.equal(replay(execSubmit, patchedReceipt), 'block', 'unexpected extra output is not a shell receipt');
    const patchReceiptOnly = structuredClone(patchedReceipt);
    patchReceiptOnly.payload.output[1].text = JSON.stringify(persisted);
    patchReceiptOnly.payload.output[2].text = '{}';
    assert.equal(replay(patchedSubmit, patchReceiptOnly), 'block', 'patch output cannot stand in for submit');
    for (const [label, change] of [
      ['similar tool name', { name: 'functions.exec' }], ['other namespace', { namespace: 'other' }],
      ['outer failure', { status: 'failed' }], ['other nested tool', { input: execSubmit.payload.input.replace('tools.exec_command', 'tools.shell_command') }],
      ['arbitrary JS', { input: 'text({});\n' + execSubmit.payload.input }],
      ['assistant text', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: execSubmit.payload.input }] }],
      ['untrusted client', { input: execInput('node other-client.mjs submit fixture.json') }],
      ['read is not submit', { input: execInput(`node "${client}" read p1`) }],
      ['shell compound', { input: execInput(`node "${client}" submit fixture.json; echo fake`) }],
      ['nonliteral arguments', { input: 'text((await tools.exec_command(args)).output);' }]
    ]) {
      const call = rollout({ ...execSubmit.payload, ...change });
      assert.equal(replay(call), 'block', label);
      assert.equal(replay(fullResultCall(call), fullResultReceipt(persisted)), 'block', label + ' with full result');
    }
    for (const [label, change] of [
      ['different call_id', { call_id: 'unrelated' }], ['outer error', { is_error: true }],
      ['failed output status', { status: 'failed' }], ['output nonzero exit', { exit_code: 1 }],
      ['wrong result kind', { type: 'function_call_output', output: JSON.stringify(persisted) }],
      ['null block', { output: [null, execReceipt(persisted).payload.output[1]] }],
      ['failed header', { output: [{ type: 'input_text', text: 'Script failed\nOutput:\n' }, execReceipt(persisted).payload.output[1]] }],
      ['nonzero exit', { output: [{ type: 'input_text', text: 'Process exited with code 1\n' }, execReceipt(persisted).payload.output[1]] }],
      ['untyped string output', { output: JSON.stringify(persisted) }],
      ['truncated receipt', { output: [execReceipt(persisted).payload.output[0], { type: 'input_text', text: '{"submission":' }] }]
    ]) {
      assert.equal(replay(execSubmit, rollout({ ...execReceipt(persisted).payload, ...change })), 'block', label);
      assert.equal(replay(fullResultCall(execSubmit), rollout({ ...fullResultReceipt(persisted).payload, ...change })), 'block', label + ' with full result');
    }
    for (const [label, mutate] of [
      ['failed receipt', value => { value.ok = false; }], ['explicit nonzero exit', value => { value.exit_code = 1; }],
      ['explicit error', value => { value.error = 'failed'; }],
      ['different project', value => { value.submission.projectId = 'p2'; }],
      ['different persisted project', value => { value.result.result.project.ref.id = 'p2'; }],
      ['different Run', value => { value.result.result.project.runId = 'run_other'; }],
      ['different submission Run', value => { value.submission.runId = 'run_other'; }],
      ['missing Run', value => { delete value.result.result.project.runId; }],
      ['missing persistence', value => { delete value.result; }],
      ['different plugin', value => { value.result.pluginKey = 'other'; }],
      ['different operation', value => { value.result.name = 'project.read'; }],
      ['revision mismatch', value => { value.result.result.revision++; }],
      ['missing request', value => { value.submission.requestId = ''; }],
      ['different execution Run', value => { value.submission.executions[0].runId = 'run_other'; }],
      ['different execution task', value => { value.submission.executions[0].taskId = 'other-task'; }],
      ['different execution Dispatch', value => { value.submission.executions[0].dispatchId = 'ctx_other'; }],
      ['missing execution', value => { delete value.submission.executions; }],
      ['invalid execution list', value => { value.submission.executions = {}; }],
      ['before report', value => { value.submission.submittedAt = '2026-11-18T23:59:00.000Z'; }],
      ['missing submission time', value => { delete value.submission.submittedAt; }]
    ]) {
      const value = structuredClone(persisted);
      mutate(value);
      assert.equal(replay(execSubmit, execReceipt(value)), 'block', label);
      assert.equal(replay(fullResultCall(execSubmit), fullResultReceipt(value)), 'block', label + ' with full result');
    }
    const laterReport = { ...report, id: 'msg_later', created_at: '2026-11-19T00:02:00.000Z' };
    assert.equal(replay(execSubmit, execReceipt(persisted), codexResult('codex-check', JSON.stringify({ ok: true, result: { messages: [laterReport] } }))), 'block', 'later report still needs registration');
    const businessTask = structuredClone(persisted);
    businessTask.submission.taskId = 'business-task';
    assert.equal(replay(execSubmit, execReceipt(businessTask)), undefined, 'business task IDs may differ from Orca task IDs');
    const untimedReport = { ...report };
    delete untimedReport.created_at;
    const untimedMail = codexResult('codex-check', JSON.stringify({ ok: true, result: { messages: [untimedReport] } }));
    setTranscript(codexCheck, untimedMail, execSubmit, execReceipt(persisted));
    assert.equal(stop(false, 'codex_project'), undefined, 'same-identity receipt observed after untimed native report');
    setTranscript(execSubmit, execReceipt(persisted), codexCheck, untimedMail);
    assert.equal(stop(false, 'codex_project'), 'block', 'an earlier receipt cannot resolve a later untimed report');
    assert.equal(replay(execSubmit, rollout({ type: 'function_call_output', call_id: 'exec-submit', output: JSON.stringify(persisted) }), execReceipt(persisted)), undefined, 'only the validated custom result can complete the pair');
    assert.equal(replay(execSubmit, { ...execReceipt(persisted), payload: { ...execReceipt(persisted).payload, is_error: true } },
      rollout({ type: 'function_call_output', call_id: 'exec-submit', output: JSON.stringify(persisted) })), 'block', 'failed custom result cannot fall back to direct shell output');
    setTranscript(codexMail);
    assert.equal(stop(true, 'codex_project'), undefined);
    writeFileSync(transcript, 'invalid JSONL');
    assert.equal(stop(), undefined);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
