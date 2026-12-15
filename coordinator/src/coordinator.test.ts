import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { testCoordinator as createCoordinator } from './test-runtime'
import { refs, deliverable, sample } from './fixtures'
import { fresh, feedback, fingerprint, projectKey, submitTask, ProjectStore, overview, notifyWorkspace } from './store'
import { report } from './links'
import { notifyFeishu } from './feishu'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import type { CoordinatorRuntime } from './runtime'
import { assertProjectIdle, openArtifactExternally, OrcaRuntime, revealArtifact } from './runtime'
import { artifactKind } from './artifact-kind'
import { LinkFiles, maxPreviewImageBytes, previewImageChunkBytes } from './link-files'
import { feedbackPartBytes } from './feedback-drafts'
import { attention, groupedAttention, taskState } from './model'
import { inboxLimit, openRunMail, questionWait, questionMaxAge } from '../scripts/orca-questions.mjs'
import { escalationWait, projectSubmissions, reportSubmitted, reportWait, workerReport } from '../scripts/worker-reports.mjs'
import { cliBridge } from '../scripts/cli-bridge.mjs'
const mainSession = { handle: 'orca_session_id:test-main', title: '测试主会话', workspace: 'id:test', workspaceName: '测试工作区', path: '/test', agent: 'claude', online: 'online' as const }

test('panel results reject invalid nested fields and log the request and path before transport', async () => {
  let value: unknown
  const worker = await mountWorker({ default: api => { createCoordinator(api, { targets: async () => ({ sessions: [], workspaces: [value] as any }) }) } }, { host: mockHost() })
  try {
    const read = () => worker.request('workspace.agent.targets')
    const child = { ok: true }
    value = { a: child, b: child, empty: Object.create(null), inherited: Object.create(child) }
    assert.equal((await read()).workspaces.length, 1)
    for (const invalid of [undefined, NaN, Infinity, -Infinity, 1n, Symbol(), () => {}, new Date(), new Map(), new Set(), new class {}()]) {
      value = { field: invalid }
      await assert.rejects(read, /workspace\.agent\.targets.*\$\.workspaces\[0\]\.field/)
      assert.match(worker.logs.at(-1)!, /workspace\.agent\.targets.*\$\.workspaces\[0\]\.field/)
    }
    const cycle: { loop?: object } = {}
    cycle.loop = cycle
    value = cycle
    await assert.rejects(read, /workspaces\[0\]\.loop.*循环引用/)
    value = Array(1)
    await assert.rejects(read, /workspaces\[0\]\[0\].*undefined/)
    value = { [Symbol()]: true }
    await assert.rejects(read, /workspaces\[0\]\[Symbol\]/)
  } finally { await worker.deactivate() }
})

test('hook-change reminder waits for a bound workspace and is sent once per release across restarts', async () => {
  const host = mockHost(), sent: string[] = []
  let c!: ReturnType<typeof createCoordinator>
  for (const version of ['1.0.0', '1.0.0', '1.0.1']) {
    const worker = await mountWorker({ default: api => { c = createCoordinator(api, {
      send: async (run, d) => { assert.equal(run, 'run_main'); sent.push(d.body); return {} }
    }) } }, { host })
    try {
      await c.start(version)
      await c.flushMailbox()
      if (!sent.length) {
        assert.equal((await c.store.messaging()).deliveries[0].state, 'pending')
        await c.store.mutateWorkspace(w => { w.runId = 'run_main' })
        await c.flushMailbox()
      }
    } finally { c.stop(); await worker.deactivate() }
  }
  assert.equal(sent.length, 2)
  assert.ok(sent[0].includes('1.0.0') && sent[1].includes('1.0.1'))
})

test('project content and client receipts return while background session inventory is slow', async () => {
  const p = { ...fresh(refs[0]), runId: 'run_project', mainAgentHandle: mainSession.handle }
  const host = mockHost({ storage: { 'project:p1': p as any } })
  let c!: ReturnType<typeof createCoordinator>, entered!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const inventory = new Promise<void>(resolve => { release = resolve })
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, {
    projects: async () => refs,
    targets: async () => { entered(); await inventory; throw Error('inventory timed out') }
  }) } }, { host })
  const background = c.checkBackups()
  await started
  const timer = setTimeout(release, 800), start = performance.now()
  try {
    const [panel, receipt] = await Promise.all([
      worker.request('project.read', { projectId: 'p1' }),
      worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', requestId: 'slow', revision: 0, task: deliverable })
    ])
    const elapsed = Math.round(performance.now() - start)
    console.log('slow inventory / project.read + submit receipt:', elapsed, 'ms')
    assert.equal(panel.project?.ref.id, 'p1')
    assert.equal(receipt.project?.requests.at(-1)?.id, 'slow')
    assert.ok(elapsed < 500)
  } finally { clearTimeout(timer); release(); await background; c.stop(); await worker.deactivate() }
})

test('native Run questions skip the project reminder and escalate once unless answered', async () => {
  const p = fresh(refs[0]); p.runId = 'run_fake'
  const host = mockHost({ storage: { 'project:p1': p as any, workspace: { version: 1, revision: 0, runId: 'run_main', session: mainSession, requests: [] } } })
  const ask = { id: 'msg_question', from_handle: 'structworker_fake', to_handle: 'run:run_fake', run_id: 'run_fake', thread_id: 'msg_question',
    type: 'question', subject: 'Question', sequence: 10, created_at: new Date().toISOString(), body: '请登录\n从这台机器打开浏览器', read: 1,
    payload: JSON.stringify({ dispatchId: 'fake', taskId: 'orca-task' }) }
  const noise = Array.from({ length: inboxLimit - 3 }, (_, i) => ({ ...ask, id: 'msg_noise' + i, type: 'status', sequence: i + 20 }))
  const reply = { ...ask, id: 'msg_reply', from_handle: 'run:run_fake', to_handle: 'dispatch:fake', type: 'status', subject: 'Re: Question', sequence: 11 }
  const status = { runId: p.runId, taskId: 'orca-task', dispatchId: 'fake', dispatchStatus: 'dispatched', workerState: 'ready', agentTerminalHandle: ask.from_handle }
  const task = { id: status.taskId, run_id: p.runId, status: 'dispatched', completed_at: null }
  let rows = [...noise, ask, { ...reply, to_handle: 'dispatch:wrong' }, { ...reply, thread_id: 'msg_other' }, { ...reply, type: 'question' }], failure = true
  const sent: string[] = [], runs: string[] = []
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, { projects: async () => refs,
    mail: async run => { runs.push(run); if (failure) throw Error('fixture failure'); return openRunMail(rows, run, async () => ({ workers: [status], tasks: [task] })) },
    send: async (run, { body }) => { assert.equal(run, 'run_main'); sent.push(body); return {} } }) } }, { host })
  const pending = async () => (await worker.request('workspace.overview.brief')).questions
  try {
    await c.refreshQuestions()
    assert.deepEqual(await pending(), []); assert.equal(sent.length, 0)
    failure = false
    await c.refreshQuestions()
    assert.deepEqual(await pending(), [])
    ask.created_at = new Date(Date.now() - questionWait - 1000).toISOString()
    await Promise.all([c.refreshQuestions(), c.refreshQuestions()])
    assert.deepEqual(await pending(), [{ id: ask.id, projectId: 'p1', runId: p.runId, from: ask.from_handle, title: '请登录', body: ask.body, at: Date.parse(ask.created_at) }])
    await c.flushMailbox()
    assert.equal(sent.length, 0)
    assert.equal((await c.store.messaging()).deliveries.length, 0)
    await c.updateStatus()
    assert.ok((host.callsOf('statusBar.update').at(-1) as any).text.endsWith('待处理 0'))
    await c.refreshQuestions(); await c.flushMailbox()
    assert.equal(sent.length, 0)
    ask.created_at = new Date(Date.now() - questionWait - escalationWait - 1000).toISOString()
    await c.refreshQuestions(); await c.flushMailbox()
    assert.equal(sent.length, 1)
    assert.ok(sent[0].includes(ask.body))
    task.status = 'completed'
    await c.refreshQuestions()
    assert.deepEqual(await pending(), [])
    task.status = 'dispatched'
    failure = true
    await c.refreshQuestions()
    assert.deepEqual(await pending(), [])
    failure = false
    rows = [{ ...reply, sequence: 9 }, ...rows]
    await c.refreshQuestions()
    assert.equal((await pending())?.length, 1)
    rows = [reply, ...rows]
    await c.refreshQuestions(); await c.flushMailbox()
    assert.deepEqual(await pending(), [])
    assert.equal(sent.length, 1)
    assert.equal((await c.store.messaging()).deliveries.length, 1)
    await c.store.mutate('p1', undefined, changed => { changed.runId = 'run_replaced' })
    assert.deepEqual(await pending(), [])
    await c.refreshQuestions()
    assert.equal(runs.at(-1), 'run_replaced')
    assert.deepEqual(await pending(), [])
  } finally { c.stop(); await worker.deactivate() }
})

test('questions need active work and reports need an authentic successful completion in their Run', async () => {
  const run = 'run_fixture', now = Date.now()
  const row = (id: string, dispatch: string, age = questionWait + 1) => ({
    id, from_handle: 'dispatch:' + dispatch, to_handle: 'run:' + run, run_id: run, type: 'question',
    subject: 'Question', sequence: 1, created_at: new Date(now - age).toISOString(), body: '请登录'
  })
  const worker = (id: string, taskId = 'open', overrides = {}) => ({
    dispatchId: id, runId: run, taskId, dispatchStatus: 'dispatched', workerState: 'ready', ...overrides
  })
  const report = (id: string, dispatchId = 'ended', taskId = 'closed', from = 'structworker_fixture', age = reportWait + 1, outcome = 'succeeded') =>
    ({ ...row(id, dispatchId, age), type: 'worker_done', from_handle: from, payload: JSON.stringify({ taskId, dispatchId, outcome }) })
  const success = report('recent-report')
  const receipt = { provenance: 'worker_report', outcome: 'succeeded', messageId: success.id, reportedBy: success.from_handle }
  const closedTask = { id: 'closed', status: 'completed', run_id: run, completed_at: success.created_at, result: JSON.stringify(receipt) }
  const completed = { dispatchStatus: 'completed', workerState: 'succeeded', agentTerminalHandle: success.from_handle }
  const messages = [
    row('recent', 'live'), row('edge', 'live', questionMaxAge), row('too-new', 'live', questionWait),
    row('expired', 'live', questionMaxAge + 1), row('finished', 'ended'), row('closed', 'released'),
    row('finished-task', 'ended-task'), row('worker-done', 'settled'), row('unverified', 'unknown'),
    { ...row('send-as-user', 'live'), from_handle: 'orca_session_id:untagged' },
    { ...row('legacy', 'live'), from_handle: 'structworker_fixture', payload: '{"dispatchId":"live","taskId":"open"}' },
    { ...row('wrong-sender', 'live'), from_handle: 'structworker_other', payload: '{"dispatchId":"live","taskId":"open"}' },
    success,
    report(success.id, 'ended', 'closed', success.from_handle, reportWait),
    report(success.id, 'ended', 'closed', success.from_handle, questionMaxAge + 1),
    report('forged-message'), report(success.id, 'ended', 'closed', 'structworker_other'),
    { ...success, run_id: 'run_other' }, report(success.id, 'other-run'), report(success.id, 'other-task'),
    report(success.id, 'other-dispatch'), report(success.id, 'failed'),
    report(success.id, 'ended', 'closed', success.from_handle, reportWait + 1, 'failed'),
    report('still-active', 'live', 'open')
  ]
  const results = await openRunMail(messages, run, async () => ({
    workers: [worker('live', 'open', { agentTerminalHandle: 'structworker_fixture' }), worker('ended', 'closed', { ...completed, terminalState: 'released', projection: { liveness: { verdict: 'exited' } } }),
      worker('released', 'open', { terminalState: 'released' }), worker('ended-task', 'closed'),
      worker('settled', 'open', { workerState: 'succeeded' }),
      worker('other-run', 'closed', { ...completed, runId: 'run_other' }), worker('other-task', 'unrelated', completed),
      worker('other-dispatch', 'closed', { ...completed, agentTerminalHandle: 'structworker_other' }),
      worker('failed', 'closed', { ...completed, workerState: 'failed' })],
    tasks: [{ id: 'open', status: 'dispatched', run_id: run }, closedTask],
    readDispatch: async dispatchId => ({ id: dispatchId, status: 'completed', runId: run, taskId: 'closed', assigneeHandle: 'structworker_other' })
  }), now)
  assert.deepEqual(results.questions.map(q => q.id), ['recent', 'edge', 'legacy'])
  assert.deepEqual(results.reports.map(q => q.id), ['recent-report'])
  assert.deepEqual((await openRunMail([success], run, async () => ({ workers: [worker('ended', 'closed', completed)],
    tasks: [{ ...closedTask, run_id: 'run_other' }] }), now)).reports, [])
  assert.deepEqual(await openRunMail([row('old', 'live', questionMaxAge + 1)], run, async () => { throw Error('unexpected work lookup') }, now), { questions: [], reports: [] })
  const body = '[业务决定] 选择路线？', id = 'msg_exact'
  const native = { ...row(id, 'live', 0), thread_id: id, body, created_at: new Date(now).toISOString().slice(0, 19).replace('T', ' '),
    payload: JSON.stringify({ question: body, taskId: 'open', dispatchId: 'live', options: ['甲', '乙'] }) }
  const readWork = async () => ({ workers: [worker('live')], tasks: [{ id: 'open', status: 'dispatched', run_id: run }] })
  assert.deepEqual((await openRunMail([native], run, readWork, now, id)).questions[0].options, ['甲', '乙'])
  for (const other of [{ ...native, type: 'approval' }, { ...native, thread_id: 'msg_other' }, { ...native, to_handle: 'run:run_other' }]) {
    assert.equal((await openRunMail([other], run, readWork, now, id)).questions.length, 0)
  }
  const answered = { ...native, id: 'msg_answer', type: 'status', subject: 'Re: Question', to_handle: native.from_handle, sequence: 2 }
  assert.equal((await openRunMail([native, answered], run, readWork, now, id)).questions.length, 0)
})

test('question replies accept only verified dispatch aliases with a matching thread and later sequence and time', async () => {
  const run = 'run_aliases', now = Date.now(), at = now - questionWait - 1000
  const worker = { runId: run, taskId: 'task_aliases', dispatchId: 'ctx_aliases', dispatchStatus: 'dispatched',
    workerState: 'ready', agentTerminalHandle: 'structworker_aliases' }
  const task = { id: worker.taskId, run_id: run, status: 'dispatched' }
  const question = { id: 'msg_question', run_id: run, thread_id: null, type: 'question', subject: 'Question',
    from_handle: worker.agentTerminalHandle, to_handle: 'run:' + run, sequence: 10, created_at: new Date(at).toISOString(),
    body: '请确认', read: 1, payload: JSON.stringify({ taskId: worker.taskId, dispatchId: worker.dispatchId }) }
  const reply = { id: 'msg_reply', run_id: run, thread_id: question.id, type: 'status', subject: 'Re: Question',
    from_handle: 'orca_session_id:main', to_handle: 'dispatch:' + worker.dispatchId, sequence: 11, created_at: new Date(at + 1000).toISOString() }
  const readWork = async () => ({ workers: [worker], tasks: [task] })
  const pending = async (messages: Record<string, unknown>[]) => (await openRunMail(messages, run, readWork, now)).questions.map(q => q.id)
  assert.deepEqual(await pending([question]), [question.id])
  assert.deepEqual(await pending([{ ...question, read: 0 }]), [question.id])
  assert.deepEqual(await openRunMail([question, { ...reply, to_handle: question.from_handle }], run,
    async () => { throw Error('same-address replies must not query workers or tasks') }, now), { questions: [], reports: [] })
  for (const from_handle of [worker.agentTerminalHandle, 'dispatch:' + worker.dispatchId]) {
    for (const to_handle of [worker.agentTerminalHandle, 'dispatch:' + worker.dispatchId]) {
      assert.deepEqual(await pending([{ ...question, from_handle }, { ...reply, to_handle }]), [])
    }
  }
  const sameSecond = new Date(at).toISOString().slice(0, 19).replace('T', ' ')
  assert.deepEqual(await pending([{ ...question, created_at: sameSecond }, { ...reply, created_at: sameSecond }]), [])
  for (const invalid of [
    { ...reply, run_id: 'run_other' }, { ...reply, thread_id: 'msg_other' }, { ...reply, thread_id: null },
    { ...reply, subject: 'Re: Other' }, { ...reply, to_handle: 'dispatch:ctx_other' }, { ...reply, to_handle: 'structworker_other' },
    { ...reply, type: 'question' }, { ...reply, sequence: 9 }, { ...reply, sequence: 10 },
    { ...reply, sequence: undefined }, { ...reply, sequence: 10.5 }, { ...reply, sequence: NaN },
    { ...reply, created_at: new Date(at - 1000).toISOString() }, { ...reply, created_at: new Date(now + 1).toISOString() },
    { ...reply, created_at: undefined }, { ...reply, created_at: 'invalid' }
  ]) {
    assert.deepEqual(await pending([question, invalid]), [question.id], JSON.stringify(invalid))
    if (invalid.to_handle === reply.to_handle) {
      assert.deepEqual(await pending([question, { ...invalid, to_handle: question.from_handle }]), [question.id], JSON.stringify(invalid))
    }
  }
  const earlier = { ...reply, sequence: 20, created_at: new Date(at - 1000).toISOString() }
  assert.deepEqual(await pending([question, earlier, reply]), [])
  const other = { ...worker, dispatchId: 'ctx_other', taskId: 'task_other', agentTerminalHandle: 'structworker_other' }
  const otherQuestion = { ...question, id: 'msg_other', thread_id: question.id, from_handle: other.agentTerminalHandle,
    payload: JSON.stringify({ taskId: other.taskId, dispatchId: other.dispatchId }) }
  const result = await openRunMail([question, otherQuestion, reply], run, async () => ({
    workers: [worker, other], tasks: [task, { ...task, id: other.taskId }]
  }), now)
  assert.deepEqual(result.questions.map(q => q.id), [otherQuestion.id])
  const exact = { ...question, thread_id: question.id,
    payload: JSON.stringify({ question: question.body, taskId: worker.taskId, dispatchId: worker.dispatchId }) }
  assert.equal((await openRunMail([exact, reply], run, readWork, now, question.id)).questions.length, 0)
})

test('report registration needs exact native identity, successful submit time or observed ordering', () => {
  const execution = { runId: 'run_A', taskId: 'task_A', dispatchId: 'ctx_A', agent: 'codex' }
  const report = { ...execution, id: 'msg_A', from: 'dispatch:ctx_A', body: '', at: 100 }
  const submission = { at: 101, executions: [execution] }
  assert.equal(reportSubmitted(report, submission), true)
  assert.equal(reportSubmitted(report, { ...submission, at: 100 }), true)
  for (const key of ['runId', 'taskId', 'dispatchId'] as const) {
    assert.equal(reportSubmitted(report, { ...submission, executions: [{ ...execution, [key]: 'other' }] }), false, key)
    assert.equal(reportSubmitted({ ...report, [key]: undefined }, submission), false, 'missing ' + key)
  }
  for (const at of [99, undefined, NaN, Infinity]) assert.equal(reportSubmitted(report, { ...submission, at }), false)
  for (const executions of [undefined, [], {}, [null]]) assert.equal(reportSubmitted(report, { ...submission, executions } as any), false)
  const p = fresh(refs[0]); submitTask(p, { ...deliverable, executions: [execution] })
  delete p.tasks[0].executions[0].submittedAt // Legacy records have only the task timestamp.
  p.tasks[0].submittedAt = new Date(99).toISOString(); p.tasks[0].updatedAt = new Date(101).toISOString()
  assert.equal(reportSubmitted(report, projectSubmissions(p)[0]), false)
  delete p.tasks[0].submittedAt
  assert.equal(reportSubmitted(report, projectSubmissions(p)[0]), false)
  assert.equal(reportSubmitted({ id: 'legacy', from: '', body: '' }, submission, true), false)
  const untimed = { ...report, at: undefined }
  assert.equal(reportSubmitted(untimed, submission), false)
  assert.equal(reportSubmitted(untimed, submission, true), true)
  assert.equal(reportSubmitted(untimed, { ...submission, at: undefined }, true), false)
  assert.equal(reportSubmitted(untimed, { ...submission, executions: [{ ...execution, dispatchId: 'other' }] }, true), false)
  const message = { type: 'worker_done', id: report.id, run_id: execution.runId, from_handle: report.from,
    created_at: '2026-12-03 02:03:04', payload: JSON.stringify({ ...execution, outcome: 'succeeded' }) }
  assert.equal(workerReport(message)!.at, Date.parse('2026-12-03T02:03:04Z'))
  assert.equal(workerReport({ ...message, payload: { _orcaLifecycleRejection: {} } }), undefined)
})

test('Run mail first reminds the project and escalates once after two hours unless the project submits', async () => {
  const now = Date.now(), project = fresh(refs[0]); project.runId = 'run_report'
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-report-'))
  const host = mockHost({ storage: { 'project:p1': project as any,
    workspace: { version: 1, revision: 0, runId: 'run_main', session: mainSession, requests: [] } } })
  const raw = { type: 'worker_done', id: 'msg_report', run_id: project.runId, to_handle: 'run:' + project.runId, from_handle: 'structworker_fixture',
    body: '实现已完成，等待验收', created_at: new Date(now - reportWait + 10_000).toISOString(),
    payload: JSON.stringify({ taskId: 'orca-task', dispatchId: 'ctx_task', outcome: 'succeeded' }) }
  assert.equal(workerReport({ ...raw, payload: { _orcaLifecycleRejection: { reason: 'fixture' } } }), undefined)
  const runtime = new OrcaRuntime(async () => 'unused')
  const runs: string[][] = []
  ;(runtime as any).call = async (args: string[]) => {
    runs.push(args)
    const runId = project.runId, taskId = 'orca-task', dispatchId = 'ctx_task'
    if (args[1] === 'inbox') return { messages: [raw] }
    if (args[1] === 'task-list') return { runId, tasks: [{ id: taskId, run_id: runId, status: 'completed', completed_at: raw.created_at,
      result: JSON.stringify({ provenance: 'worker_report', outcome: 'succeeded', messageId: raw.id, reportedBy: raw.from_handle }) }] }
    if (args[1] === 'worker-list') return { workers: [{ runId, taskId, dispatchId, dispatchStatus: 'completed', workerState: 'succeeded',
      agentTerminalHandle: null, projection: { liveness: { verdict: 'exited' } } }], page: { hasMore: false } }
    if (args[1] === 'worker-show') return { dispatch: { id: dispatchId, taskId, runId, status: 'completed', assigneeHandle: raw.from_handle } }
    throw Error('unexpected Orca call')
  }
  const sent: { run: string; body: string }[] = []
  let coordinator!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => {
    coordinator = createCoordinator(api, { projects: async () => refs, mail: (run, submitted) => runtime.mail(run, submitted),
      send: async (run, { subject, body }) => { if (subject.includes('执行者回报待提交')) sent.push({ run, body }); return {} } }, undefined, dir)
  } }, { host })
  async function submit(revision: number, id: string, orcaTaskId: string) {
    return worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision, requestId: 'submit-' + id,
      task: { id, title: id, goal: id, phase: 'completed', executions: [{ runId: project.runId, taskId: orcaTaskId, dispatchId: 'ctx_task', agent: 'codex' }] } })
  }
  try {
    await coordinator.refreshQuestions()
    assert.deepEqual((await worker.request('workspace.overview.brief')).reports, [])
    raw.created_at = new Date(now - reportWait - 1000).toISOString()
    await coordinator.refreshQuestions(); await coordinator.flushMailbox()
    assert.equal((await worker.request('workspace.overview')).reports, undefined)
    const raised = (await worker.request('workspace.overview.brief')).reports
    assert.equal(raised?.length, 1)
    assert.equal(raised?.[0].from, 'structworker_fixture')
    assert.ok(runs.some(args => args.join(' ') === 'orchestration worker-show --dispatch ctx_task'))
    assert.equal(sent.length, 1); assert.ok(sent[0].body.includes(raw.id)); assert.ok(sent[0].body.includes('标题：'))
    assert.equal(sent[0].body.includes('原文摘录'), false)
    assert.equal(sent[0].run, project.runId)
    await coordinator.refreshQuestions(); await coordinator.flushMailbox()
    assert.equal(sent.length, 1)
    await coordinator.store.mutateMessaging(m => { m.deliveries[0].runNotice!.attemptedAt = Date.now() - escalationWait - 1000 })
    await coordinator.refreshQuestions(); await coordinator.flushMailbox()
    assert.deepEqual(sent.map(d => d.run), [project.runId, 'run_main'])
    await coordinator.refreshQuestions(); await coordinator.flushMailbox()
    assert.equal(sent.length, 2)
    await submit(0, 'other-task', 'other-orca-task')
    assert.equal((await worker.request('workspace.overview.brief')).reports?.length, 1)
    await coordinator.refreshQuestions(); await coordinator.flushMailbox()
    assert.equal((await worker.request('workspace.overview.brief')).reports?.length, 1)
    await submit(1, 'worker-task', 'orca-task')
    assert.deepEqual((await worker.request('workspace.overview.brief')).reports, [])
    raw.id = 'msg_already_submitted'
    await coordinator.refreshQuestions(); await coordinator.flushMailbox()
    assert.deepEqual((await worker.request('workspace.overview.brief')).reports, [])
    assert.equal(sent.length, 2)
    const saved = await coordinator.store.get('p1')
    const task = saved.tasks.find(t => t.id === 'worker-task')!, report = workerReport(raw)!
    task.executions[0].submittedAt = new Date(report.at! - 1000).toISOString()
    task.updatedAt = new Date(report.at! + 1000).toISOString()
    assert.ok(!projectSubmissions(saved).some(proof => reportSubmitted(report, proof)))
    task.executions[0].submittedAt = new Date(report.at! + 1000).toISOString()
    assert.ok(projectSubmissions(saved).some(proof => reportSubmitted(report, proof)))
    task.executions[0].taskId = 'unrelated'
    assert.ok(!projectSubmissions(saved).some(proof => reportSubmitted(report, proof)))
    const archived = await coordinator.store.mutate('p1', undefined, p => {
      for (let i = 0; i < 20; i++) {
        submitTask(p, { id: 'newer-' + i, title: '其他事项', goal: '夹具', phase: 'completed' })
        const filler = p.tasks.at(-1)!
        filler.submittedAt = new Date(report.at! - 1000).toISOString()
        filler.updatedAt = new Date(now - 60_000).toISOString()
      }
    })
    assert.equal(Object.hasOwn(archived, 'archive'), false)
    // Only the latest 1 completed task (worker-task, newest updatedAt) is retained; older completed tasks are evicted.
    assert.deepEqual(archived.tasks.map(t => t.id), ['worker-task'])
    assert.ok(projectSubmissions(archived).some(proof => reportSubmitted(report, proof)))
    const receipt = (await submit(1, 'worker-task', 'orca-task')).submitted!
    assert.equal(receipt.id, 'worker-task')
    assert.ok(reportSubmitted(report, { at: Date.parse(receipt.submittedAt!), executions: receipt.executions }))
    raw.id = 'msg_archived_submission'
    const before = runs.length
    await coordinator.refreshQuestions(); await coordinator.flushMailbox()
    assert.deepEqual((await worker.request('workspace.overview.brief')).reports, [])
    assert.equal(sent.length, 2)
    assert.deepEqual(runs.slice(before).map(args => args[1]), ['inbox'])
  } finally { await coordinator.flush('p1'); coordinator.stop(); await worker.deactivate(); await rm(dir, { recursive: true, force: true }) }
})

