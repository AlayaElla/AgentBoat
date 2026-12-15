import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { AgentSession } from './model'
import { testCoordinator as createCoordinator } from './test-runtime'
import { fresh } from './store'
import { refs } from './fixtures'
import { mainTargets, OrcaRuntime } from './runtime'
import { roleReminder } from './role-registry'
import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { defaultAgent } from './model'

const session: AgentSession = { handle: 'orca_session_id:test-next', title: '测试接管会话', workspace: 'identity:test-workspace', workspaceName: '测试工作区', path: '/test/workspace', agent: 'claude', online: 'online' }
const tokenFrom = (prompt: string) => /(?:main-bind --auto|project-lead-bind --auto \S+) ([\w-]+)/.exec(prompt)![1]

const projectWorkspaceId = 'identity:wt2:local:project'
const projectRef = { ...refs[0], workspace: projectWorkspaceId }
const projectSession: AgentSession = { ...session, workspace: projectWorkspaceId, path: projectRef.path }
const testWorkspace = { id: projectWorkspaceId, projectId: projectRef.repoId, hostId: 'local', path: projectRef.path, kind: 'worktree', name: '本项目', branch: 'main' }

test('project lead switches only within its workspace and preserves tasks and queued deliveries', async () => {
  const p = fresh(projectRef), other = fresh(refs[1])
  p.runId = 'run_old'
  p.mainAgentHandle = 'orca_session_id:claude_old'
  p.tasks.push({ id: 'task', title: '已存在的问题', goal: '保留现场', phase: 'working', progress: '', executions: [
    { runId: 'run_existing', taskId: 'task_existing', dispatchId: 'dispatch_existing', agent: 'codex' }
  ], artifacts: [], decisions: [{ id: 'decision', question: '下一步', options: ['继续'], history: [] }], acceptance: [], sourceIds: [], updatedAt: '' })
  p.deliveries.push({ id: 'queued', subject: '队列', body: '给当前项目主会话', state: 'pending' })
  const feedback = { id: 'worker-user:original', source: 'worker-user', sourceId: 'orca:original', threadId: 'orca:original',
    senderId: 'orca_session_id:worker', chatId: '', text: '第一版标题请修改', receivedAt: new Date().toISOString(),
    worker: { runId: 'run_existing', taskId: 'task_existing', dispatchId: 'dispatch_existing', projectTaskId: 'task' } }
  p.events.push(feedback)
  p.deliveries.push({ id: feedback.id, subject: '用户反馈', body: feedback.text, state: 'uncertain', targetRunId: 'run_old' })
  other.runId = 'run_taken'
  const old: AgentSession = { ...projectSession, handle: p.mainAgentHandle, title: '当前会话' }
  const replacement: AgentSession = { ...projectSession, handle: 'orca_session_id:antigravity_replacement', title: '替补会话', agent: 'antigravity' }
  const outsider = { ...projectSession, handle: 'other-workspace', workspace: 'identity:elsewhere' }
  const occupied = { ...projectSession, handle: 'orca_session_id:codex_other_project', agent: 'codex' }
  other.mainAgentHandle = occupied.handle
  let sessions = [old, projectSession, replacement, outsider, occupied]
  const host = mockHost({ storage: { 'project:p1': p as any, 'project:p2': other as any, workspace: { version: 1, revision: 0, runId: 'run_owner', requests: [] } }, results: {
    'workspace.list': { workspaces: [testWorkspace, { ...testWorkspace, id: outsider.workspace, projectId: refs[1].repoId }], truncated: false },
    'agents.list': { agents: [] }
  } })
  let c!: ReturnType<typeof createCoordinator>
  const requests: { handle: string; prompt: string; subject?: string }[] = [], notices: { run: string; body: string }[] = []
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, {
    projects: async () => [projectRef, refs[1]],
    targets: async () => ({ sessions, workspaces: [{ workspace: projectWorkspaceId, name: '本项目', path: p.ref.path }] }),
    identify: async (handle, run, own) => {
      const target = sessions.find(s => s.handle === handle && s.online === 'online')
      if (!target || run !== own) throw Error('会话不在线或 Run 不匹配')
      return target
    },
    requestTakeover: async (handle, prompt, subject) => { requests.push({ handle, prompt, subject }) },
    send: async (run, d) => { notices.push({ run, body: d.body }); return {} }
  }) } }, { host })
  const read = () => worker.request('project.lead', { projectId: 'p1' })
  const choose = async (handle: string) => worker.request('project.lead', { projectId: 'p1', revision: (await read()).binding.revision, mode: 'existing', handle })
  const bind = async (r: number, i: number, runId: string, caller = requests[i].handle) => worker.request('project.bind', {
    projectId: 'p1', operation: 'bind', revision: r, requestId: 'handoff-' + runId, runId, currentRunId: runId, caller, token: tokenFrom(requests[i].prompt)
  })
  try {
    await assert.rejects(() => worker.request('project.bind', { operation: 'bind', projectId: 'p1', revision: p.revision, requestId: 'conflicting-bind', runId: 'run_owner' }), /独立的项目 Run/)
    const start = await read()
    assert.deepEqual(start.sessions.map(s => s.handle), [old.handle, projectSession.handle, replacement.handle, occupied.handle])
    assert.deepEqual(start.binding.session, old)
    await assert.rejects(() => choose(outsider.handle), /不可用/)
    await assert.rejects(() => choose(occupied.handle), /已用于其他主会话/)
    await assert.rejects(() => worker.request('workspace.projectLead', { projectId: 'p1', revision: 0, mode: 'existing', handle: projectSession.handle, runId: 'run_other' }), /已绑定的工作间主 agent Run/)
    assert.equal(requests.length, 0)
    const first = await worker.request('workspace.projectLead', { projectId: 'p1', revision: 0, mode: 'existing', handle: projectSession.handle, runId: 'run_owner' })
    assert.equal(first.binding.runId, 'run_old')
    assert.equal(first.binding.takeover?.state, 'waiting')
    assert.ok(requests[0].prompt.includes('$orca-project-coordinator'))
    assert.ok(requests[0].prompt.includes('project-lead-bind'))
    assert.ok(requests[0].prompt.endsWith(roleReminder.project))
    assert.match(requests[0].prompt, /先读 \$orca-project-coordinator.*已绑定角色/)
    assert.match(requests[0].prompt, /核对当前会话、原 Run 和 Task.*用户原话.*原任务及事项.*禁用 Computer Use/)
    assert.ok(requests[0].subject?.includes('接管项目主会话'))
    assert.equal(JSON.stringify(first).includes('tokenHash'), false)
    const snapshot = await worker.request('project.read', { projectId: 'p1' })
    assert.equal(JSON.stringify(snapshot).includes('tokenHash'), false)
    assert.equal(JSON.stringify(host.data().storage).includes(tokenFrom(requests[0].prompt)), false)
    await assert.rejects(() => choose(projectSession.handle), /已发起/)
    const switched = await choose(replacement.handle)
    await assert.rejects(() => bind(switched.binding.revision, 0, 'run_replaced'), /接管凭据/)
    await assert.rejects(() => bind(switched.binding.revision, 1, 'run_taken'), /已绑定其他项目/)
    await assert.rejects(() => bind(switched.binding.revision, 1, 'run_owner'), /独立的项目 Run/)
    await assert.rejects(() => bind(switched.binding.revision, 1, 'run_wrong_identity', projectSession.handle), /不属于当前会话/)
    const cancelled = await worker.request('project.lead', { projectId: 'p1', revision: switched.binding.revision, mode: 'cancel' })
    assert.equal(cancelled.binding.takeover, undefined)
    await assert.rejects(() => bind(cancelled.binding.revision, 1, 'run_cancelled'), /接管凭据/)
    await choose(projectSession.handle)
    await c.store.mutate('p1', undefined, p => { p.takeover!.expiresAt = new Date(Date.now() - 1).toISOString() })
    const expired = await read()
    assert.equal(expired.binding.takeover?.state, 'expired')
    await assert.rejects(() => bind(expired.binding.revision, 2, 'run_expired'), /接管凭据/)
    const final = await choose(replacement.handle)
    sessions = [old, projectSession]
    await assert.rejects(() => bind(final.binding.revision, 3, 'run_next'), /不在线/)
    sessions.push(replacement)
    const bound = await bind(final.binding.revision, 3, 'run_next')
    assert.equal(bound.project?.runId, 'run_next')
    assert.equal(bound.project?.mainAgentHandle, replacement.handle)
    assert.equal(bound.lead?.session?.agent, 'antigravity')
    await assert.rejects(() => worker.request('project.bind', { operation: 'bind', projectId: 'p1', revision: bound.project!.revision, requestId: 'unsafe-rebind', runId: 'run_other' }), /接管凭据/)
    assert.equal(bound.lead?.takeover, undefined)
    assert.equal(bound.lead?.session?.title, replacement.title)
    assert.deepEqual(bound.project?.tasks, p.tasks)
    await c.flush('p1')
    assert.equal(notices.filter(n => n.run === 'run_old' && n.body.includes('停止派活') && n.body.includes(replacement.title)).length, 1)
    const received = notices.filter(n => n.run === 'run_next').map(n => n.body)
    assert.equal(received.length, 2)
    assert.equal(received[0], '给当前项目主会话')
    assert.ok(received[1].includes(feedback.text) && received[1].includes(feedback.id))
    assert.equal((await c.store.get('p1')).deliveries.find(d => d.id === feedback.id)?.state, 'uncertain')
    await bind(final.binding.revision, 3, 'run_next')
    await c.flush('p1')
    assert.equal(notices.length, 3)
    const message = '把这个设置的保存提示补上。'
    await worker.request('workspace.message.receipt', { projectId: 'p1', requestId: 'forwarded', runId: 'run_owner', text: message })
    const source = (await c.store.get('p1')).events.find(e => e.source === 'workspace-agent')!
    await c.flush('p1')
    const delivery = notices.at(-1)!
    assert.equal(delivery.run, 'run_next')
    assert.ok(delivery.body.includes(`来源编号：${source.id}`))
    assert.ok(delivery.body.endsWith(message))
    assert.equal(delivery.body.includes(roleReminder.project), false)
    assert.equal((await c.store.get('p1')).events.find(e => e.id === source.id)?.text, message)
    sessions = []
    const offline = (await read()).binding.session
    assert.equal(offline?.online, 'offline'); assert.equal(offline?.title, replacement.title)
  } finally { c.stop(); await worker.deactivate() }
})

