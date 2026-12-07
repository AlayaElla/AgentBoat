import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { testCoordinator as createCoordinator } from './test-runtime'
import { fresh, submitTask } from './store'
import { refs } from './fixtures'
import { LinkFiles } from './link-files'
import type { Project, Snapshot, SourceEvent } from './model'

const baseline = process.env.AGENTBOAT_CAPACITY_BASELINE === '1'
const at = '2026-12-03T06:38:00.000Z'
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const caller = 'orca_session_id:synthetic-capacity-lead'

function body(id: string, length: number) {
  const line = `${id}: preserve the original source, task references, thread and review authorization. | `
  return line.repeat(Math.ceil(length / line.length)).slice(0, length)
}

function capacityFixture(large = true) {
  const project = fresh(refs[0])
  project.runId = 'run_synthetic_capacity'
  project.mainAgentHandle = caller
  for (let i = 0; i < (large ? 117 : 1); i++) submitTask(project, {
    id: `legacy-${i}`, title: `Legacy ${i}`, goal: `Keep original result ${i}`,
    phase: 'completed', progress: `Done ${i}`,
    executions: [{ runId: 'run_old', taskId: `old-task-${i}`, dispatchId: `old-dispatch-${i}`, agent: 'codex' }]
  })
  const old = structuredClone(project.tasks)
  for (let i = 0; i < (large ? 14 : 1); i++) submitTask(project, {
    id: `active-${i}`, title: `Synthetic active task ${i}`, goal: `Keep active task ${i}, its current review and linked sources`,
    phase: 'ready', progress: '',
    artifacts: [{ id: `artifact-${i}`, label: `Synthetic result ${i}`, version: 'v1', url: `https://example.com/synthetic/${i}` }],
    acceptance: [{ id: 'review', title: `Review synthetic result ${i}`, details: 'Check the original artifact and source references', artifactIds: [`artifact-${i}`] }],
    ...(i === 0 && { decisions: [{ id: 'direction', question: 'Which synthetic direction?', options: ['A', 'B'], artifactIds: ['artifact-0'] }] })
  })
  const active = project.tasks.slice(old.length)
  for (let i = 0; i < (large ? 54 : 1); i++) {
    const task = active[i % active.length]
    const id = `source-${i}`
    task.sourceIds.push(id)
    project.events.push({ id, source: 'workspace-agent', sourceId: `original-message-${i}`, threadId: `original-thread-${i % active.length}`,
      chatId: 'synthetic-chat', senderId: 'synthetic-owner', taskId: task.id, receivedAt: at,
      replyToIds: [`original-parent-${i % active.length}`], text: body(id, large ? (i < 2 ? 1602 : 1603) : 160) })
  }
  for (const task of project.tasks) {
    task.updatedAt = at; task.submittedAt = at
    for (const item of task.acceptance) item.submittedAt = at
    for (const item of task.decisions) item.presentedAt = at
  }
  // The active data alone must exceed the old budget after every completed task is archived.
  const target = large ? 111_410 : 1400
  const remaining = target - bytes(active)
  assert.ok(remaining > 0)
  for (let i = 0; i < active.length; i++) active[i].progress = body(active[i].id,
    Math.floor(remaining / active.length) + (i < remaining % active.length ? 1 : 0))
  assert.equal(bytes(active), target)
  assert.equal(project.events.reduce((total, event) => total + Buffer.byteLength(event.text), 0), large ? 86_560 : 160)
  if (large) {
    assert.equal(old.length, 117); assert.equal(active.length, 14); assert.equal(project.events.length, 54)
    assert.ok(bytes(project) > 200_000)
    assert.ok(bytes(project) < 262_144)
    assert.ok(bytes({ ...project, tasks: active }) > 200_000)
  }
  return { project, old: structuredClone(project.tasks.slice(0, old.length)), active, sources: structuredClone(project.events) }
}

