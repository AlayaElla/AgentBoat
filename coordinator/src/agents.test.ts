import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { readAgents, agentState, maxAgentWorkspaces, maxAgents } from './agents'
import { testCoordinator } from './test-runtime'
import { fresh, projectKey, submitTask } from './store'
import { deliverable, refs } from './fixtures'
import { mainTargets, OrcaRuntime } from './runtime'
import { setTimeout as delay } from 'node:timers/promises'

const workspace = { id: 'ws-one', hostId: 'local', projectId: refs[0].repoId, path: '/example', kind: 'worktree', name: '示例', branch: 'main' }
const agent = (state = 'working', sessionId = 's1') => ({ terminalId: null, title: '会话', agent: 'codex', state, stateStartedAt: Date.now(), sessionId })
async function snapshot(workspaces: any[], agents: any, projects = [fresh({ ...refs[0], id: projectKey('local', refs[0].repoId) })], read: (args: string[]) => Promise<any> = async () => ({}), truncated = false, main?: import('./model').AgentSession) {
  const host = mockHost({ results: { 'workspace.list': { workspaces, truncated }, 'agents.list': agents } })
  let api!: OrcaWorkerApi
  const worker = await mountWorker({ default: value => { api = value } }, { host })
  try { return { result: await readAgents(api.host, read, projects, main), host } }
  finally { await worker.deactivate() }
}

test('bound main samples its own workspace without showing it as a project; exact identity only', async () => {
  const main = { handle: 'orca_session_id:main', workspace: 'id:' + workspace.id, path: workspace.path, workspaceName: '测试', title: '同名', agent: 'claude', online: 'online' as const }
  const since = Date.now() - 300000
  for (const [state, expected] of [['working','work'],['waiting','need'],['blocked','need'],['done','idle'],['other','unknown'],['exited','offline'],['duplicate','unknown']]) {
    const own = { paneKey: 'structured-agent-session-main:pane', stateStartedAt: since, state, subagentObservation: state === 'exited' ? 'exited' : 'live' }
    const inventory = { worktrees: [{ address: { environment: 'local', worktree: main.workspace }, agents: [own, { ...own, paneKey: 'structured-agent-session-other:pane', state:'working' }, ...(state === 'duplicate' ? [own] : [])] }] }
    const { result, host } = await snapshot([workspace], { agents: [] }, [], async () => inventory, false, main)
    assert.equal(host.callsOf('agents.list').length, 1); assert.deepEqual(result.agents, [])
    assert.deepEqual(result.main, { handle: main.handle, status: ['work','need'].includes(expected) ? {state: expected, since} : {state: expected} })
  }
  const terminal = { ...main, handle:'term-exact' }
  const { result } = await snapshot([workspace], { agents:[{...agent('working'),title:'同名',terminalId:'other'}, {...agent('waiting'),title:'同名',terminalId:terminal.handle,stateStartedAt:since}] }, [], undefined, false, terminal)
  assert.deepEqual(result.main?.status,{state:'need',since})
})

test('workspace activity lists waiting and working agents only', async () => {
  assert.deepEqual(['waiting', 'blocked', 'working', 'done'].map(s => agentState(s as any)), ['need', 'need', 'work', 'done'])
  const old = { ...agent('done', 'old'), stateStartedAt: Date.now() - 86400001 }
  const { result, host } = await snapshot([workspace, { ...workspace, id: 'remote', hostId: 'ssh:remote' }, { ...workspace, id: 'old', projectId: 'removed' }], { agents: [...['waiting', 'blocked', 'working', 'done'].map((s, i) => agent(s, 's' + i)), old] })
  assert.equal(result.ok, true); assert.deepEqual(result.agents.map(a => a.state), ['need', 'need', 'work'])
  assert.ok(result.agents.every(a => a.projectId === projectKey('local', refs[0].repoId)))
  assert.deepEqual(host.callsOf('agents.list'), [{ workspaceId: workspace.id }])
  assert.deepEqual(host.refusals, [])
})

