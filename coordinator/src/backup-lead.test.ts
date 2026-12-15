import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { testCoordinator } from './test-runtime'
import { fingerprint, fresh, receiveEvent, sourceDelivery, submitTask } from './store'
import { refs } from './fixtures'
import type { AgentSession, ContactRoutes, Delivery, LeadAction, Project, Workspace } from './model'
import { stopped } from './backup-lead'
import { mainTargets, OrcaRuntime, projectLeadQuotaReceipt, type TargetInventory } from './runtime'

const now = Date.now(), minute = 60_000
const primary: AgentSession = { handle: 'orca_session_id:claude_lead', workspace: refs[0].workspace, workspaceName: '项目', path: refs[0].path, title: '主用', online: 'online', agent: 'claude', state: 'done' }

test('在线主用存在超过十五分钟的待办且已知不在工作时才需要探测', () => {
  assert.ok(stopped({ ...primary, online: 'offline' }, undefined, now))
  assert.equal(stopped(primary, undefined, now), undefined)
  assert.equal(stopped(primary, now - 15 * minute, now), undefined)
  assert.ok(stopped(primary, now - 15 * minute - 1, now))
  for (const state of ['working', 'future']) assert.equal(stopped({ ...primary, state }, 1, now), undefined)
  assert.equal(stopped({ ...primary, online: 'unknown' }, 1, now), undefined)
})

async function fixture(project: Project, workspace?: Workspace, exports?: string, main = primary) {
  const host = mockHost({ storage: { ['project:' + project.ref.id]: project as any, ...(workspace ? { workspace: workspace as any } : {}) }, results: {
    'workspace.list': { workspaces: [{ id: project.ref.workspace.replace(/^id:/, ''), projectId: project.ref.repoId, hostId: 'local', path: project.ref.path, kind: 'worktree', name: '项目', branch: 'main' }], truncated: false }
  } })
  const env = { sessions: [main], inventoryFailed: false, available: true, failLaunch: false, owner: main.handle as string | null, generation: 1, installed: ['claude', 'codex'], spaces: [{ workspace: main.workspace, name: '项目', path: main.path }], launches: [] as { workspace: string; agent: string; options: unknown; prompt: string }[],
    inventory: undefined as (() => TargetInventory) | undefined,
    quotaHistory: undefined as Parameters<typeof projectLeadQuotaReceipt>[0],
    contactRoute: { dispatch: 'ctx_contact' } as ContactRoutes[string], launchHandle: 'orca_session_id:backup',
    catalogReads: 0, contacts: [] as string[], mailRuns: [] as string[], mailFailed: false, failedDelivery: '', attemptedDelivery: undefined as Delivery | undefined,
    controls: [] as { handle: string; prompt: string }[], deliveries: [] as string[], sentDeliveries: [] as Delivery[], reports: [] as any[] }
  let c!: ReturnType<typeof testCoordinator>
  const worker = await mountWorker({ default: api => {
    c = testCoordinator(api, {
      projects: async () => { env.catalogReads++; return env.available ? [project.ref] : [] },
      targets: async () => {
        if (env.inventoryFailed) throw Error('inventory timed out')
        return env.inventory?.() ?? { sessions: env.sessions, workspaces: env.spaces }
      },
      runBinding: async id => ({ owner: env.owner, generation: id === 'run_park' ? 1 : env.generation, objective: id === 'run_park' ? 'AgentBoat 备用待命 ' + (await c.store.get(project.ref.id)).backup?.cycle : undefined }),
      projectLeadQuota: async (handle, runId) => projectLeadQuotaReceipt(env.quotaHistory, handle.slice('orca_session_id:'.length), runId),
      syncContacts: async jobs => { env.contacts = jobs.map(j => j.id); return Object.fromEntries(jobs.map(j => [j.id, env.contactRoute])) },
      installedAgents: async () => env.installed.map(id => ({ id, name: id, default: id === 'codex' })),
      identify: async (handle, run, own) => { assert.equal(run, own); return (env.inventory?.() ?? env).sessions.find(s => s.handle === handle)! },
      mail: async runId => {
        env.mailRuns.push(runId)
        if (env.mailFailed) throw Error('inbox timed out')
        return { reports: [], questions: [], waiting: env.reports }
      },
      launchMain: async (workspace, agent, prompt, options) => {
        env.launches.push({ workspace, agent, prompt, options })
        if (env.failLaunch) throw Error('模拟启动回执丢失')
        env.sessions.push({ ...main, handle: env.launchHandle, title: '备用', agent })
        return env.launchHandle
      },
      requestTakeover: async (handle, prompt) => { env.controls.push({ handle, prompt }) },
      send: async (run, d) => {
        env.sentDeliveries.push(d)
        env.deliveries.push([run, env.owner, d.subject].join('|'))
        if (d.id === env.failedDelivery) {
          env.attemptedDelivery = (await c.store.get(project.ref.id)).deliveries.find(row => row.id === d.id)
          throw Error('send timed out')
        }
        return {}
      }
    }, undefined, exports)
  } }, { host })
  const poll = async () => { await c.checkBackups(); await c.flush(project.ref.id) }
  const command = (action: LeadAction, note?: string, receipt: { confirm?: boolean; currentRunId?: string; generation?: number; standbyRunId?: string } = {}) => {
    const msg = [...env.controls].reverse().find(m => m.prompt.includes(' lead-' + action + ' '))!
    const token = msg.prompt.split(' lead-' + action + ' ')[1].split(' ')[1]
    return worker.request('lead.control', { action, runId: project.runId, caller: msg.handle === 'dispatch:ctx_contact' ? main.handle : msg.handle, token, note, ...receipt })
  }
  return { c, worker, env, poll, command, close: async () => { c.stop(); await worker.deactivate() } }
}
const bound = () => ({ ...fresh(refs[0]), leadAgents: { primary: { agent: 'claude' }, backup: { agent: 'codex' } },
  runId: 'run_project', mainAgentHandle: primary.handle, mainSession: primary })

const codexLead = { ...primary, handle: 'orca_session_id:codex_original', agent: 'codex' }
const actingBackup = { ...primary, handle: 'orca_session_id:antigravity_acting', title: '代管会话', agent: 'antigravity' }
const closedChat = 'Agent session codex_original has ended: its chat was closed. No message was sent.'
const activeProject = (): Project => ({ ...bound(), mainAgentHandle: codexLead.handle, mainSession: codexLead,
  leadAgents: { primary: { agent: 'codex' }, backup: { agent: 'antigravity' } }, backup: {
    primary: codexLead.handle, handle: actingBackup.handle, agent: actingBackup.agent, phase: 'active', cycle: 'active-cycle', since: now, generation: 2,
    contact: { id: 'contact', workspace: primary.workspace, primary: codexLead.handle, projectId: refs[0].id }
  } })

test('转正代管备用沿用原 Run，将同代理的备用偏好改为继承', async () => {
  const p = activeProject()
  submitTask(p, { id: 'task', title: '正在执行', goal: '保留工作', phase: 'working', executions: [{ runId: p.runId, taskId: 'task_worker', dispatchId: 'ctx_worker', agent: 'codex' }] })
  p.takeover = { id: 'pending', state: 'waiting', target: primary, tokenHash: fingerprint('unused'), expiresAt: new Date(now + minute).toISOString() }
  const { env, poll, c, worker, close } = await fixture(p, undefined, undefined, codexLead)
  const read = () => worker.request('project.lead', { projectId: p.ref.id })
  env.sessions = [actingBackup]
  env.owner = null
  env.generation = 2
  env.launchHandle = 'orca_session_id:codex_new_backup'
  env.installed.push('antigravity')
  try {
    await poll()
    const before = await read()
    assert.equal(before.backupPrimaryUnavailable, true)
    assert.equal(before.binding.backup?.phase, 'active')
    const switched = await worker.request('project.lead', { projectId: p.ref.id, revision: before.binding.revision, mode: 'promote' })
    assert.equal(switched.binding.runId, p.runId)
    assert.deepEqual(switched.binding.session, actingBackup)
    assert.equal(switched.binding.takeover, undefined)
    assert.deepEqual(switched.leadAgents.backup, { agent: 'codex' })
    assert.equal(switched.binding.backup, undefined)
    await poll()
    await c.store.mutate(p.ref.id, undefined, row => { row.deliveries.push({ id: 'still-working', subject: '排队事项', body: '保留 Run', state: 'pending' }) })
    await c.flush(p.ref.id)
    const after = await c.store.get(p.ref.id)
    assert.equal(after.mainAgentHandle, actingBackup.handle)
    assert.deepEqual(after.mainSession, actingBackup)
    assert.deepEqual(after.tasks, p.tasks)
    assert.deepEqual(after.leadAgents, { primary: p.leadAgents!.primary })
    assert.equal(after.backup?.primary, actingBackup.handle)
    assert.equal(after.backup?.phase, 'standby')
    assert.equal(after.backup?.handle, env.launchHandle)
    assert.equal(after.backup?.contact, undefined)
    assert.deepEqual(env.contacts, [])
    assert.deepEqual(env.launches.map(l => l.agent), ['codex'])
    assert.ok(env.deliveries.includes([p.runId, env.owner, '排队事项'].join('|')))
    assert.equal(after.deliveries.some(d => d.id.startsWith('retired:')), false)
    const updated = await worker.request('project.settings', { projectId: p.ref.id, revision: after.revision, leadAgents: { backup: { agent: 'claude' } } })
    assert.equal(updated.project?.leadAgents?.backup?.agent, 'claude')
  } finally { await close() }
})

