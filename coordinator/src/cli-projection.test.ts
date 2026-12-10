import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { testCoordinator as createCoordinator } from './test-runtime'
import { refs, deliverable } from './fixtures'
import { fresh, submitTask, fingerprint } from './store'
import { briefOverview, messageReceipt, projectRead, taskRead } from './cli-projection.mjs'
import { cliBridge, installedRequest } from '../scripts/cli-bridge.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const bridgeBytes = (name: string, result: unknown) => bytes({ ok: true, result: { pluginKey: 'alayaella.agentboat', name, result } })

test('compact worker reads cross the real bridge for live tasks and trim redundant fields', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agentboat-compact-')), original = process.env.ORCA_USER_DATA_PATH
  process.env.ORCA_USER_DATA_PATH = directory
  const p = fresh(refs[0])
  submitTask(p, { ...deliverable, artifacts: [{ ...deliverable.artifacts[0], id: 'v0', version: 'v0' }, ...deliverable.artifacts],
    decisions: [
      { id: 'd', question: '方向？', options: ['甲', '乙'], artifactIds: ['v0'] },
      { id: 'answered', question: '旧方向？', options: ['丙', '丁'] }
    ] })
  const target = p.tasks[0]
  target.decisions[1].answer = '丙'
  target.artifacts.push(...Array.from({ length: 5 }, (_, i) => ({ ...target.artifacts[0], id: `other${i}`, label: `类别${i}`, url: `https://example.com/${i}` })))
  target.executions = Array.from({ length: 5 }, (_, i) => ({ runId: 'run_p', taskId: `t${i}`, dispatchId: `d${i}`, agent: 'codex' }))
  target.acceptance[0].history = [
    { at: '2020-01-01', revision: 1, result: 'changes_requested', note: 'older feedback' },
    { at: '2020-01-02', revision: 1, result: 'changes_requested', note: 'latest feedback' }
  ]
  for (let i = 0; i < 40; i++) p.tasks.push({ ...structuredClone(target), id: `noise${i}`, phase: 'working', acceptance: [], decisions: [],
    executions: [{ runId: 'r', taskId: 't', dispatchId: 'x'.repeat(30000), agent: 'codex' }] })
  const before = structuredClone(p)
  let c!: ReturnType<typeof createCoordinator>, bridge!: ReturnType<typeof cliBridge>, directoryFailed = false
  const host = mockHost({ storage: { 'project:p1': p as any } })
  const worker = await mountWorker({ default: api => {
    bridge = cliBridge(api)
    c = createCoordinator(bridge.api, { projects: async () => { if (directoryFailed) throw Error('directory unavailable'); return refs } }, undefined, directory)
  } }, { host })
  try {
    await bridge.start()
    for (const full of [false, true]) {
      const workspaceReads = host.callsOf('workspace.list').length
      const response = await installedRequest('project.agent.read', { projectId: 'p1', taskId: target.id, full })
      assert.equal(response.ok, true)
      assert.deepEqual(response.result.result, taskRead(p, target, full))
      const detail = response.result.result
      assert.deepEqual(detail.task.acceptance[0].history.map((h: any) => h.note), ['latest feedback'])
      assert.equal(detail.task.decisions[0].fingerprint, fingerprint(['方向？', ['甲', '乙']]))
      assert.equal(detail.task.decisions[1].fingerprint, undefined)
      assert.equal(detail.task.executions.length, full ? 5 : 3)
      assert.ok(detail.task.artifacts.some((a: any) => a.id === 'v0'))
      assert.ok(detail.task.artifacts.some((a: any) => a.id === 'page-v1'))
      assert.equal(detail.project, undefined)
      assert.equal(host.callsOf('workspace.list').length, workspaceReads)
      assert.ok(bytes(response) < 15000)
    }
    const workspaceReads = host.callsOf('workspace.list').length
    const summary = await installedRequest('project.agent.read', { projectId: 'p1' })
    assert.equal(summary.ok, true)
    assert.equal(host.callsOf('workspace.list').length, workspaceReads)
    assert.deepEqual(summary.result.result, projectRead(p, (await worker.request('project.read', { projectId: 'p1' })).lead!))
    assert.equal('hint' in summary.result.result, false)
    assert.equal('lead' in summary.result.result, false)
    assert.ok(bytes(summary) < 15000)
    console.log('project summary bridge bytes', JSON.stringify({ after: bytes(summary) }))
    assert.match((await installedRequest('project.agent.read', { projectId: 'p1', full: true })).error.message, /回执超过 1 MiB/)
    const overview = await installedRequest('workspace.overview', null)
    assert.equal(overview.ok, true)
    const legacy = overview.result.result
    assert.equal('agents' in legacy.projects[0], false)
    assert.ok(bytes(legacy) < 15000)
    const short = await installedRequest('workspace.overview.brief', null)
    assert.equal(short.ok, true)
    assert.deepEqual(short.result.result, briefOverview(legacy))
    assert.equal(Object.values(short.result.result.projects[0].counts).every((v: any) => v > 0), true)
    assert.equal(short.result.result.attention.some((a: any) => 'signature' in a || 'fingerprint' in a), false)
    console.log('overview bridge bytes', JSON.stringify({ before: bridgeBytes('workspace.overview', legacy), after: bytes(short) }))
    assert.deepEqual(await c.store.get('p1'), before)
    await assert.rejects(() => worker.request('project.agent.read', { projectId: 'p1', taskId: 'absent' }), /项目 p1 中找不到任务 absent。/)
    await assert.rejects(() => worker.request('project.agent.read', { projectId: 'removed', taskId: target.id }), /项目已从 Orca 移除/)
    directoryFailed = true
    assert.equal((await installedRequest('project.agent.read', { projectId: 'p1', taskId: target.id })).result.result.task.id, target.id)
    assert.match((await installedRequest('project.agent.read', { projectId: 'p1' })).result.result.runtimeError, /directory unavailable/)
    assert.match((await worker.request('workspace.overview.brief')).error!, /directory unavailable/)
  } finally {
    c.stop(); bridge.stop(); await worker.deactivate()
    if (original === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = original
    await rm(directory, { recursive: true, force: true })
  }
})