test('feedback returns the committed snapshot without waiting for delivery or session inventory', async () => {
  const project = fresh(refs[0]); project.runId = 'run_fake'; project.mainAgentHandle = 'test-session'
  const executions = [{ runId: 'run_original', taskId: 'original-task', dispatchId: 'original-dispatch', agent: 'codex' }]
  submitTask(project, { ...deliverable, executions })
  const host = mockHost({ storage: { 'project:p1': project as any } })
  const sends: { run: string; body: string }[] = []
  let coordinator!: ReturnType<typeof createCoordinator>, release!: () => void, reads = 0
  const gate = new Promise<void>(resolve => {release=resolve})
  const worker = await mountWorker({ default: api => {coordinator=createCoordinator(api, {projects: async()=>refs,
    targets: async()=>{reads++;await gate;return {workspaces:[],sessions:[]}},
    send: async(run, item)=>{sends.push({ run, body: item.body });await gate;return {requestId:'fixture-send'}}})}}, {host})
  try {
    const note = '按报告里的建议开始修改\n先处理第一项'
    const input = {projectId:'p1', revision:0, requestId:'timing', items:[{taskId:'task-1',kind:'acceptance' as const,itemId:'page-check',itemRevision:1,result:'passed',note}]}
    const start=performance.now()
    const reply=await Promise.race([worker.request('project.feedback',input), new Promise<never>((_,reject)=>{setTimeout(()=>reject(Error('反馈等待后台操作')),1000).unref()})])
    assert.ok(performance.now()-start<1000);assert.equal(reads,0)
    assert.equal(reply.project!.requests[0].id,input.requestId)
    const check = reply.project!.tasks[0].acceptance[0]
    assert.equal(check.status, 'passed')
    assert.deepEqual(check.history.map(h => [h.result, h.revision, h.note]), [['passed', 1, note]])
    await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(sends.length, 1)
    release(); await coordinator.flush('p1')
    const replay = await worker.request('project.feedback', input)
    assert.equal(replay.project!.runId, 'run_fake')
    assert.deepEqual(replay.project!.tasks[0].executions, project.tasks[0].executions)
    // After feedback delivery is sent, passed acceptance with no attachments is removed and task is completed.
    assert.deepEqual(replay.project!.tasks[0].acceptance, [])
    assert.equal(taskState(replay.project!.tasks[0]), 'completed')
    await coordinator.flush('p1')
    const saved = await coordinator.store.get('p1')
    assert.deepEqual(saved.deliveries, [])
    assert.deepEqual(sends.map(s => s.run), ['run_fake'])
    assert.ok(sends[0].body.includes(`[项目 p1 / 任务 task-1]\n项目首页\n首页布局\n验收通过\n通过留言：${note}`))
  } finally {release();await coordinator.flush('p1');coordinator.stop();await worker.deactivate()}
})

test('notification delivery does not invalidate the version used to submit feedback', async () => {
  const project = fresh(refs[0]); project.runId = 'run_project'
  submitTask(project, deliverable)
  project.deliveries.push({ id: 'earlier-notice', subject: '先前通知', body: '测试', state: 'pending' })
  const host = mockHost({ storage: { 'project:p1': project as any } })
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, {
    projects: async () => refs, send: async () => ({ requestId: 'sent' })
  }) } }, { host })
  try {
    const { revision } = (await worker.request('workspace.overview')).projects[0]
    await c.flush('p1')
    assert.deepEqual((await c.store.get('p1')).deliveries, [])
    const input = { projectId: 'p1', revision, requestId: 'accept', items: [
      { taskId: deliverable.id, kind: 'acceptance' as const, itemId: 'page-check', itemRevision: 1, result: 'passed' }
    ] }
    const saved = (await worker.request('project.feedback', input)).project!
    assert.equal(saved.requests.find(r => r.id === input.requestId)?.fingerprint, fingerprint(input))
    await assert.rejects(() => worker.request('project.feedback', { ...input, requestId: 'stale' }), /项目已更新/)
    const replay = (await worker.request('project.feedback', input)).project!
    assert.equal(replay.tasks[0].acceptance[0].history.length, 1)
  } finally { await c.flush('p1'); c.stop(); await worker.deactivate() }
})

test('the CLI returns a committed submit receipt when the catalog changes after the write', async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'agentboat-submit-receipt-'))
  const oldProfile = process.env.ORCA_USER_DATA_PATH
  process.env.ORCA_USER_DATA_PATH = profile
  let c!: ReturnType<typeof createCoordinator>, bridge!: ReturnType<typeof cliBridge>
  let saved = false
  const worker = await mountWorker({ default: api => {
    bridge = cliBridge(api)
    const storage = { ...api.storage, set: async (key: string, value: Parameters<typeof api.storage.set>[1]) => {
      await api.storage.set(key, value)
      if (key === 'project:p1' && (value as any)?.revision === 1) saved = true
    } }
    c = createCoordinator({ ...bridge.api, storage }, { projects: async () => saved ? [] : refs })
  } })
  try {
    await bridge.start()
    const input = path.join(profile, 'submit.json'), client = fileURLToPath(new URL('../scripts/client.mjs', import.meta.url))
    await writeFile(input, JSON.stringify({ projectId: 'p1', revision: 0, requestId: 'deliverable', task: deliverable }))
    const { stdout } = await promisify(execFile)(process.execPath, [client, 'submit', input], {
      timeout: 5000, windowsHide: true, env: { ...process.env, ORCA_AGENT_SESSION_ID: '', ORCA_TERMINAL_HANDLE: '' }
    })
    assert.equal(JSON.parse(stdout).submission.pendingAcceptance, true)
    assert.equal((await c.store.get('p1')).tasks[0].acceptance[0].status, 'pending')
  } finally {
    bridge.stop(); c.stop(); await worker.deactivate()
    if (oldProfile === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = oldProfile
    await rm(profile, { recursive: true, force: true })
  }
})

test('decision and acceptance attachments survive retry and restart under the original item version', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-feedback-files-'))
  const p = { ...fresh(refs[0]), runId: 'run_project', mainAgentHandle: mainSession.handle }
  submitTask(p, deliverable)
  feedback(p, { items: [{ taskId: deliverable.id, kind: 'acceptance', itemId: 'page-check', itemRevision: 1, result: 'passed', note: '第一版文字留言' }] })
  submitTask(p, { ...deliverable, artifacts: [], acceptance: [{ ...deliverable.acceptance[0], details: '第二版核对步骤' }],
    decisions: [{ id: 'page-check', question: '采用哪个方案？', options: ['甲', '乙'] }] })
  const decision = p.tasks[0].decisions[0]
  decision.orcaQuestions = [{ id: 'msg_question', runId: p.runId, from: 'dispatch:original' }]
  p.deliveries = []
  const host = mockHost({ storage: { 'project:p1': p as any, 'project:p2': fresh(refs[1]) as any } })
  const sent: [string, string][] = []
  let c!: ReturnType<typeof createCoordinator>
  const open = () => mountWorker({ default: api => { c = createCoordinator(api, { projects: async () => refs,
    runBinding: async () => ({ owner: mainSession.handle, generation: 1 }),
    send: async (run, d) => { sent.push([run, d.body]); return { requestId: 'fixture-delivery' } }
  }, undefined, path.join(dir, 'exports'), new LinkFiles(dir)) } }, { host })
  let worker = await open()
  const a = p.tasks[0].acceptance[0]
  const target = { projectId: 'p1', taskId: p.tasks[0].id, itemId: a.id, itemRevision: a.revision, fingerprint: a.fingerprint }
  const decisionTarget = { ...target, kind: 'decision' as const, itemRevision: 1, presentationRevision: decision.presentationRevision!,
    fingerprint: fingerprint([decision.question, decision.options]) }
  const contents = [Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a82kAAAAASUVORK5CYII=', 'base64'),
    Buffer.from('普通文件内容'.repeat(4000)), Buffer.from('移除的文件')]
  const files = contents.map((bytes, i) => ({ id: randomUUID(), name: ['截图.png', '修改记录.txt', '待移除.txt'][i], size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }))
  const draft = { ...target, kind: 'acceptance' as const, result: 'changes_requested', note: '请对照截图和修改记录', title: a.title, signature: a.fingerprint }
  const key = JSON.stringify([target.taskId, 'acceptance', target.itemId, randomUUID()])
  const edit = (version: number, value: (typeof draft & { attachments: typeof files }) | null) => worker.request('panel.feedbackState',
    { change: { projectId: target.projectId, items: [{ key, version, value }] } })
  const submit = (attachments: typeof files, requestId: string, changes = {}) => worker.request('project.feedback', {
    projectId: target.projectId, revision: p.revision, requestId, items: [{ taskId: target.taskId, kind: draft.kind,
      itemId: target.itemId, itemRevision: target.itemRevision, fingerprint: a.fingerprint, result: draft.result, note: draft.note, attachments, ...changes }] })
  try {
    await assert.rejects(() => worker.request('panel.feedbackFile', { ...target, itemRevision: 1, file: files[0], offset: 0, data: contents[0].toString('base64') }), /验收项已更新/)
    await assert.rejects(() => worker.request('panel.feedbackFile', { ...target, file: { ...files[0], path: 'C:/private.txt', name: '../private.txt' } as any,
      offset: 0, data: '' }), /附件名称或编号/)
    for (const [i, file] of files.entries()) for (let offset = 0; offset < file.size; offset += feedbackPartBytes)
      await worker.request('panel.feedbackFile', { ...target, file, offset, data: contents[i].subarray(offset, offset + feedbackPartBytes).toString('base64') })
    await edit(0, { ...draft, attachments: files })
    await edit(1, { ...draft, attachments: files.slice(0, 2) })
    // A cleanup from another editor must preserve a file referenced by the saved draft key.
    await worker.request('panel.feedbackFile', { ...target, file: files[1], offset: 0, data: null })
    const draftFile = { projectId: 'p1', key, attachmentId: files[1].id }
    assert.deepEqual(await worker.request('panel.feedbackDraftFile', draftFile), { ...files[1], type: 'text/plain' })
    assert.equal(await worker.request('panel.feedbackDraftFile', { ...draftFile, offset: feedbackPartBytes }), contents[1].subarray(feedbackPartBytes).toString('base64'))
    await assert.rejects(() => worker.request('panel.feedbackDraftFile', { ...draftFile, projectId: 'p2' }), /不属于指定草稿/)
    await assert.rejects(() => submit(files, 'incomplete'), /待移除\.txt.*找不到/)
    await assert.rejects(() => submit(files.slice(0, 2), 'stale', { itemRevision: 1 }), /验收项已更新/)
    assert.equal((await c.store.get('p1')).tasks[0].acceptance[0].history.length, 0)
    assert.deepEqual(sent, [])
    const [first, replay] = await Promise.all([submit(files.slice(0, 2), 'same-request'), submit(files.slice(0, 2), 'same-request')])
    assert.deepEqual(first.project!.tasks[0].acceptance[0].history, replay.project!.tasks[0].acceptance[0].history)
    await assert.rejects(() => submit(files.slice(0, 1), 'same-request'), /相同|同一个请求编号/)
    await c.flush('p1')
    assert.equal(sent.length, 1)
    assert.equal(sent[0][0], 'run_project')
    assert.match(sent[0][1], /验收 page-check.*附件[\s\S]*截图\.png[\s\S]*修改记录\.txt/)
    await edit(2, null)
    await assert.rejects(() => worker.request('panel.feedbackDraftFile', draftFile), /不属于指定草稿/)
    const { presentationRevision, projectId, ...decisionItem } = decisionTarget
    const staged = { ...decisionTarget, file: files[0], offset: 0, data: contents[0].toString('base64') }
    await assert.rejects(() => worker.request('panel.feedbackFile', { ...staged, presentationRevision: presentationRevision + 1 }), /决定已更新/)
    await assert.rejects(() => worker.request('panel.feedbackFile', { ...staged, fingerprint: 'stale' }), /决定已更新/)
    await worker.request('panel.feedbackFile', staged)
    for (let offset = 0; offset < files[1].size; offset += feedbackPartBytes)
      await worker.request('panel.feedbackFile', { ...decisionTarget, file: files[1], offset, data: contents[1].subarray(offset, offset + feedbackPartBytes).toString('base64') })
    const current = await c.store.get('p1')
    const reply = { ...decisionItem, presentationRevision, answer: '组合方案', note: draft.note, attachments: files.slice(0, 2) }
    const send = (item: typeof reply, requestId: string) => worker.request('project.feedback', { projectId, requestId, revision: current.revision, items: [item] })
    await assert.rejects(() => send({ ...reply, presentationRevision: presentationRevision + 1 }, 'stale-presentation'), /决定呈现已更新/)
    await assert.rejects(() => send({ ...reply, fingerprint: 'stale' }, 'stale-decision'), /问题内容已更新/)
    const written = await send(reply, 'decision-with-files')
    assert.equal((await send(reply, 'decision-with-files')).project!.tasks[0].decisions[0].answer, '组合方案')
    assert.deepEqual(written.project!.tasks[0].decisions[0].history[0].attachments, files.slice(0, 2))
    await c.flush('p1')
    assert.equal(sent.length, 2)
    assert.equal(sent[1][0], 'run_project')
    assert.match(sent[1][1], /决定 page-check.*附件[\s\S]*msg_question[\s\S]*reply-decision/)
    c.stop(); await worker.deactivate(); worker = await open()
    const task = (await worker.request('project.task', { projectId: 'p1', taskId: target.taskId }))!
    const saved = task.acceptance[0].history
    assert.deepEqual(saved.map(h => [h.revision, h.note]), [[2, draft.note]])
    assert.deepEqual(saved[0].attachments, files.slice(0, 2))
    assert.equal(task.decisions[0].history[0].presentationRevision, presentationRevision)
    assert.deepEqual(task.decisions[0].history[0].attachments, files.slice(0, 2))
    assert.ok(!JSON.stringify(await c.store.get('p1')).includes(contents[0].toString('base64')))
    for (const [i, file] of files.slice(0, 2).entries()) {
      const ref = { projectId: 'p1', taskId: target.taskId, itemId: target.itemId, itemRevision: 2, attachmentId: file.id }
      const locate = { ...ref, runId: 'run_project', caller: mainSession.handle }
      await assert.rejects(() => worker.request('project.locateFeedbackFile', { ...locate, caller: 'orca_session_id:unrelated' }), /当前绑定的项目主会话/)
      await assert.rejects(() => worker.request('project.feedbackFile', { ...ref, itemRevision: 1 }), /不属于指定/)
      await assert.rejects(() => worker.request('project.feedbackFile', { ...ref, projectId: 'p2' }), /不属于指定/)
      assert.deepEqual(await readFile((await worker.request('project.locateFeedbackFile', locate)).path), contents[i])
      const type = i ? 'text/plain' : 'image/png'
      assert.deepEqual(await worker.request('project.feedbackFile', ref), { ...file, type })
      const parts = []
      for (let offset = 0; offset < file.size; offset += feedbackPartBytes)
        parts.push(Buffer.from(await worker.request('project.feedbackFile', { ...ref, offset }) as string, 'base64'))
      assert.deepEqual(Buffer.concat(parts), contents[i])
      const decisionRef = { ...ref, kind: 'decision' as const, itemRevision: 1 }
      await assert.rejects(() => worker.request('project.locateFeedbackFile', { ...locate, ...decisionRef, caller: 'orca_session_id:unrelated' }), /当前绑定的项目主会话/)
      assert.deepEqual(await readFile((await worker.request('project.locateFeedbackFile', { ...locate, ...decisionRef })).path), contents[i])
    }
    const retired = await worker.request('project.locateFeedbackFile', { ...target, attachmentId: files[0].id,
      runId: 'run_project', caller: mainSession.handle })
    const retiredDecision = await worker.request('project.locateFeedbackFile', { ...target, kind: 'decision', itemRevision: 1, attachmentId: files[0].id,
      runId: 'run_project', caller: mainSession.handle })
    // Reply-decision must be called before next submit can clear a decision with orcaQuestions.
    await worker.request('project.decisionReply', { projectId: 'p1', taskId: target.taskId, decisionId: target.itemId,
      runId: 'run_project', caller: mainSession.handle })
    // Submitting revision + 1 immediately clears acceptance history (retiring v2 attachment) AND clears the replied decision (retiring its attachment).
    await c.store.mutate('p1', undefined, saved => {
      submitTask(saved, { id: target.taskId, phase: 'ready', acceptance: [{ ...deliverable.acceptance[0], details: '当前核对步骤' }] })
    })
    await assert.rejects(() => readFile(retired.path), /ENOENT/)
    await assert.rejects(() => readFile(retiredDecision.path), /ENOENT/)
    const afterNextSubmit = await c.store.get('p1')
    assert.deepEqual(afterNextSubmit.tasks[0].acceptance[0].history, [])
    assert.deepEqual(afterNextSubmit.tasks[0].decisions, [])
  } finally { await c.flush('p1'); c.stop(); await worker.deactivate(); await rm(dir, { recursive: true, force: true }) }
})

test('independent panel edits merge; stale removals cannot erase a newer choice after reopening', async () => {
  const host = mockHost(); let coordinator!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({default: api => { coordinator = createCoordinator(api, {}) }}, {host})
  const draft = {taskId:'task', kind:'acceptance' as const, itemId:'a', title:'a', signature:'v1', result:'passed'}
  const key = '["task","acceptance","a"]', other = '["task","acceptance","b"]'
  const edit = (key: string, version: number, value: typeof draft | null) => worker.request('panel.feedbackState',{change:{projectId:'p1',items:[{key,version,value}]}})
  try {
    await Promise.all([edit(key,0,draft), edit(other,0,{...draft,itemId:'b'})])
    await assert.rejects(() => worker.request('panel.feedbackState', { change: { projectId: 'p1', exact: true, items: [{ key, version: 1 }, { key, version: 1 }] } }), /草稿编号重复/)
    await edit(key,1,{...draft,result:'changes_requested'})
    await assert.rejects(()=>edit(key,1,null),/另一个面板/)
    await edit(other,1,null)
    const saved=await worker.request('panel.feedbackState',{})
    assert.deepEqual(saved.p1.entries,{[key]:{...draft,result:'changes_requested'}})
    assert.deepEqual(host.data().storage['panel.feedbackState'],saved)
  } finally {coordinator.stop();await worker.deactivate()}
})

test('connections isolate multiple A2A configs, tokens and histories', async () => {
  const first = { version: 1, revision: 2, enabled: false, port: 9901, url: 'http://127.0.0.1:9900', entries: [] }
  const token = 'test-only-token-12345678901234567890', host = mockHost({ storage: { 'workspace.connections': { version: 1, entries: [{ id: 'butler', name: 'Hermes', type: 'a2a' }] }, 'workspace.a2a:butler': first, workspace: { version: 1, revision: 0, runId: 'run_main', requests: [] } }, secrets: { 'butler:inbound': token, 'butler:outbound': token } })
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: (api: OrcaWorkerApi) => { c = createCoordinator(api, { projects: async () => [], verifyRun: async () => {}, hermesApprovalMode: async () => 'smart', send: async () => ({}) }) } }, { host })
  try {
    const list = await worker.request('workspace.connections', { operation: 'read' }) as import('./connections').Connection[]
    assert.equal(list[0].name, 'Hermes'); assert.equal(list[0].id, 'butler')
    const settings = await worker.request('workspace.connections', { operation: 'read', connectionId: 'butler', includeApprovalMode: false }) as import('./connections').ConnectionDetail
    assert.equal(settings.a2a?.url, first.url)
    assert.equal(settings.approvalMode, undefined)
    assert.equal(await worker.request('workspace.hermesApprovalMode'), 'smart')
    assert.equal((await worker.request('workspace.connections', { operation: 'read', name: 'Hermes' }) as import('./connections').ConnectionDetail).approvalMode, 'smart')
    // Non-read connection operations must never spawn hermes.exe via hermesApprovalMode().
    let approvalReads = 0
    const writeHost = mockHost()
    let wc!: ReturnType<typeof createCoordinator>
    const writeWorker = await mountWorker({ default: (api: OrcaWorkerApi) => { wc = createCoordinator(api, { projects: async () => [], verifyRun: async () => {},
      hermesApprovalMode: async () => { approvalReads++; return 'smart' }, send: async () => ({}) }) } }, { host: writeHost })
    try {
      const created = await writeWorker.request('workspace.connections', { operation: 'save', type: 'a2a', name: 'HermesWrite', revision: 0, enabled: false, url: 'http://127.0.0.1:9', port: 0, inboundToken: 't'.repeat(32), outboundToken: 'o'.repeat(32) }) as import('./connections').ConnectionDetail
      assert.equal(approvalReads, 0)
      assert.equal(created.approvalMode, undefined)
      await writeWorker.request('workspace.connections', { operation: 'read', name: 'HermesWrite' })
      assert.equal(approvalReads, 1)
    } finally { wc.stop(); await writeWorker.deactivate() }
    await assert.rejects(() => worker.request('workspace.connections', { operation: 'save', type: 'a2a', name: 'Hermes', enabled: false, port: 0, url: first.url }), /名字不能重复/)
    assert.deepEqual(host.data().storage['workspace.a2a:butler'], first)
    const added = await worker.request('workspace.connections', { operation: 'save', type: 'a2a', name: 'Second', enabled: true, port: 0, url: 'http://127.0.0.1:9999', inboundToken: token + 'second', outboundToken: token + 'peer' }) as import('./connections').ConnectionDetail
    assert.notEqual(added.connection.id, 'butler'); assert.ok(added.a2a!.listening)
    assert.deepEqual(host.data().storage['workspace.a2a:butler'], first); assert.equal(host.data().secrets['butler:inbound'], token)
    const rpc = async (bearer: string) => fetch(added.a2a!.listening, { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 'missing' } }) })
    assert.equal((await rpc(token)).status, 401)
    assert.equal(((await (await rpc(token + 'second')).json()) as any).error.code, -32001)
    const inbound = await fetch(added.a2a!.listening, { method: 'POST', headers: { Authorization: `Bearer ${token}second`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'SendMessage', params: { message: { messageId: 'second-only', role: 'ROLE_USER', parts: [{ text: 'mock isolated message' }] }, configuration: { returnImmediately: true } } }) })
    assert.equal(inbound.status, 200)
    const isolated = await worker.request('workspace.connections', { operation: 'read', connectionId: added.connection.id }) as import('./connections').ConnectionDetail
    assert.equal(isolated.a2a!.entries.length, 1); assert.deepEqual(host.data().storage['workspace.a2a:butler'], first)
    await assert.rejects(() => worker.request('workspace.connections', { operation: 'save', connectionId: added.connection.id, name: 'Second', enabled: true, port: 0, url: added.a2a!.url, revision: isolated.a2a!.revision, inboundToken: token + 'changed', outboundToken: 'short' }))
    assert.equal(host.data().secrets[`${added.connection.id}:inbound`], token + 'second')
    const renamed = await worker.request('workspace.connections', { operation: 'save', connectionId: added.connection.id, name: 'Renamed', enabled: true, port: 0, url: added.a2a!.url, revision: isolated.a2a!.revision }) as import('./connections').ConnectionDetail
    assert.equal(renamed.connection.name, 'Renamed')
    assert.equal((await worker.request('workspace.connections', { operation: 'read', name: 'Renamed' }) as import('./connections').ConnectionDetail).a2a!.inboundSecretSaved, true)
    await assert.rejects(() => worker.request('workspace.connections', { operation: 'send', name: 'Renamed', runId: 'wrong', requestId: 'x', text: 'mock' }))
    await worker.request('workspace.connections', { operation: 'delete', connectionId: added.connection.id, confirm: true })
    assert.equal(host.data().secrets[`${added.connection.id}:inbound`], undefined)
    assert.equal((await worker.request('workspace.connections', { operation: 'read' }) as any[]).length, 1)
    assert.deepEqual(host.data().storage['workspace.a2a:butler'], first)
    assert.equal(JSON.stringify(host.data().storage).includes(token), false)
  } finally { c.stop(); await worker.deactivate() }
})