for (const mode of ['new', 'existing'] as const) test(`离线主用由备用代管时可切换到独立 Run：${mode}`, async () => {
  const p = fresh(projectRef), other = fresh(refs[1])
  const dead = { ...projectSession, handle: 'orca_session_id:codex_dead', agent: 'codex', online: 'offline' as const }
  const acting = { ...projectSession, handle: 'orca_session_id:antigravity_acting', agent: 'antigravity' }
  const occupied = { ...projectSession, handle: 'orca_session_id:other_project' }
  p.runId = 'run_old'
  p.mainAgentHandle = dead.handle
  p.mainSession = dead
  p.backup = { primary: dead.handle, handle: acting.handle, agent: acting.agent, phase: 'active', cycle: 'active', since: Date.now(), generation: 2 }
  p.leadAgents = { primary: { agent: 'claude' }, backup: null }
  other.mainAgentHandle = occupied.handle
  const host = mockHost({ storage: { 'project:p1': p as any, 'project:p2': other as any }, results: {
    'workspace.list': { workspaces: [testWorkspace], truncated: false }
  } })
  const sessions = [dead, acting, projectSession, occupied]
  const requests: string[] = [], notices: { run: string; recipient: string; id: string; body: string }[] = []
  const owner = (run: string) => run === p.runId ? acting.handle : projectSession.handle
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, {
    projects: async () => [projectRef, refs[1]],
    targets: async () => ({ sessions, workspaces: [{ workspace: projectWorkspaceId, name: '本项目', path: p.ref.path }] }),
    runBinding: async run => ({ owner: owner(run), generation: 2 }),
    identify: async () => projectSession,
    requestTakeover: async (handle, prompt) => { assert.equal(handle, projectSession.handle); requests.push(prompt) },
    launchMain: async (workspace, agent, prompt) => {
      assert.equal(workspace, projectSession.workspace); assert.equal(agent, projectSession.agent)
      assert.match(prompt, /等待 AgentBoat/)
      return projectSession.handle
    },
    send: async (run, d) => { notices.push({ run, recipient: owner(run), id: d.id, body: d.body }); return {} }
  }) } }, { host })
  try {
    await assert.rejects(() => worker.request('project.lead', { projectId: p.ref.id, revision: p.revision, mode: 'existing', handle: occupied.handle }), /已用于其他主会话/)
    const waiting = await worker.request('project.lead', { projectId: p.ref.id, revision: p.revision, mode, ...(mode === 'existing' ? { handle: projectSession.handle } : {}) })
    assert.equal(waiting.binding.runId, p.runId)
    assert.equal(waiting.binding.backup?.handle, acting.handle)
    assert.equal(waiting.binding.backup?.phase, 'active')
    assert.equal(waiting.binding.takeover?.state, 'waiting')
    assert.equal(requests.length, 1)
    assert.equal(notices.length, 0)
    const result = await worker.request('project.bind', { projectId: p.ref.id, operation: 'bind', revision: waiting.binding.revision,
      requestId: 'new-binding', runId: 'run_next', currentRunId: 'run_next', caller: projectSession.handle, token: tokenFrom(requests[0]) })
    assert.equal(result.project?.runId, 'run_next')
    assert.equal(result.project?.mainAgentHandle, projectSession.handle)
    assert.equal(result.lead?.takeover, undefined)
    assert.equal(result.lead?.backup, undefined)
    await c.flush(p.ref.id)
    assert.equal(notices.length, 1)
    assert.equal(notices[0].run, p.runId)
    assert.equal(notices[0].recipient, acting.handle)
    assert.equal(notices[0].id, `retired:${waiting.binding.takeover?.id}`)
    assert.match(notices[0].body, /请停止派活/)
  } finally { c.stop(); await worker.deactivate() }
})