test('briefOverview truncates long mail bodies, deduplicates report fields, drops zero counts and attention signatures', () => {
  const longBody = '长正文内容'.repeat(100)
  const brief = briefOverview({
    attention: [
      { projectId: 'p1', taskId: 't1', kind: 'decision', itemId: 'd1', title: '选方案', summary: '选哪个', signature: '["q",[]]' },
      { projectId: 'p1', taskId: 't1', kind: 'review', itemId: 'a1', title: '验收', summary: '看页面', itemRevision: 1, fingerprint: 'fp' }
    ],
    questions: [{ id: 'q1', projectId: 'p1', runId: 'run_1', from: 'w1', title: '提问', body: longBody, at: 100 }],
    reports: [{ id: 'r1', projectId: 'p1', runId: 'run_1', from: 'w1', title: '回报', body: longBody, at: 200,
      report: { id: 'r1', runId: 'run_1', from: 'w1', at: 200, body: longBody, taskId: 'ot1', dispatchId: 'ctx_1', outcome: 'succeeded' } }],
    projects: [{ ref: refs[0], revision: 2, bound: true, updatedAt: '', counts: { working: 1, decision: 0, review: 2, rework: 0, completed: 0, blocked: 0, paused: 0 } }]
  })
  assert.equal(brief.attention.some(a => 'signature' in a || 'fingerprint' in a), false)
  assert.equal(brief.questions![0].body.length, 240)
  assert.equal(brief.reports![0].body.length, 240)
  assert.deepEqual(brief.reports![0].report, { taskId: 'ot1', dispatchId: 'ctx_1', outcome: 'succeeded' })
  assert.deepEqual(brief.projects[0].counts, { working: 1, review: 2 })
})