async function harness(project: Project) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-synthetic-capacity-'))
  const host = mockHost({ storage: { 'project:p1': project as any, 'project:p2': fresh(refs[1]) as any } })
  const sent: { run: string; body: string }[] = []
  const io = { gets: 0, sets: 0, readBytes: 0, writeBytes: 0 }
  let failWrite = false
  let coordinator!: ReturnType<typeof createCoordinator>
  const open = () => mountWorker({ default: api => {
    const storage = { ...api.storage,
      get: async (key: string) => {
        const value = await api.storage.get(key)
        if (key === 'project:p1') { io.gets++; io.readBytes += bytes(value ?? null) }
        return value
      },
      set: async (key: string, value: Parameters<typeof api.storage.set>[1]) => {
        if (key === 'project:p1') {
          if (failWrite) { failWrite = false; throw Error('synthetic project storage failure') }
          io.sets++; io.writeBytes += bytes(value)
        }
        return api.storage.set(key, value)
      }
    }
    coordinator = createCoordinator({ ...api, storage }, {
      projects: async () => refs,
      runBinding: async () => ({ owner: caller, generation: 1 }),
      send: async (run, delivery) => { sent.push({ run, body: delivery.body }); return { requestId: `synthetic-send-${sent.length}` } }
    }, undefined, path.join(dir, 'exports'), new LinkFiles(dir))
  } }, { host })
  let worker = await open()
  return {
    get worker() { return worker }, get coordinator() { return coordinator }, sent, io,
    failNextWrite() { failWrite = true },
    resetIO() { io.gets = io.sets = io.readBytes = io.writeBytes = 0 },
    async restart() { await coordinator.flush('p1'); coordinator.stop(); await worker.deactivate(); worker = await open() },
    async close() {
      await coordinator.flush('p1'); coordinator.stop(); await worker.deactivate()
      await rm(dir, { recursive: true, force: true })
    }
  }
}

function feedbackInput(project: Project, requestId = 'synthetic-capacity-feedback') {
  const item = project.tasks.find(task => task.id === 'active-0')!.acceptance[0]
  return { projectId: project.ref.id, revision: project.revision, requestId, items: [{ taskId: 'active-0', kind: 'acceptance' as const,
    itemId: item.id, itemRevision: item.revision, fingerprint: item.fingerprint, result: 'changes_requested',
    note: '请保留合成来源原文、原线程与附件，再修改这份成果。' }] }
}

function assertSource(actual: SourceEvent | undefined, original: SourceEvent) {
  assert.ok(actual)
  for (const [key, value] of Object.entries(original)) assert.deepEqual(actual[key as keyof SourceEvent], value, key)
}