test('工作间选择代管备用也可转正，须使用已绑定的工作间 Run', async () => {
  const p = activeProject()
  const preferences = { primary: { agent: 'antigravity' }, backup: { agent: 'codex' } }
  p.leadAgents = preferences
  const { env, poll, worker, close } = await fixture(p, { version: 1, revision: 0, runId: 'run_owner', requests: [] }, undefined, codexLead)
  env.sessions = [codexLead, actingBackup]
  env.contactRoute = { error: closedChat }
  env.owner = actingBackup.handle
  env.generation = 2
  env.installed.push('antigravity')
  try {
    await poll()
    const before = await worker.request('project.lead', { projectId: p.ref.id })
    const request = { projectId: p.ref.id, revision: before.binding.revision, mode: 'existing' as const, handle: actingBackup.handle }
    await assert.rejects(() => worker.request('workspace.projectLead', { ...request, runId: 'run_other' }), /已绑定的工作间主 agent Run/)
    const switched = await worker.request('workspace.projectLead', { ...request, runId: 'run_owner' })
    assert.equal(switched.binding.session?.handle, actingBackup.handle)
    assert.deepEqual(switched.leadAgents, preferences)
  } finally { await close() }
})

test('交回时原主消失，可将仍持有同一代 Run 的在线备用转正', async () => {
  const p = activeProject()
  p.backup!.phase = 'returning'
  p.backup!.credential = fingerprint('resume')
  const { env, poll, worker, close } = await fixture(p, undefined, undefined, codexLead)
  env.sessions = [codexLead, actingBackup]
  env.owner = actingBackup.handle
  env.generation = 2
  try {
    const read = () => worker.request('project.lead', { projectId: p.ref.id })
    assert.equal((await read()).backupPrimaryUnavailable, undefined)
    env.sessions = [actingBackup]
    await poll()
    const before = await read()
    assert.equal(before.binding.backup?.phase, 'returning')
    assert.equal(before.backupPrimaryUnavailable, true)
    const promote = (revision: number) => worker.request('project.lead', { projectId: p.ref.id, revision, mode: 'promote' })
    env.generation++
    await assert.rejects(() => promote(before.binding.revision), /代次/)
    env.generation--
    const saved = await worker.request('project.settings', { projectId: p.ref.id, revision: before.binding.revision, leadAgents: { backup: null } })
    assert.equal(saved.project?.leadAgents?.backup, null)
    assert.equal(saved.lead?.backup?.phase, 'returning')
    const switched = await promote(saved.project!.revision)
    assert.equal(switched.binding.runId, p.runId)
    assert.equal(switched.binding.session?.handle, actingBackup.handle)
    assert.equal(switched.leadAgents.backup, null)
    assert.notEqual(switched.binding.backup?.phase, 'returning')
  } finally { await close() }
})

test('交回时备用已泊车，同代空 owner 不能解除代管', async () => {
  const p = activeProject()
  p.backup!.phase = 'returning'
  p.backup!.standbyRunId = 'run_park'
  const { env, c, worker, close } = await fixture(p, undefined, undefined, codexLead)
  env.sessions = [actingBackup]
  env.owner = null
  env.generation = p.backup!.generation!
  try {
    const request = { projectId: p.ref.id, revision: p.revision }
    await assert.rejects(() => worker.request('project.lead', { ...request, mode: 'promote' }), /Run 归属/)
    await assert.rejects(() => worker.request('project.settings', { ...request, leadAgents: { backup: null } }), /Run 归属/)
    assert.deepEqual(await c.store.get(p.ref.id), p)
  } finally { await close() }
})

test('代管恢复要求可靠离线证据和匹配的 Run 归属', async () => {
  const p = activeProject(), { env, c, poll, worker, close } = await fixture(p, undefined, undefined, codexLead)
  const read = () => worker.request('project.lead', { projectId: p.ref.id })
  const change = async (mode: 'promote' | 'new' | 'existing') => worker.request('project.lead', {
    projectId: p.ref.id, mode, revision: (await read()).binding.revision, handle: actingBackup.handle
  })
  const settings = async () => worker.request('project.settings', { projectId: p.ref.id, revision: (await read()).binding.revision, leadAgents: { backup: { agent: 'claude' } } })
  env.sessions = [actingBackup]
  env.installed.push('antigravity')
  try {
    for (const phase of ['opening', 'taking', 'handoff'] as const) {
      await c.store.mutate(p.ref.id, undefined, row => { row.backup!.phase = phase })
      await assert.rejects(() => change('promote'), /正在代管项目 Run/)
      await assert.rejects(() => change('new'), /备用正在启动或处理/)
      await assert.rejects(() => change('existing'), /备用正在启动或处理/)
      await assert.rejects(settings, /备用正在启动或处理/)
    }
    await c.store.mutate(p.ref.id, undefined, row => { row.backup!.phase = 'active' })
    for (const [online, route] of [
      ['online', { error: '联络 Run 暂时不可用' }], ['unknown', { error: closedChat.replace('codex_original', 'another_chat') }],
      ['online', { closed: true }], ['unknown', {}]
    ] as const) {
      env.sessions = [{ ...codexLead, online }, actingBackup]
      env.contactRoute = route
      await poll()
      assert.equal((await read()).backupPrimaryUnavailable, undefined)
      await assert.rejects(() => change('promote'), /原主会话仍可能接回/)
      await assert.rejects(() => change('new'), /备用正在启动或处理/)
      await assert.rejects(() => change('existing'), /备用正在启动或处理/)
      await assert.rejects(settings, /备用正在启动或处理/)
    }
    env.inventoryFailed = true
    assert.equal((await read()).backupPrimaryUnavailable, undefined)
    await assert.rejects(() => change('promote'), /inventory timed out/)
    env.inventoryFailed = false
    env.sessions = [{ ...codexLead, online: 'offline' }, actingBackup]
    assert.equal((await read()).backupPrimaryUnavailable, true)
    env.owner = 'other-coordinator'
    env.generation = 2
    await assert.rejects(() => change('promote'), /Run 归属/)
    env.owner = null
    env.generation = 3
    await assert.rejects(() => change('promote'), /Run 归属/)
    env.sessions[1] = { ...actingBackup, workspace: 'another-workspace' }
    await assert.rejects(() => change('promote'), /不在项目工作区内在线/)
    await c.store.mutate(p.ref.id, undefined, row => { row.hidden = true })
    await assert.rejects(() => change('promote'), /项目已隐藏/)
    assert.equal((await c.store.get(p.ref.id)).mainAgentHandle, codexLead.handle)
    assert.equal(env.launches.length, 0)
  } finally { await close() }
})

test('备用代管时保存继承的备用偏好，会复核首轮漏报的原主会话', async () => {
  const p = activeProject()
  delete p.leadAgents
  const { env, c, worker, close } = await fixture(p, undefined, undefined, codexLead)
  let reads = 0
  env.inventory = () => ({ sessions: reads++ ? [codexLead, actingBackup] : [actingBackup], workspaces: env.spaces })
  try {
    await assert.rejects(() => worker.request('project.settings', { projectId: p.ref.id, revision: p.revision,
      leadAgents: { backup: { agent: 'codex' } } }), /备用正在启动或处理/)
    assert.equal(reads, 2)
    assert.deepEqual(await c.store.get(p.ref.id), p)
  } finally { await close() }
})

for (const [field, update] of [['归属', { owner: 'other-coordinator' }], ['代次', { generation: 3 }]] as const) {
  test(`转正复核会话时 Run ${field}变化，保留原项目绑定`, async () => {
    const p = activeProject(), { env, c, worker, close } = await fixture(p, undefined, undefined, codexLead)
    env.owner = null
    env.generation = 2
    let reads = 0
    env.inventory = () => {
      if (++reads === 2) Object.assign(env, update)
      return { sessions: [actingBackup], workspaces: env.spaces }
    }
    try {
      await assert.rejects(() => worker.request('project.lead', { projectId: p.ref.id, revision: p.revision, mode: 'promote' }), /Run 归属/)
      assert.equal(reads, 2)
      assert.deepEqual(await c.store.get(p.ref.id), p)
    } finally { await close() }
  })
}