test('opening a waiting agent uses its live terminal or workspace and rejects stale selections', async () => {
  const ref = { ...refs[0], id: projectKey('local', refs[0].repoId) }
  const terminal = { ...agent('waiting', 'shared-session'), terminalId: 'terminal-exact' }
  const chat = { ...agent('blocked', 'shared-session'), task: { title: '关联的任务' } }
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [workspace], truncated: false }, 'agents.list': { agents: [terminal, chat] },
    'terminal.focus': { focused: true }, 'workspace.open': { opened: true }
  } })
  let c!: ReturnType<typeof testCoordinator>
  const worker = await mountWorker({ default: api => {
    c = testCoordinator(api, { projects: async () => [ref], agents: projects => readAgents(api.host, async () => ({}), projects) })
  } }, { host })
  try {
    const [a, b] = (await worker.request('workspace.agents')).agents
    assert.equal(a.terminalId, terminal.terminalId); assert.equal(a.workspaceId, workspace.id)
    assert.equal(b.terminalId, undefined); assert.equal(b.workspaceId, workspace.id); assert.equal(b.taskTitle, '关联的任务')
    const open = (id: string) => worker.request('workspace.agent.open', { id })
    assert.deepEqual(await open(a.id), { opened: true, focusedTerminal: true })
    assert.deepEqual(host.callsOf('terminal.focus'), [{ terminalId: terminal.terminalId }]); assert.deepEqual(host.callsOf('workspace.open'), [])
    assert.deepEqual(await open(b.id), { opened: true, focusedTerminal: false })
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: workspace.id }])
    host.respond('terminal.focus', { focused: false })
    await assert.rejects(() => open(a.id), /未切换到这个会话/)
    host.respond('agents.list', { agents: [{ ...terminal, state: 'working' }] })
    await assert.rejects(() => open(a.id), /已不需要你处理/)
    await assert.rejects(() => open(b.id), /已不需要你处理/)
    assert.equal(host.callsOf('terminal.focus').length, 2); assert.equal(host.callsOf('workspace.open').length, 1)
    assert.deepEqual(host.refusals, [])
  } finally { c.stop(); await worker.deactivate() }
})

test('exact terminal identities join saved executions; provider sessions, titles and ambiguous identities never join', async () => {
  const p = fresh({ ...refs[0], id: projectKey('local', refs[0].repoId) }); p.runId = 'run_one'
  p.tasks = [{ id: 't1', title: '插件任务', executions: [{ dispatchId: 'd1' }] }] as any
  const calls: string[][] = []
  const read = async (args: string[]) => { calls.push(args); return { workers: [{ dispatchId: 'd1', resource: { endpointIncarnation: 'structured:s1' } }, { dispatchId: 'd1', agentTerminalHandle: 'terminal-exact' }] } }
  const { result, host } = await snapshot([workspace, { ...workspace, id: 'ws-two' }], { agents: [agent(), { ...agent('working', 'terminal-session'), terminalId: 'terminal-exact' }, { ...agent('working', 'unknown'), task: { title: '插件任务' } }] }, [p], read)
  assert.equal(result.ok, true, JSON.stringify(host.refusals)); assert.equal(result.agents[0].taskId, undefined); assert.equal(result.agents[1].taskId, 't1'); assert.equal(result.agents[2].taskId, undefined)
  assert.equal(calls.length, 1); assert.equal(calls[0][1], 'worker-list')
  const ambiguous = await snapshot([workspace], { agents: [{ ...agent(), terminalId: 'terminal-exact' }] }, [p], async () => ({ workers: [{ dispatchId: 'd1', terminal: 'terminal-exact' }, { dispatchId: 'd2', terminal: 'terminal-exact' }] }))
  assert.equal(ambiguous.result.agents[0].taskId, undefined)
  const failedHistory = await snapshot([workspace], { agents: [agent()] }, [p], async () => { throw Error('unavailable') })
  assert.equal(failedHistory.result.ok, true); assert.equal(failedHistory.result.agents[0].taskId, undefined)
  p.hidden = true
  assert.equal((await snapshot([workspace], { agents: [agent()] }, [p])).host.callsOf('agents.list').length, 0)
})