test(baseline ? '0.1.66 rejects real project.feedback after exhausting safe compaction and preserves its attachment draft'
  : 'oversized active sources support feedback, original-version replay, submit, dispatch and exact reads after restart', async () => {
  const fixture = capacityFixture()
  const { project, old, sources } = fixture
  const h = await harness(project)
  const input = feedbackInput(project)
  const item = input.items[0]
  const target = { projectId: 'p1', taskId: item.taskId, itemId: item.itemId, itemRevision: item.itemRevision, fingerprint: item.fingerprint }
  const content = Buffer.from('Synthetic attachment: 原反馈附件内容，失败与重启后仍需可读。\n')
  const file = { id: '00000000-0000-4000-8000-000000000062', name: 'synthetic-feedback.txt', size: content.length,
    sha256: createHash('sha256').update(content).digest('hex') }
  const request = { ...input, items: [{ ...item, attachments: [file] }] }
  const key = JSON.stringify([item.taskId, item.kind, item.itemId, 'synthetic-draft'])
  const draftFile = { projectId: 'p1', key, attachmentId: file.id }
  const assertDraft = async () => {
    assert.deepEqual(await h.worker.request('panel.feedbackDraftFile', draftFile), { ...file, type: 'text/plain' })
    assert.equal(await h.worker.request('panel.feedbackDraftFile', { ...draftFile, offset: 0 }), content.toString('base64'))
    const state = await h.worker.request('panel.feedbackState', {})
    assert.deepEqual(state.p1.entries[key].attachments, [file])
  }
  try {
    console.log('capacity fixture', JSON.stringify({ bytes: bytes(project), activeOnlyBytes: bytes({ ...project, tasks: fixture.active }),
      taskBytes: bytes(project.tasks), activeTaskBytes: bytes(fixture.active), sourceRecordBytes: bytes(sources),
      sourceTextBytes: sources.reduce((total, source) => total + Buffer.byteLength(source.text), 0), oldTasks: old.length, activeTasks: fixture.active.length, sources: sources.length }))
    await h.worker.request('panel.feedbackFile', { ...target, file, offset: 0, data: content.toString('base64') })
    await h.worker.request('panel.feedbackState', { change: { projectId: 'p1', items: [{ key, version: 0,
      value: { ...request.items[0], signature: item.fingerprint, title: 'Synthetic capacity review' } }] } })
    if (baseline) {
      for (let attempt = 0; attempt < 2; attempt++) {
        let message = ''
        await assert.rejects(() => h.worker.request('project.feedback', request), error => {
          message = (error as Error).message
          return /项目记录 \d+ 字节，超过 200000 字节上限/.test(message) && /原记录已保留/.test(message)
        })
        console.log('capacity rejection', message)
        await assertDraft()
        assert.deepEqual(await h.coordinator.store.get('p1'), project)
        assert.equal(h.sent.length, 0)
      }
      await h.restart()
      await assertDraft()
      assert.deepEqual(await h.coordinator.store.get('p1'), project)
      return
    }

    h.failNextWrite()
    await assert.rejects(() => h.worker.request('project.feedback', request), /synthetic project storage failure/)
    await assertDraft()
    assert.deepEqual(await h.coordinator.store.get('p1'), project)
    assert.equal(h.sent.length, 0)
    await h.restart()
    await assertDraft()

    const saved = (await h.worker.request('project.feedback', request)).project!
    const first = (await h.worker.request('project.task', { projectId: 'p1', taskId: item.taskId }))!
    assert.equal(first.acceptance[0].status, 'changes_requested')
    assert.deepEqual(first.acceptance[0].history.map(row => [row.revision, row.result, row.note, row.attachments]),
      [[1, 'changes_requested', item.note, [file]]])
    assert.equal(saved.revision, project.revision + 1)
    await h.coordinator.flush('p1')
    assert.equal(h.sent.length, 1)
    assert.equal(h.sent[0].run, project.runId)
    assert.ok(h.sent[0].body.includes(item.note)); assert.ok(h.sent[0].body.includes(file.name))
    await h.restart()

    const replay = (await h.worker.request('project.feedback', request)).project!
    assert.equal(replay.revision, saved.revision)
    await h.coordinator.flush('p1')
    assert.equal(h.sent.length, 1)
    await assert.rejects(() => h.worker.request('project.feedback', { ...request, items: [{ ...request.items[0], note: 'different payload' }] }), /同一个请求编号|相同/)
    await assert.rejects(() => h.worker.request('project.feedback', { ...request, requestId: 'new-request-stale-project' }), /项目已更新/)

    const fileRef = { ...target, attachmentId: file.id }
    assert.equal(await h.worker.request('project.feedbackFile', { ...fileRef, offset: 0 }), content.toString('base64'))
    const locate = { ...fileRef, runId: project.runId, caller }
    assert.deepEqual(await readFile((await h.worker.request('project.locateFeedbackFile', locate)).path), content)
    await assert.rejects(() => h.worker.request('project.locateFeedbackFile', { ...locate, caller: 'orca_session_id:unrelated' }), /当前绑定的项目主会话/)
    await assert.rejects(() => h.worker.request('project.locateFeedbackFile', { ...locate, runId: 'run_unrelated' }), /当前绑定的项目主会话/)
    await assert.rejects(() => h.worker.request('project.feedbackFile', { ...fileRef, projectId: 'p2' }), /不属于指定/)
    await assert.rejects(() => h.worker.request('project.feedbackFile', { ...fileRef, itemRevision: 2 }), /不属于指定/)

    const submission = { operation: 'submit' as const, projectId: 'p1', revision: replay.revision,
      requestId: 'synthetic-revision-2', runId: project.runId, caller,
      task: { id: item.taskId, phase: 'ready', progress: 'Synthetic revision two is ready', sourceIds: first.sourceIds,
        artifacts: [{ id: 'artifact-0-v2', label: 'Synthetic result 0', version: 'v2', url: 'https://example.com/synthetic/0-v2' }],
        acceptance: [{ id: item.itemId, title: 'Review synthetic result 0', details: 'Check revision two against the same original sources', artifactIds: ['artifact-0-v2'] }] } }
    const updated = (await h.worker.request('project.agent.submit', submission)).project!
    assert.equal((await h.worker.request('project.agent.submit', submission)).project!.revision, updated.revision)
    const revision2 = (await h.worker.request('project.task', { projectId: 'p1', taskId: item.taskId }))!
    assert.equal(revision2.acceptance[0].revision, 2)
    assert.deepEqual(revision2.sourceIds, first.sourceIds)
    await assert.rejects(() => h.worker.request('project.feedback', { ...request, revision: updated.revision, requestId: 'stale-item-version' }), /验收项已更新/)
    await h.worker.request('project.feedback', { projectId: 'p1', revision: updated.revision, requestId: 'synthetic-pass-v2',
      items: [{ taskId: item.taskId, kind: 'acceptance', itemId: item.itemId, itemRevision: 2, result: 'passed' }] })
    await h.coordinator.flush('p1')
    assert.equal(h.sent.length, 2)
    await h.restart()

    const readInput = { projectId: 'p1', full: true }
    const full = (await h.worker.request('project.agent.read', readInput) as Snapshot).project!
    assert.equal(full.events.length, sources.length)
    for (let i = 0; i < sources.length; i++) assertSource(full.events[i], sources[i])
    for (const original of sources) {
      const sourceInput = { projectId: 'p1', sourceId: original.id }
      const result = await h.worker.request('project.agent.read', sourceInput) as { source?: SourceEvent }
      assertSource(result.source, original)
    }
    const wrongSource = { projectId: 'p2', sourceId: sources[0].id }
    await assert.rejects(() => h.worker.request('project.agent.read', wrongSource), /来源|不属于|不存在/)
    for (const original of fixture.active) {
      const task = (await h.worker.request('project.task', { projectId: 'p1', taskId: original.id }))!
      assert.deepEqual(task.sourceIds, original.sourceIds)
      if (task.id !== item.taskId) assert.deepEqual(task, original)
    }
    for (const original of old) {
      const task = await h.worker.request('project.task', { projectId: 'p1', taskId: original.id })
      assert.deepEqual(task, original)
    }
    const finished = (await h.worker.request('project.task', { projectId: 'p1', taskId: item.taskId }))!
    assert.deepEqual(finished.acceptance[0].history.map(row => [row.revision, row.result]), [[2, 'passed']])
    assert.deepEqual(finished.decisions, fixture.active[0].decisions)
    const compact = await h.coordinator.store.get('p1')
    console.log('capacity committed', JSON.stringify({ bytes: bytes(compact), archive: compact.archive, sends: h.sent.length }))
    assert.ok(bytes(compact) <= 200_000)
  } finally { await h.close() }
})