test('终端漏报或写前复核时活性变为未知，仍保留代管和原 Run', async () => {
  const old = { ...codexLead, handle: 'term_original' }, p = activeProject()
  p.mainAgentHandle = old.handle
  p.mainSession = old
  p.backup!.primary = old.handle
  p.backup!.contact!.primary = old.handle
  const { env, c, worker, close } = await fixture(p, undefined, undefined, old)
  const next = 'orca_session_id:claude_next'
  const worktree = { address: { environment: 'local', worktree: old.workspace }, path: old.path }
  const onlineChats = [actingBackup.handle, next].map(handle => ({ paneKey: 'structured-agent-session-' + handle.split(':')[1] + ':pane', subagentObservation: 'live', agentType: 'antigravity' }))
  const terminalPane = { paneKey: 'tab:leaf', agentType: 'codex' }
  const terminal = { tabId: 'tab', leafId: 'leaf', handle: old.handle }
  const inventory = (agents: object[], terminals: object[] = []) => mainTargets([{ ...worktree, agents: [...onlineChats, ...agents] }], terminals)
  const missing = inventory([]), anonymous = inventory([terminalPane])
  const unverified = [inventory([{ ...terminalPane, address: old.handle }]), anonymous, inventory([terminalPane], [terminal]), inventory([], [terminal])]
  const input = { projectId: p.ref.id, revision: p.revision }
  const change = (mode: 'promote' | 'new' | 'existing') => worker.request('project.lead', { ...input, mode, ...(mode === 'existing' ? { handle: next } : {}) })
  const settings = () => worker.request('project.settings', { ...input, leadAgents: { backup: { agent: 'claude' } } })
  env.owner = actingBackup.handle
  env.generation = 2
  env.installed.push('antigravity')
  try {
    for (const current of unverified) {
      env.inventory = () => current
      const read = await worker.request('project.lead', { projectId: p.ref.id })
      assert.equal(read.binding.session?.online, 'unknown')
      assert.equal(read.backupPrimaryUnavailable, undefined)
      await assert.rejects(() => change('promote'), /原主会话仍可能接回/)
      await assert.rejects(() => change('new'), /备用正在启动或处理/)
      await assert.rejects(() => change('existing'), /备用正在启动或处理/)
      await assert.rejects(settings, /备用正在启动或处理/)
    }
    for (const [operation, error] of [[() => change('promote'), /原主会话仍可能接回/],
      [() => change('new'), /备用正在启动或处理/], [() => change('existing'), /备用正在启动或处理/], [settings, /备用正在启动或处理/]] as const) {
      let reads = 0
      env.inventory = () => reads++ ? anonymous : missing
      await assert.rejects(operation, error)
      assert.equal(reads, 2)
    }
    assert.equal(env.launches.length, 0)
    assert.equal(env.controls.length, 0)
    assert.equal((await c.store.get(p.ref.id)).revision, p.revision)

    env.inventory = () => missing
    const switched = await change('existing')
    const token = /--auto (?:\S+ )?([\w-]+)/.exec(env.controls[0].prompt)![1]
    let reads = 0
    // The recipient stays visible for identify, then the original terminal reappears during binding.
    env.inventory = () => reads++ < 2 ? missing : anonymous
    await assert.rejects(() => worker.request('project.bind', { ...input, operation: 'bind', revision: switched.binding.revision,
      requestId: 'stale-recovery', runId: 'run_next', currentRunId: 'run_next', caller: next, token }), /原主会话仍可能接回/)
    assert.equal(reads, 3)
    const saved = await c.store.get(p.ref.id)
    assert.equal(saved.runId, p.runId)
    assert.equal(saved.mainAgentHandle, old.handle)
    assert.deepEqual(saved.backup, { ...p.backup })
    assert.equal(saved.deliveries.length, 0)
  } finally { await close() }
})
test('主用绑定在其他项目工作区时，只在该工作区可用后原地补开备用', async () => {
  const p = { ...bound(), ref: refs[1] }, { env, poll, c, close } = await fixture(p)
  try {
    env.spaces = [p.ref]
    await poll()
    const missing = (await c.store.get(p.ref.id)).backup
    assert.equal(missing?.phase, 'unavailable')
    assert.equal(missing?.problem, '找不到已绑定主会话的工作区')
    assert.equal(env.launches.length, 0)
    env.spaces.push(refs[0])
    await poll()
    assert.deepEqual(env.launches.map(l => l.workspace), [primary.workspace])
    assert.equal((await c.store.get(p.ref.id)).backup?.phase, 'standby')
  } finally { await close() }
})

for (const agent of ['codex', 'antigravity']) test('项目主用探测超时后接管和交回原 Run：' + agent, async () => {
  const main = { ...primary, agent, handle: `orca_session_id:${agent}_lead` }
  const p: Project = { ...fresh(refs[0]), runId: 'run_project', mainAgentHandle: main.handle, mainSession: main }
  const { env, poll, command, c, close } = await fixture(p, undefined, undefined, main)
  env.installed.push('antigravity')
  const realNow = Date.now
  let clock = now
  Date.now = () => clock
  try {
    await Promise.all([poll(), poll()])
    assert.equal(env.launches.length, 1)
    assert.ok(env.launches[0].prompt.includes('$orca-project-coordinator'))
    assert.equal(env.launches[0].agent, agent === 'codex' ? 'antigravity' : 'codex')
    assert.deepEqual(env.launches[0].options, {})
    assert.equal(env.controls.length, 0)
    env.reports.push({ at: now - 16 * minute, title: '执行者已完成', report: { id: 'msg_1', body: '完成', at: now - 16 * minute, taskId: 't', dispatchId: 'd', runId: p.runId } })
    await c.refreshQuestions()
    await poll()
    assert.equal(env.controls.length, 1)
    assert.equal(env.controls[0].handle, main.handle)
    assert.ok(env.controls[0].prompt.includes('lead-ready'))
    clock += 10 * minute - 1
    await poll()
    assert.equal(env.controls.length, 1)
    clock++
    await poll(); await poll()
    assert.equal(env.controls.length, 2)
    assert.ok(env.controls[1].prompt.includes('执行者已完成'))
    assert.deepEqual(await command('take'), { useRun: p.runId })
    env.owner = env.controls[1].handle
    env.generation = NaN
    await assert.rejects(() => command('take'), /代次/)
    await poll(); assert.equal((await c.store.get(p.ref.id)).backup?.phase, 'taking')
    env.generation = 2
    // Orca changed its owner just before the plugin restarted; recover from run-show.
    const interrupted = await c.store.get(p.ref.id)
    const reboot = await fixture(interrupted, undefined, undefined, main)
    try {
      reboot.env.owner = env.owner; reboot.env.sessions = env.sessions
      await reboot.poll()
      assert.equal((await reboot.c.store.get(p.ref.id)).backup?.phase, 'active')
      assert.equal(reboot.env.launches.length, 0)
      assert.equal(reboot.env.controls.length, 0)
    } finally { await reboot.close() }
    await poll()
    assert.deepEqual(await command('take'), { done: true })
    await c.store.mutate(p.ref.id, undefined, p => { p.deliveries.push({ id: 'after', state: 'pending', subject: '新任务', body: '消息' }) })
    await c.flush(p.ref.id)
    assert.ok(env.deliveries.includes(p.runId + '|' + env.owner + '|新任务'))
    assert.equal((await c.store.get(p.ref.id)).backup?.phase, 'active')
    await poll()
    assert.equal(env.controls.length, 2)
    await c.store.mutate(p.ref.id, undefined, p => { p.backup!.since -= 61 * minute })
    await poll(); await poll()
    assert.equal(env.controls.length, 3)
    assert.equal(env.controls[2].handle, 'dispatch:ctx_contact')
    await command('ready'); await c.flush(p.ref.id)
    await command('ready')
    await command('handoff', '已验收 A，剩 B'); await c.flush(p.ref.id)
    assert.ok(env.controls.at(-1)!.prompt.includes('剩 B'))
    assert.deepEqual(await command('resume'), { useRun: p.runId })
    env.owner = main.handle
    await command('resume'); await command('resume')
    assert.equal((await c.store.get(p.ref.id)).backup?.phase, 'standby')
    assert.equal(env.controls.length, 5)
  } finally { Date.now = realNow; await close() }
})

test('无任务的历史来源不算积压，主用只对当前 Run 的未处理消息探测', async () => {
  const p = bound()
  const event = { id: 'old', source: 'owner', sourceId: 'old', threadId: '', chatId: '', senderId: 'owner', text: '项目状态如何？', receivedAt: new Date(now - 24 * 60 * minute).toISOString() }
  p.events.push(event, { ...event, id: 'sent', sourceId: 'sent', receivedAt: new Date(now - 16 * minute).toISOString() })
  p.deliveries.push({ id: 'sent', subject: '进展', body: '', state: 'sent' })
  const { c, env, poll, command, close } = await fixture(p)
  const realNow = Date.now
  let clock = now
  Date.now = () => clock
  try {
    await poll(); await poll()
    assert.equal((await c.store.get(p.ref.id)).backup?.phase, 'standby')
    assert.equal(env.controls.length, 0)
    env.reports.push({ at: clock - 16 * minute, title: 'Run 尚未读取的新消息' })
    await c.refreshQuestions()
    await poll()
    assert.deepEqual(env.controls.map(m => m.handle), [primary.handle])
    clock += 9 * minute
    await command('ready'); await command('ready')
    const saved = await c.store.get(p.ref.id)
    assert.equal(saved.backup?.phase, 'standby')
    assert.equal(saved.backup?.confirmedAt, clock)
    assert.equal(saved.events[0].taskId, undefined)
    clock += 24 * 60 * minute
    const reboot = await fixture(saved)
    try {
      reboot.env.sessions = env.sessions
      await reboot.poll(); await reboot.poll()
      assert.equal(reboot.env.controls.length, 0)
      reboot.env.reports.push({ at: clock, title: 'Run 新一轮待办' })
      await reboot.c.refreshQuestions()
      clock += 16 * minute
      await reboot.poll()
      assert.deepEqual(reboot.env.controls.map(m => m.handle), [primary.handle])
      assert.equal((await reboot.c.store.get(p.ref.id)).backup?.phase, 'probing')
    } finally { await reboot.close() }
  } finally { Date.now = realNow; await close() }
})