test('an unreadable A2A connection leaves workspace, CLI and healthy recovery available and can recover in place', async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'agentboat-connection-recovery-'))
  const oldProfile = process.env.ORCA_USER_DATA_PATH
  process.env.ORCA_USER_DATA_PATH = profile
  const token = 'test-only-a2a-token-12345678901234'
  const inbound = { id: 'incoming', direction: 'incoming', hash: 'fixture', notification: 'pending', task: { id: 'incoming', contextId: 'fixture',
    status: { state: 'TASK_STATE_INPUT_REQUIRED', timestamp: '2026-11-26T00:00:00.000Z' }, history: [{ messageId: 'incoming', role: 'ROLE_USER', parts: [{ text: 'saved mock notification' }] }] } }
  const healthy = { version: 1, revision: 0, enabled: true, port: 0, url: 'http://127.0.0.1:1', entries: [inbound] }
  const unreadable = { ...healthy, version: 2, entries: [] }
  const project = fresh(refs[0]); project.runId = 'run_project'
  project.deliveries.push({ id: 'interrupted', subject: 'interrupted', body: 'interrupted', state: 'sending' })
  const host = mockHost({ storage: {
    'workspace': { version: 1, revision: 0, runId: 'run_main', requests: [] }, 'project:p1': project as any,
    'workspace.connections': { version: 1, entries: [{ id: 'broken', name: 'Broken', type: 'a2a' }, { id: 'healthy', name: 'Healthy', type: 'a2a' }] },
    'workspace.a2a:broken': unreadable, 'workspace.a2a:healthy': healthy
  }, secrets: { 'broken:inbound': token, 'healthy:inbound': token } })
  const sent: string[] = []
  let unavailable = false
  let c!: ReturnType<typeof createCoordinator>, bridge!: ReturnType<typeof cliBridge>, storage!: OrcaWorkerApi['storage']
  const worker = await mountWorker({ default: api => {
    storage = api.storage
    bridge = cliBridge(api)
    const state = { ...storage, get: async (key: string) => {
      if (unavailable && key === 'workspace.a2a:broken') throw Error('fixture storage read failed')
      return storage.get(key)
    } }
    c = createCoordinator({ ...bridge.api, storage: state }, { projects: async () => refs, send: async (_run, d) => { sent.push(d.body); return {} } })
  } }, { host })
  try {
    await c.start()
    await bridge.start()
    const client = fileURLToPath(new URL('../scripts/client.mjs', import.meta.url))
    const { stdout } = await promisify(execFile)(process.execPath, [client, 'overview'], { timeout: 5000, windowsHide: true })
    const overview = JSON.parse(stdout).result.result
    assert.ok(overview.projects.some((p: any) => p.ref.id === 'p1'))
    assert.deepEqual(overview.connections.map((e: any) => [e.id, e.state]), [['broken', 'error'], ['healthy', 'unchecked']])
    assert.match(overview.connections[0].message, /A2A 记录不兼容.*恢复后重新打开/)
    assert.equal((await c.store.get('p1')).deliveries[0].state, 'uncertain')
    assert.equal(sent.filter(body => body.includes('saved mock notification')).length, 1)
    const read = (connectionId: string) => worker.request('workspace.connections', { operation: 'read', connectionId, includeApprovalMode: false }) as Promise<import('./connections').ConnectionDetail>
    const broken = await read('broken')
    assert.equal(broken.a2a, undefined)
    assert.ok((await read('healthy')).a2a?.listening)
    await assert.rejects(() => worker.request('workspace.connections', { operation: 'delete', connectionId: 'broken', confirm: true }), /记录不兼容/)
    assert.deepEqual(host.data().storage['workspace.a2a:broken'], unreadable)
    assert.equal(host.data().secrets['broken:inbound'], token)
    unavailable = true
    assert.match((await read('broken')).connection.message, /无法读取 A2A 连接状态/)
    unavailable = false
    await storage.set('workspace.a2a:broken', { ...healthy, entries: [{ ...inbound, notification: 'sending' }] })
    const [restored, same] = await Promise.all([read('broken'), read('broken')])
    assert.ok(restored.a2a?.listening)
    assert.equal(restored.a2a.listening, same.a2a?.listening)
    assert.equal(restored.a2a.entries[0].notification, 'uncertain')
    const card = `${restored.a2a.listening}/.well-known/agent-card.json`
    assert.equal((await fetch(card)).status, 401)
    assert.equal((await fetch(card, { headers: { Authorization: `Bearer ${token}` } })).status, 200)
    assert.equal(sent.filter(body => body.includes('saved mock notification')).length, 1)
  } finally {
    bridge.stop(); c.stop(); await worker.deactivate()
    if (oldProfile === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = oldProfile
    await rm(profile, { recursive: true, force: true })
  }
})

for (const key of ['workspace.links', 'workspace.connections'] as const) {
  test(`incompatible ${key} preserves startup and local acceptance, then recovers in place`, async () => {
    const profile = await mkdtemp(path.join(os.tmpdir(), 'agentboat-directory-recovery-'))
    const oldProfile = process.env.ORCA_USER_DATA_PATH
    process.env.ORCA_USER_DATA_PATH = profile
    const linkData = { version: 1, revision: 0, workspaceId: 'fixture', name: 'Fixture', enabled: true, host: '127.0.0.1', port: 0, publicUrl: '', tls: false,
      peers: [{ id: 'known-peer', workspaceId: 'peer', name: 'Fixture peer', endpoint: '', state: 'active', scope: 'none', allProjects: false, projectIds: [] }] }
    const connectionsData = { version: 1, entries: [{ id: 'fixture', name: 'Fixture A2A', type: 'a2a' }] }
    const directories = { 'workspace.links': linkData, 'workspace.connections': connectionsData }
    const saved = { ...directories[key], version: 2 }
    const workspace = { version: 1, revision: 0, runId: 'run_original_workspace', requests: [], session: mainSession,
      takeover: { id: 'incomplete-switch', target: mainSession, state: 'sending', expiresAt: new Date(Date.now() + 60_000).toISOString(), tokenHash: 'fixture' },
      retired: [{ id: 'pending-notice', targetRunId: 'run_original_workspace', state: 'pending', subject: 'Fixture', body: 'Finish pending notification' }] }
    const project = fresh(refs[0]); project.runId = 'run_original_project'
    submitTask(project, deliverable)
    project.deliveries.push({ id: 'interrupted', subject: 'Fixture', body: 'Do not repeat', state: 'sending' })
    const secrets = { 'fixture:inbound': 'test-only-a2a-token-12345678901234', 'workspace-link:known-peer': 'fixture-only-peer-token' }
    const host = mockHost({ storage: { ...directories, [key]: saved, workspace, 'project:p1': project as any,
      'workspace.a2a:fixture': { version: 1, revision: 0, enabled: true, port: 0, url: 'http://127.0.0.1:1', entries: [] } }, secrets })
    const sent: [string, string][] = []
    let c!: ReturnType<typeof createCoordinator>, bridge!: ReturnType<typeof cliBridge>, storage!: OrcaWorkerApi['storage']
    const worker = await mountWorker({ default: api => {
      storage = api.storage
      bridge = cliBridge(api)
      c = createCoordinator(bridge.api, { projects: async () => refs, send: async (run, item) => { sent.push([run, item.id]); return {} } })
    } }, { host })
    try {
      const original = JSON.stringify(host.data().storage[key])
      await c.start()
      await bridge.start()
      const client = fileURLToPath(new URL('../scripts/client.mjs', import.meta.url))
      const env = { ...process.env }
      delete env.ORCA_AGENT_SESSION_ID
      delete env.ORCA_TERMINAL_HANDLE
      const request = async (...args: string[]) => {
        const { stdout } = await promisify(execFile)(process.execPath, [client, ...args], { env, timeout: 5000, windowsHide: true })
        return JSON.parse(stdout).result.result
      }
      const view = await request('overview')
      assert.equal(view.workspace.runId, workspace.runId)
      assert.equal(view.workspace.session.handle, workspace.session.handle)
      assert.equal(view.workspace.takeover.state, 'uncertain')
      assert.ok(view.attention.some((a: any) => a.projectId === 'p1' && a.kind === 'review' && a.itemId === 'page-check'))
      assert.equal((await c.store.get('p1')).deliveries[0].state, 'uncertain')
      assert.deepEqual(sent.filter(([, id]) => id === 'pending-notice'), [[workspace.runId, 'pending-notice']])
      const readA2A = () => worker.request('workspace.connections', { operation: 'read', connectionId: 'fixture', includeApprovalMode: false }) as Promise<import('./connections').ConnectionDetail>
      const healthyA2A = key === 'workspace.links' ? await readA2A() : undefined
      if (key === 'workspace.links') {
        assert.match(view.linksError, /工作间连接目录不兼容.*保留原数据.*重试/)
        assert.equal(view.links, undefined)
        assert.ok(healthyA2A?.a2a?.listening)
        await assert.rejects(() => worker.request('workspace.links', { operation: 'rename', revision: 0, name: 'Refused' }), /连接记录不兼容/)
      } else {
        assert.match(view.connectionsError, /外部连接目录不兼容.*保留原数据.*重试/)
        assert.equal(view.connections, undefined)
        assert.ok(view.links.listening)
        await assert.rejects(() => worker.request('workspace.connections', { operation: 'save', connectionId: 'fixture', name: 'Refused' }), /连接目录不兼容/)
      }
      assert.equal(JSON.stringify(host.data().storage[key]), original)
      assert.deepEqual(host.data().secrets, secrets)
      const read = () => worker.request('project.read', { projectId: 'p1' })
      const before = (await read()).project!
      assert.equal(before.tasks[0].acceptance[0].status, 'pending')
      const feedbackFile = path.join(profile, 'acceptance.json')
      await writeFile(feedbackFile, JSON.stringify({ projectId: 'p1', revision: before.revision, requestId: 'local-acceptance',
        items: [{ taskId: deliverable.id, kind: 'acceptance', itemId: 'page-check', itemRevision: 1, result: 'passed' }] }))
      const receipt = await request('feedback', feedbackFile)
      assert.equal(receipt.project.runId, project.runId)
      await c.flush('p1')
      const after = (await read()).project!
      assert.deepEqual(after.tasks[0].acceptance, [])
      assert.equal(taskState(after.tasks[0]), 'completed')
      assert.equal(after.runId, project.runId)
      const notifications = sent.filter(([run]) => run === project.runId)
      assert.equal(notifications.length, 1)
      assert.notEqual(notifications[0][1], 'interrupted')
      assert.equal(JSON.stringify(host.data().storage[key]), original)
      await storage.set(key, directories[key] as any)
      const [restored, concurrent] = await Promise.all([worker.request('workspace.overview'), worker.request('workspace.overview')])
      assert.equal(restored.linksError, undefined)
      assert.equal(restored.connectionsError, undefined)
      assert.ok(restored.links?.listening)
      assert.deepEqual(restored.links?.peers.map(({ id, state }) => [id, state]), [['known-peer', 'active']])
      assert.equal(restored.links?.listening, concurrent.links?.listening)
      if (key === 'workspace.connections') assert.equal(restored.links?.listening, view.links.listening)
      assert.deepEqual(restored.connections?.map(c => c.id), ['fixture'])
      const a2a = await readA2A()
      assert.ok(a2a.a2a?.listening)
      if (healthyA2A) assert.equal(a2a.a2a?.listening, healthyA2A.a2a?.listening)
    } finally {
      bridge.stop(); c.stop(); await worker.deactivate()
      if (oldProfile === undefined) delete process.env.ORCA_USER_DATA_PATH
      else process.env.ORCA_USER_DATA_PATH = oldProfile
      await rm(profile, { recursive: true, force: true })
    }
  })
}

test('remove uses exact setup, checks every session and terminal, and fails closed on incomplete inventory', async () => {
  const ref = refs[0], idle = { repoId: ref.repoId, hostId: ref.hostId, path: ref.path, worktreeId: 'w', agents: [], liveTerminalCount: 0, unverifiableTerminalCount: 0, hasAttachedPty: false }
  for (const patch of [{ agents: [{ subagentObservation: 'live' }] }, { liveTerminalCount: 1 }, { unverifiableTerminalCount: 1 }, { hasAttachedPty: true }]) assert.throws(() => assertProjectIdle(ref, { worktrees: [{ ...idle, ...patch }] }, { terminals: [] }), /先关掉/)
  assert.throws(() => assertProjectIdle(ref, { worktrees: [idle], truncated: true }, { terminals: [] }), /不完整/)
  assert.throws(() => assertProjectIdle(ref, { worktrees: [idle] }, { terminals: [{ repoId: ref.repoId }] }), /先关掉/)
  assertProjectIdle(ref, { worktrees: [idle] }, { terminals: [] })
  const calls: string[][] = [], runtime = new OrcaRuntime(async () => 'unused')
  ;(runtime as any).call = async (args: string[]) => { calls.push(args); return args[0] === 'project' && args[1] === 'setups' ? { setups: [{ ...idle, id: 'exact' }] } : args[0] === 'terminal' ? { terminals: [] } : { worktrees: args.includes('ps') && !calls.some(a => a[1] === 'setup-delete') ? [idle] : [] } }
  const host = mockHost({ results: { 'project.list': { projects: [], truncated: false }, 'workspace.list': { workspaces: [], truncated: false } } })
  const worker = await mountWorker({ default: async api => { await runtime.removeProject(ref, api.host) } }, { host })
  await worker.deactivate()
  assert.deepEqual(calls.find(a => a[1] === 'setup-delete'), ['project', 'setup-delete', '--setup', 'exact', '--force'])
})

test('local artifact actions validate registered paths and archived tasks before opening', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'agentboat-artifacts-'))
  const dir = path.join(temp, 'project')
  // A trailing non-breaking space survives Windows filesystem operations and is removed by trim().
  const outside = dir + '\u00a0'
  const ref = { ...refs[1], path: dir }, p = fresh(ref)
  const remote = { ...ref, id: 'remote', hostId: 'remote-host' }
  const files = ['设计稿.md', '样稿 v9.HTML', 'missing.md', '图片.png', '评审.pdf', '包.zip', '网页.htm']
  const docs = path.join(dir, '设计 design files')
  const link = path.join(dir, 'outside-link'), revealed: [string, boolean][] = [], browsed: [string, string][] = []
  const presentation = 'folder:bot-current'
  let c!: ReturnType<typeof createCoordinator>, workspace = ref.workspace, active: string | undefined = presentation, editorDenied = false
  try {
    await mkdir(docs, { recursive: true })
    await mkdir(outside)
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    assert.ok((await realpath(link)).endsWith('\u00a0'))
    for (const name of files.filter((_, i) => i !== 2)) await writeFile(path.join(docs, name), 'fixture')
    await writeFile(path.join(outside, 'outside.html'), 'fixture')
    const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII='
    await writeFile(path.join(docs, '对照 图.png'), Buffer.from(image, 'base64'))
    await writeFile(path.join(outside, 'private.png'), 'private-image-bytes')
    await writeFile(path.join(docs, files[0]), [
      '# 中文设计稿', '', '| 道具 | 画面 |', '| --- | --- |', '| 轨道 | F3 |', '',
      '[已有实窗对照](%E5%AF%B9%E7%85%A7%20%E5%9B%BE.png)', '',
      '[外部图片](../../project%C2%A0/private.png) [符号链接](../outside-link/private.png)', '',
      '[系统文件](file:///secrets.png) [网络](https://example.com/secret.png) [执行](javascript:alert%281%29)', '',
      '<script>globalThis.executed = true</script><img src="file:///secrets.png" onerror="alert(1)">'
    ].join('\n'))
    await mkdir(path.join(docs, 'directory.htm'))
    const artifact = (id: string, url: string) => ({ id, label: id, version: 'v1', url })
    submitTask(p, { ...deliverable, artifacts: [
      ...files.map((name, i) => artifact(`a${i}`, path.join(docs, name))), artifact('directory', docs), artifact('root', dir),
      artifact('web', 'https://example.com/preview'), artifact('link', link), artifact('web-link', path.join(link, 'outside.html')),
      artifact('web-directory', path.join(docs, 'directory.htm'))
    ], acceptance: [] })
    p.tasks[0].artifacts.push(artifact('outside', `${dir}${path.sep}..${path.sep}outside`))
    const host = mockHost({ storage: { 'project:p2': p as any }, results: {
      'workspace.list': { workspaces: [], truncated: false },
      'workspace.readContext': async () => active ? { workspaceId: active, displayName: 'Current', branch: '', terminals: [] } : null,
      'editor.open': async () => { if (editorDenied) throw Error('编辑器权限不足'); return { opened: true } }
    } })
    const worker = await mountWorker({ default: api => { c = createCoordinator(api, {
      projects: async () => [refs[0], { ...ref, workspace }, remote],
      openArtifactPage: async (workspaceId, file) => { browsed.push([workspaceId, file]) },
      revealArtifact: async (file, directory) => { revealed.push([file, directory]) }
    }, undefined, path.join(dir, 'exports')) } }, { host })
    try {
      const open = (artifactId: string, projectId = ref.id) => worker.request('project.openArtifact', { projectId, taskId: deliverable.id, artifactId })
      const reveal = (artifactId: string, projectId = ref.id) => worker.request('project.openArtifactFolder', { projectId, taskId: deliverable.id, artifactId })
      assert.deepEqual(await open('a0'), { opened: true })
      const [[markdownWorkspace, previewFile]] = browsed.splice(0)
      assert.equal(markdownWorkspace, presentation)
      assert.equal(path.dirname(previewFile), path.join(dir, 'exports', 'markdown-previews'))
      const html = await readFile(previewFile, 'utf8')
      assert.match(html, /<h1>中文设计稿<\/h1>/)
      assert.match(html, /<table>.*<td>轨道<\/td>.*<\/table>/s)
      assert.match(html, /href="#image-1">已有实窗对照/)
      assert.match(html, /href="#link-1">返回正文/)
      assert.ok(html.includes(`src="data:image/png;base64,${image}"`))
      assert.match(html, /&lt;script&gt;globalThis\.executed/)
      assert.equal(/<script|<img\s+src="file:|href="(?:file:|https?:|javascript:)|id="image-2"|private-image-bytes/.test(html), false)
      assert.deepEqual(await open('a1'), { opened: true })
      for (const id of ['a3', 'a4', 'a6', 'web']) assert.deepEqual(await open(id), { opened: true })
      await assert.rejects(() => open('a5'), /无法跨工作区打开/)
      active = ref.workspace.slice(3)
      assert.deepEqual(await open('a5'), { opened: true })
      assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: ref.workspace.slice(3), path: '设计 design files/包.zip' }])
      editorDenied = true
      await assert.rejects(() => open('a5'), /编辑器权限不足/)
      editorDenied = false
      active = undefined
      await assert.rejects(() => open('a5'), /无法跨工作区打开/)
      assert.deepEqual(await open('a1'), { opened: true })
      assert.deepEqual(browsed.pop(), ['active', await realpath(path.join(docs, files[1]))])
      active = presentation
      await assert.rejects(() => open('a2'), /成果文件不存在或无法访问/)
      await assert.rejects(() => open('a0', refs[0].id), /请选择本项目的本机成果/)
      assert.deepEqual(await reveal('a1'), { opened: true })
      await assert.rejects(() => reveal('a2'), /成果文件不存在或无法访问/)
      for (const id of ['outside', 'link', 'root']) await assert.rejects(() => reveal(id), /成果路径不属于当前项目/)
      await assert.rejects(() => open('link'), /成果路径不属于当前项目/)
      await assert.rejects(() => open('web-link'), /成果路径不属于当前项目/)
      await assert.rejects(() => open('web-directory'), /成果文件不存在或无法访问/)
      await assert.rejects(() => open('a1', remote.id), /请选择本项目的本机成果/)
      await assert.rejects(() => reveal('web'), /请选择本项目的本机成果/)
      await assert.rejects(() => reveal('a0', remote.id), /请选择本项目的本机成果/)
      workspace = ''
      assert.deepEqual(await open('a1'), { opened: true })
      assert.deepEqual(await reveal('directory'), { opened: true })
      workspace = ref.workspace
      await assert.rejects(() => worker.request('project.openArtifact', { projectId: ref.id, taskId: 'missing', artifactId: 'a1' }), /请选择本项目的本机成果/)
      const file = await realpath(path.join(docs, files[1]))
      assert.deepEqual(browsed, [...await Promise.all([1, 3, 4, 6].map(i => realpath(path.join(docs, files[i])))), 'https://example.com/preview', file].map(source => [presentation, source]))
      assert.equal(host.calls.some(c => c.method === 'workspace.open'), false)
      assert.equal(host.callsOf('editor.open').length, 2)
      assert.deepEqual(revealed, [[file, false], [await realpath(docs), true]])
    } finally { c.stop(); await worker.deactivate() }
  } finally { await rm(temp, { recursive: true, force: true }) }
})

async function createImagePreviewFixture(prefix: string) {
  const temp = await mkdtemp(path.join(os.tmpdir(), prefix))
  const dir = path.join(temp, 'project'), docs = path.join(dir, 'images'), outside = path.join(temp, 'outside')
  const escapeLink = path.join(dir, 'escape-link')
  await Promise.all([mkdir(docs, { recursive: true }), mkdir(outside, { recursive: true })])
  await symlink(outside, escapeLink, process.platform === 'win32' ? 'junction' : 'dir')
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aM1sAAAAASUVORK5CYII=', 'base64')
  const webpBytes = Buffer.alloc(previewImageChunkBytes + 1024, 0x5a)
  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#00bb7f"/></svg>')
  const hugeBytes = Buffer.alloc(maxPreviewImageBytes + 1, 0x42)
  await Promise.all([
    writeFile(path.join(docs, 'shot.png'), pngBytes),
    writeFile(path.join(docs, 'large.webp'), webpBytes),
    writeFile(path.join(docs, 'vector.svg'), svgBytes),
    writeFile(path.join(docs, 'huge.png'), hugeBytes),
    writeFile(path.join(docs, 'old.png'), pngBytes),
    writeFile(path.join(docs, 'notes.md'), '# markdown'),
    writeFile(path.join(docs, 'report.pdf'), '%PDF-1.4'),
    writeFile(path.join(docs, 'raw.bmp'), 'BM'),
    writeFile(path.join(outside, 'secret.png'), pngBytes),
    mkdir(path.join(docs, 'folder.png'))
  ])
  return { temp, dir, docs, outside, escapeLink, pngBytes, webpBytes, svgBytes }
}

async function readPreviewAll(temp: string, dir: string, fetchPart: (extra?: { offset?: number; key?: string }) => Promise<unknown>) {
  const meta = await fetchPart()
  assert.equal(typeof meta, 'object')
  const info = meta as { name: string; type: string; size: number; key: string }
  assert.equal(JSON.stringify(info).includes(temp), false)
  assert.equal(JSON.stringify(info).includes(dir), false)
  const parts: Buffer[] = []
  let offset = 0
  while (offset < info.size) {
    const chunk = await fetchPart({ offset, key: info.key })
    assert.equal(typeof chunk, 'string')
    const raw = Buffer.from(chunk as string, 'base64')
    parts.push(raw)
    offset += raw.length
  }
  return { info, bytes: Buffer.concat(parts) }
}

test('local artifactPreview streams whitelisted images and rejects unsafe, expired, unregistered or oversized files', async () => {
  const { temp, dir, docs, escapeLink, pngBytes, webpBytes, svgBytes } = await createImagePreviewFixture('agentboat-artifact-preview-')
  const ref = { ...refs[1], path: dir }, p = fresh(ref)
  const remote = { ...ref, id: 'remote', hostId: 'remote-host' }
  let c!: ReturnType<typeof createCoordinator>
  try {
    const artifact = (id: string, url: string) => ({ id, label: id, version: 'v1', url })
    submitTask(p, { ...deliverable, artifacts: [
      artifact('png', path.join(docs, 'shot.png')),
      artifact('webp', path.join(docs, 'large.webp')),
      artifact('svg', path.join(docs, 'vector.svg')),
      artifact('huge', path.join(docs, 'huge.png')),
      artifact('expired', path.join(docs, 'old.png')),
      artifact('md', path.join(docs, 'notes.md')),
      artifact('pdf', path.join(docs, 'report.pdf')),
      artifact('bmp', path.join(docs, 'raw.bmp')),
      artifact('missing', path.join(docs, 'missing.png')),
      artifact('folder', path.join(docs, 'folder.png')),
      artifact('link', path.join(escapeLink, 'secret.png')),
      artifact('web', 'https://example.com/pic.png')
    ], acceptance: [] })
    p.tasks[0].artifacts.find(a => a.id === 'expired')!.expired = true
    p.tasks[0].artifacts.push(artifact('outside', `${dir}${path.sep}..${path.sep}outside${path.sep}secret.png`))
    const host = mockHost({ storage: { [`project:${ref.id}`]: p as any }, results: { 'workspace.list': { workspaces: [], truncated: false } } })
    const worker = await mountWorker({ default: api => { c = createCoordinator(api, { projects: async () => [refs[0], ref, remote] }, undefined, path.join(temp, 'exports')) } }, { host })
    try {
      const preview = (artifactId: string, extra?: { offset?: number; key?: string; projectId?: string; taskId?: string }) =>
        worker.request('project.artifactPreview', { projectId: extra?.projectId ?? ref.id, taskId: extra?.taskId ?? deliverable.id, artifactId,
          ...(extra?.offset !== undefined ? { offset: extra.offset } : {}), ...(extra?.key !== undefined ? { key: extra.key } : {}) })
      const readAll = (artifactId: string) => readPreviewAll(temp, dir, extra => preview(artifactId, extra))
      const png = await readAll('png')
      assert.equal(png.info.name, 'shot.png')
      assert.equal(png.info.type, 'image/png')
      assert.deepEqual(png.bytes, pngBytes)
      const webp = await readAll('webp')
      assert.equal(webp.info.name, 'large.webp')
      assert.equal(webp.info.type, 'image/webp')
      assert.equal(webp.info.size, webpBytes.length)
      assert.deepEqual(webp.bytes, webpBytes)
      const svg = await readAll('svg')
      assert.equal(svg.info.type, 'image/svg+xml')
      assert.deepEqual(svg.bytes, svgBytes)
      await assert.rejects(() => preview('png', { offset: 0, key: 'stale-key' }), /图片已变化/)
      await assert.rejects(() => preview('png', { offset: -1, key: png.info.key }), /分块位置/)
      await assert.rejects(() => preview('png', { offset: pngBytes.length, key: png.info.key }), /分块位置/)
      for (const id of ['md', 'pdf', 'bmp']) await assert.rejects(() => preview(id), /仅支持预览 PNG、JPEG、GIF、WebP 或 SVG/)
      await assert.rejects(() => preview('web'), /仅支持预览本机图片成果/)
      await assert.rejects(() => preview('expired'), /已过期/)
      await assert.rejects(() => preview('huge'), /10 MiB/)
      await assert.rejects(() => preview('unregistered'), /请选择本项目的本机成果/)
      await assert.rejects(() => preview('png', { taskId: 'other-task' }), /请选择本项目的本机成果/)
      await assert.rejects(() => preview('png', { projectId: refs[0].id }), /请选择本项目的本机成果/)
      await assert.rejects(() => preview('png', { projectId: remote.id }), /请选择本项目的本机成果/)
      for (const [id, pattern] of [['outside', /不属于当前项目/], ['link', /不属于当前项目/], ['folder', /普通文件/], ['missing', /不存在或无法访问/]] as const) {
        await assert.rejects(() => preview(id), (err: unknown) => {
          assert.ok(err instanceof Error)
          assert.match(err.message, pattern)
          assert.equal(err.message.includes(temp), false)
          assert.equal(err.message.includes(dir), false)
          return true
        })
      }
      await worker.request('project.visibility', { projectId: ref.id, revision: (await c.store.get(ref.id)).revision, hidden: true })
      await assert.rejects(() => preview('png'), /项目已隐藏/)
    } finally { c.stop(); await worker.deactivate() }
  } finally { await rm(temp, { recursive: true, force: true }) }
})

