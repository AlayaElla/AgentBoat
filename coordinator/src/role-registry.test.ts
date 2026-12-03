import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { refs, sample } from './fixtures'
import { testCoordinator as createCoordinator } from './test-runtime'
import type { AgentSession } from './model'
import { projectDeliveryBody, roleReminder } from './role-registry'

test('compact prompts point to role skills and retain handoff, feedback and acceptance rules', () => {
  for (const [role, skill] of [['workspace', 'agentboat-workspace'], ['project', 'orca-project-coordinator']] as const) {
    assert.ok(roleReminder[role].length < 140)
    assert.ok(roleReminder[role].includes('$' + skill))
    assert.match(roleReminder[role], /禁用 Computer Use.*真实桌面、窗口或键鼠/)
  }
  const original = '用户原话及原任务 task_original'
  assert.equal(projectDeliveryBody(original), original + '\n\n' + roleReminder.project)
  const workspace = readFileSync(path.resolve(__dirname, '../../workspace/skill/agentboat-workspace/SKILL.md'), 'utf8')
  const project = readFileSync(path.resolve(__dirname, '../skill/orca-project-coordinator/SKILL.md'), 'utf8')
  assert.match(workspace, /原项目 Run.*worker-start.*工作间自己的 Run/)
  assert.match(workspace, /nativeMail.*sourceId.*messageId.*uncertain: true.*原请求编号.*原 Run/)
  assert.match(workspace, /已有目录.*不写 skill.*project.lead\/startOnly.*短读/)
  assert.match(project, /先读项目 skills.*他人改动/)
  assert.match(project, /worker-feedback.*转达原话.*原验收版本和范围再返修/)
  assert.match(project, /executions.*runId.*taskId.*dispatchId.*agent.*本次确认.*更新进度省略/)
  assert.match(project, /changes_requested.*ownerSource[\s\S]+原验收编号交新版/)
  assert.match(project, /paused.*原任务、事项编号[\s\S]+reply-decision/)
  assert.match(project, /artifactIds[\s\S]+\.agentboat\/skill-reviews.json/)
  const brief = /这条短提示：「(.+)」/.exec(project)![1]
  assert.ok(brief.length < 170)
  assert.match(brief, /\$orca-project-coordinator.*「执行者」.*禁用 Computer Use.*实际差异.*原问题答复/)
})