for (const kind of ['原生', '旧队列', '旧提示词队列'] as const) test('在线 Antigravity 额度失败从原 Run 一次接管，保留已读但未登记的来源：' + kind, async () => {
  const native = kind === '原生'
  const main = { ...primary, agent: 'antigravity', handle: 'orca_session_id:antigravity_lead' }
  const standby = { ...primary, agent: 'codex', handle: 'orca_session_id:codex_backup' }
  const p: Project = { ...bound(), mainAgentHandle: main.handle, mainSession: main,
    leadAgents: { primary: { agent: 'antigravity' }, backup: { agent: 'codex' } },
    backup: { primary: main.handle, handle: standby.handle, agent: standby.agent, phase: 'standby', cycle: 'standby-cycle',
      since: now - minute, generation: 1 } }
  const sourceId = 'workspace-agent:' + fingerprint('first-request')
  receiveEvent(p, { id: sourceId, source: 'workspace-agent', sourceId: 'first-request', threadId: sourceId,
    chatId: '', senderId: 'run_workspace', text: '第一条请求', receivedAt: new Date(now - 500).toISOString() })
  if (native) { p.events[0].nativeMail = { runId: p.runId, messageId: 'msg_first' }; p.deliveries = [] }
  submitTask(p, { id: 'old', title: '现有任务', goal: '沿用原任务', phase: 'working',
    executions: [{ runId: p.runId, taskId: 'task_existing', dispatchId: 'ctx_existing', agent: 'claude' }] })
  const { env, poll, command, c, close } = await fixture(p, undefined, undefined, main)
  env.sessions.push(standby)
  try {
    await c.flush(p.ref.id)
    const delivery = (await c.store.get(p.ref.id)).deliveries.find(d => d.id === sourceId)
    const sent = native ? sourceDelivery(p, p.events[0]) : env.sentDeliveries.find(d => d.id === sourceId)!
    if (native) assert.equal(delivery, undefined)
    else {
      assert.equal(delivery!.state, 'sent')
      assert.equal(delivery!.body, '')
      assert.equal(delivery!.receiptHash, fingerprint(sent.body))
    }
    const body = kind === '旧提示词队列' ? sent.body + '\n\n升级前的项目角色说明' : sent.body
    const sessionId = 'antigravity_lead'
    const mail = { kind: 'message', role: 'user', blocks: [{ type: 'text', text: `Orca mail\n${body}` }],
      from: { kind: 'agent', orchestration: { message: 'mail-notice', mailbox: `run:${p.runId}`, messages: [{ messageId: 'msg_first', runId: p.runId,
        from: 'plugin:alayaella.agentboat', content: { body: [10, 10 + body.length] } }] } } }
    const scope = { kind: 'turn', turnItemId: 'latest-turn' }
    const failure = { kind: 'status', tone: 'error', text: 'Individual quota reached' }
    const turn = { state: 'completed', outcome: 'failure', completedAt: now, userItemId: 'orca:prompt' }
    const reply = { ok: true, page: { sessionId, working: false, actionablePromptIds: [],
      latestTurn: { itemId: scope.turnItemId, turn }, items: [{ itemId: turn.userItemId, body: mail }, { turnScope: scope, body: failure }] } }
    for (const page of [
      { ...reply.page, latestTurn: { ...reply.page.latestTurn, turn: { ...turn, outcome: 'success' } } },
      { ...reply.page, items: [reply.page.items[0], { turnScope: scope, body: { ...failure, text: 'Connection lost' } }] },
      { ...reply.page, items: [reply.page.items[0], { turnScope: scope, body: { kind: 'message', role: 'assistant', text: failure.text } }] },
      { ...reply.page, items: [reply.page.items[0], { turnScope: { ...scope, turnItemId: 'old-turn' }, body: failure }] }
    ]) {
      env.quotaHistory = { ...reply, page }
      await poll()
      assert.equal(env.controls.length, 0)
    }
    assert.equal(projectLeadQuotaReceipt(reply, sessionId, 'run_other'), undefined)
    assert.deepEqual(projectLeadQuotaReceipt({ ...reply, page: { ...reply.page,
      items: [reply.page.items[0], { turnScope: scope, body: { kind: 'status', failure: { kind: 'usageLimitReached' } } }] } }, sessionId, p.runId),
    { completedAt: now, sourceBodies: [body] })
    env.quotaHistory = reply
    env.generation = 2
    await poll()
    assert.equal(env.controls.length, 0)
    env.generation = 1
    env.owner = null
    await poll(); await poll()
    assert.deepEqual(env.controls.map(c => c.handle), [standby.handle])
    const prompt = env.controls[0].prompt
    assert.ok(prompt.includes(`lead-take ${p.runId} `) && prompt.includes(' --full') && prompt.includes('ctx_existing'))
    assert.ok(prompt.includes(`本轮未登记来源：${sourceId}。`))
    assert.deepEqual(await command('take'), { useRun: p.runId })
    env.generation++
    const receipt = { confirm: true, currentRunId: p.runId, generation: env.generation }
    assert.deepEqual(await command('take', undefined, receipt), { done: true })
    assert.deepEqual(await command('take', undefined, receipt), { done: true })
    const after = await c.store.get(p.ref.id)
    assert.equal(after.runId, p.runId)
    assert.equal(after.mainAgentHandle, main.handle)
    assert.equal(after.backup?.phase, 'active')
    assert.deepEqual(after.tasks, p.tasks)
    assert.deepEqual(after.events, p.events)
    assert.deepEqual(after.deliveries.find(d => d.id === sourceId), delivery)
    assert.equal(env.sentDeliveries.filter(d => d.id === sourceId).length, native ? 0 : 1)
    assert.equal(env.launches.length, 0)
  } finally { await close() }
})

test('收件箱失败时保留积压探测，确认主用离线后仍接管', async () => {
  const p = bound()
  p.deliveries.push({ id: 'unconfirmed', targetRunId: p.runId, subject: '待核对投递', body: '', state: 'uncertain', createdAt: now - 16 * minute })
  const { c, env, poll, close } = await fixture(p)
  const realNow = Date.now
  let clock = now
  Date.now = () => clock
  try {
    await poll()
    env.mailFailed = true
    await c.refreshQuestions(); await poll()
    assert.equal(env.controls.length, 0)
    env.mailFailed = false
    await c.refreshQuestions(); await poll()
    assert.match(env.controls[0].prompt, /lead-ready/)

    clock += 11 * minute
    env.mailFailed = true
    await c.refreshQuestions(); await poll()
    assert.equal((await c.store.get(p.ref.id)).backup?.phase, 'probing')
    assert.equal(env.controls.length, 1)

    env.sessions[0] = { ...primary, online: 'offline' }
    let reads = 0
    env.inventory = () => { reads++; return { sessions: env.sessions, workspaces: env.spaces } }
    await poll()
    assert.equal(reads, 2)
    assert.equal((await c.store.get(p.ref.id)).backup?.phase, 'taking')
    assert.match(env.controls[1].prompt, /lead-take/)
    assert.match(env.controls[1].prompt, /\$orca-project-coordinator.*核对当前会话、原 Run 和 Task.*原任务及事项.*禁用 Computer Use/)
    assert.match(env.controls[1].prompt, /收件箱待核对/)
    assert.equal(env.controls[1].handle, env.launchHandle)
  } finally { Date.now = realNow; await close() }
})

test('原生收件不明来源只探测原 Run，已核实来源依赖未读收件而非自建投递', async () => {
  const p = bound()
  p.events.push({ id: 'native-unknown', source: 'workspace-agent', sourceId: 'native', threadId: 'native', chatId: '',
    senderId: 'run_owner', text: '保留原话', receivedAt: new Date(now - 16 * minute).toISOString(), nativeMail: { runId: p.runId } })
  const { c, env, poll, close } = await fixture(p)
  try {
    await c.refreshQuestions(); await poll(); await poll()
    assert.deepEqual(env.controls.map(m => m.handle), [primary.handle])
    assert.equal((await c.store.get(p.ref.id)).deliveries.some(d => d.id === 'native-unknown'), false)
    await c.store.mutate(p.ref.id, undefined, row => {
      submitTask(row, { id: 'claimed-native', title: '认领原话', goal: '目标', phase: 'working', sourceIds: ['native-unknown'] })
      row.events[0].taskId = 'claimed-native'
      row.backup!.phase = 'standby'
    })
    env.controls.length = 0
    await c.refreshQuestions(); await poll()
    assert.equal(env.controls.length, 0)
    await c.store.mutate(p.ref.id, undefined, row => {
      delete row.events[0].taskId
      row.events[0].nativeMail!.messageId = 'msg_verified'
      row.backup!.phase = 'standby'
    })
    env.controls.length = 0
    await c.refreshQuestions(); await poll()
    assert.equal(env.controls.length, 0)
  } finally { await close() }
})

test('无任务的超时投递保留旧 Run 回执，换 Run 后不触发探活', async () => {
  const p = bound()
  const at = now - 60 * minute
  receiveEvent(p, { id: 'forwarded', source: 'workspace-agent', sourceId: 'forwarded', threadId: 'forwarded', chatId: '',
    senderId: 'run_owner', text: '转交消息', receivedAt: new Date(at).toISOString() })
  p.deliveries.push({ id: 'legacy', subject: '历史待核对', body: '', state: 'uncertain', createdAt: at })
  const { c, worker, env, poll, close } = await fixture(p)
  try {
    env.failedDelivery = 'forwarded'
    await poll()
    const old = await c.store.get(p.ref.id)
    const receipt = old.deliveries.find(d => d.id === 'forwarded')!
    assert.equal(env.attemptedDelivery?.state, 'sending')
    assert.equal(env.attemptedDelivery?.targetRunId, p.runId)
    assert.equal(receipt.state, 'uncertain')
    assert.equal(receipt.targetRunId, p.runId)
    assert.ok(old.events.every(e => !e.taskId))

    const next = { ...primary, handle: 'orca_session_id:next' }
    env.sessions.push(next)
    const switched = await worker.request('project.lead', { projectId: p.ref.id, mode: 'existing', revision: old.revision, handle: next.handle })
    const token = /--auto (?:\S+ )?([\w-]+)/.exec(env.controls[0].prompt)![1]
    env.owner = next.handle; env.launchHandle = 'orca_session_id:next_backup'
    await worker.request('project.bind', { projectId: p.ref.id, operation: 'bind', revision: switched.binding.revision,
      requestId: 'switch-run', runId: 'run_next', currentRunId: 'run_next', caller: next.handle, token })
    await c.refreshQuestions()
    await poll(); await poll()
    const saved = await c.store.get(p.ref.id)
    assert.equal(saved.runId, 'run_next')
    assert.equal(saved.backup?.phase, 'standby')
    assert.equal(env.controls.length, 1)
    assert.deepEqual(saved.deliveries.find(d => d.id === 'forwarded'), receipt)
    assert.deepEqual(saved.deliveries.find(d => d.id === 'legacy'), p.deliveries[1])
  } finally { await close() }
})