test('artifact actions retain old child files only through authoritative local repository workspaces', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'artifact-workspaces-'))
  const root = path.join(temp, 'official'), child = path.join(temp, 'old-child'), outside = child + '\u00a0'
  const repoId = 'artifact-repo', id = projectKey('local', repoId), childId = `${repoId}::${child}`
  const ref = { ...refs[0], id, repoId, path: child, workspace: `id:${childId}` }, project = fresh(ref)
  const browsed: [string, string][] = [], revealed: [string, boolean][] = []
  let currentRoot = child, active = 'folder:current', truncated = false, c!: ReturnType<typeof createCoordinator>
  let spaces = [{ id: childId, projectId: repoId, path: child, hostId: 'local', kind: 'worktree', name: 'Old child', branch: null }]
  try {
    await Promise.all([mkdir(root), mkdir(child), mkdir(outside)])
    for (const name of ['review.md', 'preview.html', 'archive.zip']) await writeFile(path.join(child, name), '# old child result')
    await writeFile(path.join(outside, 'private.html'), 'private')
    await symlink(outside, path.join(child, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    const artifact = (id: string, file: string) => ({ id, label: id, version: 'v1', url: path.join(child, file) })
    await mkdir(path.join(child, 'docs'))
    const artifacts = [artifact('md', 'review.md'), artifact('web', 'preview.html'), artifact('zip', 'archive.zip'),
      artifact('folder', 'docs'), artifact('escape', 'escape/private.html')]
    submitTask(project, { ...deliverable, artifacts, acceptance: [] })
    const host = mockHost({ storage: { [`project:${id}`]: project as any }, results: {
      'project.list': async () => ({ projects: [{ id: repoId, name: ref.name, path: currentRoot, hostId: 'local', kind: 'git' }], truncated: false }),
      'workspace.list': async () => ({ workspaces: spaces, truncated }),
      'workspace.readContext': async () => ({ workspaceId: active, displayName: 'Current', branch: '', terminals: [] }),
      'editor.open': { opened: true }
    } })
    const runtime = new OrcaRuntime(async () => 'unused')
    const worker = await mountWorker({ default: api => { c = createCoordinator(api, {
      projects: host => runtime.projects(host),
      openArtifactPage: async (workspace, file) => { browsed.push([workspace, file]) },
      revealArtifact: async (file, directory) => { revealed.push([file, directory]) }
    }, undefined, path.join(temp, 'exports')) } }, { host })
    try {
      const request = (artifactId: string) => ({ projectId: id, taskId: deliverable.id, artifactId })
      const open = (artifactId: string) => worker.request('project.openArtifact', request(artifactId))
      const reveal = (artifactId: string) => worker.request('project.openArtifactFolder', request(artifactId))
      await open('md')
      currentRoot = root
      await open('md'); await open('web'); await reveal('zip'); await reveal('folder')
      assert.match(await readFile(browsed.at(-2)![1], 'utf8'), /old child result/)
      assert.equal(browsed.at(-1)![1], await realpath(path.join(child, 'preview.html')))
      assert.ok(browsed.every(([workspace]) => workspace === 'folder:current'))
      assert.deepEqual(revealed, [[await realpath(path.join(child, 'archive.zip')), false], [await realpath(path.join(child, 'docs')), true]])
      const current = await worker.request('project.agent.read', { projectId: id })
      assert.ok('project' in current && current.project)
      assert.equal(current.project.ref.path, root)
      assert.equal(current.project.ref.workspace, '')
      await assert.rejects(() => open('zip'), /无法跨工作区打开/)
      active = childId
      await open('zip')
      assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: childId, path: 'archive.zip' }])
      active = 'folder:current'
      for (const workspaces of [[], [{ ...spaces[0], projectId: 'another-repo' }], [{ ...spaces[0], hostId: 'runtime:other-host' }]]) {
        const saved = spaces; spaces = workspaces
        await assert.rejects(() => open('web'), /不属于当前项目/)
        await assert.rejects(() => reveal('folder'), /不属于当前项目/)
        spaces = saved
      }
      const owned = spaces; spaces = []; truncated = true
      await assert.rejects(() => open('web'), /工作区列表未完整返回/)
      spaces = owned; truncated = false
      await assert.rejects(() => open('escape'), /不属于当前项目/)
      await assert.rejects(() => reveal('escape'), /不属于当前项目/)
      const submit = async (artifacts: typeof project.tasks[number]['artifacts']) => worker.request('project.agent.submit', {
        projectId: id, operation: 'submit', revision: (await c.store.get(id)).revision, requestId: randomUUID(),
        task: { id: deliverable.id, phase: 'ready', artifacts, acceptance: [{ ...deliverable.acceptance[0], artifactIds: ['md'] }] }
      })
      await writeFile(path.join(child, 'new.html'), 'new child result')
      await submit([{ ...artifacts[0], label: 'Renamed old result' }, artifact('new', 'new.html')])
      await open('new')
      assert.equal((await c.store.get(id)).tasks[0].artifacts.find(a => a.id === 'md')!.label, 'Renamed old result')
      const saved = spaces; spaces = [{ ...spaces[0], projectId: 'another-repo' }]
      await assert.rejects(() => submit([artifact('unowned', 'unowned.html')]), /不属于当前项目/)
      spaces = saved
      assert.equal(host.callsOf('workspace.open').length, 0)
    } finally { c.stop(); await worker.deactivate() }
  } finally { await rm(temp, { recursive: true, force: true }) }
})

test('artifact categories prefer trusted metadata, then recognized filenames', () => {
  assert.equal(artifactKind({ kind: 'image', url: '', label: '原稿.pdf' }), 'image')
  assert.equal(artifactKind({ url: 'https://example.com/素材%2EPDF?save=.png#view', label: '审阅' }), 'pdf')
  assert.equal(artifactKind({ url: 'https://example.com/preview', label: '审阅' }), 'web')
  assert.equal(artifactKind({ url: 'https://example.com/archive.zip', label: '下载' }), 'file')
  assert.equal(artifactKind({ url: '', label: '录屏.MOV' }), 'video')
  assert.equal(artifactKind({ url: '', label: '旧登记' }), 'file')
})

test('artifact page asks Orca to display an encoded local file URL in the target worktree', async () => {
  const file = path.resolve('设计资料 space', '页面 #1.htm'), url = pathToFileURL(file).href
  let loads = 0, requests = 0, missing = false, timeout = false, unavailable = false, selectorMissing = false
  const runtime = new OrcaRuntime(async () => 'unused', cli => {
    assert.equal(cli, 'unused')
    loads++
    if (unavailable) throw Error('Client missing on this host')
    return { async call(method: string, params: unknown) {
      requests++
      assert.equal(method, 'browser.tabCreate')
      assert.deepEqual(params, { worktree: 'id:target', url, activate: true, navigation: 'all' })
      if (timeout) throw Object.assign(Error('Timed out'), { code: 'runtime_timeout' })
      if (selectorMissing) return { ok: false, error: { code: 'selector_not_found', message: 'Worktree not found' } }
      return { ok: true, result: missing ? {} : { browserPageId: 'browser-tab' } }
    } }
  })
  assert.ok(url.endsWith('/%E8%AE%BE%E8%AE%A1%E8%B5%84%E6%96%99%20space/%E9%A1%B5%E9%9D%A2%20%231.htm'))
  await runtime.openArtifactPage('id:target', file)
  selectorMissing = true
  await assert.rejects(() => runtime.openArtifactPage('id:target', file),
    (e: unknown) => e instanceof Error && (e as { code?: string }).code === 'selector_not_found' && /Worktree not found/.test(e.message))
  selectorMissing = false
  missing = true
  await assert.rejects(() => runtime.openArtifactPage('id:target', file), /Orca 未确认成果标签/)
  timeout = true
  await assert.rejects(() => runtime.openArtifactPage('id:target', file), /Orca 未确认成果标签/)
  assert.deepEqual([loads, requests], [4, 4])
  unavailable = true
  await assert.rejects(() => runtime.openArtifactPage('id:target', file), /Client missing on this host/)
  assert.deepEqual([loads, requests], [5, 4])
})

test('openArtifact falls back from Bot chat or missing active workspace on selector_not_found', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'agentboat-open-fallback-'))
  const dir = path.join(temp, 'project'), html = path.join(dir, 'review.html'), md = path.join(dir, 'notes.md')
  const ref = { ...refs[1], path: dir, workspace: 'id:proj-wt' }, p = fresh(ref)
  const attempts: [string, string][] = []
  const external: string[] = []
  let active: string | undefined = 'bot-chat-ctx', projectWorkspace = ref.workspace, otherWorkspace = 'id:other-wt'
  let listed: { id: string; kind: 'worktree' | 'folder'; name: string; path: string; branch: string | null; hostId: string | null }[] = []
  let rejectTargets = new Set<string>(['id:bot-chat-ctx'])
  let hardError = ''
  let c!: ReturnType<typeof createCoordinator>
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(html, '<h1>ok</h1>')
    await writeFile(md, '# ok')
    submitTask(p, { ...deliverable, artifacts: [
      { id: 'html', label: '评审页', version: 'v1', url: html },
      { id: 'md', label: '说明', version: 'v1', url: md },
      { id: 'web', label: '链接', version: 'v1', url: 'https://example.com/review' }
    ], acceptance: [] })
    const host = mockHost({ storage: { 'project:p2': p as any }, results: {
      'workspace.readContext': async () => active ? { workspaceId: active, displayName: 'Bot', branch: '', terminals: [] } : null,
      'workspace.list': async () => ({ workspaces: listed, truncated: false }),
      'workspace.open': { opened: true }
    } })
    const worker = await mountWorker({ default: api => { c = createCoordinator(api, {
      projects: async () => [{ ...refs[0], workspace: otherWorkspace }, { ...ref, workspace: projectWorkspace }],
      openArtifactExternally: async source => { external.push(source) },
      openArtifactPage: async (workspace, file) => {
        attempts.push([workspace, file])
        if (hardError) throw Error(hardError)
        if (rejectTargets.has(workspace)) throw Object.assign(Error('selector_not_found'), { code: 'selector_not_found' })
      }
    }, undefined, path.join(temp, 'exports')) } }, { host })
    try {
      const open = (artifactId: string) => worker.request('project.openArtifact', { projectId: ref.id, taskId: deliverable.id, artifactId })
      const realHtml = await realpath(html)

      // 1. Bare Bot chat / folder workspaceId failing as id:<uuid> retries folder:<uuid> directly in the SAME window without switching workspaces.
      assert.deepEqual(await open('html'), { opened: true })
      assert.deepEqual(attempts.splice(0), [['id:bot-chat-ctx', realHtml], ['folder:bot-chat-ctx', realHtml]])
      assert.equal(host.callsOf('workspace.open').length, 0)
      assert.equal(host.callsOf('workspace.list').length, 1)

      // 2. If folder:<uuid> also returns selector_not_found, tries Orca's native 'active' selector next (still in current window).
      rejectTargets = new Set(['id:bot-chat-ctx', 'folder:bot-chat-ctx'])
      assert.deepEqual(await open('web'), { opened: true })
      assert.deepEqual(attempts.splice(0), [['id:bot-chat-ctx', 'https://example.com/review'], ['folder:bot-chat-ctx', 'https://example.com/review'], ['active', 'https://example.com/review']])
      assert.equal(host.callsOf('workspace.open').length, 0)

      // 3. Only if current window selectors all return selector_not_found, falls back to owning project worktree (never calling workspace.open).
      rejectTargets = new Set(['id:bot-chat-ctx', 'folder:bot-chat-ctx', 'active'])
      assert.deepEqual(await open('md'), { opened: true })
      assert.equal(attempts.splice(0).at(-1)![0], 'id:proj-wt')
      assert.equal(host.callsOf('workspace.open').length, 0)

      // 4. If owning project worktree also returns selector_not_found, falls back to local worktree in workspace.list (preferring worktree over folder, skipping remote).
      rejectTargets = new Set(['id:bot-chat-ctx', 'folder:bot-chat-ctx', 'active', 'id:proj-wt'])
      listed = [
        { id: 'remote-wt', kind: 'worktree', name: 'Remote', path: '/remote', branch: 'main', hostId: 'ssh:box' },
        { id: 'local-folder', kind: 'folder', name: 'Folder', path: dir, branch: null, hostId: 'local' },
        { id: 'local-wt', kind: 'worktree', name: 'Local WT', path: dir, branch: 'main', hostId: 'local' }
      ]
      assert.deepEqual(await open('html'), { opened: true })
      assert.deepEqual(attempts.splice(0).map(([w]) => w), ['id:bot-chat-ctx', 'folder:bot-chat-ctx', 'active', 'id:proj-wt', 'id:local-wt'])
      assert.equal(host.callsOf('workspace.open').length, 0)

      // 5. Non-selector_not_found errors stop immediately without trying other worktrees.
      hardError = 'Orca 未确认成果标签，请查看当前工作区的标签'
      await assert.rejects(() => open('html'), /Orca 未确认成果标签/)
      assert.deepEqual(attempts.splice(0).map(([w]) => w), ['id:bot-chat-ctx'])
      hardError = ''

      // The local 'active' alias can point to a different Bot while a paired Bot is in front.
      active = 'remote-wt'
      rejectTargets = new Set(['id:remote-wt'])
      for (const id of ['html', 'web', 'md']) assert.deepEqual(await open(id), { opened: true })
      assert.deepEqual(attempts.splice(0).map(([w]) => w), Array(3).fill('id:remote-wt'))
      assert.deepEqual(external.slice(0, 2), [realHtml, 'https://example.com/review'])
      assert.match(external[2], /\.html$/)
      assert.equal(host.callsOf('workspace.open').length, 0)
      listed.push({ ...listed[0], hostId: 'local' })
      rejectTargets.clear()
      assert.deepEqual(await open('html'), { opened: true })
      assert.equal(attempts.length, 0)
      assert.equal(external.at(-1), realHtml)

      // Missing active + rejected 'active' + empty project/list/catalog worktrees -> clear error.
      active = undefined; projectWorkspace = ''; otherWorkspace = ''; listed = []; rejectTargets = new Set(['active'])
      await assert.rejects(() => open('html'), /当前没有可打开成果的工作区/)
      assert.deepEqual(attempts.splice(0).map(([w]) => w), ['active'])
    } finally { c.stop(); await worker.deactivate() }
  } finally { await rm(temp, { recursive: true, force: true }) }
})

test('external artifact launches keep shell metacharacters in one argument and refuse executable files', async () => {
  const url = 'https://example.org/test?a=1&b=2'
  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    const file = platform === 'win32' ? 'C:\\reports\\a & b,1.pdf' : '/reports/a & b,1.pdf'
    const calls: string[][] = []
    const run = async (command: string, args: string[], options: { shell?: boolean | string }) => {
      assert.equal(options.shell, false)
      calls.push(args)
    }
    for (const source of [url, file]) await openArtifactExternally(source, platform, run)
    for (const source of ['javascript:alert(1)', file + '.exe', '//server/share/a.html'])
      await assert.rejects(() => openArtifactExternally(source, platform, run), /不能在系统中直接打开/)
    assert.deepEqual(calls, [url, file].map(value => [platform === 'win32' ? `"${value}"` : value]))
  }
})

test('artifact reveal passes native paths as arguments and accepts Explorer exit code 1', async () => {
  const windows = 'C:\\设计, 文件', unix = '/project/设计, 文件'
  const explorer = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe')
  for (const [platform, file, command, fileArgs, dirArgs] of [
    ['win32', windows, explorer, [`/select,"${windows}\\稿件.txt"`], [`"${windows}"`]],
    ['darwin', unix, '/usr/bin/open', ['-R', `${unix}/稿件.txt`], [unix]],
    ['linux', unix, 'xdg-open', [unix], [unix]]
  ] as const) {
    const calls: unknown[] = [], tail = platform === 'win32' ? '\\稿件.txt' : '/稿件.txt'
    const run: NonNullable<Parameters<typeof revealArtifact>[3]> = async (command, args, options) => {
      calls.push([command, args, options])
      if (platform === 'win32') throw Object.assign(new Error('Explorer delegated'), { code: 1 })
    }
    await revealArtifact(file + tail, false, platform, run)
    await revealArtifact(file, true, platform, run)
    const options = platform === 'win32' ? { shell: false, windowsVerbatimArguments: true } : { shell: false }
    assert.deepEqual(calls, [[command, fileArgs, options], [command, dirArgs, options]])
  }
  const missing = async () => { throw Object.assign(new Error('missing executable'), { code: 'ENOENT' }) }
  await assert.rejects(() => revealArtifact(windows, true, 'win32', missing), /missing executable/)
})

test('attention counts reviews per task and excludes rework consistently', () => {
  const p = fresh(refs[0]); submitTask(p, deliverable)
  p.tasks[0].acceptance.push({ ...p.tasks[0].acceptance[0], id: 'second' })
  const all = requireOverview(p)
  assert.equal(groupedAttention(all.attention).length, 1); assert.equal(groupedAttention(all.attention)[0].count, 2)
  p.tasks[0].acceptance.forEach(a => a.status = 'changes_requested')
  assert.equal(groupedAttention(requireOverview(p).attention).length, 0)
})
test('inbox task reads only the selected registered project task without a session lookup', async () => {
  const project = sample().project!
  project.mainAgentHandle = mainSession.handle
  const host = mockHost({ storage: { 'project:p1': project as any } })
  let sessionReads = 0
  const worker = await mountWorker({ default: api => { createCoordinator(api, {
    projects: async () => [refs[0]], targets: async () => { sessionReads++; return { sessions: [], workspaces: [] } }
  }) } }, { host })
  try {
    const read = (projectId: string, taskId: string) => worker.request('project.task', { projectId, taskId })
    assert.deepEqual(await read('p1', 'task-1'), project.tasks[0])
    assert.equal(await read('p1', 'missing'), null)
    await assert.rejects(() => worker.request('project.agent.read', { projectId: 'p1', taskId: 'missing' }), /找不到任务/)
    await assert.rejects(() => read('p2', 'task-1'), /项目已从 Orca 移除/)
    assert.equal(sessionReads, 0)
  } finally { await worker.deactivate() }
})
function requireOverview(p: import('./model').Project) { return overview(p ? [p] : [], { version: 1, revision: 0, runId: '', requests: [] }) }

test('hide preserves project records and agent writes, excludes all workspace surfaces and pauses queued reminders until restore', async () => {
  const p = fresh(refs[0]); p.runId = 'run_project'
  submitTask(p, deliverable)
  p.deliveries.push({ id: 'queued-feishu', subject: 'queued', body: 'queued', state: 'pending', external: { channel: 'feishu', appId: 'test', chatId: 'chat' } },
    { id: 'queued-agent', subject: 'agent', body: 'agent', state: 'pending' })
  const host = mockHost({ storage: { 'project:p1': p as any, workspace: { version: 1, revision: 0, runId: 'run_main', requests: [] },
    'workspace.messaging': { version: 1, revision: 0, feishu: { enabled: true, appId: 'test', chatIds: ['chat'], senderIds: ['user'] }, inbox: [], deliveries: [] } } })
  const sends: string[] = [], agents: string[] = []
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: (api: OrcaWorkerApi) => { c = createCoordinator(api, {
    projects: async () => refs, verifyRun: async () => {}, send: async run => { agents.push(run); return {} }
  }, { state: () => ({ state: 'connected', message: '' }), sync: async () => {}, stop() {}, send: async d => { sends.push(d.id); return 'sent' } }) } }, { host })
  try {
    assert.deepEqual((await worker.request('project.read', { projectId: 'p1' })).project, p)
    const hidden = (await worker.request('project.visibility', { projectId: 'p1', revision: 0, hidden: true })).project!
    assert.equal(await worker.request('project.task', { projectId: 'p1', taskId: deliverable.id }), null)
    assert.deepEqual(hidden.tasks, p.tasks)
    const all = await worker.request('workspace.overview')
    assert.deepEqual(all.projects.map(p => p.ref.id), ['p2']); assert.deepEqual(all.hidden, [refs[0]])
    assert.deepEqual(all.attention, [])
    assert.deepEqual(report([hidden], { scope: 'details', allProjects: true, projectIds: ['p1'] }, 'own', 'own').projects, [])
    await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: hidden.revision, requestId: 'hidden-submit', task: {
      id: 'hidden-task', title: '隐藏中继续工作', goal: '目标', phase: 'blocked', decisions: [{ id: 'ask', question: '隐藏中的问题' }]
    } })
    await c.flush('p1')
    assert.deepEqual(sends, []); assert.deepEqual(agents, ['run_project'])
    const saved = await c.store.get('p1')
    assert.equal(saved.tasks.length, 2)
    assert.equal(saved.deliveries.filter(d => d.external).length, 1)
    assert.equal(saved.deliveries.find(d => d.id === 'queued-feishu')!.state, 'pending')
    const restored = (await worker.request('project.visibility', { projectId: 'p1', revision: saved.revision, hidden: false })).project!
    await c.flush('p1')
    assert.deepEqual(sends, ['queued-feishu'])
    const visible = await worker.request('workspace.overview')
    assert.ok(visible.projects.some(p => p.ref.id === 'p1')); assert.equal(visible.hidden!.length, 0)
    assert.equal(visible.attention.length, 3)
    assert.equal(report([restored], { scope: 'details', allProjects: false, projectIds: ['p1'] }, 'own', 'own').projects.length, 1)
    const current = await c.store.get('p1')
    await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: current.revision, requestId: 'visible-submit', task: {
      id: 'visible-task', title: '恢复后提醒', goal: '目标', phase: 'blocked'
    } })
    await c.flush('p1'); assert.equal(sends.length, 2)
    assert.deepEqual(worker.refusals, [])
  } finally { c.stop(); await worker.deactivate() }
})

test('delete refreshes Orca catalog, requires exact confirmation and revision, exports the complete record before removing only its key', async () => {
  const p = fresh(refs[0]); submitTask(p, deliverable)
  const other = fresh(refs[1]), directory = await mkdtemp(path.join(os.tmpdir(), 'agentboat-delete-test-'))
  let catalog = refs, unavailable = false, removeAllowed = false, c!: ReturnType<typeof createCoordinator>
  const host = mockHost({ storage: { 'project:p1': p as any, 'project:p2': other as any } })
  const worker = await mountWorker({ default: (api: OrcaWorkerApi) => { c = createCoordinator(api, {
    projects: async () => { if (unavailable) throw Error('offline'); return catalog }, verifyRun: async () => {}, send: async () => ({}),
    removeProject: async ref => {
      if (!removeAllowed) throw Error('project still open')
      catalog = catalog.filter(p => p.id !== ref.id)
    }
  }, undefined, directory) } }, { host })
  const input = { projectId: 'p1', revision: 0, confirm: 'p1' }
  try {
    await assert.rejects(() => worker.request('project.delete', { ...input, confirm: 'wrong' }))
    await assert.rejects(() => worker.request('project.delete', { ...input, revision: 99 }))
    await assert.rejects(() => worker.request('project.delete', input))
    catalog = [refs[1]]; unavailable = true
    await assert.rejects(() => worker.request('project.delete', input))
    assert.equal((await readdir(directory)).length, 1)
    assert.deepEqual(await c.store.get('p1'), p)
    unavailable = false
    await assert.rejects(() => worker.request('project.delete', input), /项目已从 Orca 移除/)
    assert.deepEqual(await c.store.get('p1'), p)
    catalog = refs; removeAllowed = true
    const answer = await worker.request('project.delete', input)
    assert.equal(answer.deleted, 'p1')
    assert.equal(path.dirname(answer.exportPath), directory)
    assert.deepEqual(JSON.parse(await readFile(answer.exportPath, 'utf8')), p)
    assert.deepEqual(await c.store.all(), [other]); assert.deepEqual(await c.store.get('p2'), other)
    assert.deepEqual((await worker.request('workspace.overview')).projects.map(p => p.ref.id), ['p2'])
    await assert.rejects(() => worker.request('project.delete', input))
    assert.equal((await readdir(directory)).length, 2)
  } finally { c.stop(); await worker.deactivate() }
})

function projectStorage(project: ReturnType<typeof fresh>): ConstructorParameters<typeof ProjectStore>[0] {
  const values = new Map<string, any>([[`project:${project.ref.id}`, project]])
  return { get: async k => values.get(k), set: async (k, v) => { values.set(k, structuredClone(v)) },
    keys: async () => [...values.keys()], delete: async k => { values.delete(k) } }
}