test('legacy Codex lead keeps its standby when polling and saving the effective backup', async () => {
  const main = { ...projectSession, handle: 'orca_session_id:legacy-main', agent: 'codex' }
  const standby = { ...projectSession, handle: 'orca_session_id:legacy-standby', agent: 'antigravity' }
  const backup = { primary: main.handle, handle: standby.handle, agent: standby.agent, phase: 'standby' as const,
    cycle: 'existing', since: Date.now() }
  const p = { ...fresh(projectRef), runId: 'run_legacy', mainAgentHandle: main.handle, backup }
  const host = mockHost({ storage: { 'project:p1': p as any }, results: {
    'workspace.list': { workspaces: [testWorkspace], truncated: false }
  } })
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, {
    projects: async () => [projectRef],
    targets: async () => ({ sessions: [main, standby], workspaces: [{ workspace: projectWorkspaceId, name: projectRef.name, path: projectRef.path }] })
  }) } }, { host })
  const read = () => worker.request('project.lead', { projectId: projectRef.id })
  const saveLead = async (leadAgents: typeof p.leadAgents) =>
    worker.request('project.settings', { projectId: projectRef.id, revision: (await read()).binding.revision, leadAgents })
  try {
    await c.checkBackups()
    assert.deepEqual((await c.store.get(projectRef.id)).backup, backup)
    assert.deepEqual((await read()).leadAgents, { primary: { agent: 'antigravity' }, backup: { agent: 'antigravity' } })
    await assert.rejects(() => saveLead({ backup: { agent: 'codex' } }), /与当前主用相同/)
    await saveLead({ primary: { agent: 'codex' }, backup: { agent: 'antigravity' } })
    assert.deepEqual((await c.store.get(projectRef.id)).backup, backup)
  } finally { c.stop(); await worker.deactivate() }
})