test('聊天 Run 的空 handle 使用已有绑定，接管和交回都核对本会话回执与最新代次', async () => {
  const p = bound(), { c, env, poll, command, close } = await fixture(p)
  try {
    env.owner = null
    await poll()
    assert.deepEqual(env.contacts, [])
    assert.equal(env.launches.length, 1)
    env.sessions = env.sessions.filter(s => s.handle !== primary.handle)
    await poll()
    assert.deepEqual(await command('take'), { useRun: p.runId })
    const confirm = (action: LeadAction, generation: number, currentRunId = p.runId) =>
      command(action, undefined, { confirm: true, generation, currentRunId })
    await assert.rejects(() => confirm('take', 1), /回执/)
    env.generation = 2
    await poll()
    assert.equal((await c.store.get(p.ref.id)).backup?.phase, 'taking')
    assert.deepEqual(env.contacts, [])
    assert.deepEqual(await command('take'), { checkRun: p.runId })
    await assert.rejects(() => confirm('take', 1), /回执/)
    await assert.rejects(() => confirm('take', 2, 'run_other'), /回执/)
    await confirm('take', 2)
    env.sessions.push(primary)
    await c.store.mutate(p.ref.id, undefined, row => { row.backup!.since -= 61 * minute })
    await poll()
    await command('ready'); await c.flush(p.ref.id)
    await command('handoff', '剩余工作已登记', { standbyRunId: 'run_park' }); await c.flush(p.ref.id)
    assert.deepEqual(await command('resume'), { useRun: p.runId })
    env.generation++
    await confirm('resume', 3)
    await poll(); assert.deepEqual(env.contacts, [])
    env.sessions = env.sessions.filter(s => s.handle !== primary.handle)
    await poll(); assert.equal(env.controls.at(-1)?.handle, 'run:run_park')
    assert.equal((await c.store.get(p.ref.id)).backup?.phase, 'taking')
  } finally { await close() }
})

test('联络只在接管成功后建立，重启延用原编号，取消、切换、隐藏和删除时撤销', async () => {
  const p = bound()
  const b = { primary: primary.handle, agent: 'codex', handle: 'orca_session_id:backup', phase: 'active' as const,
    since: now, cycle: 'take-cycle', contact: { id: 'f15efee8-33d0-4655-b50f-2c427d2c5c10', workspace: primary.workspace, primary: primary.handle } }
  const exports = mkdtempSync(path.join(os.tmpdir(), 'agentboat-contact-'))
  const { c, env, poll, close } = await fixture({ ...p, backup: b }, undefined, exports)
  try {
    await poll(); await poll()
    assert.deepEqual(env.contacts, [b.contact.id])
    env.available = false; await poll(); assert.deepEqual(env.contacts, [])
    env.available = true; await poll()
    const saved = await c.store.get(p.ref.id)
    const reboot = await fixture(saved)
    try { await reboot.poll(); assert.deepEqual(reboot.env.contacts, [b.contact.id]) } finally { await reboot.close() }
    for (const phase of ['taking', 'failed', 'standby'] as const) {
      await c.store.mutate(p.ref.id, undefined, r => { r.backup!.phase = phase })
      await poll(); assert.deepEqual(env.contacts, [])
    }
    await c.store.mutate(p.ref.id, undefined, r => { r.hidden = true; r.backup!.phase = 'active' })
    await poll(); assert.deepEqual(env.contacts, [])
    await c.store.mutate(p.ref.id, undefined, r => { r.hidden = false; r.runId = 'run_replaced'; delete r.backup })
    await poll(); assert.deepEqual(env.contacts, [])
    await c.store.remove(p.ref.id, (await c.store.get(p.ref.id)).revision, async () => { env.available = false })
    await c.checkBackups(); assert.deepEqual(env.contacts, [])
    assert.ok(env.mailRuns.every(id => [p.runId, 'run_replaced'].includes(id)))
  } finally { await close(); rmSync(exports, { recursive: true, force: true }) }
})

test('联络路由恢复前交回通知保留在队列，恢复后只发送一次', async () => {
  const p = bound()
  const backup = { primary: primary.handle, agent: 'codex', handle: 'orca_session_id:backup', phase: 'returning' as const,
    since: now, cycle: 'cycle', contact: { id: 'contact', workspace: primary.workspace, primary: primary.handle } }
  const { c, env, poll, close } = await fixture({ ...p, backup, deliveries: [{ id: 'resume', subject: '', body: '', state: 'pending',
    targetRunId: p.runId, control: { action: 'resume', cycle: backup.cycle, handle: primary.handle } }] })
  try {
    env.owner = backup.handle
    await c.flush(p.ref.id)
    assert.equal((await c.store.get(p.ref.id)).deliveries[0].state, 'pending')
    await poll(); await poll()
    assert.deepEqual(env.controls.map(m => m.handle), ['dispatch:ctx_contact'])
  } finally { await close() }
})

test('没有备用的原因按角色通知一次，原因修复后自动清除', async () => {
  const p = bound(), w = { version: 1, revision: 1, requests: [], runId: 'run_workspace', session: { ...primary, workspace: 'id:workspace', path: '/workspace', handle: 'orca_session_id:workspace' } } as Workspace
  const { c, env, poll, close } = await fixture(p, w)
  try {
    env.owner = 'term_other'
    await poll(); await poll()
    let row = await c.store.get(p.ref.id)
    assert.ok(row.backup?.problem?.includes('归属'))
    assert.equal(env.sentDeliveries.filter(d => d.subject.includes('主会话') && d.targetRunId === w.runId).length, 1)
    env.spaces = []; await poll(); await poll()
    row = await c.store.get(p.ref.id)
    assert.ok(row.backup?.problem?.includes('工作区'))
    assert.equal(env.sentDeliveries.filter(d => d.targetRunId === w.runId).length, 2)
    env.spaces = [{ workspace: primary.workspace, name: '项目', path: primary.path }]
    await poll()
    assert.equal(env.sentDeliveries.filter(d => d.targetRunId === w.runId).length, 2)
    env.owner = primary.handle; await poll()
    row = await c.store.get(p.ref.id)
    assert.equal(row.backup?.phase, 'standby')
    assert.equal(row.backup?.problem, undefined)
  } finally { await close() }
})

for (const agent of ['claude', 'codex', 'antigravity']) test('默认项目备用未启用时等待配置恢复，主用 ' + agent, async () => {
  const p: Project = bound()
  delete p.leadAgents
  const { c, env, poll, close } = await fixture(p)
  try {
    env.installed = [agent]
    env.sessions = [{ ...primary, agent }]
    await poll(); await poll()
    const row = await c.store.get(p.ref.id)
    const other = agent === 'codex' ? 'antigravity' : 'codex'
    assert.equal(row.backup?.phase, 'unavailable')
    assert.match(row.backup?.problem ?? '', new RegExp('未启用备用代理 ' + other))
    assert.ok(row.backup && !Object.hasOwn(row.backup, 'history'))
    assert.equal(row.deliveries.length, 0)
    assert.equal(env.launches.length, 0)
    env.installed.push(other)
    await poll(); await poll()
    assert.deepEqual(env.launches.map(l => l.agent), [other])
    assert.equal((await c.store.get(p.ref.id)).backup?.phase, 'standby')
  } finally { await close() }
})

test('失败后仅在主人确认当前版本时重新开一次', async () => {
  const p = bound(), { c, env, worker, poll, close } = await fixture(p)
  try {
    env.failLaunch = true; await poll(); await poll()
    const row = await c.store.get(p.ref.id)
    const retry = (confirm: boolean, revision = row.revision) => worker.request('lead.retry', { projectId: p.ref.id, revision, confirm })
    await assert.rejects(() => retry(false), /确认/)
    assert.equal(env.launches.length, 1)
    env.failLaunch = false
    await retry(true)
    await assert.rejects(() => retry(true))
    await poll()
    assert.equal(env.launches.length, 2)
    assert.equal((await c.store.get(p.ref.id)).backup?.phase, 'standby')
  } finally { await close() }
})

test('空闲项目每轮只读取一次项目目录', async () => {
  const p = bound(), { c, env, close } = await fixture({ ...p, backup: { primary: primary.handle, agent: 'codex',
    handle: 'spare', phase: 'standby', cycle: 'c', since: now } })
  try {
    await c.checkBackups()
    assert.equal(env.catalogReads, 1)
  } finally { await close() }
})

test('清单超时保持待命，完整清单确认主用消失后才接管', async () => {
  const p = bound(), { c, env, poll, close } = await fixture(p)
  try {
    await poll()
    env.sessions = env.sessions.filter(s => s.handle !== primary.handle)
    env.inventoryFailed = true
    await poll()
    assert.equal(env.controls.length, 0)
    assert.equal((await c.store.get(p.ref.id)).backup?.phase, 'standby')
    env.inventoryFailed = false
    let reads = 0
    env.inventory = () => ({ sessions: ++reads < 3 ? env.sessions : [primary, ...env.sessions], workspaces: env.spaces })
    await poll()
    assert.equal(reads, 3)
    assert.equal(env.controls.length, 0)
    assert.equal((await c.store.get(p.ref.id)).backup?.phase, 'standby')
    env.inventory = undefined
    await poll()
    assert.deepEqual(env.controls.map(m => m.handle), ['orca_session_id:backup'])
    assert.ok(env.controls[0].prompt.includes('lead-take'))
  } finally { await close() }
})

test('备用漏报和不可核实不会重复记录或发送同一次主备告警', async () => {
  const p = bound()
  const { c, env, poll, close } = await fixture(p, { version: 1, revision: 0, runId: 'run_owner', requests: [] })
  try {
    await poll()
    const standby = { ...env.sessions[1], online: 'unknown' as const }
    const missing = [{ ...primary, online: 'offline' as const }]
    const initial = (await c.store.get(p.ref.id)).revision
    let reads = 0
    env.inventory = () => ({ sessions: reads++ ? [...missing, standby] : missing, workspaces: env.spaces })
    await poll()
    assert.equal(reads, 2)
    assert.equal((await c.store.get(p.ref.id)).revision, initial)

    env.inventory = undefined
    env.sessions = missing
    await poll()
    const alerted = await c.store.get(p.ref.id)
    assert.match(alerted.backup!.problem!, /均停住/)
    assert.ok(!Object.hasOwn(alerted.backup!, 'history'))
    assert.equal(env.deliveries.length, 1)
    for (const sessions of [[...missing, standby], missing]) {
      env.sessions = sessions
      await poll()
      assert.deepEqual(await c.store.get(p.ref.id), alerted)
      assert.equal(env.deliveries.length, 1)
    }
    env.sessions = [{ ...primary, state: 'working' }]
    await poll()
    assert.equal((await c.store.get(p.ref.id)).backup?.problem, undefined)
    env.sessions = missing
    await poll()
    assert.ok(!Object.hasOwn((await c.store.get(p.ref.id)).backup!, 'history'))
    assert.equal(env.deliveries.length, 2)
  } finally { await close() }
})