test('writes keep the latest submission and feedback, and preserve current review references', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-current-only-'))
  try {
    const project = fresh(refs[0])
    submitTask(project, deliverable)
    const task = project.tasks[0], referenced = task.artifacts[0]
    task.artifacts.push(
      { ...referenced, id: 'old', url: 'https://example.com/old', registeredAt: '2024-01-01' },
      { ...referenced, id: 'current', url: 'https://example.com/current', registeredAt: '2099-01-01' })
    project.deliveries.push({ id: 'done', state: 'sent', subject: '旧通知', body: '通知正文' },
      { id: 'uncertain', state: 'uncertain', subject: '待核对', body: '保留原文' })
    task.acceptance[0].history = [
      { at: '2024-01-01', revision: 1, result: 'changes_requested', note: '旧反馈' },
      { at: '2024-01-02', revision: 1, result: 'changes_requested', note: '当前反馈' }
    ]
    const store = new ProjectStore(projectStorage(project), dir)
    const saved = await store.mutate('p1', 0, () => {})
    assert.deepEqual(saved.tasks[0].artifacts.map(a => a.id), [referenced.id, 'current'])
    assert.deepEqual(saved.tasks[0].acceptance[0].artifactIds, [referenced.id])
    assert.deepEqual(saved.tasks[0].acceptance[0].history.map(h => h.note), ['当前反馈'])
    assert.deepEqual(saved.deliveries, [project.deliveries[1]])
    assert.deepEqual(await readdir(dir), [])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('failed export never deletes or alters a project', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agentboat-export-failure-')), blocked = path.join(directory, 'file')
  await writeFile(blocked, 'not a directory')
  const p = fresh(refs[0])
  const store = new ProjectStore(projectStorage(p), blocked)
  await assert.rejects(() => store.remove('p1', 0, async () => {}))
  assert.deepEqual(await store.get('p1'), p)
})

test('writes discard settled notification copies and preserves actionable notifications and replay proofs across restart', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-project-archive-'))
  const project = fresh(refs[0])
  submitTask(project, deliverable)
  const unfinished = (['pending', 'sending', 'uncertain'] as const).map(state => ({ id: state, state, subject: state, body: state }))
  const quoted = { id: 'quote', state: 'sent' as const, subject: '', body: '', external: { channel: 'feishu' as const, appId: 'app', chatId: 'chat', messageId: 'msg',
    target: { projectId: 'p1', taskId: deliverable.id, kind: 'acceptance' as const, itemId: 'page-check', itemRevision: 1, fingerprint: project.tasks[0].acceptance[0].fingerprint } } }
  const history = Array.from({ length: 50 }, (_, i) => ({ id: String(i), state: 'sent' as const, subject: '通知', body: 'x'.repeat(4200) }))
  project.deliveries.push(...unfinished, quoted, ...history)
  project.requests = Array.from({ length: 132 }, (_, i) => ({ id: String(i), fingerprint: fingerprint(i) }))
  const storage = projectStorage(project)
  const restart = () => new ProjectStore(storage, dir)
  try {
    assert.ok(Buffer.byteLength(JSON.stringify(project)) > 200_000)
    const store = restart()
    const saved = await store.mutate('p1', 0, p => { p.runId = 'main' })
    assert.ok(Buffer.byteLength(JSON.stringify(saved)) < 200_000)
    assert.deepEqual(saved.tasks, project.tasks)
    assert.deepEqual(saved.deliveries, [...unfinished, quoted])
    assert.equal(saved.requests.length, 64)
    const replay = await restart().mutate('p1', 0, () => { throw Error('duplicate write') }, { id: '131', input: 131 })
    assert.equal(replay.revision, saved.revision)
    await assert.rejects(() => restart().mutate('p1', 0, () => {}, { id: '131', input: 'different' }), /不同内容/)
    assert.deepEqual(await readdir(dir), [])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('keepCurrentProject evicts old completed tasks, clears 3 source blind spots and enforces minimal retention', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-slim-rules-'))
  try {
    const p = fresh(refs[0])
    p.runId = 'run_slim'
    p.mainAgentHandle = mainSession.handle
    submitTask(p, { ...deliverable, id: 'done-old', phase: 'completed', artifacts: [], acceptance: [] })
    p.tasks.at(-1)!.updatedAt = '2020-01-01T00:00:00.000Z'
    submitTask(p, { ...deliverable, id: 'done-new', phase: 'completed', artifacts: [], acceptance: [] })
    p.tasks.at(-1)!.updatedAt = '2026-01-01T00:00:00.000Z'
    submitTask(p, { ...deliverable, id: 'active', phase: 'ready',
      artifacts: [
        { id: 'keep-art', label: '当前成果', version: 'v1', url: 'https://example.com/keep' },
        { id: 'exp-art', label: '过期成果', version: 'v0', url: 'https://example.com/exp' }
      ],
      acceptance: [{ id: 'a1', title: '验收1', details: '核对', artifactIds: ['keep-art'] }],
      decisions: [{ id: 'd1', question: '方向？', options: ['甲', '乙'], artifactIds: ['keep-art'] }] })
    const active = p.tasks.find(t => t.id === 'active')!
    active.artifacts.find(a => a.id === 'exp-art')!.expired = true
    // Seed all 3 previously-blind-spot SourceEvents linked to active task and already accounted for by submit.
    const oldTime = '2020-01-01T00:00:00.000Z'
    for (const [id, source] of [['ev-owner', 'owner-feedback'], ['ev-worker', 'worker-user'], ['ev-old-q', 'orca-question']] as const) {
      active.sourceIds.push(id)
      p.events.push({ id, source, sourceId: id, threadId: id, chatId: '', senderId: 'u', taskId: 'active', text: '旧正文'.repeat(50), receivedAt: oldTime })
    }
    const store = new ProjectStore(projectStorage(p), dir)
    const saved = await store.mutate('p1', 0, () => {})
    // Only active + latest 1 completed task remain; done-old is evicted.
    assert.deepEqual(saved.tasks.map(t => t.id), ['done-new', 'active'])
    const savedActive = saved.tasks.find(t => t.id === 'active')!
    // Expired artifact was pruned even though only 1 artifact remains.
    assert.deepEqual(savedActive.artifacts.map(a => a.id), ['keep-art'])
    // All 3 settled SourceEvent shells were deleted and pruned from sourceIds.
    assert.deepEqual(saved.events, [])
    assert.deepEqual(savedActive.sourceIds, [])
    // Single remaining artifact gets removed if marked expired (no length < 2 skip!).
    const afterDiscardAndExpire = await store.mutate('p1', saved.revision, row => {
      submitTask(row, { id: 'active', phase: 'working',
        acceptance: [{ id: 'a1', discarded: true, reason: '不需要' }],
        decisions: [{ id: 'd1', discarded: true, reason: '不需要' }],
        artifacts: [{ id: 'keep-art', expired: true, reason: '已失效' }] })
    })
    const finalActive = afterDiscardAndExpire.tasks.find(t => t.id === 'active')!
    assert.deepEqual(finalActive.acceptance, [])
    assert.deepEqual(finalActive.decisions, [])
    assert.deepEqual(finalActive.artifacts, [])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('passed acceptance with attachment and withdrawn decision with orcaQuestions stay readable until next submit then auto-clean', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-minimal-hold-'))
  try {
    const p = fresh(refs[0])
    p.runId = 'run_hold'
    p.mainAgentHandle = mainSession.handle
    submitTask(p, { ...deliverable, decisions: [{ id: 'd-orca', question: '选方案？', options: ['甲', '乙'] }] })
    p.tasks[0].decisions[0].orcaQuestions = [{ id: 'msg_q1', runId: p.runId, from: 'dispatch:ctx_1' }]
    const host = mockHost({ storage: { 'project:p1': p as any } })
    let c!: ReturnType<typeof createCoordinator>
    const worker = await mountWorker({ default: api => {
      c = createCoordinator(api, { projects: async () => refs, runBinding: async () => ({ owner: mainSession.handle, generation: 1 }),
        send: async () => ({ requestId: 'sent' }) }, undefined, path.join(dir, 'exports'), new LinkFiles(dir))
    } }, { host })
    try {
      const bytes = Buffer.from('passed-with-attachment')
      const file = { id: randomUUID(), name: 'pass-note.txt', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
      const a = p.tasks[0].acceptance[0]
      await worker.request('panel.feedbackFile', { projectId: 'p1', taskId: deliverable.id, itemId: a.id, itemRevision: a.revision,
        fingerprint: a.fingerprint, file, offset: 0, data: bytes.toString('base64') })
      await worker.request('project.feedback', { projectId: 'p1', revision: 0, requestId: 'pass-attached',
        items: [{ taskId: deliverable.id, kind: 'acceptance', itemId: a.id, itemRevision: a.revision, fingerprint: a.fingerprint,
          result: 'passed', note: '附带截图通过', attachments: [file] }] })
      await c.flush('p1')
      // A progressOnly submit before reading the attachment must NOT advance cleanup watermark or retire the attachment.
      const rev0 = (await c.store.get('p1')).revision
      await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: rev0, requestId: 'progress-before-locate',
        task: { id: deliverable.id, phase: 'ready', progress: '进度更新但尚未读取附件' } })
      // Passed acceptance with attachment remains readable after delivery is sent and after progressOnly submit.
      const located = await worker.request('project.locateFeedbackFile', { projectId: 'p1', taskId: deliverable.id, itemId: a.id,
        itemRevision: a.revision, attachmentId: file.id, runId: p.runId, caller: mainSession.handle })
      assert.deepEqual(await readFile(located.path), bytes)
      // Lead withdraws the decision with orcaQuestions and submits on the task -> clears the previously passed acceptance & retires its file,
      // while holding the newly withdrawn decision for reply-decision.
      const rev1 = (await c.store.get('p1')).revision
      await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: rev1, requestId: 'withdraw-d',
        task: { id: deliverable.id, phase: 'working', decisions: [{ id: 'd-orca', discarded: true, reason: '改方案' }] } })
      await c.flush('p1')
      await assert.rejects(() => readFile(located.path), /ENOENT/)
      assert.deepEqual((await c.store.get('p1')).tasks[0].acceptance, [])
      // A progressOnly submit before reply-decision must NOT destroy the withdrawn decision.
      const rev1b = (await c.store.get('p1')).revision
      await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: rev1b, requestId: 'progress-before-reply',
        task: { id: deliverable.id, phase: 'working', progress: '尚未回送原问题' } })
      const reply = await worker.request('project.decisionReply', { projectId: 'p1', taskId: deliverable.id, decisionId: 'd-orca',
        runId: p.runId, caller: mainSession.handle })
      assert.equal(reply.decision.answer, null)
      assert.equal(reply.decision.orcaQuestions?.[0].id, 'msg_q1')
      // Formal non-progressOnly submit after reply-decision clears the withdrawn decision as well.
      const rev2 = (await c.store.get('p1')).revision
      await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: rev2, requestId: 'post-reply',
        task: { id: deliverable.id, phase: 'completed', progress: '已回送原问题' } })
      assert.deepEqual((await c.store.get('p1')).tasks[0].decisions, [])
    } finally { c.stop(); await worker.deactivate() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('completed task pinning protects unsent feedback, attachments and orcaQuestions across batch approval until consumed and advanced', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-h1-pin-'))
  try {
    const p = fresh(refs[0])
    p.runId = 'run_pin'
    p.mainAgentHandle = mainSession.handle
    submitTask(p, { id: 'task-a', title: '任务A', goal: '目标A', phase: 'ready',
      artifacts: [{ id: 'art-a', label: '成果A', version: 'v1', url: 'https://example.com/a' }],
      acceptance: [{ id: 'acc-a', title: '验收A', details: '核对A', artifactIds: ['art-a'] }],
      decisions: [{ id: 'dec-a', question: '决定A？', options: ['甲', '乙'] }] })
    p.tasks[0].decisions[0].orcaQuestions = [{ id: 'msg_qa', runId: p.runId, from: 'dispatch:ctx_a' }]
    submitTask(p, { id: 'task-b', title: '任务B', goal: '目标B', phase: 'ready',
      artifacts: [{ id: 'art-b', label: '成果B', version: 'v1', url: 'https://example.com/b' }],
      acceptance: [{ id: 'acc-b', title: '验收B', details: '核对B', artifactIds: ['art-b'] }] })
    const host = mockHost({ storage: { 'project:p1': p as any } })
    let c!: ReturnType<typeof createCoordinator>
    const worker = await mountWorker({ default: api => {
      c = createCoordinator(api, { projects: async () => refs, runBinding: async () => ({ owner: mainSession.handle, generation: 1 }),
        send: async () => ({ requestId: 'sent' }) }, undefined, path.join(dir, 'exports'), new LinkFiles(dir))
    } }, { host })
    try {
      const bytes = Buffer.from('batch-approved-attachment')
      const file = { id: randomUUID(), name: 'proof.txt', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
      const accA = p.tasks[0].acceptance[0], accB = p.tasks[1].acceptance[0], decA = p.tasks[0].decisions[0]
      await worker.request('panel.feedbackFile', { projectId: 'p1', taskId: 'task-a', itemId: accA.id, itemRevision: accA.revision,
        fingerprint: accA.fingerprint, file, offset: 0, data: bytes.toString('base64') })
      await worker.request('project.feedback', { projectId: 'p1', revision: 0, requestId: 'batch-approve',
        items: [
          { taskId: 'task-a', kind: 'acceptance', itemId: accA.id, itemRevision: accA.revision, fingerprint: accA.fingerprint, result: 'passed', note: '附带附件', attachments: [file] },
          { taskId: 'task-a', kind: 'decision', itemId: decA.id, itemRevision: 1, fingerprint: fingerprint([decA.question, decA.options]), answer: '甲', note: '选甲' },
          { taskId: 'task-b', kind: 'acceptance', itemId: accB.id, itemRevision: accB.revision, fingerprint: accB.fingerprint, result: 'passed' }
        ] })
      // Before flush, both completed tasks are retained (unsent feedback pins them).
      assert.deepEqual((await c.store.get('p1')).tasks.map(t => t.id), ['task-a', 'task-b'])
      await c.flush('p1')
      // After flush, task-a is STILL pinned by its attachment and unreplied orcaQuestions.
      assert.deepEqual((await c.store.get('p1')).tasks.map(t => t.id), ['task-a', 'task-b'])
      const located = await worker.request('project.locateFeedbackFile', { projectId: 'p1', taskId: 'task-a', itemId: accA.id,
        itemRevision: accA.revision, attachmentId: file.id, runId: p.runId, caller: mainSession.handle })
      assert.deepEqual(await readFile(located.path), bytes)
      const reply = await worker.request('project.decisionReply', { projectId: 'p1', taskId: 'task-a', decisionId: decA.id,
        runId: p.runId, caller: mainSession.handle })
      assert.equal(reply.decision.answer, '甲')
      // Advancing task-a to phase=completed clears its settled items, retires its attachment, and unpins it for normal eviction.
      const rev = (await c.store.get('p1')).revision
      await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: rev, requestId: 'finish-a',
        task: { id: 'task-a', phase: 'completed', progress: '全部已处理' } })
      await assert.rejects(() => readFile(located.path), /ENOENT/)
      // Latest 1 completed task remains (task-a now has the newest timestamp after finish-a).
      assert.deepEqual((await c.store.get('p1')).tasks.map(t => t.id), ['task-a'])
    } finally { c.stop(); await worker.deactivate() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('blocked reply owner-feedback survives same-ms or skewed submittedAt after delivery and cleans on subsequent submit', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-h3-blocked-'))
  try {
    const p = fresh(refs[0])
    p.runId = 'run_blocked'
    p.mainAgentHandle = mainSession.handle
    submitTask(p, { id: 'b1', title: '受阻任务', goal: '需要主人操作', phase: 'blocked', progress: '请登录后台' })
    // Simulate clock skew / future submittedAt (Date.now() <= submittedAt).
    const future = new Date(Date.now() + 60_000).toISOString()
    p.tasks[0].submittedAt = future
    p.tasks[0].updatedAt = future
    const host = mockHost({ storage: { 'project:p1': p as any } })
    let c!: ReturnType<typeof createCoordinator>
    const worker = await mountWorker({ default: api => {
      c = createCoordinator(api, { projects: async () => refs, send: async () => ({ requestId: 'sent' }) }, undefined, path.join(dir, 'exports'))
    } }, { host })
    try {
      await worker.request('project.feedback', { projectId: 'p1', revision: 0, requestId: 'unblock-note',
        items: [{ taskId: 'b1', kind: 'blocked', itemId: 'b1', itemRevision: p.tasks[0].blockedRevision, note: '已经登录完成了' }] })
      await c.flush('p1')
      const afterFlush = await c.store.get('p1')
      const ownerEvent = afterFlush.events.find(e => e.source === 'owner-feedback' && e.taskId === 'b1')
      assert.ok(ownerEvent, 'owner-feedback event must survive delivery when Date.now() <= submittedAt')
      assert.equal(ownerEvent!.text, '已经登录完成了')
      assert.ok(Date.parse(ownerEvent!.receivedAt) > Date.parse(afterFlush.tasks[0].submittedAt!))
      // Subsequent non-progressOnly submit accounts for the event and clears it cleanly.
      await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: afterFlush.revision, requestId: 'resume-b1',
        task: { id: 'b1', phase: 'working', progress: '已收到解除受阻备注，继续执行' } })
      const afterResume = await c.store.get('p1')
      assert.equal(afterResume.events.some(e => e.id === ownerEvent!.id), false)
    } finally { c.stop(); await worker.deactivate() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('worker-user event id stays pinned in project.requests beyond 64 lightweight requests and implicit superseded draft cleanup discards staged files', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-m4-bm3-'))
  try {
    const p = fresh(refs[0])
    p.runId = 'run_pin_req'
    submitTask(p, deliverable)
    const workerEventId = 'worker-user:pinned-test'
    p.events.push({ id: workerEventId, source: 'worker-user', sourceId: 'msg_u1', threadId: workerEventId, chatId: '', senderId: 'orca_session_id:w1', text: '用户原话', receivedAt: new Date().toISOString() })
    p.requests.push({ id: workerEventId, fingerprint: fingerprint('worker-user-payload') })
    for (let i = 0; i < 80; i++) p.requests.push({ id: 'light-' + i, fingerprint: fingerprint(i) })
    const files = new LinkFiles(dir)
    const host = mockHost({ storage: { 'project:p1': p as any } })
    let c!: ReturnType<typeof createCoordinator>
    const worker = await mountWorker({ default: api => {
      c = createCoordinator(api, { projects: async () => refs }, undefined, path.join(dir, 'exports'), files)
    } }, { host })
    try {
      const saved = await c.store.mutate('p1', 0, () => {})
      assert.ok(saved.requests.some(r => r.id === workerEventId), 'worker-user request receipt must be pinned')
      assert.equal(saved.requests.filter(r => r.id.startsWith('light-')).length, 64)

      // Removing a draft entry discards its staged attachment on disk.
      const a = p.tasks[0].acceptance[0]
      const bytes = Buffer.from('staged-draft-attachment')
      const file = { id: randomUUID(), name: 'stale-draft.txt', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
      const target = { projectId: 'p1', taskId: deliverable.id, itemId: a.id, itemRevision: a.revision, fingerprint: a.fingerprint }
      await worker.request('panel.feedbackFile', { ...target, file, offset: 0, data: bytes.toString('base64') })
      const key = JSON.stringify([deliverable.id, 'acceptance', a.id])
      await worker.request('panel.feedbackState', { change: { projectId: 'p1',
        items: [{ key, version: 0, value: { taskId: deliverable.id, kind: 'acceptance', itemId: a.id, itemRevision: a.revision, fingerprint: a.fingerprint, signature: a.fingerprint, title: a.title, result: 'changes_requested', note: '旧草稿', attachments: [file] } }] } })
      assert.deepEqual(await files.stagedFeedback(target, file), bytes)
      await worker.request('panel.feedbackState', { change: { projectId: 'p1', items: [{ key, version: 1, value: null }] } })
      await assert.rejects(() => files.stagedFeedback(target, file), /找不到|ENOENT/)
    } finally { c.stop(); await worker.deactivate() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('storage failure and oversized current state preserve the committed record', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-no-archive-write-'))
  try {
    const p = fresh(refs[0]); submitTask(p, deliverable)
    const storage = projectStorage(p), store = new ProjectStore(storage, dir)
    const failure = new ProjectStore({ ...storage, set: async () => { throw Error('storage offline') } }, dir)
    await assert.rejects(() => failure.mutate('p1', 0, p => { p.tasks[0].progress = '未确认' }), /storage offline/)
    await assert.rejects(() => store.mutate('p1', 0, p => { p.tasks[0].progress = 'x'.repeat(200_000) }), /超过 200000 字节上限.*本次未写入/)
    assert.deepEqual(await store.get('p1'), p)
    assert.deepEqual(await readdir(dir), [])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('split source text survives a lost acknowledgement and retires only after the original message is accounted for', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-current-source-'))
  try {
    const p = fresh(refs[0]); submitTask(p, deliverable)
    const storage = projectStorage(p), store = new ProjectStore(storage, dir)
    const sources = Array.from({ length: 20 }, (_, i) => ({ id: `source-${i}`, source: 'workspace-agent', sourceId: `message-${i}`,
      threadId: 'thread', chatId: '', senderId: 'run_owner', receivedAt: '2000-01-01', text: '项目上下文'.repeat(1200) + i }))
    const request = { id: 'with-sources', input: { ids: sources.map(e => e.id) } }
    const add = (record: typeof p) => { record.events.push(...structuredClone(sources)) }
    const offline = new ProjectStore({ ...storage, set: async () => { throw Error('offline') } }, dir)
    await assert.rejects(() => offline.mutate('p1', 0, add, request), /offline/)
    assert.deepEqual(await readdir(dir), [])
    assert.deepEqual(await store.get('p1'), p)
    const lost = new ProjectStore({ ...storage, set: async (key, value) => { await storage.set(key, value); throw Error('ack lost') } }, dir)
    await assert.rejects(() => lost.mutate('p1', 0, add, request), /ack lost/)
    const saved = await store.mutate('p1', 0, () => { throw Error('replay must not write') }, request)
    assert.equal(saved.revision, 1)
    assert.deepEqual(await store.archive.readSource(saved, saved.events[0]), sources[0])
    await store.mutate('p1', 1, row => {
      row.events[0].taskId = deliverable.id
      row.events[0].nativeMail = { runId: 'run_target', messageId: 'msg_delivered' }
      row.tasks[0].sourceIds.push(sources[0].id)
    })
    const latest = await store.get('p1')
    assert.equal(latest.events.some(e => e.id === sources[0].id), false)
    assert.equal((await readdir(dir)).length, sources.length - 1)
    assert.deepEqual(await store.archive.readSource(latest, latest.events[0]), sources[1])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('concurrent requests, replay and project boundaries preserve records', async () => {
  const runtime: Partial<CoordinatorRuntime> = { projects: async () => refs, verifyRun: async () => {}, send: async () => ({}) }
  const host = mockHost()
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => { createCoordinator(orca, runtime) } }, { host })
  const initial = await worker.request('project.read', { projectId: 'p1' })
  assert.deepEqual(initial.project!.roles, { design: 'codex', code: 'codex', review: 'codex' })
  assert.equal(initial.project!.leadAgents, undefined)
  assert.deepEqual((await worker.request('project.lead', { projectId: 'p1' })).leadAgents,
    { primary: { agent: 'antigravity' }, backup: { agent: 'codex' } })
  const input = { operation: 'submit' as const, projectId: 'p1', revision: 0, requestId: 'r1', task: deliverable }
  const a = await worker.request('project.agent.submit', input)
  assert.equal(a.project!.revision, 1)
  assert.equal((await worker.request('project.agent.submit', input)).project!.revision, 1)
  await assert.rejects(() => worker.request('project.agent.submit', { ...input, task: { ...deliverable, title: 'changed' } }))
  await assert.rejects(() => worker.request('project.agent.submit', { ...input, requestId: 'stale' }))
  const settings = { projectId: 'p1', revision: 1, roles: fresh(refs[0]).roles }
  const writes = await Promise.allSettled([worker.request('project.settings', settings), worker.request('project.settings', settings)])
  assert.equal(writes.filter(x => x.status === 'fulfilled').length, 1)
  assert.equal(JSON.stringify(host.data().storage).includes('private'), false)
  const second = await worker.request('project.read', { projectId: 'p2' })
  assert.equal(second.project!.tasks.length, 0)
  await assert.rejects(() => worker.request('project.agent.submit', { ...input, projectId: 'not-here' }))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('acceptance keeps user conclusions and resets only changed items', () => {
  const p = fresh(refs[0])
  submitTask(p, { ...deliverable, acceptance: [...deliverable.acceptance, { ...deliverable.acceptance[0], id: 'stable', title: '文字' }] })
  const registeredAt = p.tasks[0].artifacts[0].registeredAt
  assert.ok(registeredAt && registeredAt === p.tasks[0].submittedAt)
  for (const a of p.tasks[0].acceptance) feedback(p, { items: [{ taskId: 'task-1', kind: 'acceptance', itemId: a.id, itemRevision: 1, result: 'passed' }] })
  submitTask(p, deliverable)
  assert.equal(p.tasks[0].artifacts[0].registeredAt, registeredAt)
  assert.equal(p.tasks[0].acceptance[0].status, 'passed')
  submitTask(p, { ...deliverable, artifacts: [{ ...deliverable.artifacts[0], id: 'page-v2', version: 'v2' }], acceptance: [{ ...deliverable.acceptance[0], artifactIds: ['page-v2'] }] })
  assert.deepEqual(p.tasks[0].acceptance.map(a => [a.id, a.status, a.revision]), [['page-check', 'pending', 2], ['stable', 'passed', 1]])
  assert.equal(p.tasks[0].acceptance[0].history.length, 0)
  assert.throws(() => feedback(p, { items: [{ taskId: 'task-1', kind: 'acceptance', itemId: 'page-check', itemRevision: 1, result: 'passed' }] }))
  assert.throws(() => submitTask(p, { ...deliverable, phase: 'completed' }))
  assert.throws(() => submitTask(p, { ...deliverable, artifacts: [{ ...deliverable.artifacts[0], url: 'D:\\Other\\secret.txt' }] }))
})

test('renaming an artifact preserves its registration, acceptance and notifications', () => {
  const p = fresh(refs[0])
  submitTask(p, deliverable)
  const before = structuredClone(p)
  const renamed = { ...deliverable.artifacts[0], label: '项目首页' }
  submitTask(p, { ...deliverable, artifacts: [renamed] })
  assert.deepEqual(p.tasks[0].artifacts, [{ ...before.tasks[0].artifacts[0], label: renamed.label }])
  assert.deepEqual(p.tasks[0].acceptance, before.tasks[0].acceptance)
  notifyWorkspace(before, p, 'workspace-run')
  notifyFeishu(before, p, { enabled: true, appId: 'app', chatIds: ['chat'], senderIds: [] })
  assert.deepEqual(p.deliveries, before.deliveries)
  for (const change of [{ url: 'https://example.com/other' }, { version: 'v2' }]) {
    assert.throws(() => submitTask(p, { ...deliverable, artifacts: [{ ...renamed, ...change }] }), /成果编号已存在；新版本请登记新的成果编号/)
  }
})

test('lead and owner expire artifacts only after pending reviews are resolved', async () => {
  const p = fresh(refs[0])
  const other = { ...deliverable.artifacts[0], id: 'other', label: '说明' }
  submitTask(p, { ...deliverable, artifacts: [...deliverable.artifacts, other] })
  const original = p.tasks[0].acceptance[0]
  const remote = { ...refs[1], hostId: 'remote' }
  const host = mockHost({ storage: { 'project:p1': p as any } })
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, { projects: async () => [refs[0], remote] }) } }, { host })
  const input = { projectId: 'p1', revision: 0, taskId: deliverable.id, artifactId: 'page-v1' }
  const marker = { id: 'page-v1', expired: true, reason: '改用新版' }
  const task = { id: deliverable.id, phase: 'ready', artifacts: [marker] }
  const submit = { projectId: 'p1', revision: 0, operation: 'submit' as const, requestId: 'expire', task }
  try {
    await assert.rejects(() => worker.request('project.expireArtifact', input), /请先撤下或处理/)
    await assert.rejects(() => worker.request('project.expireArtifact', { ...input, projectId: remote.id }), /本机项目/)
    await assert.rejects(() => worker.request('project.agent.submit', submit), /请先撤下或处理/)
    await worker.request('project.agent.submit', { ...submit, task: { ...task, phase: 'working',
      acceptance: [{ id: original.id, discarded: true, reason: '已取代' }] } })
    const saved = await c.store.get('p1')
    // Expired artifact and discarded acceptance (no orcaQuestions) are immediately removed.
    assert.deepEqual(saved.tasks[0].artifacts.map(a => a.id), [other.id])
    assert.deepEqual(saved.tasks[0].acceptance, [])
    await assert.rejects(() => worker.request('project.expireArtifact', { ...input, artifactId: other.id }), /项目已更新/)
    const result = (await worker.request('project.expireArtifact', { ...input, artifactId: other.id, revision: saved.revision })).project!
    assert.deepEqual(result.tasks[0].artifacts, [])
    assert.deepEqual(result.tasks[0].acceptance, saved.tasks[0].acceptance)
    assert.deepEqual(result.deliveries, [])
    assert.throws(() => submitTask(result, { id: deliverable.id, phase: 'ready', acceptance: [{ ...deliverable.acceptance[0], id: 'new' }] }), /已交付的成果/)
  } finally { c.stop(); await worker.deactivate() }
})

test('expiring an artifact with no reason keeps a resolved blocker quiet', () => {
  const p = fresh(refs[0])
  submitTask(p, { ...deliverable, phase: 'blocked', acceptance: [] })
  p.tasks[0].blockedStatus = 'replied'
  const before = structuredClone(p)
  submitTask(p, { id: deliverable.id, phase: 'blocked', artifacts: [{ id: 'page-v1', expired: true }] })
  assert.equal(p.tasks[0].artifacts[0].expired, true)
  assert.equal(p.tasks[0].blockedStatus, 'replied')
  notifyWorkspace(before, p, 'workspace-run')
  notifyFeishu(before, p, { enabled: true, appId: 'app', chatIds: ['chat'], senderIds: [] })
  assert.deepEqual(p.deliveries, [])
})

test('decision artifact patches preserve the question, existing feedback and replay identity', async () => {
  const p = sample().project!, [, task] = p.tasks, original = task.decisions[0]
  const artifact = { ...deliverable.artifacts[0], id: 'comparison' }
  submitTask(p, { id: task.id, phase: task.phase, artifacts: [artifact] })
  const host = mockHost({ storage: { 'project:p1': p as any } })
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, { projects: async () => refs }) } }, { host })
  const read = () => c.store.get('p1')
  const patch = { id: original.id, artifactIds: [artifact.id] }
  const submit = (requestId: string, rev: number, decision: object, artifacts?: object[]) => worker.request('project.agent.submit', {
    projectId: 'p1', operation: 'submit', revision: rev, requestId, runId: p.runId,
    task: { id: task.id, phase: task.phase, decisions: [decision], ...(artifacts && { artifacts }) }
  })
  try {
    const start = await read(), previous = start.tasks[1]
    assert.equal(previous.decisions[0].artifactIds, undefined)
    await assert.rejects(() => submit('foreign', start.revision, { ...patch, artifactIds: ['page-v1'] }), /本任务未过期/)
    await assert.rejects(() => submit('options', start.revision, { ...patch, options: ['另一个'] }), /新选项/)
    await assert.rejects(() => submit('expire-together', start.revision, patch, [{ id: artifact.id, expired: true }]), /待决定项/)
    assert.deepEqual(await read(), start)
    await submit('attach', start.revision, patch)
    const attached = await read()
    await submit('attach', start.revision, patch)
    assert.equal((await read()).revision, attached.revision)
    assert.deepEqual(attached.tasks[1].decisions[0], { ...original, artifactIds: [artifact.id], presentedAt: attached.tasks[1].submittedAt, presentationRevision: attached.revision })
    assert.equal(attached.tasks[1].blockedRevision, previous.blockedRevision)
    await assert.rejects(() => worker.request('project.expireArtifact', { projectId: 'p1', taskId: task.id, artifactId: artifact.id, revision: attached.revision }), /待决定项/)
    await submit('legacy', attached.revision, { id: original.id, question: original.question })
    const legacy = await read()
    assert.deepEqual(legacy.tasks[1].decisions[0].artifactIds, [artifact.id])
    await submit('clear', legacy.revision, { ...patch, artifactIds: [] })
    const cleared = await read()
    assert.deepEqual(cleared.tasks[1].decisions[0], { ...original, artifactIds: [], presentedAt: cleared.tasks[1].submittedAt, presentationRevision: cleared.revision })
    await submit('reattach', cleared.revision, patch)
    await worker.request('project.feedback', { projectId: 'p1', items: [{ taskId: task.id, kind: 'decision', itemId: original.id,
      answer: original.options[0], fingerprint: fingerprint([original.question, original.options]), note: '保留选择记录' }] })
    const answered = await read(), resolved = answered.tasks[1].decisions[0]
    assert.equal(resolved.answer, original.options[0]); assert.equal(resolved.history[0].note, '保留选择记录')
    await assert.rejects(() => submit('change-answered', answered.revision, { ...patch, artifactIds: [] }), /只能更新待决定项/)
    await submit('expire-answered', answered.revision, patch, [{ id: artifact.id, expired: true }])
    const saved = await read()
    assert.deepEqual(saved.tasks[1].decisions[0], resolved)
    assert.deepEqual(saved.tasks[1].artifacts, [])
    await assert.rejects(() => submit('expired-link', saved.revision, { id: 'new', question: '新问题？', artifactIds: [artifact.id] }), /本任务未过期/)
  } finally { c.stop(); await worker.deactivate() }
})

test('task updates preserve omitted titles and goals and validate supplied values', () => {
  const p = fresh(refs[0]), update = { id: deliverable.id, phase: 'working' }
  assert.throws(() => submitTask(p, update), /任务标题/)
  assert.throws(() => submitTask(p, { ...update, title: '标题' }), /任务目标/)
  submitTask(p, deliverable)
  submitTask(p, update)
  assert.equal(p.tasks[0].title, deliverable.title)
  assert.equal(p.tasks[0].goal, deliverable.goal)
  submitTask(p, { ...update, title: '新标题' })
  assert.equal(p.tasks[0].title, '新标题')
  assert.equal(p.tasks[0].goal, deliverable.goal)
  assert.throws(() => submitTask(p, { ...update, title: null }), /任务标题/)
  assert.throws(() => submitTask(p, { ...update, goal: '' }), /任务目标/)
})

test('blocked replies record owner words, allow supplements and discard, and expire on task submission', () => {
  const p = sample().project!, task = p.tasks[1], id = task.id
  delete task.blockedRevision // Existing blocked task from before reply support.
  const reply = { taskId: id, itemId: id, itemRevision: 0, kind: 'blocked', note: '  补建完成\n请再试  ' }
  const decision = { taskId: id, itemId: 'style', kind: 'decision', answer: '简洁明亮' }
  const review = { taskId: deliverable.id, itemId: 'page-check', kind: 'acceptance', itemRevision: 1, result: 'passed' }
  const write = (...items: object[]) => feedback(p, { items })
  for (const invalid of [{ ...reply, note: ' ' }, { ...reply, itemRevision: 1 }, { ...reply, itemId: 'other' }]) {
    assert.throws(() => write(decision, invalid), /第 2 条/)
    assert.equal(task.decisions[0].answer, undefined)
  }
  write(reply, decision, review)
  assert.equal(task.phase, 'blocked')
  assert.equal(task.blockedStatus, 'replied')
  assert.equal(attention(p).some(i => i.kind === 'blocked' && i.replied), true)
  assert.equal(p.deliveries.length, 1)
  assert.ok(p.deliveries[0].body.includes(reply.note))
  write({ ...reply, note: '先放着' })
  assert.deepEqual(p.events.map(e => [e.text, e.taskId, e.senderId]), [[reply.note, id, '主人'], ['先放着', id, '主人']])
  assert.deepEqual(task.sourceIds, p.events.map(e => e.id))
  const update = { id, title: task.title, goal: task.goal, phase: 'blocked' }
  submitTask(p, update)
  assert.equal(p.tasks[1].blockedStatus, undefined)
  assert.throws(() => write(reply), /受阻项已更新/)
  const current = { ...reply, itemRevision: p.tasks[1].blockedRevision }
  write({ ...current, result: 'discarded', note: '移到下周' })
  assert.equal(p.tasks[1].phase, 'blocked')
  assert.equal(attention(p).some(i => i.kind === 'blocked'), false)
  assert.match(p.deliveries.at(-1)!.body, /主人丢弃了这项受阻\n移到下周/)
  assert.throws(() => write(current), /受阻项已更新/)
  submitTask(p, { ...update, phase: 'working' })
  assert.equal(p.tasks[1].blockedStatus, undefined)
  assert.throws(() => write(current), /受阻项已更新/)
})

test('owner discards and competing passes commit once, with one project summary and no pending items', async () => {
  const p = fresh(refs[0])
  submitTask(p, { ...deliverable, decisions: [{ id: 'direction', question: '方向？' }] })
  const host = mockHost({ storage: { 'project:p1': p as any } })
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, { projects: async () => refs }) } }, { host })
  try {
    const review = { taskId: deliverable.id, itemId: 'page-check', kind: 'acceptance' as const, itemRevision: 1, result: 'discarded' }
    const decision = { taskId: deliverable.id, itemId: 'direction', kind: 'decision' as const, result: 'discarded', note: '主人说方向已改' }
    const pass = { ...review, result: 'passed' }
    const write = (items: (typeof review | typeof decision)[]) => worker.request('project.feedback', { projectId: 'p1', items, caller: 'workspace-main' })
    await assert.rejects(() => write([review, pass]), /同一事项不能重复提交/)
    const concurrent = await Promise.allSettled([write([review, decision]), write([pass])])
    assert.equal(concurrent.filter(r => r.status === 'fulfilled').length, 1)
    const saved = await c.store.get('p1'), [t] = saved.tasks
    // Discarded items without orcaQuestions are immediately removed from storage.
    assert.deepEqual(t.acceptance, [])
    assert.deepEqual(t.decisions, [])
    assert.deepEqual(attention(saved), [])
    assert.equal(taskState(t), 'completed')
    assert.equal(saved.deliveries.length, 1)
    assert.match(saved.deliveries[0].body, /首页布局.*\n已丢弃[\s\S]*方向？\n已丢弃\n主人说方向已改/)
    await assert.rejects(() => worker.request('project.feedback', { projectId: 'p1', items: [{ ...decision, result: undefined, answer: '旧客户端答案' }] }), /已丢弃|不存在/)
  } finally { c.stop(); await worker.deactivate() }
})