test('summary uses the current Orca ref, omits hint and duplicate lead fields, and read --full focuses on current state', async () => {
  const p = fresh({ ...refs[0], name: '旧名称', path: 'D:\\Old', workspace: 'id:old' })
  p.runId = 'run_project'; p.mainAgentHandle = 'orca_session_id:lead'
  p.leadAgents = { primary: { agent: 'codex' }, backup: null }
  p.mainSession = { handle: p.mainAgentHandle, title: '原主会话', agent: 'codex', path: p.ref.path, workspace: p.ref.workspace, workspaceName: p.ref.name, online: 'unknown' }
  p.takeover = { id: 'takeover', target: p.mainSession, expiresAt: new Date(Date.now() + 60000).toISOString(), state: 'waiting', tokenHash: 'private-token-hash' }
  submitTask(p, deliverable)
  submitTask(p, { id: 'old-done-1', title: '旧完成1', goal: 'g', phase: 'completed' })
  p.tasks.at(-1)!.updatedAt = '2020-01-01T00:00:00.000Z'
  submitTask(p, { id: 'old-done-2', title: '旧完成2', goal: 'g', phase: 'completed' })
  p.tasks.at(-1)!.updatedAt = '2020-01-02T00:00:00.000Z'
  p.events.push(
    { id: 'source', source: 'workspace', sourceId: 'message', threadId: '', chatId: '', senderId: '', text: '原话'.repeat(100), receivedAt: 'today',
      worker: { runId: p.runId, taskId: 'task', dispatchId: 'dispatch', projectTaskId: 'task-1' } },
    { id: 'settled-shell', source: 'workspace', sourceId: 'm2', threadId: '', chatId: '', senderId: '', taskId: 'task-1', text: '', receivedAt: '2020-01-01' }
  )
  p.deliveries.push({ id: 'old-sent', state: 'sent', subject: '旧', body: '旧正文' }, { id: 'open', state: 'pending', subject: '新', body: '新正文' })
  const before = structuredClone(p), host = mockHost({ storage: { 'project:p1': p as any } })
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, { projects: async () => refs }) } }, { host })
  try {
    const summary = await worker.request('project.agent.read', { projectId: 'p1' }) as import('./cli-projection.mjs').ProjectRead
    assert.equal('hint' in summary, false)
    assert.deepEqual(summary.project.ref, refs[0])
    assert.equal(summary.project.runId, p.runId)
    assert.deepEqual(summary.project.roles, p.roles)
    assert.deepEqual(summary.project.leadAgents, p.leadAgents)
    assert.equal('revision' in (summary.lead ?? {}), false)
    assert.equal('runId' in (summary.lead ?? {}), false)
    assert.equal(summary.lead?.session?.handle, p.mainAgentHandle)
    assert.equal(summary.lead?.session?.path, p.ref.path)
    assert.equal(summary.lead?.takeover?.id, p.takeover.id)
    assert.equal(JSON.stringify(summary).includes('private-token-hash'), false)
    assert.equal(summary.project.events[0].text.length, 120)
    assert.deepEqual(summary.project.events[0].worker, p.events[0].worker)
    assert.equal(host.callsOf('workspace.list').length, 0)
    assert.deepEqual(await c.store.get('p1'), before)
    const full = await worker.request('project.agent.read', { projectId: 'p1', full: true }) as import('./model').Snapshot
    assert.ok(full.project)
    assert.deepEqual(full.project.tasks.map(t => t.id), ['task-1', 'old-done-2'])
    assert.deepEqual(full.project.events.map(e => e.id), ['source'])
    assert.deepEqual(full.project.deliveries.map(d => d.id), ['open'])
    assert.equal(host.callsOf('workspace.list').length, 1)
  } finally { c.stop(); await worker.deactivate() }
})

test('CLI write handlers return slim receipts directly over the bridge without full snapshots', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agentboat-cli-writes-')), original = process.env.ORCA_USER_DATA_PATH
  process.env.ORCA_USER_DATA_PATH = directory
  const p = fresh(refs[0])
  submitTask(p, { ...deliverable, goal: 'g'.repeat(12000) })
  const host = mockHost({ storage: {
    'project:p1': p as any,
    workspace: { version: 1, revision: 1, runId: 'run_main', requests: [] },
    'workspace.messaging': { version: 1, revision: 0, feishu: { enabled: true, appId: 'app', chatIds: ['chat'], senderIds: ['user'] },
      inbox: [{ appId: 'app', state: 'done', event: { id: 'feishu:1', source: 'feishu', sourceId: 'app/msg1', threadId: 't1', chatId: 'chat', senderId: 'user', text: 'hello', receivedAt: '2026-01-01T00:00:00Z' } }],
      deliveries: [{ id: 'feishu:1', targetRunId: 'run_main', subject: 's', body: '', state: 'sent' }] } as any
  } })
  let c!: ReturnType<typeof createCoordinator>, bridge!: ReturnType<typeof cliBridge>
  const worker = await mountWorker({ default: api => {
    bridge = cliBridge(api)
    c = createCoordinator(bridge.api, { projects: async () => refs, verifyRun: async () => {}, send: async () => ({}) },
      { state: () => ({ state: 'connected', message: '' }), sync: async () => {}, stop() {}, send: async () => 'reply_msg' }, directory)
  } }, { host })
  try {
    await bridge.start()
    const bound = await installedRequest('project.bind', { operation: 'bind', projectId: 'p1', revision: 0, requestId: 'bind-1', runId: 'run_project' })
    assert.equal(bound.ok, true)
    assert.deepEqual(bound.result.result, { project: { ref: refs[0], revision: 1, runId: 'run_project' }, projectId: 'p1', revision: 1 })
    assert.equal(host.callsOf('workspace.list').length, 0)
    const revBeforeFb = (await c.store.get('p1')).revision
    const fb = await installedRequest('project.feedback', { projectId: 'p1', revision: revBeforeFb, requestId: 'fb-1',
      items: [{ taskId: deliverable.id, kind: 'acceptance', itemId: 'page-check', itemRevision: 1, result: 'passed' }] })
    assert.equal(fb.ok, true, JSON.stringify(fb))
    assert.deepEqual(fb.result.result, { project: { ref: refs[0], revision: revBeforeFb + 1, runId: 'run_project' }, projectId: 'p1', revision: revBeforeFb + 1 })
    const revBeforeHide = (await c.store.get('p1')).revision
    const hidden = await installedRequest('project.visibility', { projectId: 'p1', revision: revBeforeHide, hidden: true })
    assert.equal(hidden.ok, true, JSON.stringify(hidden))
    assert.deepEqual(hidden.result.result, { project: { ref: refs[0], revision: revBeforeHide + 1, runId: 'run_project', hidden: true }, projectId: 'p1', revision: revBeforeHide + 1 })
    const replied = await installedRequest('workspace.reply', { runId: 'run_main', eventId: 'feishu:1', requestId: 'r1', text: '收到' })
    assert.equal(replied.ok, true)
    assert.equal(replied.result.result.eventId, 'feishu:1')
    assert.equal(replied.result.result.state, 'sent')
    assert.equal('inbox' in replied.result.result, false)
    assert.equal(replied.result.result.deliveries.length, 1)
  } finally {
    c.stop(); bridge.stop(); await worker.deactivate()
    if (original === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = original
    await rm(directory, { recursive: true, force: true })
  }
})