test('积压告警及清除不影响项目提交版本，单次收件失败保留告警', async () => {
  const p = bound()
  const { c, env, poll, close } = await fixture(p, { version: 1, revision: 0, runId: 'run_owner', requests: [] })
  try {
    await poll()
    const before = await c.store.get(p.ref.id)
    env.sessions[1] = { ...env.sessions[1], online: 'offline' }
    env.reports.push({ at: now - 16 * minute, title: '同一条未读消息' })
    await c.refreshQuestions(); await poll()
    const alerted = await c.store.get(p.ref.id)
    assert.match(alerted.backup!.problem!, /均停住/)
    assert.equal(alerted.revision, before.revision)
    assert.equal(alerted.updatedAt, before.updatedAt)
    assert.ok(!Object.hasOwn(alerted.backup!, 'history'))
    assert.equal(env.deliveries.length, 1)

    for (const mailFailed of [true, false]) {
      env.mailFailed = mailFailed
      await c.refreshQuestions(); await poll()
      assert.deepEqual(await c.store.get(p.ref.id), alerted)
      assert.equal(env.deliveries.length, 1)
    }

    env.reports.length = 0
    await c.refreshQuestions(); await poll()
    const cleared = await c.store.get(p.ref.id)
    assert.equal(cleared.backup?.problem, undefined)
    assert.equal(cleared.revision, before.revision)
    assert.equal(cleared.updatedAt, before.updatedAt)
    const saved = await c.store.mutate(p.ref.id, before.revision, row => {
      submitTask(row, { id: 'progress', title: '原任务进展', goal: '继续执行', phase: 'working' })
    })
    assert.equal(saved.revision, before.revision + 1)
    assert.equal(saved.tasks.find(task => task.id === 'progress')?.phase, 'working')
    await assert.rejects(() => c.store.mutate(p.ref.id, before.revision, () => {}), /项目已更新/)
  } finally { await close() }
})

test('无绑定、隐藏和移除的项目跳过；启动失败记录一次；两者离线不误报接管', async () => {
  const p = bound(), { c, env, poll, close } = await fixture({ ...p, runId: '' })
  try {
    await poll()
    await c.store.mutate(p.ref.id, undefined, row => { row.runId = p.runId; row.hidden = true })
    await poll()
    await c.store.mutate(p.ref.id, undefined, row => { row.hidden = false })
    env.available = false; await poll()
    assert.equal(env.launches.length, 0)
    env.available = true; env.failLaunch = true; await poll(); await poll()
    assert.equal(env.launches.length, 1)
    assert.ok((await c.store.get(p.ref.id)).backup?.problem?.includes('启动回执'))
    await c.store.mutate(p.ref.id, undefined, row => { row.backup!.phase = 'standby'; row.backup!.handle = 'missing' })
    env.sessions = []; await poll(); await poll()
    const b = (await c.store.get(p.ref.id)).backup!
    assert.equal(b.phase, 'standby')
    assert.ok(b.problem?.includes('均停住'))
    assert.equal(env.controls.length, 0)
    env.sessions = [primary]; await c.refreshQuestions(); await poll()
    assert.ok(!Object.hasOwn((await c.store.get(p.ref.id)).backup!, 'problem'))
  } finally { await close() }
})

test('主用 Antigravity 健康在线且残留离线 Codex 备用时自动清除陈旧均停住告警且不误报', async () => {
  const agy: AgentSession = { ...primary, handle: 'orca_session_id:agy_lead', agent: 'antigravity', state: 'done', online: 'online' }
  const p: Project = {
    ...fresh(refs[0]),
    runId: 'run_project',
    mainAgentHandle: agy.handle,
    mainSession: agy,
    leadAgents: { primary: { agent: 'antigravity' }, backup: { agent: 'codex' } },
    backup: {
      primary: agy.handle, handle: 'orca_session_id:codex_disabled', agent: 'codex', phase: 'standby',
      cycle: 'stale-cycle', since: now - 60 * minute, problem: '主用和备用均停住，请主人核对会话'
    }
  }
  const w: Workspace = { version: 1, revision: 0, runId: 'run_owner', requests: [] }
  const { c, env, poll, close } = await fixture(p, w, undefined, agy)
  // Standby codex is absent/offline; primary Antigravity is online & done with no overdue backlog.
  env.sessions = [agy]
  try {
    await c.refreshQuestions()
    await poll()
    const cleared = await c.store.get(p.ref.id)
    assert.equal(cleared.backup?.problem, undefined)
    assert.equal(env.deliveries.length, 0)
    assert.equal(env.controls.length, 0)
    await c.refreshQuestions()
    await poll()
    assert.equal((await c.store.get(p.ref.id)).backup?.problem, undefined)
    assert.equal(env.deliveries.length, 0)
  } finally { await close() }
})