test('project roles and new leads use the current workspace catalog and Orca launch preferences', async () => {
  const launches: string[][] = [], fakeCli = new OrcaRuntime(async () => 'never-start-a-real-process')
  ;(fakeCli as any).call = async (args: string[]) => {
    launches.push(args)
    return { outcome: { kind: 'structured', sessionId: 'fake-' + launches.length }, prompt: { outcome: 'journaled' } }
  }
  const host = mockHost({ storage: { 'project:p1': fresh(projectRef) as any }, results: {
    'workspace.list': { workspaces: [testWorkspace], truncated: false }, 'agents.list': { agents: [] }
  } })
  let c!: ReturnType<typeof createCoordinator>, ref = projectRef
  let installed = ['claude', 'codex', 'antigravity', 'qoder']
  const freshFlags: boolean[] = []
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, {
    projects: async () => [ref], requestTakeover: async () => {}, launchMain: fakeCli.launchMain.bind(fakeCli),
    installedAgents: async (workspace, fresh) => { assert.equal(workspace, projectWorkspaceId); freshFlags.push(fresh === true); return installed.map(id => ({ id, name: id, default: id === 'qoder' })) },
    targets: async () => ({ sessions: [], workspaces: [{ workspace: projectWorkspaceId, name: '本项目', path: ref.path }] })
  }) } }, { host })
  const read = () => worker.request('project.lead', { projectId: ref.id })
  const launch = async (agent?: string) => worker.request('project.lead', { projectId: ref.id, revision: (await read()).binding.revision, mode: 'new', ...(agent ? { agent } : {}) })
  try {
    assert.equal(defaultAgent((await read()).availableAgents!), 'qoder')
    const roles = { design: 'antigravity', code: 'codex', review: 'qoder' }
    const settings = await worker.request('project.settings', { projectId: ref.id, revision: (await read()).binding.revision, roles, template: 'code' })
    assert.deepEqual(settings.project!.roles, roles)
    assert.equal(settings.project!.leadAgents, undefined)
    assert.deepEqual((await read()).leadAgents, { primary: { agent: 'antigravity' }, backup: { agent: 'codex' } })
    for (const choice of [undefined, 'codex']) {
      const result = await launch(choice)
      assert.equal(result.binding.takeover?.target.handle, 'orca_session_id:fake-' + launches.length)
      assert.equal(result.binding.takeover?.state, 'waiting')
      assert.equal(result.binding.takeover?.backupAgent, choice === 'codex' ? 'antigravity' : 'codex')
      const argv = launches.at(-1)!, agent = choice ?? 'antigravity'
      const flag = (k: string) => argv.includes('--' + k) ? argv[argv.indexOf('--' + k) + 1] : undefined
      assert.equal(flag('agent'), agent)
      assert.equal(flag('model'), undefined)
      assert.equal(flag('effort'), undefined)
      assert.equal(flag('surface'), undefined)
      assert.equal(flag('worktree'), projectWorkspaceId)
      assert.match(flag('prompt')!, /等待 AgentBoat/)
      await assert.rejects(() => launch(choice), /已发起/)
      await worker.request('project.lead', { projectId: ref.id, revision: result.binding.revision, mode: 'cancel' })
    }
    const saveLead = async (leadAgents: import('./model').Project['leadAgents']) =>
      worker.request('project.settings', { projectId: ref.id, revision: (await read()).binding.revision, leadAgents })
    await assert.rejects(() => saveLead({ backup: { agent: 'antigravity' } }), /需要选择不同/)
    await saveLead({ primary: { agent: 'codex' }, backup: { agent: 'antigravity' } })
    const fresh = await read()
    const auto = { projectId: ref.id, revision: fresh.binding.revision, workspace: projectWorkspaceId, mode: 'new' as const, startOnly: true, template: 'code' }
    const manual = { projectId: auto.projectId, revision: auto.revision, mode: auto.mode }
    const double = await Promise.allSettled([worker.request('project.lead', auto), worker.request('project.lead', manual)])
    assert.equal(double.filter(r => r.status === 'fulfilled').length, 1)
    assert.equal((await read()).binding.takeover?.target.agent, 'codex')
    assert.equal((await read()).binding.takeover?.backupAgent, 'antigravity')
    installed = ['codex']
    assert.deepEqual((await read()).roleAgents?.map(a => a.id), ['codex'])
    await assert.rejects(() => worker.request('project.settings', { projectId: ref.id, revision: (host.data().storage['project:p1'] as any).revision, roles }), /不可用/)
    assert.deepEqual((await worker.request('project.read', { projectId: ref.id })).project?.roles, roles)
    await c.store.mutate(ref.id, undefined, project => { project.takeover!.state = 'sending' })
    await c.start()
    assert.equal((await read()).binding.takeover?.state, 'uncertain')
    await assert.rejects(() => launch('antigravity'), /不可用/)
    assert.equal(launches.length, 3)
    ref = { ...ref, workspace: '' }
    host.respond('workspace.list', { workspaces: [], truncated: false })
    assert.ok((await read()).workspaceError?.includes('没有工作区'))
    await assert.rejects(() => launch(), /没有工作区/)
    assert.equal(launches.length, 3)
    assert.ok(freshFlags.length > 0 && freshFlags.some(Boolean), 'lead/settings/switch paths must pass fresh=true')
  } finally { c.stop(); await worker.deactivate() }
})

for (const runId of ['', 'run_old']) test(`takeover can be replaced and cancelled while sending, old credentials stay invalid (${runId || 'unbound'})`, async () => {
  const other = { ...session, handle: 'orca_session_id:other', title: '另一个会话' }
  const host = mockHost({ storage: { workspace: { version: 1, revision: 0, runId, requests: [] } } })
  let c!: ReturnType<typeof createCoordinator>, started!: () => void, finish!: () => void
  const sending = new Promise<void>(r => { started = r }), delay = new Promise<void>(r => { finish = r })
  const prompts: string[] = []
  const worker = await mountWorker({ default: (api: OrcaWorkerApi) => { c = createCoordinator(api, {
    targets: async () => ({ sessions: [session, other], workspaces: [] }), identify: async handle => handle === session.handle ? session : other,
    requestTakeover: async (handle, prompt) => { prompts.push(prompt); if (handle === session.handle) { started(); await delay; throw Error('late timeout') } }
  }) } }, { host })
  try {
    const first = worker.request('workspace.agent.switch', { mode: 'existing', revision: 0, handle: session.handle })
    await sending
    const read = () => worker.request('workspace.agent', { operation: 'read' })
    const replacement = await worker.request('workspace.agent.switch', { mode: 'existing', revision: (await read()).revision, handle: other.handle })
    finish(); await first
    assert.equal((await read()).takeover?.id, replacement.takeover?.id)
    assert.equal((await read()).takeover?.state, 'waiting')
    const bind = (token: string, caller = other.handle) => worker.request('workspace.agent', { operation: 'bind', revision: (host.data().storage.workspace as any).revision, requestId: 'bind-test', runId: 'run_new', caller, token, checkOnly: true })
    await assert.rejects(() => bind(tokenFrom(prompts[0]), session.handle))
    assert.ok((await bind(tokenFrom(prompts[1]))).check?.canTakeOver)
    const cancelled = await worker.request('workspace.agent.switch', { mode: 'cancel', revision: (await read()).revision })
    assert.equal(cancelled.takeover, undefined); assert.equal(cancelled.runId, runId)
    await assert.rejects(() => bind(tokenFrom(prompts[1])))
    const retry = await worker.request('workspace.agent.switch', { mode: 'existing', revision: cancelled.revision, handle: other.handle })
    const accepted = await worker.request('workspace.agent', { operation: 'bind', revision: retry.revision, requestId: 'fresh-bind', runId: 'run_new', caller: other.handle, token: tokenFrom(prompts[2]) })
    assert.equal(accepted.runId, 'run_new'); assert.equal(accepted.takeover, undefined)
    await assert.rejects(() => bind(tokenFrom(prompts[2])))
  } finally { finish(); c.stop(); await worker.deactivate() }
})