test('untitled opencode2 project session displays the latest active or rework task without claiming its execution', async () => {
  const p = fresh({ ...refs[0], id: projectKey('local', refs[0].repoId) })
  const chat = { ...agent(), agent: 'opencode2', title: 'OpenCode' }
  p.mainAgentHandle = 'orca_session_id:s1'
  const read = async () => (await snapshot([workspace], { agents: [chat] }, [p])).result.agents[0]
  assert.equal((await read()).title, '项目主会话')
  submitTask(p, { id: 'working', title: '调研新方案', goal: '调研', phase: 'working' })
  assert.equal((await read()).title, '调研新方案')
  p.tasks[0].updatedAt = '2020-01-01T00:00:00Z'
  submitTask(p, deliverable)
  assert.equal((await read()).title, deliverable.title)
  const task = p.tasks.find(t => t.id === deliverable.id)!
  task.acceptance[0].status = 'changes_requested'
  chat.title = '会话'
  assert.equal((await read()).title, deliverable.title)
  assert.equal((await read()).taskId, undefined)
  chat.title = '已有对话标题'
  assert.equal((await read()).title, chat.title)
})

test('runtime titles prefer task and conversation names and ignore generic agent labels', () => {
  const rows = [{ address: { environment: 'local', worktree: 'id:ws' }, path: '/test', agents: [
    { paneKey: 'structured-agent-session-s1:pane', taskTitle: '排查反馈', conversationName: '旧名' },
    { paneKey: 'structured-agent-session-s2:pane', conversationName: '项目调研' },
    { paneKey: 'tab:leaf', agentType: 'opencode2', displayName: 'OpenCode' }
  ] }]
  const inventory = mainTargets(rows, [{ tabId: 'tab', leafId: 'leaf', handle: 'term1', paneTitle: '网页预览' }])
  assert.deepEqual(inventory.sessions.map(s => s.title), ['排查反馈', '项目调研', '网页预览'])
})

test('host failures produce one bounded unreadable result and never leak host errors', async () => {
  const { result } = await snapshot([workspace], () => { throw Error('private host details') })
  assert.deepEqual(result.agents, []); assert.equal(result.ok, false); assert.equal(result.error, 'agent 状态读不到')
  assert.equal((await snapshot([workspace], { agents: [agent('unexpected')] })).result.ok, false)
})

test('status reuses its inspection sample while direct checks reread Orca', async () => {
  const runtime = new OrcaRuntime(async () => 'unused'), calls: string[] = []
  let incomplete = false
  let terminals: { handle: string; connected: boolean }[] = []
  const main = { handle: 'orca_session_id:test', workspace: 'id:test', agent: 'claude', path: '/test', title: '', workspaceName: '', online: 'unknown' as const }
  const stateStartedAt = Date.now()
  ;(runtime as any).call = async (args: string[]) => {
    assert.ok(!args.includes('--agent-wait'))
    calls.push(args[1])
    return args[1] === 'ps' ? { truncated: incomplete, worktrees: [{ address: { environment: 'local', worktree: main.workspace }, path: main.path,
      agents: [{ paneKey: 'structured-agent-session-test:pane', subagentObservation: 'live', state: 'working', stateStartedAt }] }] } : { terminals }
  }
  const host = mockHost({ results: { 'workspace.list': { workspaces: [], truncated: false } } })
  let api!: OrcaWorkerApi
  const worker = await mountWorker({ default: value => { api = value } }, { host })
  try {
    const sample = runtime.targets('sample')
    const initial = await runtime.agents([], api.host, main, sample)
    assert.deepEqual(initial.main?.status, { state: 'work', since: stateStartedAt })
    assert.deepEqual(calls, ['ps', 'list'])
    incomplete = true
    await runtime.targets('display')
    assert.deepEqual(calls, ['ps', 'list'])
    await assert.rejects(() => runtime.targets(), /会话列表不完整/)
    await assert.rejects(() => runtime.targets('sample'), /会话列表不完整/)
    assert.deepEqual((await runtime.agents([], api.host, main, sample)).main, initial.main)
    assert.deepEqual(calls, ['ps', 'list', 'ps', 'list', 'ps', 'list'])
    incomplete = false
    const terminal = { ...main, handle: 'disconnected-terminal' }
    terminals = [{ handle: terminal.handle, connected: false }]
    const direct = await runtime.agents([], api.host, terminal)
    assert.equal(direct.main?.status.state, 'offline')
    assert.deepEqual((await runtime.agents([], api.host, terminal, runtime.targets('sample'))).main, direct.main)
    terminals.push({ handle: terminal.handle, connected: true })
    const ambiguous = await runtime.agents([], api.host, terminal)
    assert.equal(ambiguous.main?.status.state, 'unknown')
    assert.deepEqual((await runtime.agents([], api.host, terminal, runtime.targets('sample'))).main, ambiguous.main)
  } finally { await worker.deactivate() }
})