test('巡检自催办与已被主用 submit 覆盖的旧 status 通知不触发停住误报，真实新通知/handoff/未提交回报仍有效检测', async () => {
  const agy: AgentSession = { ...primary, handle: 'orca_session_id:agy_lead', agent: 'antigravity', state: 'done', online: 'online' }
  const p: Project = {
    ...fresh(refs[0]),
    runId: 'run_project',
    mainAgentHandle: agy.handle,
    mainSession: agy,
    leadAgents: { primary: { agent: 'antigravity' }, backup: { agent: 'codex' } },
    backup: { primary: agy.handle, handle: 'orca_session_id:codex_dead', agent: 'codex', phase: 'standby', cycle: 'c-status', since: now - 60 * minute }
  }
  const w: Workspace = { version: 1, revision: 0, runId: 'run_owner', requests: [] }
  const host = mockHost({
    storage: { ['project:' + p.ref.id]: p as any, workspace: w as any },
    results: { 'workspace.list': { workspaces: [{ id: p.ref.workspace.replace(/^id:/, ''), projectId: p.ref.repoId, hostId: 'local', path: p.ref.path, kind: 'worktree', name: '项目', branch: 'main' }], truncated: false } }
  })
  const realRuntime = new OrcaRuntime(async () => 'orca')
  let inboxMessages: Record<string, unknown>[] = []
  ;(realRuntime as any).call = async (args: string[]) => {
    if (args[1] === 'inbox') return { messages: inboxMessages }
    if (args[1] === 'task-list') return { runId: p.runId, tasks: [] }
    if (args[1] === 'worker-list') return { workers: [], page: { hasMore: false } }
    throw Error('unexpected Orca call: ' + args.join(' '))
  }
  const deliveries: Delivery[] = []
  let c!: ReturnType<typeof testCoordinator>
  const worker = await mountWorker({ default: api => {
    c = testCoordinator(api, {
      projects: async () => [p.ref],
      targets: async () => ({ sessions: [agy], workspaces: [{ workspace: agy.workspace, name: '项目', path: agy.path }] }),
      mail: (runId, submitted) => realRuntime.mail(runId, submitted),
      send: async (_run, d) => { deliveries.push(d); return {} }
    })
  } }, { host })
  const poll = async () => { await c.refreshQuestions(); await c.checkBackups(); await c.flush(p.ref.id) }
  try {
    // 1. AgentBoat self-nag status mails (执行者回报待提交 / 执行者问题待回复) are filtered even before any submit.
    inboxMessages = [
      { id: 'msg_nag_1', run_id: p.runId, type: 'status', from_handle: 'plugin:alayaella.agentboat', to_handle: 'run:' + p.runId,
        subject: '【项目协作】项目 · 执行者回报待提交', body: '请登记', created_at: new Date(now - 30 * minute).toISOString(), read: false },
      { id: 'msg_nag_2', run_id: p.runId, type: 'status', from_handle: 'plugin:alayaella.agentboat', to_handle: 'run:' + p.runId,
        subject: '【项目协作】项目 · 执行者问题待回复', body: '请回复', created_at: new Date(now - 25 * minute).toISOString(), read: false }
    ]
    assert.deepEqual((await realRuntime.mail(p.runId)).waiting, [])
    await poll()
    assert.equal((await c.store.get(p.ref.id)).backup?.problem, undefined)
    assert.equal(deliveries.length, 0)

    // 2. Old unread status notification for the same task superseded by a later submit does not trigger false bothStopped.
    const submitAt = new Date(now - 10 * minute).toISOString()
    await c.store.mutate(p.ref.id, undefined, row => {
      submitTask(row, { id: 'prog', title: '推进中', goal: '目标', phase: 'working', progress: '已处理旧通知' })
      row.tasks[0].submittedAt = submitAt
      row.tasks[0].updatedAt = submitAt
    })
    inboxMessages = [
      { id: 'msg_old_status', run_id: p.runId, type: 'status', from_handle: 'plugin:alayaella.agentboat', to_handle: 'run:' + p.runId,
        subject: '【项目协作】用户反馈 · 1 条', body: `[项目 ${p.ref.id} / 任务 prog]\n旧反馈`, created_at: new Date(now - 20 * minute).toISOString(), read: false }
    ]
    await poll()
    assert.equal((await c.store.get(p.ref.id)).backup?.problem, undefined)
    assert.equal(deliveries.length, 0)

    // 2b. Unread status for Task A is NOT suppressed when unrelated Task B (prog) was submitted later.
    inboxMessages = [
      { id: 'msg_task_a_status', run_id: p.runId, type: 'status', from_handle: 'plugin:alayaella.agentboat', to_handle: 'run:' + p.runId,
        subject: '【项目协作】用户反馈 · 1 条', body: `[项目 ${p.ref.id} / 任务 task-a]\n任务 A 需修改`, created_at: new Date(now - 20 * minute).toISOString(), read: false }
    ]
    await poll()
    assert.match((await c.store.get(p.ref.id)).backup?.problem ?? '', /均停住/)
    assert.equal(deliveries.length, 1)

    // Submitting Task A after the feedback clears it cleanly.
    await c.store.mutate(p.ref.id, undefined, row => {
      submitTask(row, { id: 'task-a', title: '任务A', goal: '目标', phase: 'working', progress: '已按反馈修改' })
      const t = row.tasks.find(x => x.id === 'task-a')!
      t.submittedAt = submitAt; t.updatedAt = submitAt
    })
    await poll()
    assert.equal((await c.store.get(p.ref.id)).backup?.problem, undefined)

    // 2c. Generic unread status without task attribution is not suppressed by submit, but >24h status is bounded by questionMaxAge.
    inboxMessages = [
      { id: 'msg_old_generic_25h', run_id: p.runId, type: 'status', from_handle: 'plugin:alayaella.agentboat', to_handle: 'run:' + p.runId,
        subject: '25小时前通用通知', body: '陈旧通知', created_at: new Date(now - 25 * 60 * minute).toISOString(), read: false }
    ]
    assert.deepEqual((await realRuntime.mail(p.runId)).waiting, [])
    inboxMessages = [
      { id: 'msg_generic_status', run_id: p.runId, type: 'status', from_handle: 'plugin:alayaella.agentboat', to_handle: 'run:' + p.runId,
        subject: '普通通知', body: '无任务归属通知', created_at: new Date(now - 20 * minute).toISOString(), read: false }
    ]
    await poll()
    assert.match((await c.store.get(p.ref.id)).backup?.problem ?? '', /均停住/)
    assert.equal(deliveries.length, 2)
    inboxMessages = []
    await poll()
    assert.equal((await c.store.get(p.ref.id)).backup?.problem, undefined)

    // 2d. Read failed worker_done and old-run submissions do not cross-suppress active/failed reports.
    inboxMessages = [
      { id: 'msg_failed_wd', run_id: p.runId, type: 'worker_done', from_handle: 'dispatch:ctx_fail', to_handle: 'run:' + p.runId,
        subject: '执行失败', body: 'failed', created_at: new Date(now - 20 * minute).toISOString(), read: true,
        payload: { taskId: 'orca_fail', dispatchId: 'ctx_fail', outcome: 'failed' } }
    ]
    await poll()
    assert.match((await c.store.get(p.ref.id)).backup?.problem ?? '', /均停住/)
    assert.equal(deliveries.length, 3)
    inboxMessages = []
    await poll()
    assert.equal((await c.store.get(p.ref.id)).backup?.problem, undefined)

    // 2e. Read succeeded worker_done from an earlier stage of a task is cleared once THAT task submits a later stage,
    // while a later submit on an unrelated task still does NOT suppress another task's unsubmitted worker_done.
    const stage1At = new Date(now - 25 * minute).toISOString()
    const stage1DoneAt = new Date(now - 20 * minute).toISOString()
    const stage2At = new Date(now - 10 * minute).toISOString()
    await c.store.mutate(p.ref.id, undefined, row => {
      submitTask(row, { id: 'multi-stage', title: '多阶段任务', goal: '目标', phase: 'working',
        executions: [{ runId: p.runId, taskId: 'orca_stage1', dispatchId: 'ctx_stage1', agent: 'antigravity' }] })
      const t = row.tasks.find(x => x.id === 'multi-stage')!
      t.submittedAt = stage1At; t.updatedAt = stage1At
      t.executions[0].submittedAt = stage1At
    })
    inboxMessages = [
      { id: 'msg_stage1_wd', run_id: p.runId, type: 'worker_done', from_handle: 'dispatch:ctx_stage1', to_handle: 'run:' + p.runId,
        subject: '阶段1完成', body: 'ok', created_at: stage1DoneAt, read: true,
        payload: { taskId: 'orca_stage1', dispatchId: 'ctx_stage1', outcome: 'succeeded' } }
    ]
    // Unrelated task `prog` submitted at -10m must NOT suppress multi-stage's unsubmitted stage-1 report.
    await poll()
    assert.match((await c.store.get(p.ref.id)).backup?.problem ?? '', /均停住/)
    assert.equal(deliveries.length, 4)

    // Once multi-stage itself submits stage 2 (registering ctx_stage2 without re-listing ctx_stage1), the read stage-1 report is cleared.
    await c.store.mutate(p.ref.id, undefined, row => {
      submitTask(row, { id: 'multi-stage', phase: 'working', progress: '已派阶段2',
        executions: [{ runId: p.runId, taskId: 'orca_stage2', dispatchId: 'ctx_stage2', agent: 'antigravity' }] })
      const t = row.tasks.find(x => x.id === 'multi-stage')!
      t.submittedAt = stage2At; t.updatedAt = stage2At
      t.executions.find(e => e.dispatchId === 'ctx_stage2')!.submittedAt = stage2At
    })
    await poll()
    assert.equal((await c.store.get(p.ref.id)).backup?.problem, undefined)
    inboxMessages = []

    // 3. Unread workspace-agent handoff still triggers detection even if earlier than lastSubmittedAt.
    inboxMessages = [
      { id: 'msg_handoff', run_id: p.runId, type: 'handoff', from_handle: 'plugin:alayaella.agentboat', to_handle: 'run:' + p.runId,
        thread_id: 'workspace-agent:req-1', subject: '【项目协作】主 agent项目消息', body: '新需求', created_at: new Date(now - 20 * minute).toISOString(), read: false }
    ]
    await poll()
    assert.match((await c.store.get(p.ref.id)).backup?.problem ?? '', /均停住/)
    assert.equal(deliveries.length, 5)

    // Clear handoff -> recovers cleanly.
    inboxMessages = []
    await poll()
    assert.equal((await c.store.get(p.ref.id)).backup?.problem, undefined)

    // 4. A genuinely newer unread status (after task submittedAt and > 15 min old) still triggers detection.
    const earlierSubmitAt = new Date(now - 25 * minute).toISOString()
    await c.store.mutate(p.ref.id, undefined, row => {
      row.tasks[0].submittedAt = earlierSubmitAt
      row.tasks[0].updatedAt = earlierSubmitAt
    })
    inboxMessages = [
      { id: 'msg_new_status', run_id: p.runId, type: 'status', from_handle: 'plugin:alayaella.agentboat', to_handle: 'run:' + p.runId,
        subject: '【项目协作】用户反馈 · 1 条', body: `[项目 ${p.ref.id} / 任务 prog]\n新反馈未处理`, created_at: new Date(now - 18 * minute).toISOString(), read: false }
    ]
    await poll()
    assert.match((await c.store.get(p.ref.id)).backup?.problem ?? '', /均停住/)
    assert.equal(deliveries.length, 6)
  } finally { c.stop(); await worker.deactivate() }
})

test('真实主用和备用均停住仅告警一次，主用 working/done 波动不刷屏，彻底恢复后新故障才再次告警', async () => {
  const agy: AgentSession = { ...primary, handle: 'orca_session_id:agy_lead', agent: 'antigravity', state: 'done', online: 'online' }
  const p: Project = {
    ...fresh(refs[0]),
    runId: 'run_project',
    mainAgentHandle: agy.handle,
    mainSession: agy,
    leadAgents: { primary: { agent: 'antigravity' }, backup: { agent: 'codex' } },
    backup: { primary: agy.handle, handle: 'orca_session_id:codex_dead', agent: 'codex', phase: 'standby', cycle: 'c-dedupe', since: now - 60 * minute }
  }
  const w: Workspace = { version: 1, revision: 0, runId: 'run_owner', requests: [] }
  const { c, env, poll, close } = await fixture(p, w, undefined, agy)
  env.sessions = [agy]
  try {
    // Real overdue backlog with standby offline -> alerts once.
    env.reports.push({ at: now - 20 * minute, title: '真实超时积压' })
    await c.refreshQuestions(); await poll()
    assert.match((await c.store.get(p.ref.id)).backup?.problem ?? '', /均停住/)
    assert.equal(env.deliveries.length, 1)

    // Repeated polls and primary working/done flapping on the same overdue backlog must NOT re-notify.
    await c.refreshQuestions(); await poll()
    assert.equal(env.deliveries.length, 1)

    for (let i = 0; i < 3; i++) {
      env.sessions = [{ ...agy, state: 'working' }]
      await c.refreshQuestions(); await poll()
      assert.equal((await c.store.get(p.ref.id)).backup?.problem, undefined)
      assert.equal(env.deliveries.length, 1)

      env.sessions = [{ ...agy, state: 'done' }]
      await c.refreshQuestions(); await poll()
      assert.match((await c.store.get(p.ref.id)).backup?.problem ?? '', /均停住/)
      assert.equal(env.deliveries.length, 1)
    }

    // Genuine recovery: primary clears the overdue backlog while working, then returns to done.
    env.sessions = [{ ...agy, state: 'working' }]
    await c.refreshQuestions(); await poll()
    assert.equal((await c.store.get(p.ref.id)).backup?.problem, undefined)
    env.reports.length = 0
    await c.refreshQuestions(); await poll()
    assert.equal((await c.store.get(p.ref.id)).backup?.problem, undefined)
    assert.equal((await c.store.get(p.ref.id)).backup?.notified, undefined)

    // A brand new overdue incident after genuine recovery alerts once again.
    env.sessions = [{ ...agy, state: 'done' }]
    env.reports.push({ at: now - 16 * minute, title: '全新超时积压' })
    await c.refreshQuestions(); await poll()
    assert.match((await c.store.get(p.ref.id)).backup?.problem ?? '', /均停住/)
    assert.equal(env.deliveries.length, 2)
  } finally { await close() }
})