test('project withdraws pending items together, and only changed acceptance reopens with its history', () => {
  const p = fresh(refs[0])
  const original = { ...deliverable, decisions: [{ id: 'style', question: '风格？' }] }
  submitTask(p, original)
  const marker = { discarded: true, reason: '新版已取代' }
  const withdrawn = { ...deliverable, phase: 'completed', acceptance: [{ ...marker, id: 'page-check' }], decisions: [{ ...marker, id: 'style' }] }
  assert.throws(() => submitTask(p, { ...withdrawn, decisions: [] }), /不能标记为完成/)
  assert.equal(p.tasks[0].acceptance[0].status, 'pending')
  submitTask(p, withdrawn)
  submitTask(p, withdrawn)
  assert.equal(p.deliveries.length, 0)
  submitTask(p, original)
  assert.equal(taskState(p.tasks[0]), 'completed')
  assert.deepEqual(attention(p), [])
  for (const item of [p.tasks[0].acceptance[0], p.tasks[0].decisions[0]]) {
    assert.equal(item.history.length, 1)
    assert.deepEqual(item.history[0], { at: item.history[0].at, revision: 1, source: '项目主会话', result: 'discarded', note: marker.reason })
  }
  submitTask(p, { ...original, acceptance: [{ ...original.acceptance[0], details: '核对第二版' }] })
  assert.equal(taskState(p.tasks[0]), 'review')
  assert.deepEqual(attention(p).map(i => i.itemId), ['page-check'])
  assert.equal(p.tasks[0].acceptance[0].revision, 2)
  assert.deepEqual(p.tasks[0].acceptance[0].history, [])
})

test('lead withdrawal clears rework without reopening a review or notifying itself', () => {
  const p = fresh(refs[0])
  const other = { ...deliverable.acceptance[0], id: 'other' }
  submitTask(p, { ...deliverable, acceptance: [...deliverable.acceptance, other] })
  const item = { taskId: deliverable.id, kind: 'acceptance', itemId: 'page-check', itemRevision: 1 }
  feedback(p, { items: [{ ...item, result: 'changes_requested', note: '需要调整' }] })
  assert.equal(taskState(p.tasks[0]), 'rework')
  assert.throws(() => feedback(p, { items: [{ ...item, result: 'discarded' }] }), /不在待验收状态/)
  const before = structuredClone(p)
  submitTask(p, { id: deliverable.id, phase: 'ready', acceptance: [{ id: item.itemId, discarded: true, reason: '该项已被取代' }] })
  notifyWorkspace(before, p, 'workspace-run')
  notifyFeishu(before, p, { enabled: true, appId: 'app', chatIds: ['chat'], senderIds: [] })
  assert.deepEqual(p.deliveries, before.deliveries)
  assert.equal(p.tasks[0].acceptance[0].status, 'discarded')
  assert.deepEqual(p.tasks[0].acceptance[0].history.map(h => [h.revision, h.result]), [[1, 'discarded']])
  assert.equal(taskState(p.tasks[0]), 'review')
  assert.deepEqual(attention(p).map(i => i.itemId), [other.id])
})

test('restart preserves an in-flight notification without resending', async () => {
  const p = fresh(refs[0]); p.runId = 'run_test'
  p.deliveries.push({ id: 'old', subject: 'prior', body: 'saved', state: 'sending' })
  const host = mockHost({ storage: { 'project:p1': p as any } })
  let coordinator!: ReturnType<typeof createCoordinator>, sends = 0
  const runtime: Partial<CoordinatorRuntime> = { projects: async () => refs, verifyRun: async () => {}, send: async () => { sends++; return {requestId:'receipt'} } }
  const worker = await mountWorker({ default: async (orca: OrcaWorkerApi) => { coordinator = createCoordinator(orca, runtime); await coordinator.start() } }, { host })
  await coordinator.flush('p1')
  assert.equal((await coordinator.store.get('p1')).deliveries[0].state, 'uncertain')
  assert.equal(sends, 0)
  coordinator.stop()
  await worker.deactivate()
})

test('overview reads registered projects with closed workspaces without writing and includes their queues and executions', async () => {
  const p = fresh(refs[0]); p.runId = 'run_project'
  submitTask(p, { ...deliverable, executions: [{ runId: 'run_job', taskId: 'orca-task', dispatchId: 'dispatch', agent: 'codex' }] })
  submitTask(p, { id: 'blocked', title: '依赖受阻', goal: '修复依赖', phase: 'blocked', decisions: [
    { id: 'ask', question: '选择方案？' }, { id: 'legacy', question: '沿用原方案？', options: ['沿用'] },
  ] })
  const blocked = p.tasks.find(t => t.id === 'blocked')!
  const legacy = blocked.decisions.find(d => d.id === 'legacy')!
  delete legacy.presentationRevision
  delete legacy.presentedAt
  submitTask(p, { ...deliverable, id: 'rework' })
  feedback(p, { items: [{ taskId: 'rework', kind: 'acceptance', itemId: 'page-check', itemRevision: 1, result: 'changes_requested', note: '调整标题' }] })
  const host = mockHost({ storage: { 'project:p1': p as any, workspace: { version: 1, revision: 0, runId: p.runId, requests: [] } } })
  const before = structuredClone(host.data().storage)
  let catalogReads = 0
  const runtime: Partial<CoordinatorRuntime> = { projects: async () => { catalogReads++; return [{ ...refs[0], workspace: '' }, refs[1]] }, verifyRun: async () => {}, send: async () => { throw new Error('must not send') } }
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => { createCoordinator(orca, runtime) } }, { host })
  const all = await worker.request('workspace.overview')
  assert.equal(catalogReads, 1)
  assert.deepEqual(all.workspace.projectNames, [p.ref.name])
  assert.equal(all.workspace.revision, 0); assert.equal(all.workspace.runId, p.runId)
  assert.deepEqual(all.attention.map(a => a.kind).sort(), ['blocked', 'decision', 'decision', 'review', 'rework'])
  const decisions = all.attention.filter(a => a.kind === 'decision')
  assert.deepEqual(decisions.map(d => [d.itemId, Object.hasOwn(d, 'presentationRevision'), d.presentationRevision]), [
    ['ask', true, blocked.decisions[0].presentationRevision], ['legacy', false, undefined],
  ])
  assert.equal(decisions.find(d => d.itemId === 'legacy')?.signature, JSON.stringify([legacy.question, legacy.options]))
  assert.equal(all.projects.length, 2)
  assert.equal(all.projects[0].counts.review, 1)
  assert.equal('agents' in all.projects[0], false)
  assert.deepEqual((await worker.request('project.read', { projectId: 'p1' })).project, p)
  assert.deepEqual({ ...host.data().storage, 'workspace.connections': undefined }, { ...before, 'workspace.connections': undefined })
  const answered = await worker.request('project.feedback', { projectId: 'p1', revision: p.revision, requestId: 'legacy-decision-reply',
    items: [{ taskId: blocked.id, kind: 'decision', itemId: legacy.id, answer: '沿用', fingerprint: fingerprint([legacy.question, legacy.options]) }] })
  const decision = answered.project!.tasks.find(t => t.id === blocked.id)!.decisions.find(d => d.id === legacy.id)!
  assert.equal(decision.answer, '沿用')
  assert.equal(Object.hasOwn(decision, 'presentationRevision'), false)
  await worker.deactivate()
})

test('incomplete workspace records fail without overwriting the binding', async () => {
  const saved = { version: 1, runId: 'run_bound' }, host = mockHost({ storage: { workspace: saved } })
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => { createCoordinator(orca, {}) } }, { host })
  await assert.rejects(() => worker.request('workspace.agent', { operation: 'read' }), /工作间记录格式/)
  assert.deepEqual(host.data().storage.workspace, saved)
  await worker.deactivate()
})

test('workspace binding validates Runs, revisions, occupied project Runs and request replay', async () => {
  const p = fresh(refs[0]); p.runId = 'run_project'
  const host = mockHost({ storage: { 'project:p1': p as any } })
  const verified: string[] = []
  const runtime: Partial<CoordinatorRuntime> = { projects: async () => refs, identify: async () => mainSession, verifyRun: async id => { verified.push(id); if (id === 'invalid') throw new Error('invalid Run') }, send: async () => ({}) }
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => { createCoordinator(orca, runtime) } }, { host })
  const input = { operation: 'bind' as const, revision: 0, requestId: 'main-bind', runId: 'run_workspace', caller: mainSession.handle }
  await assert.rejects(() => worker.request('workspace.agent', { ...input, runId: 'run_project', checkOnly: true }))
  await assert.rejects(() => worker.request('workspace.agent', { ...input, runId: 'invalid' }))
  const bound = await worker.request('workspace.agent', input)
  assert.equal(bound.runId, 'run_workspace'); assert.equal(bound.session?.handle, mainSession.handle)
  assert.deepEqual(await worker.request('workspace.agent', input), bound)
  await assert.rejects(() => worker.request('workspace.agent', { ...input, runId: 'run_other' }))
  await assert.rejects(() => worker.request('workspace.agent', { ...input, requestId: 'stale' }))
  await assert.rejects(() => worker.request('project.bind', { operation: 'bind', projectId: 'p2', revision: 0, requestId: 'reuse', runId: 'run_project' }))
  assert.ok(verified.includes('run_project'))
  assert.deepEqual((await worker.request('workspace.overview')).workspace, { ...bound, session: { ...bound.session, online: 'unknown' } })
  await worker.deactivate()
})

test('chat feedback preserves the reviewed version and forwards worker sources across lead takeover', async () => {
  const old = 'orca_session_id:old', lead = 'orca_session_id:new', caller = 'orca_session_id:worker'
  const p = fresh(refs[0]), notices: { run: string; body: string }[] = []
  const userText = '请把移动端按钮的标题改成「保存更改」，这一版验收要修改。'
  const unrelated = { ...deliverable.acceptance[0], id: 'unrelated' }
  p.runId = 'run_old'
  p.mainAgentHandle = old
  submitTask(p, { ...deliverable, acceptance: [...deliverable.acceptance, unrelated] })
  submitTask(p, { ...deliverable, id: 'worker-task', executions: [{ runId: p.runId, taskId: 'task_worker', dispatchId: 'ctx_worker', agent: 'codex' }] })
  let coordinator!: ReturnType<typeof createCoordinator>, reads = 0, uncertain = true
  const worker = await mountWorker({ default: api => { coordinator = createCoordinator(api, {
    projects: async () => refs, runBinding: async id => ({ owner: id === 'run_old' ? old : lead, generation: 1 }),
    workerFeedback: async (handle, taskId, dispatchId) => {
      assert.deepEqual([handle, taskId, dispatchId], [caller, 'task_worker', 'ctx_worker'])
      reads++
      return { runId: 'run_old', text: userText, receivedAt: new Date().toISOString() }
    },
    send: async (run, d) => {
      notices.push({ run, body: d.body })
      if (d.id.startsWith('worker-user:') && uncertain) throw Error('unknown receipt')
      return { requestId: 'receipt' }
    },
  }) } }, { host: mockHost({ storage: { 'project:p1': p as any } }) })
  try {
    const input = { projectId: 'p1', projectTaskId: 'worker-task', taskId: 'task_worker', dispatchId: 'ctx_worker', sourceId: 'orca:user-message', caller }
    const item = (taskId: string, itemRevision = 1) => ({ taskId, itemId: 'page-check', kind: 'acceptance' as const, itemRevision,
      result: 'changes_requested' })
    const read = () => coordinator.store.get('p1')
    const direct = { projectId: 'p1', revision: p.revision, requestId: 'direct-message', caller: old, runId: p.runId,
      ownerSource: { messageId: 'direct-turn-1' }, items: [{ ...item(deliverable.id), note: '这一版标题写错了，请改成「详情」。' }] }
    await assert.rejects(() => worker.request('project.feedback', { ...direct, caller }), /当前绑定/)
    await worker.request('project.feedback', direct)
    await worker.request('project.feedback', direct)
    assert.deepEqual((await read()).tasks[0].acceptance.map(a => [a.id, a.revision, a.status, a.history.length]), [
      ['page-check', 1, 'changes_requested', 1], ['unrelated', 1, 'pending', 0],
    ])
    assert.match((await read()).tasks[0].acceptance[0].history[0].source!, /direct-turn-1/)
    await coordinator.flush('p1')

    await assert.rejects(() => worker.request('project.workerFeedback', { ...input, projectTaskId: deliverable.id }), /未唯一关联/)
    const receipt = await worker.request('project.workerFeedback', input)
    await coordinator.flush('p1')
    assert.deepEqual(await worker.request('project.workerFeedback', input), { ...receipt, state: 'uncertain' })
    assert.equal(reads, 2)
    assert.equal((await read()).events.length, 1)
    assert.equal(notices.filter(n => n.body.includes(userText)).length, 1)
    assert.equal((await read()).tasks[1].acceptance[0].status, 'pending')

    uncertain = false
    await coordinator.store.mutate('p1', undefined, q => { q.runId = 'run_new'; q.mainAgentHandle = lead })
    const pending = await worker.request('project.workerFeedback', { ...input, sourceId: 'orca:arrived-after-takeover' })
    await coordinator.flush('p1')
    assert.ok(notices.some(n => n.run === 'run_new' && n.body.includes(pending.sourceId) && n.body.includes(userText)))
    const working = { projectId: 'p1', revision: (await read()).revision, requestId: 'worker-review', caller: lead, runId: 'run_new',
      ownerSource: { eventId: receipt.sourceId }, items: [item('worker-task')] }
    await assert.rejects(() => worker.request('project.feedback', { ...working, caller: old, runId: 'run_old' }), /当前绑定/)
    await worker.request('project.feedback', working)
    await worker.request('project.feedback', working)
    const revised = (id: string) => ({ id, phase: 'ready',
      artifacts: [{ ...deliverable.artifacts[0], id: 'v2', version: 'v2' }],
      acceptance: [{ ...deliverable.acceptance[0], artifactIds: ['v2'] }] })
    const submit = async (task: unknown, requestId: string) => worker.request('project.agent.submit', {
      operation: 'submit', projectId: 'p1', revision: (await read()).revision, requestId, task
    })
    // The original source was recorded before the revised acceptance was submitted.
    await new Promise(resolve => setTimeout(resolve, 5))
    await submit(revised('worker-task'), 'worker-v2')
    await submit(revised(deliverable.id), 'direct-v2')
    await assert.rejects(async () => worker.request('project.feedback', { ...working, revision: (await read()).revision, requestId: 'old-message',
      ownerSource: { eventId: pending.sourceId }, items: [item('worker-task', 2)] }), /早于当前验收版本/)
    await submit({ id: 'follow-up', title: '独立新需求', goal: '改另一项', phase: 'working' }, 'follow-up')
    const saved = await read()
    assert.deepEqual(saved.tasks.map(t => [t.id, t.acceptance.map(a => [a.id, a.revision, a.status])]), [
      [deliverable.id, [['page-check', 2, 'pending'], ['unrelated', 1, 'pending']]],
      ['worker-task', [['page-check', 2, 'pending']]], ['follow-up', []],
    ])
    assert.deepEqual(saved.tasks[1].acceptance[0].history, [])
    // Worker feedback delivery is still uncertain, so its source remains protected.
    assert.deepEqual(saved.tasks[1].sourceIds, [receipt.sourceId])
  } finally { coordinator.stop(); await worker.deactivate() }
})