test('workspace and agent caps and host truncation are explicitly reported', async () => {
  const workspaces = Array.from({ length: maxAgentWorkspaces + 1 }, (_, i) => ({ ...workspace, id: 'ws-' + i }))
  const capped = await snapshot(workspaces, { agents: [] })
  assert.equal(capped.host.callsOf('agents.list').length, maxAgentWorkspaces); assert.equal(capped.result.truncated, true)
  assert.equal((await snapshot([workspace], { agents: [] }, [], undefined, true)).result.truncated, true)
  const many = await snapshot(Array.from({ length: 41 }, (_, i) => ({ ...workspace, id: 'many-' + i })), { agents: Array.from({ length: 50 }, (_, i) => agent('working', 's' + i)) })
  assert.equal(many.result.agents.length, maxAgents, JSON.stringify(many.host.refusals)); assert.equal(many.result.truncated, true)
})

test('agents.list runs with bounded concurrency of 8 and OrcaRuntime caches cliPath', async () => {
  let inFlight = 0, maxInFlight = 0
  const workspaces = Array.from({ length: 20 }, (_, i) => ({ ...workspace, id: 'conc-' + i }))
  const { result } = await snapshot(workspaces, async () => {
    inFlight++
    if (inFlight > maxInFlight) maxInFlight = inFlight
    await delay(15)
    inFlight--
    return { agents: [] }
  })
  assert.equal(result.ok, true)
  assert.ok(maxInFlight > 1 && maxInFlight <= 8, `expected bounded concurrency 2..8, got ${maxInFlight}`)

  let pathLookups = 0
  const runtime = new OrcaRuntime(async () => { pathLookups++; return 'cached-orca-cli' })
  const seen = await Promise.all([(runtime as any).resolvedExecutable(), (runtime as any).resolvedExecutable(), (runtime as any).resolvedExecutable()])
  assert.deepEqual(seen, ['cached-orca-cli', 'cached-orca-cli', 'cached-orca-cli'])
  assert.equal(pathLookups, 1)
  assert.equal(await (runtime as any).resolvedExecutable(), 'cached-orca-cli')
  assert.equal(pathLookups, 1)

  // A-H5: installedAgents never caches rejected Promises or invalid responses, and fresh=true bypasses cache.
  let listCalls = 0, listMode: 'fail' | 'invalid' | 'ok' = 'fail'
  ;(runtime as any).call = async () => {
    listCalls++
    if (listMode === 'fail') throw Error('transient 5s timeout')
    if (listMode === 'invalid') return { agents: null }
    return { agents: [{ id: 'codex', name: 'Codex', default: true }] }
  }
  await assert.rejects(() => runtime.installedAgents('id:ws-1'), /transient 5s timeout/)
  listMode = 'invalid'
  await assert.rejects(() => runtime.installedAgents('id:ws-1'), /agent 列表无效/)
  listMode = 'ok'
  const firstList = await runtime.installedAgents('id:ws-1')
  assert.deepEqual(firstList, [{ id: 'codex', name: 'Codex', default: true }])
  assert.equal(listCalls, 3)
  await runtime.installedAgents('id:ws-1')
  assert.equal(listCalls, 3)
  await runtime.installedAgents('id:ws-1', true)
  assert.equal(listCalls, 4)

  // A-M5 (runtime): ENOENT immediately invalidates cachedExecutable so the next call re-reads cliPath.
  let cliReads = 0
  const enoentRuntime = new OrcaRuntime(async () => { cliReads++; return cliReads === 1 ? 'definitely-missing-orca-cli-xyz-999' : process.execPath })
  await assert.rejects(() => (enoentRuntime as any).call(['version'], 1000))
  assert.equal(cliReads, 1)
  assert.equal((enoentRuntime as any).cachedExecutable, undefined)
  assert.equal(await (enoentRuntime as any).resolvedExecutable(), process.execPath)
  assert.equal(cliReads, 2)

  // A-M5 (agents.ts): failing one workspace immediately aborts remaining 7 concurrent loops instead of draining all 40 workspaces.
  const manySpaces = Array.from({ length: 40 }, (_, i) => ({ ...workspace, id: 'abort-ws-' + i }))
  const aborted = await snapshot(manySpaces, async (input: { workspaceId: string }) => {
    if (input.workspaceId === 'abort-ws-0') throw Error('boom')
    await delay(20)
    return { agents: [] }
  })
  assert.equal(aborted.result.ok, false)
  assert.ok(aborted.host.callsOf('agents.list').length <= 8, `expected <=8 agents.list calls on abort, got ${aborted.host.callsOf('agents.list').length}`)
})

