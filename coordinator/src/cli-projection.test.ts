import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { testCoordinator as createCoordinator } from './test-runtime'
import { refs, deliverable } from './fixtures'
import { fresh, submitTask, fingerprint } from './store'
import { briefOverview, messageReceipt, projectRead, taskRead } from './cli-projection.mjs'
import { cliBridge, installedRequest } from '../scripts/cli-bridge.mjs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const bridgeBytes = (name: string, result: unknown) => bytes({ ok: true, result: { pluginKey: 'alayaella.agentboat', name, result } })

test('compact worker reads cross the real bridge for live and archived tasks over 1 MiB', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agentboat-compact-')), original = process.env.ORCA_USER_DATA_PATH
  process.env.ORCA_USER_DATA_PATH = directory
  const p = fresh(refs[0])
  submitTask(p, { ...deliverable, artifacts: [{ ...deliverable.artifacts[0], id: 'v0', version: 'v0' }, ...deliverable.artifacts],
    decisions: [{ id: 'd', question: '方向？', options: ['甲', '乙'], artifactIds: ['v0'] }] })
  const target = p.tasks[0]
  target.artifacts.push(...Array.from({ length: 5 }, (_, i) => ({ ...target.artifacts[0], id: `other${i}`, label: `类别${i}`, url: `https://example.com/${i}` })))
  target.executions = Array.from({ length: 5 }, (_, i) => ({ runId: 'run_p', taskId: `t${i}`, dispatchId: `d${i}`, agent: 'codex' }))
  target.acceptance[0].archivedHistory = 1
  const history = { at: '2020-01-01', revision: 1, result: 'changes_requested', note: 'archived feedback' }
  const archived = { ...structuredClone(target), id: 'archived', phase: 'completed' as const }
  const batch = { projectId: p.ref.id, tasks: [archived], deliveries: [], requests: [], events: [],
    history: [target.id, archived.id].map(taskId => ({ taskId, kind: 'acceptance', itemId: 'page-check', start: 0, rows: [history] })) }
  const content = JSON.stringify(batch) + '\n', archiveId = randomUUID()
  await writeFile(path.join(directory, `project-${archiveId}.jsonl`), content)
  p.archive = { id: archiveId, start: 0, end: Buffer.byteLength(content), taskCount: 1 }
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
    for (const taskId of [target.id, archived.id]) {
      const input = { operation: 'read' as const, projectId: 'p1', taskId }
      const legacy = await worker.request('project.agent', input)
      assert.ok(bytes(legacy) > 1024 * 1024)
      assert.match((await installedRequest('project.agent', input)).error.message, /回执超过 1 MiB/)
      for (const full of [false, true]) {
        const workspaceReads = host.callsOf('workspace.list').length
        const response = await installedRequest('project.agent.read', { projectId: 'p1', taskId, full })
        assert.equal(response.ok, true)
        assert.deepEqual(response.result.result, taskRead(legacy.project!, legacy.task!, full, legacy.archiveStatus))
        const detail = response.result.result
        assert.equal(detail.task.acceptance[0].history[0].note, history.note)
        assert.equal(detail.task.decisions[0].fingerprint, fingerprint(['方向？', ['甲', '乙']]))
        assert.equal(detail.task.executions.length, full ? 5 : 3)
        assert.ok(detail.task.artifacts.some((a: any) => a.id === 'v0'))
        assert.ok(detail.task.artifacts.some((a: any) => a.id === 'page-v1'))
        assert.equal(detail.project, undefined)
        assert.equal(host.callsOf('workspace.list').length, workspaceReads)
        console.log('task bridge bytes', JSON.stringify({ taskId, full, before: bridgeBytes('project.agent', legacy), after: bytes(response) }))
      }
    }
    const workspaceReads = host.callsOf('workspace.list').length
    const summary = await installedRequest('project.agent.read', { projectId: 'p1' })
    assert.equal(summary.ok, true)
    assert.equal(host.callsOf('workspace.list').length, workspaceReads)
    assert.deepEqual(summary.result.result, projectRead(p, (await worker.request('project.agent', { operation: 'read', projectId: 'p1' })).lead!))
    assert.ok(bytes(summary) < 15000)
    console.log('project summary bridge bytes', JSON.stringify({ after: bytes(summary) }))
    assert.match((await installedRequest('project.agent.read', { projectId: 'p1', full: true })).error.message, /回执超过 1 MiB/)
    const overview = await installedRequest('workspace.overview', null)
    assert.equal(overview.ok, true)
    const legacy = overview.result.result
    assert.equal(legacy.projects[0].agents, 45)
    assert.ok(bytes(legacy) < 15000)
    const short = await installedRequest('workspace.overview.brief', null)
    assert.equal(short.ok, true)
    assert.deepEqual(short.result.result, briefOverview(legacy))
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

test('summary uses the current Orca ref and retains lead identity without workspace lookup or storage changes', async () => {
  const p = fresh({ ...refs[0], name: '旧名称', path: 'D:\\Old', workspace: 'id:old' })
  p.runId = 'run_project'; p.mainAgentHandle = 'orca_session_id:lead'
  p.leadAgents = { primary: { agent: 'codex' }, backup: null }
  p.mainSession = { handle: p.mainAgentHandle, title: '原主会话', agent: 'codex', path: p.ref.path, workspace: p.ref.workspace, workspaceName: p.ref.name, online: 'unknown' }
  p.takeover = { id: 'takeover', target: p.mainSession, expiresAt: new Date(Date.now() + 60000).toISOString(), state: 'waiting', tokenHash: 'private-token-hash' }
  submitTask(p, deliverable)
  p.events.push({ id: 'source', source: 'workspace', sourceId: 'message', threadId: '', chatId: '', senderId: '', text: '原话'.repeat(100), receivedAt: 'today',
    worker: { runId: p.runId, taskId: 'task', dispatchId: 'dispatch', projectTaskId: 'task-1' } })
  const before = structuredClone(p), host = mockHost({ storage: { 'project:p1': p as any } })
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, { projects: async () => refs }) } }, { host })
  try {
    const summary = await worker.request('project.agent.read', { projectId: 'p1' })
    assert.ok('hint' in summary)
    assert.deepEqual(summary.project.ref, refs[0])
    assert.equal(summary.project.runId, p.runId)
    assert.deepEqual(summary.project.roles, p.roles)
    assert.deepEqual(summary.project.leadAgents, p.leadAgents)
    assert.equal(summary.lead.session?.handle, p.mainAgentHandle)
    assert.equal(summary.lead.session?.path, p.ref.path)
    assert.equal(summary.lead.takeover?.id, p.takeover.id)
    assert.equal(JSON.stringify(summary).includes('private-token-hash'), false)
    assert.equal(summary.project.events[0].text.length, 120)
    assert.deepEqual(summary.project.events[0].worker, p.events[0].worker)
    assert.equal(host.callsOf('workspace.list').length, 0)
    assert.deepEqual(await c.store.get('p1'), before)
    const full = await worker.request('project.agent.read', { projectId: 'p1', full: true })
    assert.ok('project' in full && full.project && 'deliveries' in full.project)
    assert.equal(host.callsOf('workspace.list').length, 1)
  } finally { c.stop(); await worker.deactivate() }
})