test('an original business ask has one attention card and card or chat answers reach its Run notice', async () => {
  const runId = 'run_business', caller = mainSession.handle, project = fresh(refs[0])
  const p = { ...project, runId, mainAgentHandle: caller }
  const workspace = { version: 1, revision: 0, runId: 'run_workspace', session: { ...mainSession, handle: 'orca_session_id:workspace' }, requests: [] }
  const execution = { runId, taskId: 'task_fixture', dispatchId: 'ctx_fixture', agent: 'codex' }
  submitTask(p, { id: 'work', title: '项目任务', goal: '业务取舍', phase: 'working', executions: [execution], artifacts: deliverable.artifacts })
  const question = (id: string, body = '[业务决定] 选择路线？\n已有补充条件') => ({ id, subject: 'Question', body, from: 'dispatch:ctx_fixture',
    at: Date.now() - 20 * 60_000, options: ['方案甲', '方案乙'], taskId: execution.taskId, dispatchId: execution.dispatchId })
  const first = question('msg_card'), next = question('msg_chat'), relayed = question('msg_relay'), permission = question('msg_login', '请主人在原入口授权')
  const receipt: string[] = [], ownerText = '明确选择方案乙，保留已有条件。'
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, {
    projects: async () => refs, runBinding: async id => ({ owner: id === runId ? caller : workspace.session.handle, generation: 1 }),
    question: async (_run, id) => [first, next, relayed, permission].find(q => q.id === id),
    mail: async run => ({ questions: run === runId ? [first, next, permission] : [], reports: [] }),
    ownerMessage: async (handle, id) => {
      assert.ok(handle === caller || handle === workspace.session.handle)
      return { text: ownerText, receivedAt: new Date(id === 'orca:old' ? 0 : Date.now()).toISOString() }
    },
    send: async (_run, delivery) => { receipt.push(delivery.body); return { requestId: 'receipt' } },
  }) } }, { host: mockHost({ storage: { 'project:p1': p as any, workspace } }) })
  const state = () => c.store.get('p1')
  const submit = async (requestId: string, id: string, questionId: string, phase = 'working') => worker.request('project.agent.submit', {
    operation: 'submit', projectId: 'p1', runId, caller, requestId, revision: (await state()).revision, task: { id: 'work', phase,
      decisions: [{ id, question: '选择路线？\n已有补充条件', options: first.options, artifactIds: [deliverable.artifacts[0].id], orcaQuestionId: questionId }] }
  })
  const items = (itemId: string) => [{ taskId: 'work', kind: 'decision' as const, itemId, itemRevision: 1,
    fingerprint: fingerprint(['选择路线？\n已有补充条件', first.options]), answer: '方案乙', note: '卡上的补充' }]
  try {
    await assert.rejects(() => submit('perm', 'permit', permission.id), /找不到待答复的 Orca 原业务问题/)
    await assert.rejects(() => submit('blocked', 'card', first.id, 'blocked'), /能直接答复/)
    await submit('first', 'card', first.id)
    assert.deepEqual((await state()).requests.find(r => r.id === 'first')?.submission?.decisionQuestionIds, [first.id])
    await submit('same', 'card', first.id)
    await assert.rejects(() => submit('duplicate', 'copy', first.id), /已关联其他任务或决定/)
    await c.refreshQuestions()
    const pending = await worker.request('workspace.overview.brief')
    assert.deepEqual(pending.attention.filter(row => row.taskId === 'work').map(row => row.itemId), ['card'])
    assert.deepEqual(pending.questions?.map(row => row.id), [next.id, permission.id])
    await worker.request('project.feedback', { projectId: 'p1', requestId: 'card-answer', items: items('card') })
    await c.flush('p1')
    assert.equal(receipt.filter(body => body.includes(`决定 card 的原 Orca 问题\n- ${runId} / ${first.id} / ${first.from}`) && body.includes('卡上的补充')).length, 1)
    await worker.request('project.decisionReply', { projectId: 'p1', taskId: 'work', decisionId: 'card', runId, caller })

    await submit('next', 'chat', next.id)
    const answer = async (messageId: string) => worker.request('project.feedback', { projectId: 'p1', caller, runId, revision: (await state()).revision,
      requestId: messageId, ownerSource: { messageId }, items: items('chat') })
    await assert.rejects(() => answer('orca:old'), /早于当前决定/)
    await answer('orca:chat')
    await c.flush('p1')
    // Submitting 'next' cleared the previously replied 'card'; 'chat' stays until reply-decision + next submit.
    const saved = await state(), d = saved.tasks[0].decisions.find(x => x.id === 'chat')!
    assert.deepEqual(saved.tasks[0].decisions.map(x => x.id), ['chat'])
    assert.deepEqual([d.answer, d.history[0].note, d.history[0].source], ['方案乙', ownerText, `项目主会话 ${caller} / 用户消息 orca:chat`])
    assert.equal(receipt.filter(body => body.includes(`决定 chat 的原 Orca 问题\n- ${runId} / ${next.id} / ${next.from}`) && body.includes(ownerText)).length, 1)
    await worker.request('project.decisionReply', { projectId: 'p1', taskId: 'work', decisionId: 'chat', runId, caller })

    await submit('relay', 'relay', relayed.id)
    const relay = { projectId: 'p1', runId: workspace.runId, caller: workspace.session.handle, requestId: 'relay-source', text: '未被采用的转述',
      ownerDecision: { messageId: 'orca:workroom', taskId: 'work', itemId: 'relay' } }
    await assert.rejects(() => worker.request('workspace.message.receipt', { ...relay, caller }), /当前绑定的工作间主会话/)
    await worker.request('workspace.message.receipt', relay)
    const source = (await state()).events.find(e => e.sourceId === relay.requestId)!
    assert.equal(source.text, ownerText)
    await worker.request('project.feedback', { projectId: 'p1', caller, runId, revision: (await state()).revision,
      requestId: 'save-relay', ownerSource: { eventId: source.id }, items: items('relay') })
    await c.flush('p1')
    const done = await state()
    assert.deepEqual(done.tasks[0].decisions.map(x => x.id), ['relay'])
    assert.deepEqual(done.tasks[0].decisions[0].history.map(h => [h.note, h.source]), [[ownerText, source.id]])
    assert.equal(receipt.filter(body => body.includes(`决定 relay 的原 Orca 问题\n- ${runId} / ${relayed.id} / ${relayed.from}`) && body.includes(ownerText)).length, 1)
    assert.equal(attention(done).length, 0)
    // Only the still-held decision's orca-question shell remains, with its body cleared; earlier settled ones were removed.
    assert.deepEqual(done.events.filter(e => e.source === 'orca-question').map(e => [e.sourceId, e.text]), [[relayed.id, '']])
    console.log('业务决定回执', JSON.stringify({ card: first.id, chat: next.id, workroomChat: relayed.id, permissionUnchanged: permission.id, notices: 3 }))
  } finally { c.stop(); await worker.deactivate() }
})

test('main messages use the existing source queue and retries never duplicate a delivery', async () => {
  const p = fresh(refs[0]); p.runId = 'run_project'
  const host = mockHost({ storage: { 'project:p1': p as any, workspace: { version: 1, revision: 1, runId: 'run_main', requests: [] } } })
  let coordinator!: ReturnType<typeof createCoordinator>
  const sends: { runId: string; body: string }[] = []
  let deliveredAfterBinding!: () => void
  const afterBinding = new Promise<void>(resolve => { deliveredAfterBinding = resolve })
  const runtime: Partial<CoordinatorRuntime> = { projects: async () => refs, verifyRun: async () => {}, send: async (runId, d) => {
    sends.push({ runId, body: d.body }); if (runId === 'run_new') deliveredAfterBinding()
    return { requestId: 'sent-main-message' }
  } }
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => { coordinator = createCoordinator(orca, runtime) } }, { host })
  const input = { projectId: 'p1', revision: 0, requestId: 'message-1', runId: 'run_main', text: '请核对本项目进展' }
  await assert.rejects(() => worker.request('workspace.message.receipt', { ...input, runId: 'run_unknown' }))
  await assert.rejects(() => worker.request('workspace.message.receipt', { ...input, projectId: 'p2', runId: 'run_unknown' }))
  await worker.request('workspace.message.receipt', input)
  await worker.request('workspace.message.receipt', input)
  await coordinator.flush('p1')
  const saved = await coordinator.store.get('p1')
  assert.equal(saved.events.length, 1)
  assert.equal(saved.events[0].source, 'workspace-agent')
  assert.equal(saved.events[0].senderId, 'run_main')
  assert.equal(saved.deliveries[0].requestId, 'sent-main-message')
  assert.equal(sends.length, 1)
  assert.equal(sends[0].runId, 'run_project')
  assert.ok(sends[0].body.includes('工作间主 agent 转来'))
  assert.equal((await coordinator.store.get('p2')).events.length, 0)
  const unbound = { projectId: 'p2', requestId: input.requestId, runId: input.runId, text: input.text }
  const queued = await worker.request('workspace.message.receipt', unbound)
  assert.equal(queued.queued, '项目还没有主会话，已排队')
  await worker.request('workspace.message.receipt', unbound)
  await coordinator.flush('p2')
  assert.equal(sends.length, 1)
  assert.equal((await coordinator.store.get('p2')).events.length, 1)
  assert.equal((await coordinator.store.get('p2')).deliveries[0].state, 'pending')
  await worker.request('project.bind', { operation: 'bind', projectId: 'p2', revision: queued.project!.revision, requestId: 'bind-p2', runId: 'run_new' })
  await Promise.race([afterBinding, new Promise((_, reject) => { setTimeout(() => reject(Error('绑定后没有启动投递')), 2000).unref() })])
  await coordinator.flush('p2')
  await worker.request('workspace.message.receipt', unbound)
  await coordinator.flush('p2')
  assert.deepEqual(sends.map(s => s.runId), ['run_project', 'run_new'])
  assert.equal((await coordinator.store.get('p2')).deliveries[0].state, 'sent')
  coordinator.stop(); await worker.deactivate()
})

test('project transitions notify main once, including new acceptance versions and completion after feedback', async () => {
  const host = mockHost({ storage: { workspace: { version: 1, revision: 1, runId: 'run_main', requests: [] } } })
  let coordinator!: ReturnType<typeof createCoordinator>
  const sends: { runId: string; body: string }[] = []
  const runtime: Partial<CoordinatorRuntime> = { projects: async () => refs, verifyRun: async () => {}, send: async (runId, d) => { sends.push({ runId, body: d.body }); return { requestId: `sent-${sends.length}` } } }
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => { coordinator = createCoordinator(orca, runtime) } }, { host })
  const submit = async (task: unknown, requestId: string) => {
    const p = await worker.request('project.read', { projectId: 'p1' })
    await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: p.project!.revision, requestId, task })
    await coordinator.flush('p1')
  }
  await submit({ ...deliverable, phase: 'working' }, 'working')
  assert.equal(sends.length, 0)
  await submit(deliverable, 'ready')
  assert.equal(sends.length, 1)
  await submit(deliverable, 'same')
  assert.equal(sends.length, 1)
  await submit({ id: 'block', title: '受阻任务', goal: '确认依赖', phase: 'blocked', decisions: [{ id: 'ask', question: '如何选择？' }] }, 'block')
  assert.equal(sends.length, 2)
  await submit({ ...deliverable, artifacts: [{ ...deliverable.artifacts[0], id: 'v2', version: 'v2' }], acceptance: [{ ...deliverable.acceptance[0], artifactIds: ['v2'] }] }, 'v2')
  assert.equal(sends.length, 3)
  const p = await coordinator.store.get('p1')
  await worker.request('project.feedback', { projectId: 'p1', revision: p.revision, items: [{ taskId: 'task-1', kind: 'acceptance', itemId: 'page-check', itemRevision: 2, result: 'passed'  }] })
  await coordinator.flush('p1')
  // Pure completed transitions no longer auto-push workspace notifications.
  assert.equal(sends.length, 3)
  assert.ok(sends.every(s => s.runId === 'run_main' && s.body.includes('项目 p1 / 任务')))
  await worker.request('workspace.overview')
  await coordinator.flush('p1')
  assert.equal(sends.length, 3)
  await worker.deactivate()
})

test('waiting on an existing review or decision adds no action or notice, while independent blockers do', async () => {
  const host = mockHost({ storage: { workspace: { version: 1, revision: 1, runId: 'run_main', requests: [] },
    'workspace.messaging': { version: 1, revision: 0, inbox: [], deliveries: [],
      feishu: { enabled: true, appId: 'fixture', chatIds: ['test-chat'], senderIds: ['test-user'] } } } })
  const sends: { runId: string; body: string }[] = []
  const feishu: string[] = []
  let coordinator!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => { coordinator = createCoordinator(api, { projects: async () => refs,
    send: async (runId, { body }) => { sends.push({ runId, body }); return {} } }, {
    state: () => ({ state: 'connected', message: '' }), sync: async () => {}, stop() {},
    send: async ({ body }) => { feishu.push(body); return `mock-${feishu.length}` }
  }) } }, { host })
  const read = (projectId: string) => worker.request('project.read', { projectId })
  const submit = async (projectId: string, task: unknown, requestId: string) => {
    const { project } = await read(projectId)
    await worker.request('project.agent.submit', { operation: 'submit', projectId, task, requestId, revision: project!.revision })
    await coordinator.flush(projectId)
  }
  const pending = async (projectId: string) => (await worker.request('workspace.overview')).attention
    .filter(i => i.projectId === projectId).map(i => [i.kind, i.taskId, i.itemId])
  try {
    await submit('p1', deliverable, 'review')
    await submit('p1', { id: 'integrate', title: '接入首页', goal: '把首页接入应用', phase: 'working' }, 'start')
    const reviewProgress = '等待原任务 task-1 的验收 page-check（第 1 版）通过后接入。'
    await submit('p1', { id: 'integrate', phase: 'paused', progress: reviewProgress }, 'wait-review')
    assert.deepEqual(await pending('p1'), [['review', 'task-1', 'page-check']])
    const reviewWait = (await worker.request('project.task', { projectId: 'p1', taskId: 'integrate' }))!
    assert.equal(reviewWait.phase, 'paused'); assert.equal(reviewWait.progress, reviewProgress)
    assert.equal(reviewWait.blockedRevision, undefined)
    assert.equal(sends.length, 1); assert.match(sends[0].body, /请用户验收.*首页布局/)
    assert.equal(feishu.length, 1); assert.match(feishu[0], /首页布局\n/)
    assert.equal(/第 \d+ 版/.test(feishu[0]), false)

    await submit('p2', { id: 'choose', title: '选择风格', goal: '确定首页风格', phase: 'working',
      decisions: [{ id: 'style', question: '首页采用哪种风格？' }] }, 'decision')
    const decisionProgress = '等待原任务 choose 的决定 style 后制作。'
    await submit('p2', { id: 'design', title: '制作首页', goal: '制作首页设计', phase: 'paused', progress: decisionProgress }, 'wait-decision')
    assert.deepEqual(await pending('p2'), [['decision', 'choose', 'style']])
    const decisionWait = (await worker.request('project.task', { projectId: 'p2', taskId: 'design' }))!
    assert.equal(decisionWait.phase, 'paused'); assert.equal(decisionWait.progress, decisionProgress)
    assert.equal(decisionWait.blockedRevision, undefined)
    assert.equal(sends.length, 2); assert.match(sends[1].body, /请向用户确认.*首页采用哪种风格/)
    assert.equal(feishu.length, 2); assert.match(feishu[1], /首页采用哪种风格/)

    await submit('p1', { id: 'login', title: '登录发布后台', goal: '打开发布后台', phase: 'blocked', progress: '请在发布电脑登录后台。' }, 'independent')
    assert.deepEqual(await pending('p1'), [['review', 'task-1', 'page-check'], ['blocked', 'login', 'login']])
    assert.deepEqual(await pending('p2'), [['decision', 'choose', 'style']])
    assert.equal(sends.length, 3); assert.match(sends[2].body, /请协调解除受阻.*请在发布电脑登录后台/)
    assert.equal(feishu.length, 3); assert.match(feishu[2], /请在发布电脑登录后台/)
    assert.ok(sends.every(s => s.runId === 'run_main'))
  } finally { coordinator.stop(); await worker.deactivate() }
})

test('unbound main produces no notifications; restart keeps uncertain main delivery without resend', async () => {
  const host = mockHost()
  let coordinator!: ReturnType<typeof createCoordinator>, sends = 0
  const runtime: Partial<CoordinatorRuntime> = { projects: async () => refs, identify: async () => mainSession, verifyRun: async () => {}, send: async () => { sends++; throw new Error('timeout') } }
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => { coordinator = createCoordinator(orca, runtime) } }, { host })
  await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: 0, requestId: 'unbound', task: deliverable })
  assert.equal((await coordinator.store.get('p1')).deliveries.length, 0)
  await worker.request('workspace.agent', { operation: 'bind', revision: 0, requestId: 'main', runId: 'run_main', caller: mainSession.handle })
  // Binding and restarting never backfill old pending acceptance.
  await coordinator.start(); await coordinator.flush('p1')
  assert.equal(sends, 0)
  const p = await coordinator.store.get('p1')
  await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: p.revision, requestId: 'block', task: { id: 'block', title: '阻塞', goal: '处理依赖', phase: 'blocked' } })
  await coordinator.flush('p1')
  assert.equal(sends, 1)
  const saved = await coordinator.store.get('p1')
  assert.equal(saved.deliveries[0].state, 'uncertain')
  await coordinator.start(); await coordinator.flush('p1')
  assert.equal(sends, 1)
  await coordinator.store.mutate('p1', undefined, p => { p.deliveries[0].state = 'sending' })
  await coordinator.start(); await coordinator.flush('p1')
  assert.equal((await coordinator.store.get('p1')).deliveries[0].state, 'uncertain')
  assert.equal(sends, 1)
  coordinator.stop(); await worker.deactivate()
})


test('Feishu connection rename/delete/recreate keeps project data and credentials isolated', async () => {
  const project = fresh(refs[0]), feishu = { enabled: false, appId: 'test-workspace-app', chatIds: ['test-chat'], senderIds: ['test-user'] }
  const host = mockHost({ storage: { 'workspace.connections': { version: 1, entries: [{ id: 'feishu', name: '??', type: 'feishu' }] }, 'project:p1': project as any, 'workspace.messaging': { version: 1, revision: 4, feishu, inbox: [], deliveries: [] } }, secrets: { 'feishu:@workspace': 'test-workspace-secret', 'feishu:p1': 'test-project-secret' } })
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: (api: OrcaWorkerApi) => { c = createCoordinator(api, { projects: async () => refs, verifyRun: async () => {}, send: async () => ({}) }, { state: () => ({ state: 'off', message: '' }), sync: async () => {}, stop() {}, send: async () => 'sent' }) } }, { host })
  try {
    const list = await worker.request('workspace.connections', { operation: 'read' }) as import('./connections').Connection[]
    assert.deepEqual(list.map(c => c.type), ['feishu'])
    const renamed = await worker.request('workspace.connections', { operation: 'save', connectionId: 'feishu', name: 'Notifications', revision: 4, feishu }) as import('./connections').ConnectionDetail
    assert.equal(renamed.connection.name, 'Notifications'); assert.equal(host.data().secrets['feishu:@workspace'], 'test-workspace-secret')
    await assert.rejects(() => worker.request('workspace.connections', { operation: 'save', type: 'feishu', name: 'Another', revision: 0, feishu }), /已经有飞书/)
    await assert.rejects(() => worker.request('workspace.connections', { operation: 'delete', connectionId: 'feishu' }), /请确认/)
    await worker.request('workspace.connections', { operation: 'delete', connectionId: 'feishu', confirm: true })
    assert.equal(host.data().secrets['feishu:@workspace'], undefined)
    assert.deepEqual(await worker.request('workspace.connections', { operation: 'read' }), [])
    const recreated = await worker.request('workspace.connections', { operation: 'save', type: 'feishu', name: 'New notifications', revision: 0, feishu, appSecret: 'test-new-secret' }) as import('./connections').ConnectionDetail
    assert.equal(recreated.connection.id, 'feishu'); assert.ok(recreated.feishu!.revision > renamed.feishu!.revision)
    assert.equal(host.data().secrets['feishu:@workspace'], 'test-new-secret')
    assert.equal(host.data().secrets['feishu:p1'], 'test-project-secret'); assert.deepEqual(host.data().storage['project:p1'], project)
  } finally { c.stop(); await worker.deactivate() }
})

test('batch feedback validates every item before one commit and one summary delivery', async () => {
  const p = fresh(refs[0]); p.runId = 'project-run'
  submitTask(p, { ...deliverable, decisions: [{ id: 'direction', question: '方向？', options: ['甲', '乙'] }] })
  const items = [{ taskId: 'task-1', kind: 'acceptance', itemId: 'page-check', itemRevision: 1, result: 'passed' },
    { taskId: 'task-1', kind: 'decision', itemId: 'direction', answer: '甲' }]
  const before = structuredClone(p)
  for (const invalid of [[items[0], { ...items[1], itemId: 'missing' }], [items[0], null], [items[0], items[0]]]) {
    assert.throws(() => feedback(p, { items: invalid }), /第 2 条/); assert.deepEqual(p, before)
  }
  for (const phase of ['working', 'blocked', 'completed', 'paused'] as const) {
    p.tasks[0].phase = phase
    assert.throws(() => feedback(p, { items: [items[0]] })); assert.equal(p.tasks[0].acceptance[0].status, 'pending')
  }
  p.tasks[0].phase = 'ready'; p.tasks[0].acceptance[0].status = 'changes_requested'
  assert.throws(() => feedback(p, { items: [items[0]] })); p.tasks[0].acceptance[0].status = 'pending'
  assert.throws(() => feedback(p, items[0]), /反馈条目/)
  const values = new Map<string, any>([['project:p1', p]])
  const store = new ProjectStore({ get: async k => values.get(k), set: async (k,v) => { values.set(k,structuredClone(v)) }, keys: async () => [...values.keys()], delete: async k => { values.delete(k) } })
  const saved = await store.mutate('p1', 0, p => feedback(p, { items }))
  assert.equal(saved.revision, 1); assert.equal(saved.deliveries.length, 1)
  assert.equal(saved.tasks[0].acceptance[0].status, 'passed'); assert.equal(saved.tasks[0].decisions[0].answer, '甲')
  assert.ok(saved.deliveries[0].body.includes('验收通过')); assert.ok(saved.deliveries[0].body.includes('决定已提交'))
  assert.equal(saved.tasks[0].acceptance[0].history[0].note, '')
  assert.ok(!saved.deliveries[0].body.includes('通过留言'))
  await assert.rejects(() => store.mutate('p1', 1, p => feedback(p, { items: [items[1]] })), /问题已回答/)
  assert.equal((await store.get('p1')).revision, 1)
})

test('one submission produces one workspace summary and retains per-item deduplication', () => {
  const before = fresh(refs[0]), after = structuredClone(before)
  submitTask(after, { ...deliverable, decisions: [{ id: 'one', question: '第一项？' }, { id: 'two', question: '第二项？' }] })
  notifyWorkspace(before, after, 'main-run')
  assert.equal(after.deliveries.length, 1); assert.equal(after.deliveries[0].noticeKeys!.length, 3)
  assert.ok(after.deliveries[0].body.includes('第一项')); assert.ok(after.deliveries[0].body.includes('第二项')); assert.ok(after.deliveries[0].body.includes('请用户验收'))
  notifyWorkspace(before, after, 'main-run'); assert.equal(after.deliveries.length, 1)
  const prior = structuredClone(after)
  submitTask(after, { ...deliverable, decisions: [{ id: 'three', question: '第三项？' }] })
  notifyWorkspace(prior, after, 'main-run')
  assert.equal(after.deliveries.length, 2); assert.equal(after.deliveries[1].noticeKeys!.length, 1)
})