test('workspace write does not grant workspace read', async () => {
  const host = mockHost({ capabilities: ['workspace:write'] })
  let api!: OrcaWorkerApi
  const worker = await mountWorker({ default: value => { api = value } }, { host })
  try { await assert.rejects(() => api.host.call('workspace.list', {}), /capability/i) }
  finally { await worker.deactivate() }
})

for (const selector of ['identity:wt2:local:project', refs[0].workspace]) for (const runId of ['', 'run_project']) test(`project opens its own workspace (${selector}, ${runId || 'unbound'})`, async () => {
  const ref = { ...refs[0], workspace: selector }, p = fresh(ref); p.runId = runId
  const workspaceId = selector.replace(/^id:/, ''), own = { ...workspace, id: workspaceId, projectId: ref.repoId, path: ref.path }
  const host = mockHost({ storage: { 'project:p1': p as any }, results: {
    'workspace.list': { workspaces: [own, { ...own, id: 'other-workspace' }], truncated: false },
    'agents.list': { agents: [agent(), agent('done', 'second')] }, 'workspace.open': { opened: true }
  } })
  let c!: ReturnType<typeof testCoordinator>
  const worker = await mountWorker({ default: api => { c = testCoordinator(api, {
    projects: async () => [ref],
    targets: async () => { throw Error('workspace navigation must not read takeover targets') }
  }) } }, { host })
  try {
    assert.deepEqual((await worker.request('project.read', { projectId: ref.id })).workspaceTarget, { workspaceId })
    assert.deepEqual(await worker.request('project.openMain', { projectId: ref.id }), { opened: true, multipleConversations: true })
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId }]); assert.deepEqual(host.callsOf('agents.list')[0], { workspaceId })
    host.respond('agents.list', { agents: [] })
    assert.equal((await worker.request('project.openMain', { projectId: ref.id })).multipleConversations, false)
    host.respond('agents.list', () => { throw Error('agents unavailable') })
    assert.deepEqual(await worker.request('project.openMain', { projectId: ref.id }), { opened: true })
    host.respond('workspace.list', { workspaces: [{ ...own, id: 'other-workspace' }], truncated: false })
    await assert.rejects(() => worker.request('project.openMain', { projectId: ref.id }), /项目工作区已被移除或不可用/)
    assert.equal(host.callsOf('workspace.open').length, 3)
    assert.deepEqual(host.data().storage['project:p1'], p); assert.deepEqual(host.refusals, [])
  } finally { c.stop(); await worker.deactivate() }
})

for (const scenario of ['removed', 'wrong-project', 'remote', 'truncated', 'list-error', 'open-error']) test(`project workspace error: ${scenario}`, async () => {
  const ref = refs[0], p = fresh(ref), own = { ...workspace, id: ref.workspace.replace(/^id:/, ''), projectId: ref.repoId }
  const reason = scenario === 'truncated' ? '工作区列表未完整返回' : scenario === 'list-error' ? 'Orca: workspace inventory unavailable' : scenario === 'open-error' ? 'Orca: workspace open failed' : '项目工作区已被移除或不可用'
  const host = mockHost({ storage: { 'project:p1': p as any }, results: {
    'workspace.list': () => {
      if (scenario === 'list-error') throw Error(reason)
      return { truncated: scenario === 'truncated', workspaces: ['removed', 'truncated'].includes(scenario) ? [] : [{ ...own, ...(scenario === 'wrong-project' ? { projectId: 'other-project' } : {}), ...(scenario === 'remote' ? { hostId: 'ssh:remote' } : {}) }] }
    },
    'agents.list': { agents: [agent()] }, 'workspace.open': () => { throw Error(reason) }
  } })
  let c!: ReturnType<typeof testCoordinator>
  const worker = await mountWorker({ default: api => { c = testCoordinator(api, { projects: async () => refs }) } }, { host })
  try {
    const snapshot = await worker.request('project.read', { projectId: ref.id })
    if (scenario !== 'open-error') assert.ok(snapshot.workspaceTarget && 'error' in snapshot.workspaceTarget && snapshot.workspaceTarget.error.includes(reason))
    await assert.rejects(() => worker.request('project.openMain', { projectId: ref.id }), new RegExp(reason))
    assert.equal(host.callsOf('workspace.open').length, scenario === 'open-error' ? 1 : 0)
    assert.deepEqual(host.data().storage['project:p1'], p)
  } finally { c.stop(); await worker.deactivate() }
})