test('role registry mirrors active bindings, replaces old roles and drops deleted projects', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentboat-roles-')), file = path.join(dir, 'roles.json')
  const project = sample().project!
  project.mainAgentHandle = 'orca_session_id:claude_previous'
  const agy = 'orca_session_id:10000000-0000-4000-9000-000000000003'
  let available = [...refs]
  let main: AgentSession = { handle: 'orca_session_id:claude_main', workspace: 'main', workspaceName: '主会话', path: dir, online: 'online', agent: 'claude', title: '主会话' }
  const host = mockHost({ storage: { 'project:p1': project as any } })
  let c!: ReturnType<typeof createCoordinator>
  let catalogReads = 0
  const worker = await mountWorker({ default: api => { c = createCoordinator({ ...api, storage: {
    ...api.storage, keys: (...args) => { catalogReads++; return api.storage.keys(...args) }
  } }, {
    projects: async () => available, identify: async () => main,
    removeProject: async ref => { available = available.filter(p => p.id !== ref.id) }
  }, undefined, path.join(dir, 'exports'), undefined, file) } }, { host })
  const read = () => JSON.parse(readFileSync(file, 'utf8')).sessions
  const errors: unknown[] = []
  let samples = 0
  let watcher: ReturnType<typeof setInterval> | undefined
  try {
    await c.start()
    assert.equal(read()['orca_session_id:claude_previous'].runId, project.runId)
    watcher = setInterval(() => { try { read(); samples++ } catch (e) { errors.push(e) } }, 1)
    await worker.request('workspace.agent', { operation: 'bind', revision: 0, runId: 'run_workroom', currentRunId: 'run_workroom', caller: main.handle, requestId: 'workspace-bind' })
    assert.equal(read()[main.handle].role, 'workspace-main')
    assert.equal(read()[main.handle].directory, dir)
    await c.checkBackups(); await c.flush('p1')
    const before = catalogReads
    await c.store.mutate('p1', undefined, p => { p.tasks[0].progress = '只更新进度' })
    await c.store.mutateMessaging(m => { m.inbox.push({ appId: 'demo', state: 'pending',
      event: { id: 'demo', source: 'feishu', sourceId: 'demo', senderId: 'demo', threadId: 'demo', chatId: 'demo', receivedAt: '', text: 'secret text never projected' } }) })
    assert.equal(catalogReads, before)
    assert.equal(read()[main.handle].summary, undefined)
    assert.ok(!readFileSync(file, 'utf8').includes('secret text'))
    await c.store.mutate('p1', undefined, p => { p.runId = 'run_next'; p.mainAgentHandle = 'orca_session_id:claude_next' })
    assert.equal(read()['orca_session_id:claude_previous'], undefined)
    assert.equal(read()['orca_session_id:claude_next'].projectId, 'p1')
    await c.checkBackups(); await c.flush('p1')
    await c.store.mutate('p1', undefined, p => {
      p.mainAgentHandle = agy
      p.mainSession = { ...main, agent: 'antigravity', handle: agy }
    })
    await c.start()
    assert.equal(read()['orca_session_id:claude_next'], undefined)
    assert.equal(read()[agy].agent, 'antigravity')
    assert.equal(read()[agy].runId, 'run_next')
    assert.equal((await c.store.get('p1')).tasks.length, project.tasks.length)
    await c.store.mutate('p1', undefined, p => { p.runId = 'run_codex'; p.mainAgentHandle = 'orca_session_id:codex_next'; delete p.mainSession })
    assert.equal(read()[agy], undefined)
    assert.equal(read()['orca_session_id:claude_next'], undefined)
    assert.equal(read()['orca_session_id:codex_next'].runId, 'run_codex')
    await c.store.mutate('p1', undefined, p => { p.backup = { primary: p.mainAgentHandle!, handle: 'orca_session_id:claude_spare', agent: 'claude', phase: 'active', since: 1, cycle: 'test', history: [] } })
    assert.equal(read()['orca_session_id:codex_next'].standby, true)
    assert.equal(read()['orca_session_id:claude_spare'].standby, undefined)
    const old = main.handle
    main = { ...main, handle: 'orca_session_id:claude_replacement' }
    await c.store.mutateWorkspace(w => { w.session = main; w.runId = 'run_replacement' })
    assert.equal(read()[old], undefined)
    assert.equal(read()[main.handle].role, 'workspace-main')
    main = { ...main, handle: 'orca_session_id:10000000-0000-4000-9000-000000000001' }
    await c.store.mutateWorkspace(w => { w.session = main })
    assert.equal(read()[main.handle], undefined)
    const spare = 'orca_session_id:codex_old_standby'
    await c.store.mutateWorkspace(w => { w.backup = { primary: main.handle, handle: spare, agent: 'codex', phase: 'standby', cycle: 'old', since: 1, history: [] } })
    assert.equal(read()[spare], undefined)
    await c.store.mutateWorkspace(w => { w.backup!.phase = 'taking'; w.backup!.credential = 'issued' })
    assert.equal(read()[spare].standby, true)
    await c.store.mutateWorkspace(w => { w.bot = { id: 'bot-1', name: '测试', agent: 'claude', paused: false } })
    assert.equal(read()[main.handle].bot, true)
    assert.equal(read()[spare], undefined)
    await c.store.mutateWorkspace(w => { w.runId = ''; delete w.session; delete w.backup; delete w.bot })
    assert.equal(read()[main.handle], undefined)
    await c.checkBackups(); await c.flush('p1')
    const ref = await c.store.get('p1')
    await worker.request('project.delete', { projectId: 'p1', revision: ref.revision, confirm: 'p1' })
    assert.deepEqual(read(), {})
    assert.deepEqual(readdirSync(dir).sort(), ['exports', 'roles.json'])
    assert.ok(samples > 0)
    assert.deepEqual(errors, [])
  } finally { clearInterval(watcher); c.stop(); await worker.deactivate(); rmSync(dir, { recursive: true, force: true }) }
})
