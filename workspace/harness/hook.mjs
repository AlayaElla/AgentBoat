import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { roleRegistryPath, stableRoot, clientPath, promptClientPath, pluginKey } from '../../coordinator/scripts/orca-cli.mjs';

const workspaceDir = fileURLToPath(new URL('../', import.meta.url));
const agentboatHome = path.resolve(process.env.AGENTBOAT_HOME || path.join(os.homedir(), '.agentboat'));
const rules = {
  writes: new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']),
  shells: new Set(['Bash', 'PowerShell', 'Monitor']),
  reads: new Set(['ls', 'cat', 'head', 'tail', 'rg', 'grep', 'find', 'pwd', 'get-childitem', 'get-content', 'get-location', 'test-path']),
  filters: new Set(['select-string', 'select-object', 'convertfrom-json', 'findstr']),
  jqFlags: new Set(['-c', '--compact-output', '-r', '--raw-output', '-s', '--slurp', '-e', '--exit-status']),
  gitRead: new Set(['status', 'log', 'diff', 'show']),
  gitMemory: new Set(['add', 'commit']),
  find: new Set(['-name', '-iname', '-path', '-ipath', '-type', '-maxdepth', '-mindepth', '-print']),
  computer: new Set(['capabilities', 'list-apps', 'permissions', 'launch-app', 'list-windows', 'get-app-state', 'wait', 'click',
    'perform-secondary-action', 'scroll', 'drag', 'type-text', 'press-key', 'hotkey', 'paste-text', 'set-value']),
  orca: new Set(['status', 'search', 'skills get', 'skills list', 'project list', 'repo list', 'worktree ps', 'worktree list', 'terminal list', 'agent list', 'plugin list', 'plugin logs',
    ...['run-create', 'run-current', 'run-list', 'run-show', 'send', 'check', 'reply', 'inbox', 'task-create', 'task-list', 'task-update', 'worker-start', 'worker-list', 'worker-show', 'worker-read', 'worker-stop', 'worker-release', 'worker-abandon', 'worker-keep-open', 'request-show', 'dispatch-show', 'dispatch', 'ask', 'gate-list', 'gate-resolve'].map(op => 'orchestration ' + op)]),
  scripts: new Map([
    [path.join(workspaceDir, 'workspace.mjs'), new Set(['init', 'templates', 'create', 'remember'])],
    [path.join(workspaceDir, 'project-skills.mjs'), new Set(['validate'])]
  ])
};
const redirect = '工作间管理员先核对项目身份，用 client.mjs message 转达用户原话和要求，由项目主会话安排执行。独立事项按 $agentboat-workspace 办理。';
const stopReason = '先核执行者回报。主人明确需求有可核对成果时，用 submit 在原任务原项登记验收并关联成果。内部步骤只记进展或完成。';
const diagnostic = error => console.error('AgentBoat hook：' + (error.code || error.name || '读取失败'));
const same = (a, b) => path.relative(a, b) === '';
const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
function shellPath(cwd, value, bash) {
  if (process.platform === 'win32' && bash) value = value.replace(/^\/([a-z])\//i, '$1:/');
  return path.resolve(cwd, value);
}

// Resolve through the nearest existing parent, including junction and symlink targets.
function canonical(file) {
  try { lstatSync(file); }
  catch (e) {
    if (e.code !== 'ENOENT' || path.dirname(file) === file) throw e;
    return path.join(canonical(path.dirname(file)), path.basename(file));
  }
  return realpathSync(file);
}
function writeAllowed(input, role) {
  const file = input.tool_name === 'NotebookEdit' ? input.tool_input?.notebook_path : input.tool_input?.file_path;
  return writablePath(input.cwd, file, [role.directory, agentboatHome]);
}
function patchAllowed(input, role) {
  const patch = input.tool_input?.command;
  if (typeof patch !== 'string') return false;
  const lines = patch.trim().split(/\r?\n/);
  if (lines[0] !== '*** Begin Patch' || lines.at(-1) !== '*** End Patch') return false;
  const paths = lines.flatMap(line => {
    const header = /^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/.exec(line.trimStart());
    return header ? [header[1]] : [];
  });
  return !!paths.length && paths.every(file => file === file.trim() && writablePath(input.cwd, file, [role.directory, agentboatHome]));
}
const protectedDirectory = /(?:^|[\\/])\.(?:git|claude|codex)[. ]*(?:[\\/]|$)/i;
function writablePath(cwd, file, roots) {
  if (typeof file !== 'string' || !file || typeof cwd !== 'string' || !path.isAbsolute(cwd) || protectedDirectory.test(file) || file.split(/[\\/]/).includes('..')) return false;
  if (process.platform === 'win32' && (/^\\\\[?.]\\/.test(file) || /^[a-z]:[^/\\]/i.test(file) || file.replace(/^[a-z]:/i, '').includes(':'))) return false;
  let target;
  try { target = canonical(path.resolve(cwd, file)); }
  catch (e) { if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(e.code)) return false; throw e; }
  return !protectedDirectory.test(target) && roots.some(dir => typeof dir === 'string' && path.isAbsolute(dir) && inside(canonical(dir), target));
}