test('matching project writes fill missing display identity and preserve the recorded primary', async () => {
  const ref = refs[0], p = fresh(ref); p.runId = 'run_project'
  const own = { ...workspace, id: ref.workspace.replace(/^id:/, ''), projectId: ref.repoId }, lead = { ...own, id: 'lead-workspace' }
  const legacyAgent = 'custom_agent-fork'
  let caller = `orca_session_id:${legacyAgent}_12345678_1234_4321_8123_123456789abc`, c!: ReturnType<typeof testCoordinator>
  const host = mockHost({ storage: { 'project:p1': p as any }, results: { 'workspace.list': { workspaces: [own, lead], truncated: false }, 'agents.list': { agents: [agent()] }, 'workspace.open': { opened: true } } })
  const worker = await mountWorker({ default: api => { c = testCoordinator(api, {
    projects: async () => refs,
    targets: async () => ({ workspaces: [], sessions: [{ handle: caller, workspace: 'id:lead-workspace', workspaceName: 'Lead', path: '/lead', title: 'Main', agent: legacyAgent, online: 'unknown' }] }),
    verifyRun: async run => { if (run === 'run_forbidden') throw Error('existing Run check refused') }
  }) } }, { host })
  const submit = async (handle: string, runId = 'run_project') => {
    await worker.request('project.agent.submit', { operation: 'submit', projectId: ref.id, revision: (host.data().storage['project:p1'] as any).revision, requestId: crypto.randomUUID(), runId, caller: handle, task: { id: 't', title: 'Task', goal: 'Goal', phase: 'working' } })
    return worker.request('project.read', { projectId: ref.id })
  }
  try {
    assert.equal((await worker.request('project.read', { projectId: ref.id })).mainAgent, undefined)
    const result = await submit(caller)
    assert.equal(result.project!.mainAgentHandle, caller); assert.equal(result.mainAgent, legacyAgent)
    assert.deepEqual(result.workspaceTarget, { workspaceId: own.id })
    assert.equal((await submit('orca_session_id:codex_project')).mainAgent, legacyAgent)
    await worker.request('project.openMain', { projectId: ref.id })
    assert.deepEqual(host.callsOf('workspace.open').at(-1), { workspaceId: lead.id })
    assert.equal((await submit('orca_session_id:claude_other', 'run_other')).project!.mainAgentHandle, caller)
    caller = 'orca_session_id:uuid-without-agent-prefix'
    assert.equal((await submit(caller)).mainAgent, legacyAgent)
    host.respond('workspace.list', { workspaces: [own], truncated: false })
    assert.deepEqual((await worker.request('project.read', { projectId: ref.id })).workspaceTarget, { workspaceId: own.id })
    await assert.rejects(() => worker.request('project.bind', { operation: 'bind', projectId: ref.id, revision: (host.data().storage['project:p1'] as any).revision, requestId: 'refused', runId: 'run_forbidden', caller }), /existing Run check refused/)
    await assert.rejects(() => worker.request('project.bind', { operation: 'bind', projectId: ref.id, revision: (host.data().storage['project:p1'] as any).revision, requestId: 'rebind', runId: 'run_next' }), /接管凭据/)
    const bound = await worker.request('project.bind', { operation: 'bind', projectId: ref.id, revision: (host.data().storage['project:p1'] as any).revision, requestId: 'same-run', runId: 'run_project', caller: 'orca_session_id:claude_bound' })
    assert.equal(bound.mainAgent, legacyAgent)
    const settings = await worker.request('project.settings', { projectId: ref.id, revision: bound.project!.revision, roles: bound.project!.roles, runId: 'run_project', caller: 'orca_session_id:codex_settings' })
    assert.equal(settings.mainAgent, legacyAgent)
    const before = structuredClone(host.data().storage['project:p1'])
    await assert.rejects(() => worker.request('project.agent.submit', { operation: 'submit', projectId: ref.id, revision: (before as any).revision, requestId: 'invalid', runId: 'run_next', caller, task: {} }), /./)
    assert.deepEqual(host.data().storage['project:p1'], before)
  } finally { c.stop(); await worker.deactivate() }
})