test('compact message receipts skip the snapshot without changing delivery, deduplication or queuing', async () => {
  const measurements: unknown[] = []
  for (const compact of [false, true]) {
    const p = fresh(refs[0]); p.runId = 'run_project'
    let c!: ReturnType<typeof createCoordinator>, reads = 0, workspaces = 0, agents = 0
    const writes: string[] = [], sent: string[] = []
    const host = mockHost({ storage: { 'project:p1': p as any, workspace: { version: 1, revision: 1, runId: 'run_main', requests: [] } },
      results: { 'workspace.list': () => { workspaces++; return { workspaces: [] } } } })
    const worker = await mountWorker({ default: api => {
      const storage = { ...api.storage, set: async (key: string, value: Parameters<OrcaWorkerApi['storage']['set']>[1]) => {
        if (key === 'project:p1') writes.push((value as any).deliveries[0]?.state)
        await api.storage.set(key, value)
      } }
      c = createCoordinator({ ...api, storage }, { projects: async () => { reads++; return refs }, installedAgents: async () => { agents++; return [] },
        send: async (run, d) => { assert.match(d.body, /原话/); sent.push(run); if (d.body.includes('uncertain')) throw Error('unknown delivery'); return { requestId: 'delivered' } } })
    } }, { host })
    const input = { projectId: 'p1', requestId: 'same', runId: 'run_main', text: '原话' }
    try {
      const result = compact ? await worker.request('workspace.message.receipt', input) : await worker.request('workspace.message', input)
      await c.flush('p1')
      // Settle the existing status refresh before comparing equivalent request work.
      await new Promise(resolve => setImmediate(resolve))
      measurements.push({ compact, directoryReads: reads, workspaceReads: workspaces, availableAgents: agents, writes: [...writes], sends: sent.length, bytes: bytes(result) })
      assert.deepEqual(compact ? result : messageReceipt(result.project!), messageReceipt({ ...p, revision: 1 }))
      await worker.request('workspace.message.receipt', input)
      await worker.request('workspace.message', input)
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
      assert.ok(workspaces === (compact ? 1 : 2)) // The second call above intentionally exercises the old panel route.
      const unknown = { ...input, requestId: 'uncertain', text: '原话 uncertain' }
      await worker.request('workspace.message.receipt', unknown)
      await c.flush('p1')
      await worker.request('workspace.message.receipt', unknown)
      await c.flush('p1')
      assert.equal((await c.store.get('p1')).deliveries.at(-1)!.state, 'uncertain')
      assert.deepEqual(sent, ['run_project', 'run_project'])
    } finally { c.stop(); await worker.deactivate() }
  }
  console.log('message work', JSON.stringify(measurements))
  const [before, after] = measurements as any[]
  assert.ok(after.directoryReads <= before.directoryReads)
  assert.equal(before.workspaceReads - after.workspaceReads, 1)
})