test('bothStoppedKey 优先标记 offline、对齐 stateStartedAt，且备用代管恢复再离线可重新告警', async () => {
  const agy: AgentSession = { ...primary, handle: 'orca_session_id:agy_lead', agent: 'antigravity', state: 'done', online: 'online' }
  const spare: AgentSession = { ...primary, handle: 'orca_session_id:codex_spare', agent: 'codex', state: 'done', online: 'online' }
  const p: Project = {
    ...fresh(refs[0]),
    runId: 'run_project',
    mainAgentHandle: agy.handle,
    mainSession: agy,
    leadAgents: { primary: { agent: 'antigravity' }, backup: { agent: 'codex' } },
    backup: { primary: agy.handle, handle: spare.handle, agent: 'codex', phase: 'standby', cycle: 'c-offline', since: now - 60 * minute }
  }
  const w: Workspace = { version: 1, revision: 0, runId: 'run_owner', requests: [] }
  const { c, env, poll, close } = await fixture(p, w, undefined, agy)
  try {
    // 1. Both offline while >15m backlog exists -> key uses :p:offline:b:offline (not :p:<since>:).
    env.sessions = []
    env.reports.push({ at: now - 20 * minute, title: '主用离线积压' })
    await c.refreshQuestions(); await poll()
    const first = (await c.store.get(p.ref.id)).backup!
    assert.match(first.problem ?? '', /均停住/)
    assert.ok(first.notified?.some(k => k.endsWith(':p:offline:b:offline')), JSON.stringify(first.notified))
    assert.equal(env.deliveries.length, 1)

    // Primary returns online with recent stateStartedAt -> not overdue, clears :p:offline: notified key.
    env.sessions = [{ ...agy, state: 'done', stateStartedAt: now - 2 * minute }]
    await c.refreshQuestions(); await poll()
    const recovered = (await c.store.get(p.ref.id)).backup!
    assert.equal(recovered.problem, undefined)
    assert.equal(recovered.notified, undefined)

    // 2. Active standby takeover: both offline -> alerts once; standby recovers online -> clears :b:offline;
    // standby crashes offline again -> alerts a second time.
    env.reports.length = 0
    await c.store.mutate(p.ref.id, undefined, row => {
      row.backup = { primary: agy.handle, handle: spare.handle, agent: 'codex', phase: 'active', cycle: 'c-active', since: now - 5 * minute,
        contact: { id: 'contact-active', projectId: p.ref.id, workspace: agy.workspace, primary: agy.handle } }
    })
    env.sessions = []
    await c.refreshQuestions(); await poll()
    const activeDown = (await c.store.get(p.ref.id)).backup!
    assert.match(activeDown.problem ?? '', /均停住/)
    assert.ok(activeDown.notified?.some(k => k.endsWith(':p:offline:b:offline')), JSON.stringify(activeDown.notified))
    assert.equal(env.deliveries.length, 2)

    env.sessions = [spare]
    await c.refreshQuestions(); await poll()
    const standbyBack = (await c.store.get(p.ref.id)).backup!
    assert.equal(standbyBack.problem, undefined)
    assert.equal(standbyBack.notified, undefined)

    env.sessions = []
    await c.refreshQuestions(); await poll()
    assert.match((await c.store.get(p.ref.id)).backup?.problem ?? '', /均停住/)
    assert.equal(env.deliveries.length, 3)
  } finally { await close() }
})

test('超 24h 旧 worker_done、历史 requests 回执已认领回报、已读过时回报与刚完工的 stateStartedAt 均不触发 bothStopped', async () => {
  const justFinishedAt = now - 27_000
  const agy: AgentSession = { ...primary, handle: 'orca_session_id:agy_live', agent: 'antigravity', state: 'done', stateStartedAt: justFinishedAt, online: 'online' }
  const submitAt = new Date(now - 90_000).toISOString()
  const p: Project = {
    ...fresh(refs[0]),
    runId: 'run_project',
    mainAgentHandle: agy.handle,
    mainSession: agy,
    leadAgents: { primary: { agent: 'antigravity' }, backup: { agent: 'codex' } },
    backup: {
      primary: agy.handle, handle: 'orca_session_id:codex_dead', agent: 'codex',
      phase: 'standby', cycle: 'c-live-repro', since: now - 48 * 60 * minute,
      problem: '主用和备用均停住，请主人核对会话'
    },
    requests: [{
      id: 'legacy-evicted-req', fingerprint: 'fp-1',
      submission: {
        id: 'evicted-task', phase: 'ready', runId: 'run_project', revision: 10,
        pendingAcceptance: true, pendingDecision: false, decisionQuestionIds: [],
        submittedAt: new Date(now - 20 * 60 * minute).toISOString(),
        executions: [{ runId: 'run_project', taskId: 'task_legacy_22h', dispatchId: 'ctx_legacy_22h', agent: 'antigravity', submittedAt: new Date(now - 20 * 60 * minute).toISOString() }]
      }
    }]
  }
  const w: Workspace = { version: 1, revision: 0, runId: 'run_owner', requests: [] }
  let inboxMessages: Record<string, any>[] = [
    // 1. 38h old worker_done (outside 24h questionMaxAge window)
    { id: 'msg_38h', run_id: p.runId, type: 'worker_done', from_handle: 'structworker_old', to_handle: 'run:' + p.runId,
      subject: '38小时前旧回报', body: 'done', created_at: new Date(now - 38 * 60 * minute).toISOString(), read: 1,
      payload: { taskId: 'task_38h', dispatchId: 'ctx_38h', outcome: 'succeeded' } },
    // 2. 22h old worker_done from task evicted before settledExecutions, rescued via project.requests[].submission
    { id: 'msg_22h_req', run_id: p.runId, type: 'worker_done', from_handle: 'structworker_22h', to_handle: 'run:' + p.runId,
      subject: '22小时前已提交回报', body: 'done', created_at: new Date(now - 22 * 60 * minute).toISOString(), read: 1,
      payload: { taskId: 'task_legacy_22h', dispatchId: 'ctx_legacy_22h', outcome: 'succeeded' } },
    // 3. 18h old read worker_done without receipt, superseded by newer lead submit
    { id: 'msg_18h_read', run_id: p.runId, type: 'worker_done', from_handle: 'structworker_18h', to_handle: 'run:' + p.runId,
      subject: '18小时前已读旧回报', body: 'done', created_at: new Date(now - 18 * 60 * minute).toISOString(), read: 1,
      payload: { taskId: 'task_18h', dispatchId: 'ctx_18h', outcome: 'succeeded' } }
  ]
  const host = mockHost({
    storage: { ['project:' + p.ref.id]: p as any, workspace: w as any },
    results: { 'workspace.list': { workspaces: [{ id: p.ref.workspace.replace(/^id:/, ''), projectId: p.ref.repoId, hostId: 'local', path: p.ref.path, kind: 'worktree', name: '项目', branch: 'main' }], truncated: false } }
  })
  const realRuntime = new OrcaRuntime(async () => 'orca')
  ;(realRuntime as any).call = async (args: string[]) => {
    if (args[1] === 'inbox') return { messages: inboxMessages }
    if (args[1] === 'task-list') return { runId: p.runId, tasks: [] }
    if (args[1] === 'worker-list') return { workers: [], page: { hasMore: false } }
    throw Error('unexpected Orca call: ' + args.join(' '))
  }
  const deliveries: Delivery[] = []
  let c!: ReturnType<typeof testCoordinator>
  const worker = await mountWorker({ default: api => {
    c = testCoordinator(api, {
      projects: async () => [p.ref],
      targets: async () => ({ sessions: [agy], workspaces: [{ workspace: agy.workspace, name: '项目', path: agy.path }] }),
      mail: (runId, submitted) => realRuntime.mail(runId, submitted),
      send: async (_run, d) => { deliveries.push(d); return {} }
    })
  } }, { host })
  try {
    await c.store.mutate(p.ref.id, undefined, row => {
      submitTask(row, { id: 'fresh-ready', title: '刚提交验收', goal: '目标', phase: 'ready', progress: '刚完成提交' })
      row.tasks[0].submittedAt = submitAt
      row.tasks[0].updatedAt = submitAt
    })
    await c.refreshQuestions()
    await c.checkBackups()
    await c.flush(p.ref.id)
    // Stale bothStopped must be cleared and ZERO owner notifications sent.
    assert.equal((await c.store.get(p.ref.id)).backup?.problem, undefined)
    assert.equal(deliveries.length, 0)

    // Even if a brand-new unread handoff arrived 20m ago while primary was actively working until 27s ago,
    // stopped() measures idle duration since stateStartedAt (27s < 15m) and must NOT trigger bothStopped yet.
    inboxMessages = [{
      id: 'msg_recent_turn', run_id: p.runId, type: 'handoff', from_handle: 'plugin:alayaella.agentboat',
      to_handle: 'run:' + p.runId, thread_id: 'workspace-agent:recent-1', subject: '新消息', body: 'hi',
      created_at: new Date(now - 20 * minute).toISOString(), read: 0
    }]
    await c.refreshQuestions()
    await c.checkBackups()
    await c.flush(p.ref.id)
    assert.equal((await c.store.get(p.ref.id)).backup?.problem, undefined)
    assert.equal(deliveries.length, 0)

    // Once primary has genuinely been idle (done) for > 15 min with that unread handoff, bothStopped triggers once.
    agy.stateStartedAt = now - 16 * minute
    await c.refreshQuestions()
    await c.checkBackups()
    await c.flush(p.ref.id)
    assert.match((await c.store.get(p.ref.id)).backup?.problem ?? '', /均停住/)
    assert.equal(deliveries.length, 1)
  } finally { c.stop(); await worker.deactivate() }
})