test('unknown takeover send and old-agent notification are durable and never automatically retried', async () => {
  const host = mockHost({ storage: { workspace: { version: 1, revision: 0, runId: 'run_old', requests: [] } } })
  let c!: ReturnType<typeof createCoordinator>, sends = 0, requests = 0, prompt = ''
  const worker = await mountWorker({ default: (api: OrcaWorkerApi) => { c = createCoordinator(api, {
    projects: async () => [], verifyRun: async () => {}, identify: async () => session,
    targets: async () => ({ sessions: [session], workspaces: [] }),
    requestTakeover: async (_h, p) => { requests++; prompt = p; throw Error('test timeout') },
    send: async () => { sends++; throw Error('test notification timeout') }
  }) } }, { host })
  try {
    const t = await worker.request('workspace.agent.switch', { mode: 'existing', revision: 0, handle: session.handle })
    assert.equal(t.takeover?.state, 'uncertain'); assert.equal(t.runId, 'run_old')
    assert.ok(t.takeover?.error?.includes('未能确认送达'))
    await c.start(); await c.start(); assert.equal(requests, 1)
    const bound = await worker.request('workspace.agent', { operation: 'bind', revision: t.revision, requestId: 'test', caller: session.handle, runId: 'run_new', token: tokenFrom(prompt) })
    assert.equal(bound.runId, 'run_new')
    assert.equal((await c.store.workspace()).retired?.find(d => d.id.startsWith('retired:'))?.state, 'uncertain')
    await c.store.mutateWorkspace(w => { w.retired!.push({ id: 'lead-control:fixture', subject: '探测', body: '', state: 'sent' }) })
    assert.equal((await c.store.workspace()).retired?.some(d => d.id === 'lead-control:fixture'), false)
    assert.equal((await c.store.workspace()).retired?.find(d => d.id.startsWith('retired:'))?.state, 'uncertain')
    await c.start(); assert.equal(sends, 1)
  } finally { c.stop(); await worker.deactivate() }
})

for (const mode of ['existing', 'new'] as const) test(`main takeover ${mode}: target owns new Run, only valid token replaces the previous binding, notices follow new binding`, async () => {
  const project = fresh(refs[0]); project.runId = 'run_project'
  const binding = { version: 1, revision: 2, session: { ...session, handle: 'previous-handle' }, runId: 'run_old', requests: [] }
  const host = mockHost({ storage: { workspace: binding, 'project:p1': project as any } })
  const prompts: string[] = [], sends: { run: string; subject: string; body: string }[] = []
  let c!: ReturnType<typeof createCoordinator>, launched = 0
  const worker = await mountWorker({ default: (api: OrcaWorkerApi) => {
    c = createCoordinator(api, {
      projects: async () => refs, verifyRun: async () => {},
      identify: async (handle, run) => { if (handle !== session.handle || run !== 'run_next') throw Error('not own Run'); return session },
      targets: async () => ({ sessions: [session], workspaces: [{ workspace: session.workspace, name: session.workspaceName, path: session.path }] }),
      requestTakeover: async (handle, prompt) => { assert.equal(handle, session.handle); prompts.push(prompt) },
      launchMain: async (workspace, agent, prompt) => { assert.equal(workspace, session.workspace); assert.equal(agent, 'claude'); launched++; assert.match(prompt, /等待 AgentBoat/); return session.handle },
      send: async (run, d) => { sends.push({ run, subject: d.subject, body: d.body }); return {} }
    }, { sync: async () => {}, stop() {}, state: () => ({ state: 'off', message: '' }), send: async () => 'test' })
  } }, { host })
  try {
    const before = await worker.request('workspace.agent', { operation: 'read' })
    assert.equal(before.runId, 'run_old'); assert.equal(before.session?.handle, 'previous-handle')
    assert.deepEqual(host.data().storage.workspace, binding)
    const bind = { operation: 'bind' as const, runId: 'run_next', caller: session.handle, revision: 2, requestId: 'test-bind' }
    await assert.rejects(() => worker.request('workspace.agent', bind))
    const switching = await worker.request('workspace.agent.switch', { revision: 2, mode, ...(mode === 'existing' ? { handle: session.handle } : { workspace: session.workspace, agent: 'claude' }) })
    assert.equal(switching.runId, 'run_old'); assert.equal(switching.takeover?.state, 'waiting')
    assert.equal(launched, mode === 'new' ? 1 : 0)
    const token = tokenFrom(prompts[0]); assert.equal(JSON.stringify(host.data().storage).includes(token), false)
    const script = JSON.parse(/node (".*?") main-bind/.exec(prompts[0])![1])
    assert.ok(path.isAbsolute(script)); assert.ok(existsSync(script)); assert.match(prompts[0], /main-bind --auto/); assert.ok(!/--check|main-read/.test(prompts[0]))
    assert.ok(prompts[0].endsWith(roleReminder.workspace))
    assert.match(prompts[0], /先读 \$agentboat-workspace.*client\.mjs message.*项目主会话组织执行/)
    const skill = readFileSync(path.resolve(path.dirname(script), '../../workspace/skill/agentboat-workspace/SKILL.md'), 'utf8')
    assert.match(skill, /核对 ID\/路径\/repoId\/hostId.*client\.mjs message.*小拾检索.*项目主会话组织/)
    assert.equal(JSON.stringify(switching).includes('tokenHash'), false)
    const current = () => worker.request('workspace.agent', { operation: 'read' })
    await assert.rejects(() => worker.request('workspace.agent', { ...bind, revision: switching.revision, token: 'wrong' }))
    await assert.rejects(() => worker.request('workspace.agent', { ...bind, revision: switching.revision }))
    await assert.rejects(() => worker.request('workspace.agent', { ...bind, revision: switching.revision, token, caller: 'another' }))
    await c.store.mutateWorkspace(w => { w.takeover!.expiresAt = new Date(Date.now() - 1).toISOString() })
    const expiredRevision = (await current()).revision
    assert.equal((await current()).takeover?.state, 'expired')
    assert.equal((await current()).takeover?.error, '对方没在有效期内完成绑定')
    await assert.rejects(() => worker.request('workspace.agent', { ...bind, revision: expiredRevision, token }))
    await c.store.mutateWorkspace(w => { w.takeover!.expiresAt = new Date(Date.now() + 60000).toISOString() })
    const good = { ...bind, revision: (await current()).revision, token }
    const savedBeforeCheck = structuredClone(host.data().storage), sendsBeforeCheck = sends.length
    const checked = await worker.request('workspace.agent', { ...good, checkOnly: true })
    assert.equal(checked.check?.canTakeOver, true)
    assert.deepEqual(host.data().storage, savedBeforeCheck); assert.equal(sends.length, sendsBeforeCheck)
    assert.equal((await worker.request('workspace.agent', { ...good, checkOnly: true })).check?.canTakeOver, true)
    await assert.rejects(() => worker.request('workspace.agent', { ...good, checkOnly: true, token: undefined }))
    await c.store.mutateWorkspace(w => { w.takeover!.target.handle = '' })
    await assert.rejects(() => worker.request('workspace.agent', { ...good, checkOnly: true, revision: (host.data().storage.workspace as any).revision }))
    await c.store.mutateWorkspace(w => { w.takeover!.target.handle = session.handle })
    good.revision = (await current()).revision
    const bound = await worker.request('workspace.agent', good)
    assert.equal(bound.runId, 'run_next'); assert.equal(bound.session?.title, session.title); assert.equal(bound.session?.online, 'online')
    assert.ok(bound.securityBoundary?.includes('一次性凭据'))
    assert.ok(bound.boundAt); assert.equal(bound.takeover, undefined)
    assert.deepEqual(await worker.request('workspace.agent', good), bound)
    await assert.rejects(() => worker.request('workspace.agent', { ...good, revision: bound.revision, requestId: 'reused-token' }))
    await assert.rejects(() => worker.request('workspace.agent', { ...good, checkOnly: true, revision: bound.revision, requestId: 'check-reused-token' }))
    assert.equal(sends.filter(s => s.run === 'run_old' && s.subject === '工作间主 agent 已切换').length, 1)
    await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: 0, requestId: 'after-takeover', task: { id: 'after', title: '测试新通知', goal: '测试', phase: 'blocked' } })
    await c.flush('p1')
    assert.ok(sends.some(s => s.run === 'run_next' && s.subject.includes('测试新通知')))
    await c.store.mutateMessaging(m => { m.feishu = { enabled: true, appId: 'test-app', chatIds: ['chat'], senderIds: ['owner'] } })
    await c.ingest('test-app', { id: 'new-feishu', source: 'feishu', sourceId: 'test-app:event', threadId: '', chatId: 'chat', senderId: 'owner', text: '测试新飞书消息', receivedAt: new Date().toISOString() })
    await c.flushMailbox()
    assert.ok(sends.some(s => s.run === 'run_next' && s.subject === '飞书工作间消息' && s.body.endsWith('测试新飞书消息\n回复用 feishu-reply，eventId 填来源编号。')))
    assert.equal(sends.filter(s => s.run === 'run_old').length, 1)
    const saved = JSON.stringify(host.data().storage)
    await worker.request('workspace.overview'); await worker.request('project.read', { projectId: 'p1' })
    assert.equal(JSON.stringify(host.data().storage), saved)
    assert.deepEqual(worker.refusals, [])
  } finally { c.stop(); await worker.deactivate() }
})