test('compact message receipts skip the snapshot without changing delivery, deduplication or queuing', async () => {
  const p = fresh(refs[0]); p.runId = 'run_project'
  let c!: ReturnType<typeof createCoordinator>, workspaces = 0
  const writes: string[] = [], sent: string[] = []
  const host = mockHost({ storage: { 'project:p1': p as any, workspace: { version: 1, revision: 1, runId: 'run_main', requests: [] } },
    results: { 'workspace.list': () => { workspaces++; return { workspaces: [] } } } })
  const worker = await mountWorker({ default: api => {
    const storage = { ...api.storage, set: async (key: string, value: Parameters<OrcaWorkerApi['storage']['set']>[1]) => {
      if (key === 'project:p1') writes.push((value as any).deliveries[0]?.state)
      await api.storage.set(key, value)
    } }
    c = createCoordinator({ ...api, storage }, { projects: async () => refs,
      send: async (run, d) => { assert.match(d.body, /原话/); sent.push(run); if (d.body.includes('uncertain')) throw Error('unknown delivery'); return { requestId: 'delivered' } } })
  } }, { host })
  const input = { projectId: 'p1', requestId: 'same', runId: 'run_main', text: '原话' }
  try {
    const result = await worker.request('workspace.message.receipt', input)
    await c.flush('p1')
    // Settle the existing status refresh before comparing equivalent request work.
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(result, messageReceipt({ ...p, revision: 1 }))
    await worker.request('workspace.message.receipt', input)
    await c.flush('p1')
    assert.deepEqual(sent, ['run_project'])
    assert.deepEqual(writes, ['pending', 'sending', 'sent'])
    assert.equal((await c.store.get('p1')).requests[0].fingerprint, fingerprint(input))
    await assert.rejects(() => worker.request('workspace.message.receipt', { ...input, text: 'different' }), /不同内容/)
    await assert.rejects(() => worker.request('workspace.message.receipt', { ...input, runId: 'unknown', requestId: 'invalid' }), /已绑定的工作间/)
    const queued = await worker.request('workspace.message.receipt', { ...input, projectId: 'p2' })
    assert.equal(queued.queued, '项目还没有主会话，已排队')
    await c.flush('p2')
    assert.equal((await c.store.get('p2')).deliveries[0].state, 'pending')
    assert.deepEqual(sent, ['run_project'])
    assert.equal(workspaces, 0)
    const unknown = { ...input, requestId: 'uncertain', text: '原话 uncertain' }
    await worker.request('workspace.message.receipt', unknown)
    await c.flush('p1')
    await worker.request('workspace.message.receipt', unknown)
    await c.flush('p1')
    assert.equal((await c.store.get('p1')).deliveries.at(-1)!.state, 'uncertain')
    assert.deepEqual(sent, ['run_project', 'run_project'])
  } finally { c.stop(); await worker.deactivate() }
})