function words(command, bash) {
  const tokens = [];
  const word = bash
    ? /(?:'([^']*)'|"((?:\$(?:AGENTBOAT_HOME|TMPDIR|TEMP|TMP)(?=\/)|\\[^\r\n]|[^"\\$\x60])*)"|([\p{L}\p{N}_\-./:@+=%,]+))/uy
    : /(?:'((?:''|[^'‘’])*)'|"((?:\$env:(?:AGENTBOAT_HOME|TMPDIR|TEMP|TMP)(?=[/\\])|\x60["$\x60]|[^"“”$\x60])*)"|([\p{L}\p{N}_\-./:\\@+=%,]+))/uy;
  if (command.includes('\0')) return;
  let i = 0;
  while (i < command.length) {
    if (/[ \t]/.test(command[i])) { i++; continue; }
    if ('|<>&'.includes(command[i])) {
      const operator = command[i] === '>' && command[i + 1] === '>' ? '>>' : command[i];
      tokens.push({ operator }); i += operator.length; continue;
    }
    word.lastIndex = i;
    const match = word.exec(command);
    if (!match || word.lastIndex < command.length && !/[ \t|<>&]/.test(command[word.lastIndex])) return;
    if (match[3] && /^\d+$/.test(match[3]) && command[word.lastIndex] === '>') return;
    let value = match[1] ?? match[2] ?? match[3];
    if (match[2] !== undefined) {
      const expand = bash ? /\\(["\\$\x60])|\$(AGENTBOAT_HOME|TMPDIR|TEMP|TMP)(?=\/)/g : /\x60(["$\x60])|\$env:(AGENTBOAT_HOME|TMPDIR|TEMP|TMP)(?=[/\\])/g;
      const previous = tokens.at(-1);
      if ([...match[2].matchAll(expand)].some(([, , name]) => name) && previous?.value !== '-C' &&
        !['>', '>>'].includes(previous?.operator)) return;
      value = match[2].replace(expand, (_, literal, name) => literal ?? (process.env[name] || ''));
    }
    else if (!bash && match[1] !== undefined) value = match[1].replaceAll("''", "'");
    tokens.push({ value, literal: match[1] !== undefined });
    i = word.lastIndex;
  }
  return tokens;
}
const nameOf = value => value?.toLowerCase().replace(/\.exe$/, '');
function nodeAllowed(args, cwd, bash) {
  const [script, operation] = args;
  if (!script) return false;
  const requested = shellPath(cwd, script, bash);
  // Resolve only the published entry; arbitrary user-created script aliases stay outside the allowlist.
  const entryRoot = stableRoot();
  const relative = path.relative(entryRoot, requested);
  const file = inside(entryRoot, requested) ? path.resolve(workspaceDir, '..', relative) : requested;
  if (!same(file, requested) && !same(file, canonical(requested))) return false;
  if (same(file, clientPath)) return !!operation && !operation.startsWith('-');
  return [...rules.scripts].some(([entry, operations]) => same(file, entry) && operations.has(operation));
}
function readAllowed(name, args) {
  if (!rules.reads.has(name)) return false;
  if (name === 'find') return args.every(arg => !arg.startsWith('-') || rules.find.has(arg));
  if (name === 'rg') return args.every(arg => !/^--(?:pre|hostname-bin|hyperlink-format)(?:=|$)/.test(arg));
  return true;
}
function commandAllowed(input, role) {
  const bash = input.tool_name !== 'PowerShell', cwd = input.cwd;
  if (typeof input.tool_input?.command !== 'string' || !path.isAbsolute(cwd)) return false;
  const command = input.tool_input.command.trim();
  const update = 'orca plugin update ' + pluginKey;
  if (command === update || command === update + ' --json') return true;
  const here = !bash && /^@'\r?\n([\s\S]*?)\r?\n'@[ \t]*\|[ \t]*([^\r\n]+)$/.exec(command);
  if (here && /(?:^|\r?\n)'@/.test(here[1])) return false;
  const tokens = words(here ? here[2] : command, bash);
  if (!tokens?.length) return false;
  if (here) tokens.unshift({ value: here[1], literal: true }, { operator: '|' });
  if (!bash && tokens[0].operator === '&') tokens.shift();
  const output = tokens.findIndex(t => t.operator === '>' || t.operator === '>>');
  if (output >= 0) {
    const filename = tokens[output + 1]?.value;
    if (output !== tokens.length - 2 || !filename || /[*?\[\]\r\n]/.test(filename) || !writablePath(cwd, bash && process.platform === 'win32' && /^\/[a-z]\//i.test(filename) ? shellPath(cwd, filename, true) : filename,
      [role.directory, agentboatHome, os.tmpdir(), input.scratchpad_dir, process.env.CLAUDE_CODE_TMPDIR])) return false;
    tokens.splice(output);
  }
  const stages = [[]];
  for (const token of tokens) {
    if (token.operator === '|') stages.push([]);
    else stages.at(-1).push(token);
  }
  if (stages.some(stage => !stage.length)) return false;
  const from = stages[0].findIndex(t => t.operator === '<');
  if (from >= 0) {
    const stage = stages[0];
    if (!bash || from !== stage.length - 2 || !stage.at(-1).value || nameOf(stage[0].value) !== 'node') return false;
    stage.splice(from);
  }
  if (stages.some(stage => stage.some(t => t.operator))) return false;
  const [[first, ...args], ...filters] = stages.map(stage => stage.map(t => t.value));
  const name = nameOf(first);
  const nodeInput = filters.length && nameOf(filters[0][0]) === 'node' && nodeAllowed(filters[0].slice(1), cwd, bash);
  if (nodeInput) {
    if (output >= 0 || from >= 0 || !((!bash && args.length === 0 && stages[0][0].literal) ||
      (bash && first === 'printf' && args.length === 2 && args[0] === '%s') || readAllowed(name, args))) return false;
    filters.shift();
  } else if (!primaryAllowed(name, args, cwd, bash)) return false;
  return filters.every(([filter, ...params]) => {
    const name = nameOf(filter);
    if (rules.filters.has(name) || ['head', 'tail', 'grep', 'rg'].includes(name) && readAllowed(name, params)) return true;
    if (name !== 'jq') return false;
    const expression = params.at(-1);
    return !!expression && !expression.startsWith('-') && params.slice(0, -1).every(flag => rules.jqFlags.has(flag)) &&
      !/\b(?:system|include|import|module)\b/.test(expression.replace(/"(?:\\.|[^"\\])*"/g, ''));
  });
}
function primaryAllowed(name, args, cwd, bash) {
  if (name === 'node') return nodeAllowed(args, cwd, bash);
  if (name === 'orca' && args[0] === 'bot' && args[1] === 'create') {
    const options = args.slice(2);
    if (options.at(-1) === '--json') options.pop();
    return options.length === 5 && options[0] === '--offer' && options[1] === '--name' && options[3] === '--purpose' &&
      [options[2], options[4]].every(value => value.trim() && !value.startsWith('-'));
  }
  if (name === 'orca' && args[0] === 'bot') return args[1] === 'item' && ['list', 'show', 'add', 'set'].includes(args[2]) &&
    !args.slice(3).some(arg => /^--(?:for|bot|chat|environment|pairing-code|file)(?:=|$)/.test(arg));
  if (name === 'orca' && args[0] === 'computer') return rules.computer.has(args[1]) &&
    !process.env.ORCA_PAIRING_CODE && (!process.env.ORCA_ENVIRONMENT || process.env.ORCA_ENVIRONMENT === 'local') &&
    !args.slice(2).some(arg => /^--(?:environment|on|pairing-code)(?:=|$)/.test(arg));
  if (name === 'orca') return rules.orca.has(args[0]) || rules.orca.has(args.slice(0, 2).join(' '));
  if (name !== 'git') return readAllowed(name, args);
  const withDirectory = args[0] === '-C' && !!args[1], op = args[withDirectory ? 2 : 0];
  const rest = args.slice(withDirectory ? 3 : 1);
  if (rest.some(arg => /^--(?:output|ext-diff|textconv|exec|config-env)(?:=|$)/.test(arg))) return false;
  if (rules.gitRead.has(op)) return true;
  const memory = canonical(path.join(agentboatHome, 'memory'));
  const directory = withDirectory ? shellPath(cwd, args[1], bash) : cwd;
  return rules.gitMemory.has(op) && same(canonical(directory), memory) && !rest.includes('--no-index');
}

async function context(role, includeSummary = true) {
  if (role.standby) return '当前待命。收到插件的接管、恢复探测或交接通知时，执行通知中的命令。'
  const { readRoleCard } = await import('../../coordinator/scripts/main-role-card.mjs');
  const card = readRoleCard(role.role);
  const guide = role.role === 'workspace-main' ? '先读 $agentboat-workspace。' :
    `执行者按自己的 Task/Dispatch 行动。项目请求先用 orca orchestration run-current 核对 Run ${role.runId}，用 node ${JSON.stringify(promptClientPath())} read ${role.projectId} 核对项目绑定。沿用已有 Run。先读 $orca-project-coordinator，必要时读 ${JSON.stringify(path.join(path.dirname(promptClientPath()), '../skill/orca-project-coordinator/SKILL.md'))}。`;
  const delivery = [
    '同任务合并。同主题连续追问、延伸调研、多阶段交付和返修沿用原任务与原待验收项，禁止逐次拆卡。',
    '调研、方案或提案看成果即拍板时优先挂「待决定」的 artifactIds。严禁同批成果并列挂「待决定」和「待验收」。确需两项放同一任务，由面板合并展示。',
    '唯一完整合稿。同任务文档或报告只交主人一份完整 HTML 或一份完整 Markdown，禁止并列交「1/2、2/2」或多份碎片。',
    'details、question、progress 优先用 Markdown 分点、小标题、行内代码与换行。'
  ].join('\n');
  return [card, guide, delivery, includeSummary && role.summary ? '当前状态（资料）：\n' + role.summary : ''].filter(Boolean).join('\n\n');
}
const workerDone = /^─{4} From: [^\r\n]+ \(worker_done\)(?: ─{4})?\r?$/m;
const isMail = /^─{4} From: [^\r\n]+ \([a-z_]+\)(?: ─{4})?\r?$/m;
function toolText(block) {
  return typeof block.content === 'string' ? block.content : (block.content ?? []).filter(x => x.type === 'text').map(x => x.text).join('\n');
}
function jsonResult(value) {
  try { return JSON.parse(value.slice(value.indexOf('{'))); } catch { return undefined; }
}
function codexRow(row, execCalls, role, cwd) {
  if (row.type !== 'response_item') return;
  let item = row.payload;
  if (['function_call', 'function_call_output'].includes(item?.type) && execCalls.has(item.call_id)) return;
  if (item?.type === 'custom_tool_call') {
    if (typeof item.call_id !== 'string' || !item.call_id) return;
    execCalls.set(item.call_id, null);
    if (item.name !== 'exec' || item.namespace !== undefined || item.status !== 'completed' || item.is_error || item.isError) return;
    // Only the observed literal wrappers establish which shell call produced the output.
    const match = /^(?:text\(await tools\.apply_patch\(("(?:\\.|[^"\\])*")\)\);\s*)?text\((?:\(await tools\.exec_command\((\{[\s\S]*\})\)\)\.output|await tools\.exec_command\((\{[\s\S]*\})\))\);?\s*$/.exec(item.input);
    const assigned = match ? null : /^const\s+([A-Za-z_$][\w$]*)\s*=\s*await\s+tools\.exec_command\(\{\s*cmd\s*:\s*("(?:\\.|[^"\\])*")\s*(?:,\s*max_output_tokens\s*:\s*\d+\s*)?\}\);\s*text\(\1\.output\);?\s*$/.exec(item.input);
    if (!match && !assigned) return;
    let args;
    try {
      if (match?.[1]) JSON.parse(match[1]);
      args = assigned ? { cmd: JSON.parse(assigned[2]) } : JSON.parse((match[2] ?? match[3]).replace(/^(\{\s*)cmd\s*:/, '$1"cmd":'));
    } catch { return; }
    if (typeof args.cmd !== 'string' || args.shell !== undefined || typeof (args.workdir ?? cwd) !== 'string' || !path.isAbsolute(args.workdir ?? cwd)) return;
    const bash = process.platform !== 'win32', tokens = words(args.cmd.trim(), bash);
    if (!bash && tokens?.[0]?.operator === '&') tokens.shift();
    if (!tokens || tokens.some(token => token.operator)) return;
    const values = tokens.map(token => token.value);
    if (values.length !== 4 || nameOf(values[0]) !== 'node' || values[2] !== 'submit' || !values[3] || values[3].startsWith('-')) return;
    try { if (!nodeAllowed(values.slice(1), args.workdir ?? cwd, bash)) return; } catch { return; }
    execCalls.set(item.call_id, { patch: !!match?.[1], result: !!match?.[3] });
    item = { type: 'function_call', name: 'exec_command', call_id: item.call_id, arguments: JSON.stringify(args) };
  } else if (item?.type === 'custom_tool_call_output') {
    const call = execCalls.get(item.call_id);
    if (execCalls.has(item.call_id)) execCalls.set(item.call_id, null);
    const blocks = item.output;
    if (!call || item.is_error || item.isError || item.status !== undefined && item.status !== 'completed' || item.exit_code !== undefined && item.exit_code !== 0 ||
        !Array.isArray(blocks) || blocks.length !== (call.patch ? 3 : 2) ||
        blocks.some(block => block?.type !== 'input_text' || typeof block.text !== 'string') ||
        !/^Script completed\nWall time \d+(?:\.\d+)? seconds\nOutput:\n$/.test(blocks[0].text) || call.patch && blocks[1].text !== '{}') return;
    let receipt;
    try {
      receipt = JSON.parse(blocks.at(-1).text);
      if (call.result) {
        if (receipt?.exit_code !== 0 || Object.hasOwn(receipt, 'session_id') || receipt.error || receipt.is_error || receipt.isError || typeof receipt.output !== 'string') return;
        receipt = JSON.parse(receipt.output);
      }
    } catch { return; }
    const submission = receipt?.submission, persisted = receipt?.result?.result, project = persisted?.project;
    if (receipt?.ok !== true || receipt.error || receipt.is_error || receipt.isError || receipt.exit_code !== undefined && receipt.exit_code !== 0 ||
        receipt.result?.pluginKey !== pluginKey || receipt.result?.name !== 'project.agent.submit' ||
        submission?.projectId !== role.projectId || persisted?.projectId !== role.projectId || project?.ref?.id !== role.projectId ||
        project.runId !== role.runId || submission.runId !== undefined && submission.runId !== role.runId ||
        !Number.isInteger(submission.revision) || submission.revision < 0 || persisted.revision !== submission.revision || project.revision !== submission.revision ||
        typeof submission.requestId !== 'string' || !submission.requestId.trim() || typeof submission.taskId !== 'string' || !submission.taskId ||
        !['working', 'ready', 'completed', 'blocked', 'paused'].includes(submission.phase) ||
        typeof submission.pendingAcceptance !== 'boolean' || typeof submission.pendingDecision !== 'boolean' ||
        typeof submission.submittedAt !== 'string' || !Number.isFinite(Date.parse(submission.submittedAt))) return;
    item = { type: 'function_call_output', call_id: item.call_id, output: JSON.stringify(receipt) };
  }
  if (item?.type === 'message' && item.role === 'user')
    return { type: 'user', uuid: item.id || row.timestamp, message: { content: (item.content ?? []).map(block => ({ ...block, type: block.type === 'input_text' ? 'text' : block.type })) } };
  if (item?.type === 'function_call' && ['exec_command', 'shell_command'].includes(item.name)) {
    const args = jsonResult(item.arguments);
    return { type: 'assistant', message: { content: [{ type: 'tool_use', id: item.call_id, name: process.platform === 'win32' ? 'PowerShell' : 'Bash', input: { command: args?.cmd ?? args?.command } }] } };
  }
  if (item?.type === 'function_call_output')
    return { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: item.call_id, content: item.output }] } };
}
function transcriptTail(file) {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size, buffer = Buffer.alloc(Math.min(size, 8 * 1024 * 1024));
    const length = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.subarray(0, length).toString('utf8').trimEnd().split('\n');
    if (size > buffer.length) lines.shift();
    return lines.filter(Boolean).map(line => JSON.parse(line)).filter(row => !row.isSidechain);
  } finally { closeSync(fd); }
}
async function stopBlocker(input, role, codex) {
  if (input.stop_hook_active || typeof input.transcript_path !== 'string') return;
  const rows = transcriptTail(input.transcript_path);
  const execCalls = new Map();
  const shells = new Set(), checks = new Map();
  const seenDone = new Set(), pending = new Map();
  const { workerReport, reportSubmitted } = await import('../../coordinator/scripts/worker-reports.mjs');
  const markDone = message => {
    const report = workerReport({ run_id: role.runId, ...message });
    if (report && (!role.runId || report.runId === role.runId) && !seenDone.has(report.id)) {
      seenDone.add(report.id);
      pending.set(report.id, report);
    }
  };
  for (const raw of rows) {
    const row = codex ? codexRow(raw, execCalls, role, input.cwd) : raw;
    if (!row) continue;
    const content = row.message?.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    if (row.type === 'user' || row.type === 'system') for (const block of blocks) if (block.type === 'text' && typeof block.text === 'string') {
      const header = block.text.split(/\r?\n/, 1)[0];
      if (isMail.test(header)) {
        if (workerDone.test(header)) markDone({
          type: 'worker_done', id: row.messageId ?? row.message?.id ?? row.uuid,
          from: header.match(/\(([^()]+)\)(?: \[(?:URGENT|HIGH)\])? \(worker_done\)/)?.[1],
          payload: block.text.match(/^\[?Payload: (\{[^\r\n]+\})\]?\s*$/mi)?.[1]
        });
      } else if (row.type === 'user' && !row.isMeta) {
        // Legacy notifications stay in Orca for review without blocking every later turn.
        for (const report of pending.values()) if (!report.taskId || !report.dispatchId) pending.delete(report.id);
      }
    }
    for (const block of blocks) {
      if (row.type === 'assistant' && block.type === 'tool_use' && rules.shells.has(block.name)) {
        shells.add(block.id);
        const bash = block.name !== 'PowerShell', tokens = words(block.input?.command?.trim() ?? '', bash);
        if (!tokens) continue;
        if (!bash && tokens[0]?.operator === '&') tokens.shift();
        if (tokens.some(t => t.operator)) continue;
        const values = tokens.map(t => t.value);
        if (nameOf(values[0]) === 'orca' && values[1] === 'orchestration' && ['check', 'inbox'].includes(values[2]))
          checks.set(block.id, values[2]);
      } else if (block.type === 'tool_result' && shells.has(block.tool_use_id) && (row.type === 'user' || row.type === 'system')) {
        const body = toolText(block);
        if (!block.is_error && checks.has(block.tool_use_id)) {
          const result = jsonResult(body);
          const messages = result?.result?.messages;
          const check = checks.get(block.tool_use_id) === 'check';
          if (result?.ok && Array.isArray(messages)) {
            for (const m of messages) if (check || (!m.handled && !m.read)) markDone(m);
          } else {
            for (const [, id, flags] of body.matchAll(/^(msg_[\w-]+) worker_done from ([^\r\n]+)$/gm))
              if (check || flags.includes('[unhandled]')) markDone({ type: 'worker_done', id });
            if (check && workerDone.test(body)) markDone({ type: 'worker_done', id: row.uuid ?? block.tool_use_id });
          }
        }
        for (const [, receipt] of body.matchAll(/\{"submission":(\{[^\r\n]*?\}),"ok":true[,}]/g)) {
          const submission = jsonResult(receipt);
          if (submission?.projectId !== role.projectId || typeof submission.requestId !== 'string') continue;
          const time = Date.parse(submission.submittedAt);
          if (!block.is_error && submission.runId === role.runId && submission.requestId.trim() &&
              typeof submission.taskId === 'string' && submission.taskId && Number.isInteger(submission.revision) && submission.revision >= 0 && Number.isFinite(time) &&
              ['working', 'ready', 'completed', 'blocked', 'paused'].includes(submission.phase) &&
              typeof submission.pendingAcceptance === 'boolean' && typeof submission.pendingDecision === 'boolean') {
            for (const report of pending.values()) {
              if (!report.taskId || !report.dispatchId || reportSubmitted(report, { at: time, executions: submission.executions }, true)) pending.delete(report.id);
            }
          }
        }
      }
    }
  }
  if (pending.size) return stopReason;
}
const antigravity = process.argv.includes('--antigravity');
async function run() {
  const codex = process.argv.includes('--codex');
  const id = process.env.ORCA_AGENT_SESSION_ID?.replace(/^orca_session_id:/, '');
  const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id ?? '');
  const valid = codex ? /^codex_[\w-]+$/ : /^claude_[\w-]+$/;
  if (!id || !uuid && !valid.test(id)) return;
  const data = JSON.parse(readFileSync(roleRegistryPath(), 'utf8'));
  if (data?.version !== 1 || !data.sessions || typeof data.sessions !== 'object' || Array.isArray(data.sessions)) throw Error('角色表格式不正确');
  const role = data.sessions['orca_session_id:' + id];
  if (!role || antigravity && (role.role !== 'project-lead' || role.agent !== 'antigravity') ||
    !antigravity && uuid && !codex && !(role.role === 'workspace-main' && role.bot === true) ||
    codex && role.agent === 'antigravity') return;
  if (!(role.role === 'workspace-main' && typeof role.directory === 'string' && path.isAbsolute(role.directory)) &&
    !(role.role === 'project-lead' && typeof role.projectId === 'string' && role.projectId && typeof role.runId === 'string' && role.runId)) throw Error('角色表条目格式不正确');
  const input = JSON.parse(readFileSync(0, 'utf8'));
  if (input.agent_id) return;
  if (antigravity) {
    // One reminder before the first model call, not on every tool round trip.
    if (input.invocationNum === 0) return { injectSteps: [{ systemMessage: { systemMessage: await context(role, false) } }] };
    return;
  }
  if (input.hook_event_name === 'SessionStart')
    return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: await context(role) } };
  if (input.hook_event_name === 'Stop' && role.role === 'project-lead' && !role.standby) {
    const reason = await stopBlocker(input, role, codex);
    if (reason) return { decision: 'block', reason };
  }
  if (input.hook_event_name !== 'PreToolUse' || role.role !== 'workspace-main') return;
  if (codex && input.tool_name === 'Bash' && process.platform === 'win32') input.tool_name = 'PowerShell';
  const denied = codex && input.tool_name === 'apply_patch' ? !patchAllowed(input, role)
    : rules.writes.has(input.tool_name) ? !writeAllowed(input, role) : rules.shells.has(input.tool_name) && !commandAllowed(input, role);
  if (denied) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: redirect } };
}

try { const result = await run(); if (result || antigravity) process.stdout.write(JSON.stringify(result ?? {}) + '\n'); }
catch (e) { diagnostic(e); if (antigravity) process.stdout.write('{}\n'); }