test('chatNotDeclarable: plugin independently reads Run and sessions, never queries run-current for a chat', async () => {
  const runtime = new OrcaRuntime(async () => 'unused'), calls: string[][] = []
  let observation = 'live'
  ;(runtime as any).call = async (args: string[]) => {
    calls.push(args)
    if (args[1] === 'run-current') throw Error('chatNotDeclarable: cannot declare another chat')
    if (args[1] === 'run-show') return { run: { id: args[3], coordinator_handle: null, consumer_generation: 1 } }
    if (args[0] === 'terminal') return { terminals: [] }
    return { worktrees: [{ address: { environment: 'local', worktree: session.workspace }, path: session.path, agents: [{ paneKey: 'structured-agent-session-test-next:pane', agentType: 'claude', subagentObservation: observation }] }] }
  }
  await assert.rejects(() => (runtime as any).call(['orchestration', 'run-current', '--from', session.handle]), /chatNotDeclarable/)
  calls.length = 0
  await runtime.verifyRun('run_next')
  assert.equal((await runtime.identify(session.handle, 'run_next', 'run_next')).handle, session.handle)
  await assert.rejects(() => runtime.identify(session.handle, 'run_next', 'run_other'), /自报/)
  await assert.rejects(() => runtime.identify(session.handle, 'run_next'), /自报/)
  await assert.rejects(() => runtime.identify('orca_session_id:missing', 'run_next', 'run_next'), /在线/)
  observation = 'unverifiable'
  await assert.rejects(() => runtime.identify(session.handle, 'run_next', 'run_next'), /在线/)
  assert.ok(calls.some(a => a[1] === 'run-show'))
  assert.equal(calls.some(a => a.includes('run-current') || a.includes('--from')), false)
})

test('new-agent launch accepts Orca 1.4.258 flat receipts and uses the chat session ID, not its tab handle', async () => {
  const runtime = new OrcaRuntime(async () => 'unused')
  const chat = { outcome: { kind: 'structured', sessionId: 'claude_test', handle: 'structured-agent-session-claude_test' }, prompt: { outcome: 'journaled' } }
  for (const result of [chat]) {
    ;(runtime as any).call = async () => result
    assert.equal(await runtime.launchMain('workspace', 'claude', 'test'), 'orca_session_id:claude_test')
  }
  ;(runtime as any).call = async () => ({ outcome: { kind: 'terminal', handle: 'terminal-exact' }, prompt: { outcome: 'handed-to-terminal' } })
  assert.equal(await runtime.launchMain('workspace', 'claude', 'test'), 'terminal-exact')
  ;(runtime as any).call = async () => ({ outcome: chat.outcome, prompt: { outcome: 'unknown' } })
  await assert.rejects(() => runtime.launchMain('workspace', 'claude', 'test'), /待核对/)
  ;(runtime as any).call = async () => ({ outcome: { kind: 'structured', handle: 'structured-agent-session-unknown' }, prompt: chat.prompt })
  await assert.rejects(() => runtime.launchMain('workspace', 'claude', 'test'), /待核对/)
})