test('small record from the capacity fixture reports project storage I/O and local Coordinator latency', async () => {
  const { project } = capacityFixture(false)
  const h = await harness(project)
  const input = feedbackInput(project, 'synthetic-small-feedback')
  try {
    // Warm only catalog and read paths; the measured request is the first content write.
    await h.worker.request('project.read', { projectId: 'p1' })
    h.resetIO()
    const start = performance.now()
    await h.worker.request('project.feedback', input)
    const requestMs = performance.now() - start
    const requestIO = { ...h.io }
    await h.coordinator.flush('p1')
    const dispatchMs = performance.now() - start
    const dispatchIO = { ...h.io }
    assert.equal(requestIO.sets, 1)
    assert.equal(h.sent.length, 1)
    const saved = await h.coordinator.store.get('p1')
    assert.equal(saved.archive, undefined)
    assert.equal(saved.events[0].text, project.events[0].text)
    h.resetIO()
    const replayStart = performance.now()
    await h.worker.request('project.feedback', input)
    const replayMs = performance.now() - replayStart
    assert.equal(h.io.sets, 0)
    console.log('small capacity baseline', JSON.stringify({ fixtureBytes: bytes(project), committedBytes: bytes(saved),
      requestMs, requestIO, dispatchMs, dispatchIO, replayMs, replayIO: h.io }))
  } finally { await h.close() }
})