test('host catalog matches exact local IDs even without workspaces, refusing a truncated project list', async () => {
  const host = mockHost({ results: {
    'project.list': { projects: [{ id: 'repo', name: '同名', kind: 'git', hostId: 'local', path: '/root' }, { id: 'remote', name: '同名', kind: 'git', hostId: 'ssh:remote', path: '/root' }], truncated: false },
    'workspace.list': { workspaces: [{ ...workspace, id: 'repo::/child', projectId: 'repo', path: '/child' }, { ...workspace, id: 'repo::/root', projectId: 'repo', path: '/root' }], truncated: false }
  } })
  let api!: OrcaWorkerApi
  const worker = await mountWorker({ default: value => { api = value } }, { host })
  const runtime = new OrcaRuntime(async () => { throw Error('CLI must not be used') })
  try {
    const projects = await runtime.projects(api.host)
    assert.deepEqual(projects, [{ id: projectKey('local', 'repo'), repoId: 'repo', hostId: 'local', name: '同名', path: '/root', workspace: 'id:repo::/root' }])
    host.respond('workspace.list', { workspaces: [{ ...workspace, id: 'identity:wt2:local:exact', projectId: 'repo', path: '/root' }], truncated: false })
    assert.equal((await runtime.projects(api.host))[0].workspace, 'identity:wt2:local:exact')
    const children = ['/child-a', '/child-b'].map(path => ({ ...workspace, id: `repo::${path}`, projectId: 'repo', path }))
    host.respond('workspace.list', { workspaces: children, truncated: false })
    assert.deepEqual(await runtime.projects(api.host), [{ ...projects[0], workspace: '' }])
    host.respond('workspace.list', { workspaces: [...children].reverse(), truncated: false })
    assert.deepEqual(await runtime.projects(api.host), [{ ...projects[0], workspace: '' }])
    host.respond('workspace.list', { workspaces: [], truncated: true })
    assert.deepEqual(await runtime.projects(api.host), [{ ...projects[0], workspace: '' }])
    host.respond('workspace.list', () => { throw Error('workspaces unavailable') })
    assert.deepEqual(await runtime.projects(api.host), [{ ...projects[0], workspace: '' }])
    host.respond('project.list', { projects: [], truncated: true })
    await assert.rejects(() => runtime.projects(api.host), /未完整/)
    assert.deepEqual(host.refusals, [])
  } finally { await worker.deactivate() }
})

async function waitForActivity(done: () => boolean) {
  const deadline = Date.now() + 2000
  while (!done()) { assert.ok(Date.now() < deadline, 'agent activity did not update'); await delay(10) }
}