test('Run coordinator, when Orca provides it, independently rejects a conflicting caller', async () => {
  const runtime = new OrcaRuntime(async () => 'unused')
  ;(runtime as any).call = async () => ({ run: { id: 'run_next', coordinator_handle: 'terminal-owner' } })
  await runtime.verifyRun('run_next', 'terminal-owner')
  await assert.rejects(() => runtime.verifyRun('run_next', 'terminal-other'), /协调者/)
  await runtime.verifyRun('run_next')
  ;(runtime as any).call = async () => ({ run: { id: 'run_next', coordinator_handle: null } })
  await runtime.verifyRun('run_next', session.handle)
})

test('status count follows submissions, feedback, hide and restore; command opens overview', async () => {
  const host = mockHost(), opened: boolean[] = []
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: (api: OrcaWorkerApi) => { c = createCoordinator(api, {
    projects: async () => refs, verifyRun: async () => {}, send: async () => ({}), openOverview: async () => { opened.push(true) }
  }) } }, { host })
  const count = async () => { await c.updateStatus(); return (host.callsOf('statusBar.update').at(-1) as any).text }
  try {
    assert.equal(await count(), '工作间 · 待处理 0')
    const initialUpdates = host.callsOf('statusBar.update').length
    await c.updateStatus()
    assert.equal(host.callsOf('statusBar.update').length, initialUpdates)
    await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: 0, requestId: 'status', task: { id: 't', title: '测试数量', goal: '测试', phase: 'working', decisions: [{ id: 'd', question: '测试问题', options: ['是'] }] } })
    assert.equal(await count(), '工作间 · 待处理 1')
    await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: 1, requestId: 'plain-progress', task: { id: 't', phase: 'working', progress: '更新进度' } })
    let p = await c.store.get('p1')
    assert.equal(p.tasks[0].decisions[0].answer, undefined)
    p = (await worker.request('project.visibility', { projectId: 'p1', revision: p.revision, hidden: true })).project!
    assert.equal(await count(), '工作间 · 待处理 0')
    p = (await worker.request('project.visibility', { projectId: 'p1', revision: p.revision, hidden: false })).project!
    assert.equal(await count(), '工作间 · 待处理 1')
    await worker.request('project.feedback', { projectId: 'p1', revision: p.revision, items: [{ taskId: 't', kind: 'decision', itemId: 'd', answer: '是'  }] })
    assert.equal(await count(), '工作间 · 待处理 0')
    await worker.command('workspace.overview'); assert.equal(opened.length, 1)
    assert.ok(worker.posts.some(p => p.event === 'workspace.open'))
    assert.deepEqual(worker.refusals, [])
  } finally { c.stop(); await worker.deactivate() }
})

test('Orca send and takeover subjects have one project-coordinator prefix without changing stored deliveries', async () => {
  const runtime = new OrcaRuntime(async () => 'unused'), calls: string[][] = []
  ;(runtime as any).call = async (args: string[]) => { calls.push(args); return { mutation: { requestId: 'mock-receipt' } } }
  for (const subject of ['模拟提醒', '【项目协作】模拟提醒']) {
    const delivery = { id: 'test-only', subject, body: '模拟正文', state: 'pending' as const }, before = structuredClone(delivery)
    await runtime.send('run_mock', delivery)
    const args = calls.at(-1)!
    assert.equal(args[args.indexOf('--subject') + 1], '【项目协作】模拟提醒')
    assert.equal(args[args.indexOf('--type') + 1], 'status')
    assert.deepEqual(delivery, before)
  }
  await runtime.requestTakeover('mock-session', '模拟接管提示')
  const args = calls.at(-1)!
  assert.equal(args[args.indexOf('--subject') + 1], '【项目协作】请接管工作间主 agent')
  assert.equal(args[args.indexOf('--type') + 1], 'handoff')
})

test('runtime target parser uses exact chat session and terminal pane; unknown liveness is never online', () => {
  const ws = { address: { environment: 'local', worktree: 'identity:workspace' }, path: '/test', displayName: '工作区', agents: [
    { paneKey: 'structured-agent-session-test-session:pane', conversationName: '会话', agentType: 'claude', subagentObservation: 'live' },
    { paneKey: 'structured-agent-session-idle:pane', agentType: 'claude', subagentObservation: 'unverifiable' },
    { paneKey: 'structured-agent-session-closed:pane', agentType: 'claude', subagentObservation: 'exited' },
    { paneKey: 'tab:leaf', agentType: 'codex', agentWait: { liveness: 'live' } },
    { paneKey: 'structured-agent-session-stale:pane', agentType: 'claude', state: 'working' },
    { paneKey: 'structured-agent-session-child:pane', parentPaneKey: 'parent', subagentObservation: 'live' }
  ] }
  const t = mainTargets([ws], [{ tabId: 'tab', leafId: 'leaf', handle: 'terminal-exact', connected: true, writable: true }])
  assert.deepEqual(t.sessions.map(s => [s.handle, s.online]), [['orca_session_id:test-session', 'online'], ['orca_session_id:idle', 'unknown'], ['orca_session_id:closed', 'offline'], ['terminal-exact', 'online'], ['orca_session_id:stale', 'unknown']])
  assert.equal(mainTargets([{ ...ws, hostId: 'remote' }], []).sessions.length, 0)
  for (const time of [undefined, NaN, Infinity, 0]) {
    const [session] = mainTargets([{ ...ws, agents: [{ ...ws.agents[4], stateStartedAt: time }] }], []).sessions
    assert.equal(session.state, 'working')
    assert.equal(Object.hasOwn(session, 'stateStartedAt'), time === 0)
  }
})

