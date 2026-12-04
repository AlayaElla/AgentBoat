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
import { assertProjectIdle, OrcaRuntime, revealArtifact } from './runtime'
import { artifactKind } from './artifact-kind'
import { LinkFiles } from './link-files'
import { feedbackPartBytes } from './feedback-drafts'
import { attention, groupedAttention, taskState } from './model'
import { inboxLimit, openRunMail, questionWait, questionMaxAge } from '../scripts/orca-questions.mjs'
import { escalationWait, projectSubmissions, reportSubmitted, reportWait, workerReport } from '../scripts/worker-reports.mjs'
import { cliBridge } from '../scripts/cli-bridge.mjs'
import { latestArtifacts } from './artifact-versions.mjs'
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
      worker.request('project.agent', { operation: 'submit', projectId: 'p1', requestId: 'slow', revision: 0, task: deliverable })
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
    return worker.request('project.agent', { operation: 'submit', projectId: 'p1', revision, requestId: 'submit-' + id,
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
    assert.equal(sent.length, 1); assert.ok(sent[0].body.includes(raw.body))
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
        filler.updatedAt = new Date(now + 60_000).toISOString()
      }
    })
    assert.equal(archived.archive?.taskCount, 2)
    assert.ok(!projectSubmissions(archived).some(proof => reportSubmitted(report, proof)))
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
    assert.equal(replay.project!.tasks[0].acceptance[0].status, 'passed')
    assert.deepEqual(replay.project!.tasks[0].acceptance[0].history, check.history)
    await coordinator.flush('p1')
    const saved = await coordinator.store.get('p1')
    assert.deepEqual(saved.deliveries.map(d => [d.state, d.targetRunId, d.requestId]), [['sent', 'run_fake', 'fixture-send']])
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
    assert.deepEqual((await c.store.get('p1')).deliveries[0], { id: 'earlier-notice', subject: '', body: '', state: 'sent',
      targetRunId: 'run_project', requestId: 'sent' })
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
  const legacyBytes = Buffer.from('第一版文件')
  const legacy = { id: randomUUID(), name: '原验收.txt', size: legacyBytes.length, sha256: createHash('sha256').update(legacyBytes).digest('hex') }
  const legacyFolder = path.join(dir, 'feedback', fingerprint(['p1', deliverable.id, 'page-check', 1, legacy.id, legacy.sha256, legacy.size]))
  await mkdir(legacyFolder, { recursive: true })
  await writeFile(path.join(legacyFolder, legacy.name), legacyBytes)
  p.tasks[0].acceptance[0].history[0].attachments = [legacy]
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
    assert.equal((await c.store.get('p1')).tasks[0].acceptance[0].history.length, 1)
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
    assert.deepEqual(saved.map(h => [h.revision, h.note]), [[1, '第一版文字留言'], [2, draft.note]])
    assert.deepEqual(saved[1].attachments, files.slice(0, 2))
    assert.equal(task.decisions[0].history[0].presentationRevision, presentationRevision)
    assert.deepEqual(task.decisions[0].history[0].attachments, files.slice(0, 2))
    const legacyTarget = { projectId, taskId: target.taskId, itemId: target.itemId, itemRevision: 1, attachmentId: legacy.id }
    assert.equal(await worker.request('project.feedbackFile', { ...legacyTarget, offset: 0 }), legacyBytes.toString('base64'))
    await assert.rejects(() => worker.request('project.feedbackFile', { ...legacyTarget, kind: 'decision' }), /不属于指定/)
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
      assert.equal(after.tasks[0].acceptance[0].status, 'passed')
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
      await assert.rejects(() => open('a1'), /当前没有可打开成果的工作区/)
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
      const saved = await c.store.mutate(ref.id, 0, project => {
        project.tasks[0].updatedAt = '2020-01-01'
        for (let i = 0; i < 20; i++) submitTask(project, { ...deliverable, id: String(i), phase: 'completed', acceptance: [] })
      })
      const archived = { projectId: ref.id, taskId: deliverable.id, artifactId: 'a1', archiveEnd: saved.archive!.end }
      assert.deepEqual(await worker.request('project.openArtifact', archived), { opened: true })
      assert.deepEqual(await worker.request('project.openArtifactFolder', archived), { opened: true })
      await assert.rejects(() => open('a1'), /请选择本项目的本机成果/)
      await assert.rejects(() => worker.request('project.openArtifact', { ...archived, archiveEnd: 1 }), /归档批次不存在/)
      const file = await realpath(path.join(docs, files[1]))
      assert.deepEqual(browsed, [...await Promise.all([1, 3, 4, 6].map(i => realpath(path.join(docs, files[i])))), 'https://example.com/preview', file, file].map(source => [presentation, source]))
      assert.equal(host.calls.some(c => c.method === 'workspace.open'), false)
      assert.equal(host.callsOf('editor.open').length, 2)
      assert.deepEqual(revealed, [[file, false], [await realpath(docs), true], [file, false]])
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
      const submit = async (artifacts: typeof project.tasks[number]['artifacts']) => worker.request('project.agent', {
        projectId: id, operation: 'submit', revision: (await c.store.get(id)).revision, requestId: randomUUID(),
        task: { id: deliverable.id, phase: 'ready', artifacts }
      })
      await writeFile(path.join(child, 'new.html'), 'new child result')
      await submit([{ ...artifacts[0], label: 'Renamed old result' }, artifact('new', 'new.html')])
      await open('new')
      assert.equal((await c.store.get(id)).tasks[0].artifacts.find(a => a.id === 'md')!.label, 'Renamed old result')
      const saved = spaces; spaces = [{ ...spaces[0], projectId: 'another-repo' }]
      await assert.rejects(() => submit([artifact('unowned', 'unowned.html')]), /不属于当前项目/)
      spaces = saved
      const archived = await c.store.mutate(id, undefined, p => {
        p.tasks[0].updatedAt = '2020-01-01'
        for (let i = 0; i < 20; i++) submitTask(p, { ...deliverable, id: String(i), phase: 'completed', acceptance: [] })
      })
      const source = { ...request('md'), archiveEnd: archived.archive!.end }
      await worker.request('project.openArtifact', source)
      await worker.request('project.openArtifactFolder', source)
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
  let loads = 0, requests = 0, missing = false, timeout = false, unavailable = false
  const runtime = new OrcaRuntime(async () => 'unused', cli => {
    assert.equal(cli, 'unused')
    loads++
    if (unavailable) throw Error('Client missing on this host')
    return { async call(method: string, params: unknown) {
      requests++
      assert.equal(method, 'browser.tabCreate')
      assert.deepEqual(params, { worktree: 'id:target', url, activate: true, navigation: 'all' })
      if (timeout) throw Object.assign(Error('Timed out'), { code: 'runtime_timeout' })
      return { ok: true, result: missing ? {} : { browserPageId: 'browser-tab' } }
    } }
  })
  assert.ok(url.endsWith('/%E8%AE%BE%E8%AE%A1%E8%B5%84%E6%96%99%20space/%E9%A1%B5%E9%9D%A2%20%231.htm'))
  await runtime.openArtifactPage('id:target', file)
  missing = true
  await assert.rejects(() => runtime.openArtifactPage('id:target', file), /Orca 未确认成果标签/)
  timeout = true
  await assert.rejects(() => runtime.openArtifactPage('id:target', file), /Orca 未确认成果标签/)
  assert.deepEqual([loads, requests], [3, 3])
  unavailable = true
  await assert.rejects(() => runtime.openArtifactPage('id:target', file), /Client missing on this host/)
  assert.deepEqual([loads, requests], [4, 3])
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
    assert.ok(!Object.hasOwn(await worker.request('project.agent', { operation: 'read', projectId: 'p1', taskId: 'missing' }), 'task'))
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
    await worker.request('project.agent', { operation: 'submit', projectId: 'p1', revision: hidden.revision, requestId: 'hidden-submit', task: {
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
    await worker.request('project.agent', { operation: 'submit', projectId: 'p1', revision: current.revision, requestId: 'visible-submit', task: {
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

test('stored duplicate copies are removed without changing acceptance IDs, undecided sends or project revision', async () => {
  const project = fresh(refs[0])
  submitTask(project, deliverable)
  const task = project.tasks[0], original = task.artifacts[0]
  task.artifacts.push({ ...original, id: 'duplicate' }, { ...original, id: 'latest-copy' }, { ...original, id: 'unique', url: 'https://example.com/other' })
  task.artifactOrder = ['archived-id', ...task.artifacts.map(a => a.id)]
  const source = { id: 'handled', source: 'workspace-agent', sourceId: 'source', threadId: 'thread', chatId: '',
    senderId: 'run_workspace', text: '原文由 Orca 保留', receivedAt: task.submittedAt!, taskId: task.id,
    nativeMail: { runId: 'run_project', messageId: 'msg_retained' } }
  task.sourceIds = [source.id]
  project.events = [source, { ...source, id: 'unassigned', taskId: undefined }, { ...source, id: 'unknown', nativeMail: { runId: 'run_project' } }]
  project.deliveries = [{ id: 'sent', state: 'sent', subject: '已送达', body: '副本', requestId: 'reply' },
    { id: 'unassigned', state: 'sent', subject: '仍需匹配', body: '原文' },
    { id: 'unknown', state: 'uncertain', subject: '待确认', body: '原文' }]
  const storage = projectStorage(project)
  let writes = 0
  const store = new ProjectStore({ ...storage, set: async (key, value) => { writes++; await storage.set(key, value) } })
  assert.equal(await store.trimCopies('p1'), true)
  const saved = await store.get('p1')
  assert.equal(saved.revision, project.revision)
  assert.deepEqual(saved.tasks[0].acceptance, task.acceptance)
  assert.deepEqual(saved.tasks[0].artifacts.map(a => a.id), [original.id, 'latest-copy', 'unique'])
  assert.deepEqual(saved.tasks[0].artifactOrder, ['archived-id', original.id, 'latest-copy', 'unique'])
  assert.deepEqual(saved.events, [{ ...source, text: '' }, ...project.events.slice(1)])
  assert.deepEqual(saved.deliveries, [{ ...project.deliveries[0], body: '', subject: '' }, ...project.deliveries.slice(1)])
  assert.equal(await store.trimCopies('p1'), false)
  assert.equal(writes, 1)
})

test('failed export never deletes or alters a project', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agentboat-export-failure-')), blocked = path.join(directory, 'file')
  await writeFile(blocked, 'not a directory')
  const p = fresh(refs[0])
  const store = new ProjectStore(projectStorage(p), blocked)
  await assert.rejects(() => store.remove('p1', 0, async () => {}))
  assert.deepEqual(await store.get('p1'), p)
})

test('first write archives oversized history and preserves actionable notifications and replay proofs across restart', async () => {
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
    assert.deepEqual(saved.deliveries, [...unfinished, quoted, ...history.slice(-24)])
    const file = path.join(dir, (await readdir(dir))[0])
    const original = await readFile(file, 'utf8'), batch = JSON.parse(original)
    assert.deepEqual(batch.deliveries, history.slice(0, -24))
    assert.deepEqual(batch.requests, project.requests.slice(0, -128))
    // A crash after a partial append must not corrupt the next committed batch.
    await writeFile(file, '{"unfinished":', { flag: 'a' })
    const calls = [132, 133].map(i => store.mutate('p1', undefined, () => {}, { id: String(i), input: i }))
    const [, last] = await Promise.all(calls)
    assert.equal(last.revision, 3)
    assert.ok((await readFile(file, 'utf8')).startsWith(original))
    const resumed = restart()
    for (const i of [0, 4, 5]) {
      const replay = await resumed.mutate('p1', 0, () => { throw Error('duplicate write') }, { id: String(i), input: i })
      assert.equal(replay.revision, 3)
      assert.deepEqual(replay.requests.at(-1), project.requests[i])
    }
    await assert.rejects(() => resumed.mutate('p1', 0, () => {}, { id: '0', input: 'different' }), /不同内容/)
    assert.equal((await resumed.get('p1')).requests.length, 128)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('the first write archives whole completed tasks and submit restores their history and sources after restart', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-tasks-'))
  const p = fresh(refs[0])
  submitTask(p, { ...deliverable, decisions: [{ id: 'd', question: '方向？' }] })
  feedback(p, { items: [{ taskId: deliverable.id, kind: 'decision', itemId: 'd', answer: '甲' },
    { taskId: deliverable.id, kind: 'acceptance', itemId: 'page-check', itemRevision: 1, result: 'passed' }] })
  const old = p.tasks[0]
  const original = { operation: 'submit' as const, projectId: 'p1', task: { id: old.id }, requestId: 'original', revision: 0 }
  p.requests.push({ id: original.requestId, fingerprint: fingerprint(original) })
  delete old.submittedAt // Older archived tasks only have updatedAt.
  old.updatedAt = '2020-01-01'; old.sourceIds.push('old')
  const event = { id: 'old', taskId: old.id, source: 'test', sourceId: '1', senderId: '', chatId: '', threadId: '', text: '原文', receivedAt: old.updatedAt }
  p.events.push(event)
  for (let i = 0; i < 20; i++) submitTask(p, { ...deliverable, id: String(i), phase: 'completed', acceptance: [] })
  for (const phase of ['working', 'blocked', 'paused', 'ready'] as const) {
    submitTask(p, { ...deliverable, phase, id: phase })
    p.tasks.at(-1)!.sourceIds.push(phase)
    p.events.push({ ...event, id: phase, taskId: phase })
  }
  submitTask(p, { ...deliverable, id: 'decision', decisions: [{ id: 'q', question: '下一步？' }] })
  submitTask(p, { ...deliverable, id: 'rework' })
  feedback(p, { items: [{ taskId: 'rework', kind: 'acceptance', itemId: 'page-check', itemRevision: 1, result: 'changes_requested', note: '修改' }] })
  const host = mockHost({ storage: { 'project:p1': p as any } })
  let c!: ReturnType<typeof createCoordinator>
  const mount = () => mountWorker({ default: api => { c = createCoordinator(api, { projects: async () => refs }, undefined, dir) } }, { host })
  let worker = await mount()
  try {
    const saved = await c.store.mutate('p1', 0, () => {})
    assert.deepEqual(saved.tasks, p.tasks.slice(1))
    assert.deepEqual(saved.events, p.events.slice(1))
    assert.equal(saved.archive?.taskCount, 1)
    c.stop(); await worker.deactivate(); worker = await mount()
    const read = () => worker.request('project.agent', { operation: 'read', projectId: 'p1', taskId: old.id })
    const result = await read()
    assert.equal(result.archiveStatus, '已归档')
    assert.deepEqual(result.task, old)
    const receipt = (await worker.request('project.agent', original)).submitted!
    assert.equal(receipt.id, old.id)
    assert.deepEqual(receipt.executions, old.executions)
    assert.ok(!Object.hasOwn(receipt, 'submittedAt'))
    const report = { id: 'm', from: '', body: '', at: Date.parse(old.updatedAt) }
    assert.deepEqual(await c.store.archive.submittedReports({ ...saved, tasks: [] }, [report]), new Set())
    // An in-memory version supersedes its archived proof even when the cursor is unchanged.
    const newer = { ...report, at: report.at + 1 }
    assert.deepEqual(await c.store.archive.submittedReports({ ...saved, tasks: [] }, [newer]), new Set())
    const shadow = { ...old, submittedAt: '2000-01-01', updatedAt: '2000-01-01' }
    assert.deepEqual(await c.store.archive.submittedReports({ ...saved, tasks: [shadow] }, [report]), new Set())
    const archive = await worker.request('project.archive', { projectId: 'p1' })
    assert.deepEqual(archive, { end: saved.archive!.end, tasks: [old], deliveries: 0, events: 1, requests: 0, history: 0 })
    const input = { operation: 'submit' as const, projectId: 'p1', revision: 1, requestId: 'reopen',
      task: { id: old.id, phase: 'working', title: old.title, goal: old.goal, sourceIds: ['old'] } }
    const restored = (await worker.request('project.agent', input)).project!
    assert.equal(restored.archive?.taskCount, 0)
    const task = restored.tasks.find(t => t.id === old.id)!
    assert.deepEqual(task, { ...old, phase: 'working', updatedAt: task.updatedAt, submittedAt: task.submittedAt })
    assert.deepEqual(restored.events.find(e => e.id === 'old'), event)
    assert.equal((await read()).archiveStatus, undefined)
    assert.equal((await worker.request('project.agent', input)).project!.tasks.filter(t => t.id === old.id).length, 1)
  } finally { c.stop(); await worker.deactivate(); await rm(dir, { recursive: true, force: true }) }
})

test('each pressure stage stops as soon as the write fits and old feedback remains readable', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-pressure-'))
  try {
    for (const stage of [1, 2, 3, 4]) {
      const p = fresh(refs[0])
      submitTask(p, { ...deliverable, phase: 'working', decisions: [{ id: 'd', question: '决定？' }] })
      const active = p.tasks[0], entry = { at: '2020-01-01', revision: 1, result: 'answer', note: 'x'.repeat(3000) }
      active.acceptance[0].history = [entry, entry]
      active.decisions[0].history = [entry, entry]
      submitTask(p, { ...deliverable, id: 'done', phase: 'completed', acceptance: [], progress: 'x'.repeat(5000) })
      p.requests = Array.from({ length: 100 }, (_, i) => ({ id: String(i), fingerprint: fingerprint(i) }))
      p.deliveries = [{ id: 'sent', state: 'sent', subject: '', body: 'x'.repeat(5000) }]
      active.progress = 'x'.repeat([0, 202000, 208000, 217000, 221000][stage] - Buffer.byteLength(JSON.stringify(p)))
      const storage = projectStorage(p)
      const saved = await new ProjectStore(storage, dir).mutate('p1', 0, () => {})
      assert.ok(Buffer.byteLength(JSON.stringify(saved)) <= 200000)
      assert.equal(saved.deliveries.length, 0)
      assert.equal(saved.requests.length, stage < 2 ? 100 : 1)
      assert.equal(saved.tasks.length, stage < 3 ? 2 : 1)
      assert.equal(saved.archive?.last?.history, stage === 4 ? 2 : 0)
      const reopened = new ProjectStore(storage, dir)
      assert.deepEqual(await reopened.archive.task(saved, active.id), active)
      if (stage === 4) {
        const archived = await reopened.mutate('p1', saved.revision, p => {
          const t = p.tasks[0]
          t.phase = 'completed'; t.progress = ''; t.updatedAt = '2000-01-01'
          t.decisions[0].answer = '甲'; t.acceptance[0].status = 'passed'
          for (let i = 0; i < 20; i++) submitTask(p, { ...deliverable, id: 'done-' + i, phase: 'completed', acceptance: [] })
        })
        assert.ok(!archived.tasks.some(t => t.id === active.id))
        await reopened.archive.restore(archived, active.id, [])
        assert.equal(archived.tasks.at(-1)!.acceptance[0].archivedHistory, 1)
        assert.deepEqual((await reopened.archive.task(archived, active.id))!.acceptance[0].history, active.acceptance[0].history)
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('uncommitted task versions are invisible after a failed storage write and active-only overflow keeps the original', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-archive-commit-'))
  const p = fresh(refs[0])
  for (let i = 0; i < 22; i++) {
    submitTask(p, { ...deliverable, id: String(i), phase: 'completed', acceptance: [] })
    p.tasks.at(-1)!.updatedAt = new Date(i * 1000).toISOString()
  }
  const storage = projectStorage(p), store = new ProjectStore(storage, dir)
  try {
    const saved = await store.mutate('p1', 0, () => {})
    const failing = new ProjectStore({ ...storage, set: async () => { throw Error('storage offline') } }, dir)
    await assert.rejects(() => failing.mutate('p1', 1, async project => {
      await failing.archive.restore(project, '0', [])
      project.tasks.at(-1)!.title = '未提交版本'
    }), /storage offline/)
    const next = await store.mutate('p1', 1, project => { project.requests = Array.from({ length: 129 }, (_, i) => ({ id: String(i), fingerprint: fingerprint(i) })) })
    const restarted = new ProjectStore(storage, dir)
    assert.deepEqual(await restarted.archive.task(next, '0'), p.tasks[0])
    assert.equal((await restarted.archive.page(next)).previous!.end, saved.archive!.end)
    await assert.rejects(() => store.mutate('p1', 2, project => {
      project.tasks[0].phase = 'paused'; project.tasks[0].goal = 'x'.repeat(205000)
    }), /剩余记录用于当前工作.*成果文件/)
    assert.deepEqual(await store.get('p1'), next)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('lead history retains fifty per role, one sent workspace probe, and all outstanding control messages', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-lead-history-'))
  const storage = projectStorage(fresh(refs[0])), store = new ProjectStore(storage, dir)
  const rows = (role: string) => Array.from({ length: 52 }, (_, at) => ({ at, text: role + at }))
  const backup = (role: string) => ({ primary: role, agent: 'codex', phase: 'taking' as const, since: 0, cycle: 'pending', history: rows(role) })
  try {
    const w = await store.mutateWorkspace(w => {
      w.backup = backup('workspace')
      const states = ['sent', 'pending', 'sending', 'uncertain', 'sent'] as const
      w.retired = states.map((state, i) => ({ id: String(i), state, subject: 'probe', body: '', control: { action: 'ready', cycle: String(i), handle: 'main' } }))
      w.retired.push({ ...w.retired[0], id: 'take', control: { action: 'take', cycle: 'pending', handle: 'spare' } })
    })
    assert.deepEqual(w.retired?.map(d => d.id), ['1','2','3','4','take'])
    assert.deepEqual(w.backup?.history, rows('workspace').slice(2))
    assert.equal(w.backup?.phase, 'taking')
    const waiting = await store.mutateWorkspace(w => {
      w.backup!.phase = 'probing'
      w.backup!.cycle = '4'
      w.retired!.push({ ...w.retired!.find(d => d.id === '4')!, id: 'stale', control: { action: 'ready', cycle: 'other', handle: 'main' } })
    })
    assert.ok(waiting.retired?.some(d => d.id === '4'))
    await store.mutate('p1', 0, p => { p.backup = backup('project') })
    await Promise.all([52, 53].map(at => store.mutateWorkspace(w => { w.backup!.history.push({ at, text: 'workspace' + at }) })))
    const restarted = new ProjectStore(storage, dir)
    for (const [owner, role, count] of [[await restarted.workspace(), 'workspace', 54], [await restarted.get('p1'), 'project', 52]] as const) {
      let page = await restarted.archive.leadHistory(owner)
      assert.equal(page.history.length, 50)
      const all = [...page.history]
      while (page.previousEnd) {
        page = await restarted.archive.leadHistory(owner, page.previousEnd)
        all.unshift(...page.history)
      }
      assert.deepEqual(all, Array.from({ length: count }, (_, at) => ({ at, text: role + at })))
    }
    assert.deepEqual((await readdir(dir)).map(f => f.split('-')[0]).sort(), ['project', 'workspace'])
    const append = (w: import('./model').Workspace) => { w.backup!.history.push({ at: 54, text: 'workspace54' }) }
    const interrupted = new ProjectStore({ ...storage, set: async () => { throw Error('interrupted') } }, dir)
    await assert.rejects(() => interrupted.mutateWorkspace(append), /interrupted/)
    const retry = await new ProjectStore(storage, dir).mutateWorkspace(append)
    const committed = await store.archive.leadHistory(retry, retry.archive!.end)
    assert.deepEqual(committed.history, [{ at: 4, text: 'workspace4' }])
    assert.deepEqual((await store.archive.leadHistory(retry, committed.previousEnd)).history, [{ at: 3, text: 'workspace3' }])
    const blocked = path.join(dir, 'blocked')
    await writeFile(blocked, '')
    const failing = new ProjectStore(storage, blocked)
    const saved = await failing.mutateWorkspace(w => { w.backup!.history = rows('retry') })
    assert.deepEqual(saved.backup?.history, rows('retry'))
    const rebound = await failing.bindWorkspace(saved.revision, 'new-run', { id: 'bind', input: {} }, mainSession)
    assert.equal(rebound.backup?.phase, 'unavailable')
    assert.equal(rebound.backup?.cycle === saved.backup?.cycle, false)
    assert.deepEqual(rebound.backup?.history, rows('retry'))
    assert.deepEqual((await failing.workspace()).backup?.history, rows('retry'))
    const project = await failing.mutate('p1', undefined, p => { p.backup!.history = rows('retry-project') })
    assert.deepEqual(project.backup?.history, rows('retry-project'))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('archive failure retains history, permits writes that fit and describes an oversized write', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-project-archive-failure-'))
  const blocked = path.join(dir, 'file'), project = fresh(refs[0])
  for (let i = 0; i < 21; i++) submitTask(project, { ...deliverable, id: String(i), phase: 'completed', acceptance: [] })
  project.events.push({ id: 'event', source: 'test', sourceId: 'one', senderId: '', chatId: '', threadId: '', text: '来源', receivedAt: '2001-01-01' })
  project.deliveries = Array.from({ length: 30 }, (_, i) => ({ id: String(i), state: 'sent', body: '', subject: '通知' }))
  project.requests = Array.from({ length: 129 }, (_, i) => ({ id: String(i), fingerprint: fingerprint(i) }))
  const store = new ProjectStore(projectStorage(project), blocked)
  try {
    await writeFile(blocked, '')
    const saved = await store.mutate('p1', 0, p => { p.runId = 'main' })
    assert.equal(saved.runId, 'main')
    assert.deepEqual(saved.requests, project.requests)
    assert.deepEqual(saved.tasks, project.tasks)
    assert.deepEqual(saved.events, project.events)
    assert.deepEqual(saved.deliveries, project.deliveries)
    await assert.rejects(() => store.mutate('p1', 1, p => { p.deliveries[0].body = 'x'.repeat(200_000) }), /200000.*通知.*归档失败/)
    assert.deepEqual(await store.get('p1'), saved)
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
  const a = await worker.request('project.agent', input)
  assert.equal(a.project!.revision, 1)
  assert.equal((await worker.request('project.agent', input)).project!.revision, 1)
  await assert.rejects(() => worker.request('project.agent', { ...input, task: { ...deliverable, title: 'changed' } }))
  await assert.rejects(() => worker.request('project.agent', { ...input, requestId: 'stale' }))
  const settings = { projectId: 'p1', revision: 1, roles: fresh(refs[0]).roles }
  const writes = await Promise.allSettled([worker.request('project.settings', settings), worker.request('project.settings', settings)])
  assert.equal(writes.filter(x => x.status === 'fulfilled').length, 1)
  assert.equal(JSON.stringify(host.data().storage).includes('private'), false)
  const second = await worker.request('project.read', { projectId: 'p2' })
  assert.equal(second.project!.tasks.length, 0)
  await assert.rejects(() => worker.request('project.agent', { ...input, projectId: 'not-here' }))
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
  assert.equal(p.tasks[0].acceptance[0].history.length, 1)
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
    await assert.rejects(() => worker.request('project.agent', submit), /请先撤下或处理/)
    const saved = (await worker.request('project.agent', { ...submit, task: { ...task, phase: 'working',
      acceptance: [{ id: original.id, discarded: true, reason: '已取代' }] } })).project!
    assert.deepEqual(saved.tasks[0].artifacts[0], { ...p.tasks[0].artifacts[0], expired: true, expiryReason: marker.reason })
    assert.equal(saved.tasks[0].acceptance[0].fingerprint, original.fingerprint)
    assert.deepEqual(saved.tasks[0].acceptance[0].artifactIds, original.artifactIds)
    await assert.rejects(() => worker.request('project.expireArtifact', { ...input, artifactId: other.id }), /项目已更新/)
    const result = (await worker.request('project.expireArtifact', { ...input, artifactId: other.id, revision: saved.revision })).project!
    assert.deepEqual(result.tasks[0].artifacts[1], { ...p.tasks[0].artifacts[1], expired: true })
    assert.deepEqual(result.tasks[0].acceptance, saved.tasks[0].acceptance)
    assert.deepEqual(result.deliveries, [])
    assert.throws(() => submitTask(result, { ...deliverable, acceptance: [{ ...deliverable.acceptance[0], id: 'new' }] }), /已过期/)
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
  const submit = (requestId: string, rev: number, decision: object, artifacts?: object[]) => worker.request('project.agent', {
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
    assert.equal(saved.tasks[1].artifacts[0].expired, true)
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
    assert.equal(t.acceptance[0].status, 'discarded')
    assert.equal(t.decisions[0].answer, null)
    assert.deepEqual(attention(saved), [])
    assert.equal(taskState(t), 'completed')
    for (const item of [t.acceptance[0], t.decisions[0]]) {
      assert.equal(item.history.length, 1)
      assert.equal(item.history[0].source, '主人')
      assert.ok(Date.parse(item.history[0].at))
    }
    assert.equal(t.decisions[0].history[0].note, decision.note)
    assert.equal(saved.deliveries.length, 1)
    assert.match(saved.deliveries[0].body, /首页布局.*\n已丢弃[\s\S]*方向？\n已丢弃\n主人说方向已改/)
    await assert.rejects(() => worker.request('project.feedback', { projectId: 'p1', items: [{ ...decision, result: undefined, answer: '旧客户端答案' }] }), /已丢弃/)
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
  assert.equal(p.tasks[0].acceptance[0].history[0].result, 'discarded')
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
  assert.deepEqual(p.tasks[0].acceptance[0].history.map(h => [h.revision, h.result]), [[1, 'changes_requested'], [1, 'discarded']])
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
  assert.equal(all.projects[0].agents, 1)
  assert.deepEqual((await worker.request('project.agent', { operation: 'read', projectId: 'p1' })).project, p)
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
  await assert.rejects(() => worker.request('project.agent', { operation: 'bind', projectId: 'p2', revision: 0, requestId: 'reuse', runId: 'run_project' }))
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
    const submit = async (task: unknown, requestId: string) => worker.request('project.agent', {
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
    assert.deepEqual(saved.tasks[1].acceptance[0].history.map(h => [h.revision, h.result, h.note, h.source]),
      [[1, 'changes_requested', userText, receipt.sourceId]])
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
  const submit = async (requestId: string, id: string, questionId: string, phase = 'working') => worker.request('project.agent', {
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

    await submit('next', 'chat', next.id)
    const answer = async (messageId: string) => worker.request('project.feedback', { projectId: 'p1', caller, runId, revision: (await state()).revision,
      requestId: messageId, ownerSource: { messageId }, items: items('chat') })
    await assert.rejects(() => answer('orca:old'), /早于当前决定/)
    await answer('orca:chat')
    await c.flush('p1')
    const saved = await state(), d = saved.tasks[0].decisions[1]
    assert.deepEqual([d.answer, d.history[0].note, d.history[0].source], ['方案乙', ownerText, `项目主会话 ${caller} / 用户消息 orca:chat`])
    assert.equal(receipt.filter(body => body.includes(`决定 chat 的原 Orca 问题\n- ${runId} / ${next.id} / ${next.from}`) && body.includes(ownerText)).length, 1)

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
    assert.deepEqual(done.tasks[0].decisions[2].history.map(h => [h.note, h.source]), [[ownerText, source.id]])
    assert.equal(receipt.filter(body => body.includes(`决定 relay 的原 Orca 问题\n- ${runId} / ${relayed.id} / ${relayed.from}`) && body.includes(ownerText)).length, 1)
    assert.equal(attention(done).length, 0)
    assert.deepEqual(done.events.filter(e => e.source === 'orca-question').map(e => e.sourceId), [first.id, next.id, relayed.id])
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
  await assert.rejects(() => worker.request('workspace.message', { ...input, runId: 'run_unknown' }))
  await assert.rejects(() => worker.request('workspace.message', { ...input, projectId: 'p2', runId: 'run_unknown' }))
  await worker.request('workspace.message', input)
  await worker.request('workspace.message', input)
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
  const queued = await worker.request('workspace.message', unbound)
  assert.equal(queued.queued, '项目还没有主会话，已排队')
  await worker.request('workspace.message', unbound)
  await coordinator.flush('p2')
  assert.equal(sends.length, 1)
  assert.equal((await coordinator.store.get('p2')).events.length, 1)
  assert.equal((await coordinator.store.get('p2')).deliveries[0].state, 'pending')
  await worker.request('project.agent', { operation: 'bind', projectId: 'p2', revision: queued.project!.revision, requestId: 'bind-p2', runId: 'run_new' })
  await Promise.race([afterBinding, new Promise((_, reject) => { setTimeout(() => reject(Error('绑定后没有启动投递')), 2000).unref() })])
  await coordinator.flush('p2')
  await worker.request('workspace.message', unbound)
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
    await worker.request('project.agent', { operation: 'submit', projectId: 'p1', revision: p.project!.revision, requestId, task })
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
  assert.equal(sends.length, 4)
  assert.ok(sends.every(s => s.runId === 'run_main' && s.body.includes('项目 p1 / 任务')))
  assert.ok(sends.at(-1)!.body.includes('已完成'))
  await worker.request('workspace.overview')
  await coordinator.flush('p1')
  assert.equal(sends.length, 4)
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
  const read = (projectId: string, taskId?: string) => worker.request('project.agent', { operation: 'read', projectId, taskId })
  const submit = async (projectId: string, task: unknown, requestId: string) => {
    const { project } = await read(projectId)
    await worker.request('project.agent', { operation: 'submit', projectId, task, requestId, revision: project!.revision })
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
    const reviewWait = (await read('p1', 'integrate')).task!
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
    const decisionWait = (await read('p2', 'design')).task!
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
  await worker.request('project.agent', { operation: 'submit', projectId: 'p1', revision: 0, requestId: 'unbound', task: deliverable })
  assert.equal((await coordinator.store.get('p1')).deliveries.length, 0)
  await worker.request('workspace.agent', { operation: 'bind', revision: 0, requestId: 'main', runId: 'run_main', caller: mainSession.handle })
  // Binding and restarting never backfill old pending acceptance.
  await coordinator.start(); await coordinator.flush('p1')
  assert.equal(sends, 0)
  const p = await coordinator.store.get('p1')
  await worker.request('project.agent', { operation: 'submit', projectId: 'p1', revision: p.revision, requestId: 'block', task: { id: 'block', title: '阻塞', goal: '处理依赖', phase: 'blocked' } })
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
    for (const artifact of t.artifacts) artifact.registeredAt = at
    p.events.push({ id: `source-${i}`, taskId: t.id, source: 'workspace-agent', sourceId: `seed-${i}`, threadId: `thread-${i}`,
      chatId: '', senderId: 'run_fixture_workspace', text: '来源原文 ', receivedAt: at })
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

test('T62 capacity comparison keeps unresolved sources and archives only unlinked, non-gallery artifact details', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-capacity-'))
  const original = capacityFixture(), storage = projectStorage(original), store = new ProjectStore(storage, dir)
  try {
    const saved = await store.mutate('p1', 0, () => {})
    assert.ok(recordBytes(saved) < 196000)
    assert.deepEqual(saved.events, original.events); assert.deepEqual(saved.deliveries, original.deliveries)
    assert.deepEqual(latestArtifacts(saved.tasks), latestArtifacts(original.tasks).map(entry => ({ ...entry,
      tasks: new Set([...entry.tasks].map(t => saved.tasks.find(row => row.id === t.id)!)) })))
    assert.equal(saved.tasks.reduce((n, t) => n + t.artifacts.length, 0), 15)
    assert.equal(saved.tasks.reduce((n, t) => n + (t.artifactOrder?.length ?? 0), 0), 75)
    assert.deepEqual(saved.tasks.map(t => t.acceptance), original.tasks.map(t => t.acceptance))
    const batch = await store.archive.page(saved)
    assert.equal(batch.artifacts!.flatMap(part => part.rows).length, 60)
    assert.equal(saved.archive!.last!.artifacts, 60)
    assert.equal(batch.events!.length, 0)
    const restarted = new ProjectStore(storage, dir)
    for (const t of original.tasks) assert.deepEqual(await restarted.archive.task(saved, t.id), t)
    // A progress update restores none of the cold artifact details.
    let restores = 0
    restarted.archive.restoreArtifacts = async () => { restores++; throw Error('unexpected artifact read') }
    const next = await restarted.mutate('p1', saved.revision, async p => {
      await restarted.archive.restore(p, 'active-14', [])
      submitTask(p, { id: 'active-14', phase: 'ready', progress: 'small' })
    })
    assert.equal(restores, 0); assert.deepEqual(next.tasks.map(t => t.artifacts), saved.tasks.map(t => t.artifacts))
    console.log('T62 capacity', JSON.stringify({ before: recordBytes(original), after: recordBytes(saved), sourceBytes: recordBytes(original.events),
      eligibleResolvedSourceBytes: 0, archivedArtifactBytes: recordBytes(batch.artifacts!.flatMap(part => part.rows)), archivedArtifacts: 60 }))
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
    assert.equal((await worker.request('project.archive', { projectId: 'p1' })).artifacts, 60)
    assert.ok(recordBytes(saved) < 200000)
    assert.deepEqual(saved.events.filter(e => e.id !== eventId), original.events)
    assert.equal(saved.events.find(e => e.id === eventId)?.text, message.text)
    assert.equal(sent.filter(id => id === eventId).length, 1)
    if (native) {
      assert.equal(receipt.nativeMail?.messageId, 'msg_fixture'); assert.equal(receipt.nativeMail?.uncertain, false)
      assert.equal(saved.events.find(e => e.id === eventId)?.nativeMail?.requestId, 'request_fixture')
    }
    const archive = await readFile(path.join(dir, (await readdir(dir))[0]), 'utf8')
    c.stop(); await worker.deactivate(); worker = await mount()
    const before = writes
    assert.deepEqual(await worker.request('project.agent.submit', submit), submitted)
    assert.deepEqual(await worker.request('workspace.message.receipt', message), receipt)
    await assert.rejects(() => worker.request('workspace.message.receipt', { ...message, text: '同号异文' }), /不同内容/)
    await assert.rejects(() => worker.request('project.agent.submit', { ...submit, task: { ...submit.task, progress: '同号异文' } }), /不同内容/)
    await c.flush('p1')
    assert.equal(writes, before); assert.equal(sent.filter(id => id === eventId).length, 1); assert.deepEqual(inspected, [])
    assert.equal(await readFile(path.join(dir, (await readdir(dir))[0]), 'utf8'), archive)
    assert.equal((await worker.request('project.task', { projectId: 'p1', taskId: 'active-0', history: true }))!.artifacts.length, 5)
    console.log('T62 receipt', JSON.stringify({ native, bytes: recordBytes(saved), sends: 1, replayWrites: writes - before,
      receiptRecorded: !native || !!saved.events.find(e => e.id === eventId)?.nativeMail?.messageId }))
  } finally { c.stop(); await worker.deactivate(); await rm(dir, { recursive: true, force: true }) }
})

test('T62 capacity artifact IDs retain open, reveal, relink, expiry and whole-task archive behavior', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-capacity-artifacts-')), original = capacityFixture()
  const ref = { ...refs[0], path: dir }, oldFile = path.join(dir, 'old.html')
  original.ref = ref; original.tasks[0].artifacts[0].url = oldFile
  original.tasks[0].decisions = [{ id: 'pinned', question: '保留明确关联？', options: [], artifactIds: ['art-0-v2'], history: [] }]
  original.tasks[0].artifacts[2].url = path.join(dir, '..', 'outside.html')
  const host = mockHost({ storage: { 'project:p1': original as any }, results: {
    'workspace.readContext': { workspaceId: 'folder:presentation', displayName: 'Current', branch: '', terminals: [] }, 'workspace.list': { workspaces: [], truncated: false }
  } })
  let c!: ReturnType<typeof createCoordinator>
  const opened: string[] = [], revealed: string[] = []
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, { projects: async () => [ref, refs[1]],
    openArtifactPage: async (_workspace, file) => { opened.push(file) }, revealArtifact: async file => { revealed.push(file) }
  }, undefined, path.join(dir, 'exports')) } }, { host })
  const target = { projectId: 'p1', taskId: 'active-0', artifactId: 'art-0-v1' }
  const submit = async (requestId: string, task: object) => worker.request('project.agent.submit', {
    operation: 'submit', projectId: 'p1', revision: (await c.store.get('p1')).revision, requestId, task
  })
  try {
    await writeFile(oldFile, 'old result')
    let saved = await c.store.mutate('p1', 0, () => {})
    assert.deepEqual(saved.tasks[0].artifacts.map(a => a.id), ['art-0-v2', 'art-0-v5'])
    const snapshot = await worker.request('project.read', { projectId: 'p1' })
    assert.equal(snapshot.project!.tasks[0].artifacts.length, 2)
    assert.deepEqual(await worker.request('project.openArtifact', target), { opened: true })
    assert.deepEqual(await worker.request('project.openArtifactFolder', target), { opened: true })
    assert.deepEqual(opened, [await realpath(oldFile)]); assert.deepEqual(revealed, opened)
    await assert.rejects(() => worker.request('project.openArtifact', { ...target, artifactId: 'art-0-v3' }), /成果路径不属于当前项目/)
    await assert.rejects(() => worker.request('project.openArtifact', { ...target, projectId: 'p2' }), /本机成果/)
    const originalArtifact = original.tasks[0].artifacts[0]
    await assert.rejects(() => submit('immutable', { id: ' active-0 ', phase: 'ready', artifacts: [{ ...originalArtifact, url: 'https://example.com/changed' }] }), /成果编号已存在/)
    await submit('relink', { id: 'active-0', phase: 'ready', acceptance: [{ ...deliverable.acceptance[0], artifactIds: ['art-0-v1'] }],
      decisions: [{ id: 'older', question: '再关联旧成果？', artifactIds: ['art-0-v4'] }] })
    saved = await c.store.get('p1')
    assert.deepEqual(saved.tasks[0].acceptance[0].artifactIds, ['art-0-v1'])
    assert.deepEqual(saved.tasks[0].decisions.find(d => d.id === 'older')!.artifactIds, ['art-0-v4'])
    assert.ok(saved.tasks[0].artifacts.some(a => a.id === 'art-0-v1')); assert.ok(saved.tasks[0].artifacts.some(a => a.id === 'art-0-v4'))
    await submit('rename-visible', { id: 'active-1', phase: 'ready', artifacts: [{ ...original.tasks[1].artifacts[4], label: '新名称' }] })
    saved = await c.store.get('p1')
    const historicTasks = await Promise.all(saved.tasks.map(t => c.store.archive.task(saved, t.id)))
    const galleryIds = (tasks: typeof saved.tasks) => latestArtifacts(tasks).map(({ artifact }) => artifact.id)
    assert.deepEqual(galleryIds(saved.tasks), galleryIds(historicTasks as typeof saved.tasks))
    assert.ok(galleryIds(saved.tasks).includes('art-1-v4'))
    await worker.request('project.expireArtifact', { projectId: 'p1', taskId: 'active-0', artifactId: 'art-0-v3', revision: saved.revision })
    const full = (await worker.request('project.task', { projectId: 'p1', taskId: 'active-0', history: true }))!
    assert.equal(full.artifacts.find(a => a.id === 'art-0-v3')!.expired, true)
    assert.deepEqual(full.artifacts.map(a => a.id), original.tasks[0].artifacts.map(a => a.id))
    saved = await c.store.mutate('p1', undefined, p => {
      const t = p.tasks[0]; t.phase = 'completed'; t.updatedAt = '2000-01-01'; t.acceptance[0].status = 'passed'
      for (const d of t.decisions) d.answer = '通过'
      for (let i = 0; i < 20; i++) submitTask(p, { ...deliverable, id: `done-${i}`, phase: 'completed', acceptance: [] })
    })
    assert.ok(!saved.tasks.some(t => t.id === 'active-0'))
    const historic = (await worker.request('project.task', { projectId: 'p1', taskId: 'active-0', history: true }))!
    assert.deepEqual(historic.artifacts, full.artifacts)
    await worker.request('project.openArtifact', { ...target, archiveEnd: saved.archive!.end })
    await submit('reopen', { id: 'active-0', phase: 'working', artifacts: [{ id: 'art-0-v6', label: '另一名称', version: 'v6', url: 'https://example.com/v6' }],
      decisions: [{ id: 'returned', question: '再次使用原成果？', artifactIds: ['art-0-v1'] }] })
    const reopened = await c.store.get('p1')
    const task = await c.store.archive.task(reopened, 'active-0')
    assert.deepEqual(task!.artifacts.map(a => a.id), [...full.artifacts.map(a => a.id), 'art-0-v6'])
    assert.deepEqual(task!.decisions.find(d => d.id === 'returned')!.artifactIds, ['art-0-v1'])
  } finally { c.stop(); await worker.deactivate(); await rm(dir, { recursive: true, force: true }) }
})

test('T62 capacity archive and storage failures preserve committed data and skip orphan artifact batches', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentboat-capacity-failure-')), original = capacityFixture()
  const storage = projectStorage(original), blocked = path.join(dir, 'blocked')
  try {
    await writeFile(blocked, 'not a directory')
    const unavailable = new ProjectStore(storage, blocked)
    await assert.rejects(() => unavailable.mutate('p1', 0, () => {}), /归档失败/)
    assert.deepEqual(await unavailable.get('p1'), original)
    const failed = new ProjectStore({ ...storage, set: async () => { throw Error('storage offline after archive') } }, dir)
    await assert.rejects(() => failed.mutate('p1', 0, () => {}), /storage offline/)
    assert.deepEqual(await failed.get('p1'), original)
    await assert.rejects(() => failed.archive.page(original), /归档批次不存在/)
    const store = new ProjectStore(storage, dir), saved = await store.mutate('p1', 0, () => {})
    const file = path.join(dir, `project-${saved.archive!.id}.jsonl`), committed = await readFile(file, 'utf8')
    const failAgain = new ProjectStore({ ...storage, set: async () => { throw Error('storage offline again') } }, dir)
    await assert.rejects(() => failAgain.mutate('p1', saved.revision, async p => {
      for (const task of p.tasks) await failAgain.archive.restoreArtifacts(p, task)
      p.tasks[0].artifacts.find(a => a.id === 'art-0-v1')!.version = 'uncommitted'
    }), /storage offline again/)
    assert.deepEqual(await store.get('p1'), saved)
    assert.ok((await readFile(file, 'utf8')).length > committed.length)
    const next = await store.mutate('p1', saved.revision, p => {
      p.requests = Array.from({ length: 129 }, (_, i) => ({ id: String(i), fingerprint: fingerprint(i) }))
    })
    assert.equal((await store.archive.page(next)).previous!.end, saved.archive!.end)
    assert.deepEqual((await new ProjectStore(storage, dir).archive.task(next, 'active-0'))!.artifacts, original.tasks[0].artifacts)
    const below = capacityFixture(190000), ordinaryStorage = projectStorage(below)
    const ordinary = await new ProjectStore(ordinaryStorage, blocked).mutate('p1', 0, () => {})
    assert.equal(ordinary.archive, undefined); assert.deepEqual(ordinary.tasks, below.tasks)
  } finally { await rm(dir, { recursive: true, force: true }) }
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
        if (writes === 1) { assert.ok(recordBytes(value) <= 198976); assert.ok((value as any).archive) }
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
    console.log('T62 native recovery', JSON.stringify({ claimBytes: recordBytes(saved), receiptBytes: recordBytes(recovered), sends, inspections }))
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
    assert.equal(saved.archive, undefined); assert.deepEqual(saved.events, original.events)
    assert.deepEqual(saved.tasks.map(t => t.artifacts), original.tasks.map(t => t.artifacts))
    console.log('T62 old unknown mail', JSON.stringify({ before: recordBytes(original), after: recordBytes(saved), archiveIO: 0 }))
  } finally { c.stop(); await worker.deactivate(); await rm(dir, { recursive: true, force: true }) }
})