test('status bursts sample once, publish visible changes only, and recover errors', async () => {
  const host = mockHost(); let c!: ReturnType<typeof testCoordinator>, state = 'waiting', taskId = 'first', reads = 0, unavailable = false
  const since = Date.now()
  const worker = await mountWorker({ default: api => { c = testCoordinator(api, { projects: async () => refs, agents: async () => {
    reads++
    if (unavailable) throw Error('host unavailable')
    return { ok: true, at: Date.now(), agents: [{ id: 'one', projectId: 'p1', agent: 'codex', role: 'worker', state: agentState(state as any), rawState: state, title: '测试', taskTitle: '测试', taskId, since }] }
  } }) } }, { host })
  const emit = () => worker.emit('agent.status.changed', { workspaceId: 'ws', paneKey: 'pane', state: state as any, receivedAt: Date.now() })
  try {
    const first = emit()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(reads, 0)
    await Promise.all([first, ...Array.from({ length: 64 }, emit)])
    assert.equal(reads, 0, 'events must acknowledge before the background status read')
    const posts = () => worker.posts.filter(p => p.event === 'workspace.agentsChanged').length
    await waitForActivity(() => host.callsOf('statusBar.update').length === 1)
    assert.equal(reads, 1)
    assert.equal(posts(), 1)
    assert.equal((host.callsOf('statusBar.update').at(-1) as any).text, '工作间 · 待处理 1')
    const before = reads; await worker.request('workspace.agents'); assert.equal(reads, before)
    state = 'blocked'; await Promise.all([emit(), emit()])
    await waitForActivity(() => reads === 2)
    assert.equal(reads, 2); assert.equal(posts(), 1); assert.equal(host.callsOf('statusBar.update').length, 1)
    taskId = 'second'; await emit()
    await waitForActivity(() => posts() === 2)
    assert.equal(posts(), 2)
    assert.equal((await worker.request('workspace.agents')).agents[0].taskId, 'second')
    const status = () => host.callsOf('statusBar.update').at(-1) as { text: string; tooltip: string }
    state = 'working'; await emit(); await waitForActivity(() => status().text === '工作间 · 待处理 0')
    unavailable = true; await emit(); await waitForActivity(() => status().tooltip.includes('agent 状态读不到'))
    assert.equal((await worker.request('workspace.agents')).ok, false)
    unavailable = false; state = 'blocked'; await emit(); await waitForActivity(() => status().text === '工作间 · 待处理 1')
    const stopped = reads, pending = emit(); c.stop(); await pending; await emit(); assert.equal(reads, stopped)
    assert.deepEqual(worker.refusals, [])
  } finally { c.stop(); await worker.deactivate() }
})

test('an event arriving during a host read requests a fresh read before publishing', async () => {
  let release!: () => void, entered!: () => void, reads = 0, c!: ReturnType<typeof testCoordinator>
  const gate = new Promise<void>(resolve => { release = resolve }), started = new Promise<void>(resolve => { entered = resolve })
  const worker = await mountWorker({ default: api => { c = testCoordinator(api, { agents: async () => { reads++; if (reads === 1) { entered(); await gate } return { ok: true, at: Date.now(), agents: [] } } }) } })
  const event = { workspaceId: 'ws', paneKey: 'pane', state: 'working' as const, receivedAt: Date.now() }
  try {
    const first = worker.emit('agent.status.changed', event); await started
    const second = worker.emit('agent.status.changed', event); release(); await Promise.all([first, second])
    await waitForActivity(() => reads === 2)
    assert.equal(reads, 2)
  } finally { c.stop(); await worker.deactivate() }
})

test('a status event after the shared inventory starts supersedes that inventory', async () => {
  let release!: () => void, entered!: () => void, c!: ReturnType<typeof testCoordinator>
  const gate = new Promise<void>(resolve => { release = resolve }), started = new Promise<void>(resolve => { entered = resolve })
  const main = { handle: 'orca_session_id:main', workspace: 'id:' + workspace.id, path: workspace.path, workspaceName: workspace.name,
    title: '主会话', agent: 'codex', online: 'online' as const }
  const host = mockHost({ storage: { workspace: { version: 1, revision: 0, runId: 'run_main', requests: [], session: main } } })
  const since = Date.now(), samples: string[] = []
  let state: 'working' | 'waiting' = 'working'
  const worker = await mountWorker({ default: api => { c = testCoordinator(api, {
    targets: async () => {
      const session = { ...main, state }
      entered(); await gate
      return { sessions: [session], workspaces: [] }
    },
    agents: async (_projects, _host, _main, inventory) => {
      const observed = inventory ? (await inventory)?.sessions[0]?.state : state
      samples.push(observed ?? '')
      return { ok: true, at: Date.now(), agents: [], main: { handle: main.handle, status: { state: observed === 'waiting' ? 'need' : 'work', since } } }
    }
  }) } }, { host })
  try {
    await c.start(); await started
    state = 'waiting'
    const delivered = worker.emit('agent.status.changed', { workspaceId: workspace.id, paneKey: 'pane', state, receivedAt: Date.now() })
    release()
    await delivered
    await waitForActivity(() => samples.length === 2)
    assert.deepEqual(samples, ['working', 'waiting'])
    assert.equal((await worker.request('workspace.agents')).main?.status.state, 'need')
  } finally { release(); c.stop(); await worker.deactivate() }
})