test('Orca 创建 Run 校验归属，关闭终端失败不阻断解绑', async () => {
  const runtime = new OrcaRuntime(async () => 'no-process')
  const calls: string[][] = []
  let run = { id: 'run_ok-1', coordinator_handle: 'term' }
  ;(runtime as any).call = async (args: string[]) => {
    calls.push(args)
    if (args[0] === 'terminal') throw Error('already closed')
    return { run }
  }
  assert.equal(await runtime.createRun('目标', 'term'), run.id)
  assert.deepEqual(calls[0], ['orchestration', 'run-create', '--objective', '目标', '--from', 'term'])
  await assert.rejects(() => runtime.createRun('目标', 'other'), /目标会话/)
  run = { ...run, id: 'run_invalid id' }
  await assert.rejects(() => runtime.createRun('目标', 'term'), /有效 Run/)
  assert.equal((await runtime.closeTerminal(session.handle)).closed, false)
  assert.equal(calls.length, 3)
  assert.ok((await runtime.closeTerminal('term')).warning)
  assert.deepEqual(calls.at(-1), ['terminal', 'close', '--terminal', 'term'])
})

test('工作间直绑后仅当前协调者能管理项目，重开与解绑清除旧备用控制和告警', async () => {
  const p = fresh(projectRef), other = fresh(refs[1])
  const occupied = { ...projectSession, handle: 'occupied' }, existing = { ...projectSession, handle: 'terminal-existing' }
  other.mainAgentHandle = occupied.handle; other.runId = 'run_other'
  const host = mockHost({ storage: { 'project:p1': p as any, 'project:p2': other as any }, results: {
    'workspace.list': { workspaces: [testWorkspace], truncated: false }, 'agents.list': { agents: [] }
  } })
  const notices: string[] = [], closed: string[] = []
  let c!: ReturnType<typeof createCoordinator>, owner = session.handle, runs = 0
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, {
    projects: async () => [projectRef, other.ref],
    targets: async () => ({ sessions: [session, existing, occupied, { ...existing, handle: 'offline', online: 'offline' }],
      workspaces: [{ workspace: projectWorkspaceId, name: '本项目', path: projectRef.path }] }),
    runBinding: async () => ({ owner, generation: 1 }),
    createRun: async () => 'run_' + ++runs,
    launchMain: async (workspace, agent, prompt) => {
      assert.equal(workspace, projectWorkspaceId); assert.equal(agent, 'codex')
      assert.ok(!prompt.includes('bind')); return 'terminal-new'
    },
    requestTakeover: async (handle, body) => {
      notices.push(body)
      if (handle === existing.handle) throw Error('mail failed')
    },
    closeTerminal: async handle => { closed.push(handle); throw Error('closed') }
  }) } }, { host })
  const identity = { caller: session.handle, runId: 'run_1' }, base = { ...identity, projectId: p.ref.id }
  const create = { ...base, mode: 'new' as const, agent: 'codex', goal: '保留交接目标' }
  const bind = { ...base, mode: 'existing' as const, handle: existing.handle, replace: true }
  const seedBackup = () => c.store.mutate(p.ref.id, undefined, row => {
    row.backup = { primary: 'old', handle: 'standby', agent: 'claude', phase: 'taking', cycle: 'old', since: 1,
      problem: '主用和备用均停住', notified: ['bothStopped:old:p:offline:b:offline'] }
    row.deliveries.push({ id: 'lead-notice:old', subject: '旧备用', body: '主用和备用均停住', state: 'pending' },
      { id: 'lead-control:old', subject: '旧接管', body: '', state: 'pending', control: { cycle: 'old', action: 'take', handle: 'standby' } })
    row.takeover = { id: 'old', target: projectSession, state: 'uncertain', tokenHash: 'old', expiresAt: new Date(Date.now() + 600000).toISOString() }
  })
  try {
    const w = await worker.request('workspace.agent.switch', { mode: 'existing', revision: 0, handle: session.handle })
    assert.equal(w.runId, identity.runId); assert.ok(w.boundAt); assert.equal(w.takeover, undefined)
    assert.match(notices[0], /run_1.*overview --brief/)
    assert.ok(!notices[0].includes('main-bind'))
    await assert.rejects(() => worker.request('workspace.manageProjectLead', { ...create, caller: 'forged' }), /工作间/)
    await assert.rejects(() => worker.request('workspace.manageProjectLead', { ...bind, runId: other.runId }), /工作间/)
    await assert.rejects(() => worker.request('project.lead.unbind', { ...base, caller: 'forged' }), /工作间/)
    await assert.rejects(() => worker.request('workspace.agent.unbind', identity), /--confirm/)
    owner = 'other'
    await assert.rejects(() => worker.request('workspace.agent.unbind', { ...identity, confirm: true }), /协调者/)
    owner = session.handle
    const created = await worker.request('workspace.manageProjectLead', create)
    assert.equal(created.binding.runId, 'run_2'); assert.equal(created.binding.session?.handle, 'terminal-new')
    assert.match(notices[1], /run_2.*read p1/); assert.match(notices[1], /保留交接目标/)
    await assert.rejects(() => worker.request('workspace.manageProjectLead', create), /--replace/)
    for (const handle of ['offline', session.handle, occupied.handle])
      await assert.rejects(() => worker.request('workspace.manageProjectLead', { ...bind, handle }), /不可用|其他主会话/)
    await seedBackup()
    const switched = await worker.request('workspace.manageProjectLead', bind)
    assert.equal(switched.binding.runId, 'run_3'); assert.ok(switched.warning)
    assert.equal(switched.binding.backup, undefined); assert.equal(switched.binding.takeover, undefined)
    assert.ok(!(await c.store.get(p.ref.id)).deliveries.some(d => d.id.startsWith('lead-')))
    await seedBackup()
    const removed = await worker.request('project.lead.unbind', { ...base, closeTerminal: true })
    assert.equal(removed.binding.runId, ''); assert.ok(removed.warning)
    assert.deepEqual(closed, [existing.handle])
    const saved = await c.store.get(p.ref.id)
    assert.ok(!saved.takeover && !saved.backup && !saved.mainAgentHandle && !saved.mainSession)
    assert.ok(!saved.deliveries.some(d => d.id.startsWith('lead-')))
    const before = await c.store.all()
    const cleared = await worker.request('workspace.agent.unbind', { ...identity, confirm: true, closeTerminal: true })
    assert.equal(cleared.runId, ''); assert.deepEqual(await c.store.all(), before)
    assert.deepEqual(closed, [existing.handle])
    await assert.rejects(() => worker.request('workspace.manageProjectLead', create), /工作间/)
  } finally { c.stop(); await worker.deactivate() }
})