test('empty connection reads do not create a directory', async () => {
  const host = mockHost()
  const before = structuredClone(host.data().storage)
  const worker = await mountWorker({ default: (api: OrcaWorkerApi) => { createCoordinator(api, {}) } }, { host })
  try { assert.deepEqual(await worker.request('workspace.connections', { operation: 'read' }), []); assert.deepEqual(host.data().storage, before) }
  finally { await worker.deactivate() }
})

const recordBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
// Same unresolved sources, live deliveries and 75 artifacts as T62's original budget.ts.
function capacityFixture(target = 200248) {
  const p = fresh(refs[0]), at = '2026-12-01T00:00:00.000Z'
  p.runId = 'run_fixture_project'
  for (let i = 0; i < 15; i++) {
    for (let version = 1; version <= 5; version++) {
      const artifact = { ...deliverable.artifacts[0], id: `art-${i}-v${version}`, label: `代表成果 ${i}`,
        version: `v${version}`, url: `https://example.com/fixture/${i}/v${version}` }
      submitTask(p, { ...deliverable, id: `active-${i}`, title: `活动任务 ${i}`, progress: '', artifacts: [artifact],
        acceptance: [{ ...deliverable.acceptance[0], artifactIds: [artifact.id], details: `核对代表成果 v${version}` }] })
    }
    const t = p.tasks.at(-1)!
    t.updatedAt = at; t.submittedAt = at; t.acceptance[0].submittedAt = at
    for (const [i, artifact] of t.artifacts.entries()) artifact.registeredAt = new Date(Date.parse(at) + i).toISOString()
    p.events.push({ id: `source-${i}`, taskId: t.id, source: 'workspace-agent', sourceId: `seed-${i}`, threadId: `thread-${i}`,
      chatId: '', senderId: 'run_fixture_workspace', text: '来源原文 ', receivedAt: '2099-01-01T00:00:00.000Z' })
    t.sourceIds = [`source-${i}`]
    p.deliveries.push({ id: `notice-${i}`, subject: `完整通知 ${i}`, body: '通知原文 ',
      state: (['pending', 'sending', 'uncertain'] as const)[i % 3], targetRunId: 'run_fixture_retained', createdAt: 1 })
  }
  let sources = 62000 - recordBytes(p.events), notices = 21000 - recordBytes(p.deliveries)
  for (let i = 0; i < 15; i++) {
    const source = Math.ceil(sources / (15 - i)), notice = Math.ceil(notices / (15 - i))
    p.events[i].text += 's'.repeat(source); sources -= source
    p.deliveries[i].body += 'd'.repeat(notice); notices -= notice
  }
  p.requests = [{ id: 'seed-request', fingerprint: fingerprint('seed-proof') }]
  let padding = target - recordBytes(p)
  assert.ok(padding >= 0)
  for (const t of p.tasks) { const added = Math.min(padding, 16000 - t.progress.length); t.progress += 'p'.repeat(added); padding -= added }
  assert.equal(recordBytes(p), target)
  return p
}

test('T62 sized projects retain unresolved inputs and open current references with no archive write', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-current-capacity-'))
  const original = capacityFixture(), storage = projectStorage(original), store = new ProjectStore(storage, dir)
  try {
    const saved = await store.mutate('p1', 0, () => {})
    assert.ok(recordBytes(saved) < 196000)
    assert.deepEqual(saved.events, original.events)
    assert.deepEqual(saved.deliveries, original.deliveries)
    assert.deepEqual(saved.tasks.map(t => t.acceptance), original.tasks.map(t => t.acceptance))
    assert.equal(saved.tasks.reduce((n, t) => n + t.artifacts.length, 0), 15)
    assert.deepEqual(await readdir(dir), [])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

for (const native of [false, true]) test(`T62 capacity real submit and message receipts survive restart without duplicate ${native ? 'native' : 'queued'} sends`, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-capacity-mail-')), original = capacityFixture()
  if (native) original.mainAgentHandle = 'orca_session_id:fixture-native'
  const host = mockHost({ storage: { 'project:p1': original as any,
    workspace: { version: 1, revision: 0, runId: 'run_fixture_workspace', requests: [] } } })
  let c!: ReturnType<typeof createCoordinator>, writes = 0
  const sent: string[] = [], inspected: string[] = []
  const mount = () => mountWorker({ default: api => { c = createCoordinator({ ...api, storage: { ...api.storage,
    set: async (key, value) => { if (key === 'project:p1') writes++; await api.storage.set(key, value) }
  } }, { projects: async () => refs,
    send: async (_run, delivery) => { sent.push(delivery.id); return { messageId: 'msg_fixture', requestId: 'request_fixture' } },
    ...(native ? { nativeReceipt: async (_run: string, delivery: import('./model').Delivery) => { inspected.push(delivery.id); return { messageId: 'msg_fixture' } } } : {})
  }, undefined, dir) } }, { host })
  let worker = await mount()
  const submit = { operation: 'submit' as const, projectId: 'p1', revision: 0, requestId: 'over-submit', runId: original.runId,
    task: { id: 'active-14', phase: 'ready', progress: 'small' } }
  const message = { projectId: 'p1', requestId: 'over-message', runId: 'run_fixture_workspace', text: '小消息' }
  try {
    const submitted = await worker.request('project.agent.submit', submit)
    assert.equal(submitted.submitted!.id, 'active-14')
    const receipt = await worker.request('workspace.message.receipt', message)
    await c.flush('p1')
    const saved = await c.store.get('p1'), eventId = `workspace-agent:${fingerprint(['p1', message.requestId])}`
    assert.equal(saved.tasks.reduce((n, t) => n + t.artifacts.length, 0), 15)
    assert.ok(recordBytes(saved) < 200000)
    assert.deepEqual(saved.events.filter(e => e.id !== eventId), original.events)
    assert.equal(saved.events.find(e => e.id === eventId)?.text, message.text)
    assert.equal(sent.filter(id => id === eventId).length, 1)
    if (native) {
      assert.equal(receipt.nativeMail?.messageId, 'msg_fixture'); assert.equal(receipt.nativeMail?.uncertain, false)
      assert.equal(saved.events.find(e => e.id === eventId)?.nativeMail?.requestId, 'request_fixture')
    }
    c.stop(); await worker.deactivate(); worker = await mount()
    const before = writes
    assert.deepEqual(await worker.request('project.agent.submit', submit), submitted)
    assert.deepEqual(await worker.request('workspace.message.receipt', message), receipt)
    await assert.rejects(() => worker.request('workspace.message.receipt', { ...message, text: '同号异文' }), /不同内容/)
    await assert.rejects(() => worker.request('project.agent.submit', { ...submit, task: { ...submit.task, progress: '同号异文' } }), /不同内容/)
    await c.flush('p1')
    assert.equal(writes, before); assert.equal(sent.filter(id => id === eventId).length, 1); assert.deepEqual(inspected, [])
    assert.deepEqual(await readdir(dir), [])
    const prior = await worker.request('project.agent.read', { projectId: 'p1', taskId: 'active-0', full: true })
    assert.equal('task' in prior && prior.task.artifacts.length, 1)
  } finally { c.stop(); await worker.deactivate(); await rm(dir, { recursive: true, force: true }) }
})

test('T62 capacity reserves native receipt space and a failed receipt commit only reads the original send on retry', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-capacity-native-')), original = capacityFixture(199100)
  original.mainAgentHandle = 'orca_session_id:lead'
  const host = mockHost({ storage: { 'project:p1': original as any,
    workspace: { version: 1, revision: 0, runId: 'run_fixture_workspace', requests: [] } } })
  let c!: ReturnType<typeof createCoordinator>, writes = 0, sends = 0, inspections = 0, failReceipt = true
  const mount = () => mountWorker({ default: api => { c = createCoordinator({ ...api, storage: { ...api.storage,
    set: async (key, value) => {
      if (key === 'project:p1') {
        writes++
        if (writes === 1) assert.ok(recordBytes(value) <= 198976)
        if (writes === 2 && failReceipt) throw Error('native receipt storage offline')
      }
      await api.storage.set(key, value)
    }
  } }, { projects: async () => refs, send: async () => { sends++; return { messageId: 'msg_native' } },
    nativeReceipt: async () => { inspections++; return { messageId: 'msg_native' } }
  }, undefined, dir) } }, { host })
  let worker = await mount()
  const input = { projectId: 'p1', requestId: 'native-receipt-failure', runId: 'run_fixture_workspace', text: '只发送一次' }
  try {
    await assert.rejects(() => worker.request('workspace.message.receipt', input), /native receipt storage offline/)
    const saved = await c.store.get('p1'), source = saved.events.at(-1)!
    assert.equal(source.nativeMail?.messageId, undefined); assert.equal(sends, 1)
    assert.deepEqual(saved.events.slice(0, -1), original.events)
    c.stop(); await worker.deactivate(); failReceipt = false; worker = await mount()
    const receipt = await worker.request('workspace.message.receipt', input)
    assert.equal(receipt.nativeMail?.messageId, 'msg_native'); assert.equal(receipt.nativeMail?.uncertain, false)
    assert.equal(sends, 1); assert.equal(inspections, 1)
    const recovered = await c.store.get('p1')
    assert.equal(recovered.revision, saved.revision)
    assert.equal(recovered.events.filter(e => e.id === source.id).length, 1)
    assert.equal(recovered.requests.filter(r => r.id === input.requestId).length, 1)
  } finally { c.stop(); await worker.deactivate(); await rm(dir, { recursive: true, force: true }) }
})

test('T62 capacity old unknown native mail does not lower the limit or add archive IO to an ordinary progress submit', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-capacity-old-mail-')), original = capacityFixture(198500)
  original.events[0].nativeMail = { runId: original.runId }
  // Pin every artifact so no cold-detail candidate could mask a stricter write limit.
  for (const task of original.tasks) task.acceptance[0].artifactIds = task.artifacts.map(a => a.id)
  const blocked = path.join(dir, 'blocked'); await writeFile(blocked, 'not a directory')
  assert.ok(recordBytes(original) > 198976 && recordBytes(original) < 200000)
  const host = mockHost({ storage: { 'project:p1': original as any } })
  let c!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, { projects: async () => refs }, undefined, blocked) } }, { host })
  try {
    await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: 0, requestId: 'ordinary-progress',
      task: { id: 'active-14', phase: 'ready', progress: 'small' } })
    const saved = await c.store.get('p1')
    assert.ok(recordBytes(saved) > 198976 && recordBytes(saved) <= 200000)
    assert.deepEqual(saved.events, original.events)
    assert.deepEqual(saved.tasks.map(t => t.artifacts), original.tasks.map(t => t.artifacts))
  } finally { c.stop(); await worker.deactivate(); await rm(dir, { recursive: true, force: true }) }
})

test('summaryImage validates paths, allows empty details, bumps revisions and stays plain text in CLI reads', async () => {
  const { taskRead, briefOverview } = await import('./cli-projection.mjs')
  const { overview } = await import('./store')
  const p = fresh(refs[0]), root = refs[0].path
  const comic1 = path.join(root, 'shots', 'comic-v1.png'), comic2 = path.join(root, 'shots', 'comic-v2.png')
  const baseTask = {
    id: 'dual-track', title: '双轨展示', goal: '图配纯文字版', phase: 'ready' as const,
    artifacts: [{ id: 'doc-v1', label: '成果文档', url: path.join(root, 'README.md'), version: 'v1' }]
  }
  for (const bad of ['', '   ', 'relative/comic.png', 'data:image/png;base64,AAAA', path.join(path.dirname(root), 'outside.png'), 'https://' + 'a'.repeat(4096) + '.png']) {
    assert.throws(() => submitTask(p, { ...baseTask, acceptance: [{ id: 'a1', title: '验收一', details: '说明', summaryImage: bad, artifactIds: ['doc-v1'] }] }), /摘要图/)
  }
  assert.throws(() => submitTask(p, { ...baseTask, artifacts: [{ id: 'summary:acceptance:a1', label: '冲突', url: path.join(root, 'README.md'), version: 'v1' }] }), /summary:/)
  assert.throws(() => submitTask(p, { ...baseTask, acceptance: [{ id: 'a1', title: '验收一', details: '', artifactIds: ['doc-v1'] }] }), /核对方式与预期/)

  // Acceptance with summaryImage and empty details is accepted, without mixing summaryImage into artifacts.
  submitTask(p, {
    ...baseTask,
    acceptance: [{ id: 'a1', title: '验收一', details: '', summaryImage: comic1, artifactIds: ['doc-v1'] }],
    decisions: [{ id: 'd1', question: '选哪个方案？', summaryImage: comic1, options: ['方案 A', '方案 B'] }]
  })
  assert.deepEqual(p.tasks[0].artifacts.map(a => a.id), ['doc-v1'])
  assert.equal(p.tasks[0].acceptance[0].summaryImage, path.resolve(comic1))
  assert.equal(p.tasks[0].acceptance[0].details, '')
  assert.equal(p.tasks[0].acceptance[0].revision, 1)
  assert.equal(p.tasks[0].decisions[0].summaryImage, path.resolve(comic1))
  const firstPresRev = p.tasks[0].decisions[0].presentationRevision

  // Identical resubmit does not bump revision; updating or removing summaryImage bumps revision / presentationRevision.
  submitTask(p, {
    ...baseTask,
    acceptance: [{ id: 'a1', title: '验收一', details: '', summaryImage: comic1, artifactIds: ['doc-v1'] }],
    decisions: [{ id: 'd1', summaryImage: comic1 }]
  })
  assert.equal(p.tasks[0].acceptance[0].revision, 1)
  assert.equal(p.tasks[0].decisions[0].presentationRevision, firstPresRev)

  p.revision++
  submitTask(p, {
    ...baseTask,
    acceptance: [{ id: 'a1', title: '验收一', details: '纯文字核对要点', summaryImage: comic2, artifactIds: ['doc-v1'] }],
    decisions: [{ id: 'd1', summaryImage: comic2 }]
  })
  assert.equal(p.tasks[0].acceptance[0].revision, 2)
  assert.equal(p.tasks[0].acceptance[0].summaryImage, path.resolve(comic2))
  assert.equal(p.tasks[0].acceptance[0].details, '纯文字核对要点')
  assert.equal(p.tasks[0].decisions[0].summaryImage, path.resolve(comic2))
  assert.equal(p.tasks[0].decisions[0].presentationRevision, p.revision + 1)

  // CLI projections stay plain text with path reference only (no image bytes).
  const readTask = taskRead(p, p.tasks[0], false)
  assert.equal(readTask.task.acceptance[0].details, '纯文字核对要点')
  assert.equal(readTask.task.acceptance[0].summaryImage, path.resolve(comic2))
  assert.equal(readTask.task.decisions[0].question, '选哪个方案？')
  assert.equal(readTask.task.decisions[0].summaryImage, path.resolve(comic2))
  const brief = briefOverview(overview([p], { version: 1, revision: 0, runId: '', requests: [] }))
  assert.equal(brief.attention.some(i => i.kind === 'review' && i.summary === '验收一'), true)
  assert.equal(brief.attention.some(i => i.kind === 'decision' && i.summary === '选哪个方案？'), true)
  assert.equal(JSON.stringify(brief).includes(comic2), false)

  // Omitting summaryImage on acceptance clears it and bumps revision.
  submitTask(p, {
    ...baseTask,
    acceptance: [{ id: 'a1', title: '验收一', details: '纯文字核对要点', artifactIds: ['doc-v1'] }]
  })
  assert.equal(p.tasks[0].acceptance[0].revision, 3)
  assert.equal(p.tasks[0].acceptance[0].summaryImage, undefined)
})

test('project.summaryImagePreview streams contained local comic images without registering artifacts and rejects unsafe targets', async () => {
  const { temp, dir, docs: shots, escapeLink, pngBytes, webpBytes, svgBytes } = await createImagePreviewFixture('summary-image-preview-')
  try {
    const ref = { ...refs[0], id: 'p-sum', path: dir }
    const remote = { ...refs[1], id: 'p-rem', hostId: 'remote' }
    const p = fresh(ref)
    submitTask(p, {
      id: 't-sum', title: '漫画卡片', goal: '验证摘要图预览', phase: 'ready',
      artifacts: [{ id: 'doc', label: '真实成果', url: path.join(shots, 'notes.md'), version: 'v1' }],
      acceptance: [
        { id: 'a-png', title: 'PNG 卡片', details: '', summaryImage: path.join(shots, 'shot.png'), artifactIds: ['doc'] },
        { id: 'a-svg', title: 'SVG 卡片', details: '文字版', summaryImage: path.join(shots, 'vector.svg'), artifactIds: ['doc'] },
        { id: 'a-md', title: '非图卡片', details: '', summaryImage: path.join(shots, 'notes.md'), artifactIds: ['doc'] },
        { id: 'a-huge', title: '超限卡片', details: '', summaryImage: path.join(shots, 'huge.png'), artifactIds: ['doc'] },
        { id: 'a-link', title: '逃逸卡片', details: '', summaryImage: path.join(escapeLink, 'secret.png'), artifactIds: ['doc'] },
        { id: 'a-web', title: '外链卡片', details: '', summaryImage: 'https://example.com/comic.png', artifactIds: ['doc'] },
        { id: 'a-miss', title: '缺失卡片', details: '', summaryImage: path.join(shots, 'missing.png'), artifactIds: ['doc'] }
      ],
      decisions: [
        { id: 'd-webp', question: '选方案', summaryImage: path.join(shots, 'large.webp'), options: ['A', 'B'] }
      ]
    })
    // Confirm none of the summary images entered task.artifacts.
    assert.deepEqual(p.tasks[0].artifacts.map(a => a.id), ['doc'])
    // Manually inject an outside path to verify handler defense-in-depth.
    p.tasks[0].acceptance.push({
      ...p.tasks[0].acceptance[0], id: 'a-outside', summaryImage: `${dir}${path.sep}..${path.sep}outside${path.sep}secret.png`
    })
    const host = mockHost({ storage: { [`project:${ref.id}`]: p as any }, results: { 'workspace.list': { workspaces: [], truncated: false } } })
    let c!: ReturnType<typeof createCoordinator>
    const worker = await mountWorker({ default: api => { c = createCoordinator(api, { projects: async () => [ref, remote] }, undefined, path.join(temp, 'exports')) } }, { host })
    try {
      // RPC submit reports summaryImage path errors with the '摘要图' label rather than '成果'.
      await assert.rejects(() => worker.request('project.agent.submit', {
        operation: 'submit', projectId: ref.id, revision: p.revision, requestId: 'bad-summary-rpc',
        task: { id: 't-sum', phase: 'ready', acceptance: [{ id: 'a-bad', title: '越界摘要图', details: '', summaryImage: path.join(path.dirname(dir), 'outside', 'secret.png'), artifactIds: ['doc'] }] }
      }), /摘要图路径不属于当前项目/)
      await assert.rejects(() => worker.request('project.agent.submit', {
        operation: 'submit', projectId: ref.id, revision: p.revision, requestId: 'rel-summary-rpc',
        task: { id: 't-sum', phase: 'ready', acceptance: [{ id: 'a-rel', title: '相对摘要图', details: '', summaryImage: 'images/shot.png', artifactIds: ['doc'] }] }
      }), /摘要图应为项目内绝对路径/)

      const preview = (kind: 'acceptance' | 'decision', itemId: string, extra?: { offset?: number; key?: string; projectId?: string; taskId?: string }) =>
        worker.request('project.summaryImagePreview', {
          projectId: extra?.projectId ?? ref.id, taskId: extra?.taskId ?? 't-sum', kind, itemId,
          ...(extra?.offset !== undefined ? { offset: extra.offset } : {}), ...(extra?.key !== undefined ? { key: extra.key } : {})
        })
      const readAll = (kind: 'acceptance' | 'decision', itemId: string) => readPreviewAll(temp, dir, extra => preview(kind, itemId, extra))
      const acc = await readAll('acceptance', 'a-png')
      assert.equal(acc.info.name, 'shot.png'); assert.equal(acc.info.type, 'image/png'); assert.deepEqual(acc.bytes, pngBytes)
      const dec = await readAll('decision', 'd-webp')
      assert.equal(dec.info.name, 'large.webp'); assert.equal(dec.info.type, 'image/webp'); assert.deepEqual(dec.bytes, webpBytes)
      const svg = await readAll('acceptance', 'a-svg')
      assert.equal(svg.info.type, 'image/svg+xml'); assert.deepEqual(svg.bytes, svgBytes)

      await assert.rejects(() => preview('acceptance', 'a-png', { offset: 0, key: 'stale' }), /图片已变化/)
      await assert.rejects(() => preview('acceptance', 'a-md'), /仅支持预览 PNG、JPEG、GIF、WebP 或 SVG/)
      await assert.rejects(() => preview('acceptance', 'a-huge'), /10 MiB/)
      await assert.rejects(() => preview('acceptance', 'a-web'), /仅支持预览本机摘要图/)
      await assert.rejects(() => preview('acceptance', 'a-png', { projectId: remote.id }), /本机摘要图/)
      await assert.rejects(() => preview('acceptance', 'missing-id'), /本机摘要图/)
      for (const [id, pattern] of [['a-outside', /摘要图路径不属于当前项目/], ['a-link', /不属于当前项目/], ['a-miss', /不存在或无法访问/]] as const) {
        await assert.rejects(() => preview('acceptance', id), (err: unknown) => {
          assert.ok(err instanceof Error)
          assert.match(err.message, pattern)
          assert.equal(err.message.includes(temp), false)
          return true
        })
      }
      await worker.request('project.visibility', { projectId: ref.id, revision: (await c.store.get(ref.id)).revision, hidden: true })
      await assert.rejects(() => preview('acceptance', 'a-png'), /项目已隐藏/)
    } finally { c.stop(); await worker.deactivate() }
  } finally { await rm(temp, { recursive: true, force: true }) }
})

test('evicted completed task worker_done within 24h does not trigger refreshQuestions alerts or backup pending backlog', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-evicted-report-'))
  const now = Date.now(), minute = 60_000
  const lead = { handle: 'orca_session_id:agy_lead', workspace: refs[0].workspace, workspaceName: '项目', path: refs[0].path, title: '主用', online: 'online' as const, agent: 'antigravity', state: 'done' }
  const project = fresh(refs[0])
  project.runId = 'run_evicted_report'
  project.mainAgentHandle = lead.handle
  project.mainSession = lead
  project.backup = { primary: lead.handle, handle: 'orca_session_id:codex_dead', agent: 'codex', phase: 'standby', cycle: 'c1', since: now - 60 * minute }
  const host = mockHost({
    storage: { 'project:p1': project as any, workspace: { version: 1, revision: 0, runId: 'run_main', requests: [] } as any },
    results: { 'workspace.list': { workspaces: [{ id: refs[0].workspace.replace(/^id:/, ''), projectId: refs[0].repoId, hostId: 'local', path: refs[0].path, kind: 'worktree', name: '项目', branch: 'main' }], truncated: false } }
  })
  const runtime = new OrcaRuntime(async () => 'orca')
  const taskId = 'orca_task_evicted', dispatchId = 'ctx_evicted'
  const reportAt = new Date(now - reportWait - 10 * minute).toISOString()
  const raw = {
    id: 'msg_evicted_done', run_id: project.runId, type: 'worker_done', from_handle: 'dispatch:' + dispatchId, to_handle: 'run:' + project.runId,
    subject: '老任务已完成', body: '旧任务执行者回报', created_at: reportAt, read: false,
    payload: JSON.stringify({ taskId, dispatchId, outcome: 'succeeded' })
  }
  ;(runtime as any).call = async (args: string[]) => {
    if (args[1] === 'inbox') return { messages: [raw] }
    if (args[1] === 'task-list') return { runId: project.runId, tasks: [{ id: taskId, run_id: project.runId, status: 'completed', completed_at: reportAt,
      result: JSON.stringify({ provenance: 'worker_report', outcome: 'succeeded', messageId: raw.id, reportedBy: raw.from_handle }) }] }
    if (args[1] === 'worker-list') return { workers: [{ runId: project.runId, taskId, dispatchId, dispatchStatus: 'completed', workerState: 'succeeded',
      agentTerminalHandle: null, projection: { liveness: { verdict: 'exited' } } }], page: { hasMore: false } }
    throw Error('unexpected Orca call: ' + args.join(' '))
  }
  const sent: { run: string; subject: string; body: string }[] = []
  let coordinator!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => {
    coordinator = createCoordinator(api, {
      projects: async () => refs,
      targets: async () => ({ sessions: [lead], workspaces: [{ workspace: lead.workspace, name: '项目', path: lead.path }] }),
      mail: (run, submitted) => runtime.mail(run, submitted),
      send: async (run, d) => { sent.push({ run, subject: d.subject, body: d.body }); return {} }
    }, undefined, dir)
  } }, { host })
  try {
    // Complete task-old with the worker execution, then complete task-new so task-old is evicted by keepCurrentProject.
    const r1 = await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: 0, requestId: 'complete-old',
      task: { id: 'task-old', title: '老完成任务', goal: '目标1', phase: 'completed',
        executions: [{ runId: project.runId, taskId, dispatchId, agent: 'codex' }] } })
    await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: r1.project.revision, requestId: 'complete-new',
      task: { id: 'task-new', title: '新完成任务', goal: '目标2', phase: 'completed',
        executions: [{ runId: project.runId, taskId: 'orca_task_new', dispatchId: 'ctx_new', agent: 'codex' }] } })

    const saved = await coordinator.store.get('p1')
    assert.deepEqual(saved.tasks.map(t => t.id), ['task-new'])
    assert.equal(saved.settledExecutions?.some(e => e.dispatchId === dispatchId), true)

    await coordinator.refreshQuestions()
    await coordinator.flushMailbox()
    await coordinator.checkBackups()
    await coordinator.flush('p1')

    assert.deepEqual((await worker.request('workspace.overview.brief')).reports, [])
    assert.equal(sent.some(d => d.subject.includes('执行者回报待提交')), false)
    assert.equal(sent.some(d => d.body.includes('均停住')), false)
    assert.equal((await coordinator.store.get('p1')).backup?.problem, undefined)
  } finally { coordinator.stop(); await worker.deactivate(); await rm(dir, { recursive: true, force: true }) }
})
