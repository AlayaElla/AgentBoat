import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { testCoordinator } from './test-runtime'
import { fresh, fingerprint, ProjectStore, submitTask, submittedReports } from './store'
import { refs } from './fixtures'
import { projectSubmissions, reportSubmitted, workerReport } from '../scripts/worker-reports.mjs'
import { cliBridge, installedRequest } from '../scripts/cli-bridge.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const a = { runId: 'run_project', taskId: 'task_a', dispatchId: 'dispatch_a', agent: 'codex' }
const b = { ...a, taskId: 'task_b', dispatchId: 'dispatch_b' }
const report = (at: string, execution = a) => workerReport({ id: 'msg_' + execution.dispatchId + at, type: 'worker_done', run_id: execution.runId,
  created_at: at, payload: execution })!
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

test('same-task progress freezes legacy proof and only explicit executions confirm later reports', () => {
  const p = fresh(refs[0])
  submitTask(p, { id: 'work', title: '并行任务', goal: '复现', phase: 'working', executions: [a, b] })
  const old = '2020-01-01T00:00:00Z'
  p.tasks[0].submittedAt = old
  for (const e of p.tasks[0].executions) delete e.submittedAt
  const oldReport = report('2019-12-31T23:59:00Z'), newReport = report('2020-01-01T00:01:00Z')
  const submitted = (r = newReport) => projectSubmissions(p).some(s => reportSubmitted(r, s))
  assert.ok(submitted(oldReport)); assert.ok(!submitted())
  submitTask(p, { id: 'work', phase: 'working', progress: 'B 仍在执行' })
  assert.ok(submitted(oldReport)); assert.ok(!submitted())
  assert.deepEqual(p.tasks[0].executions.map(e => e.submittedAt), [old, old])
  submitTask(p, { id: 'work', phase: 'working', progress: '已核对 A 回报', executions: [{ ...a, submittedAt: '2999-01-01' }] })
  assert.ok(submitted()); assert.ok(!submitted(report('2020-01-01T00:01:00Z', b)))
  assert.notEqual(p.tasks[0].executions[0].submittedAt, '2999-01-01')
  for (const identity of [{ ...a, runId: 'other' }, { ...a, taskId: 'other' }, { ...a, dispatchId: 'other' }])
    assert.ok(!submitted(report('2020-01-01T00:01:00Z', identity)))
  assert.throws(() => submitTask(p, { id: 'work', phase: 'working', executions: [{ ...a, taskId: 'other' }] }), /身份不能更改/)
  const unverified = structuredClone(p)
  delete unverified.tasks[0].submittedAt
  for (const e of unverified.tasks[0].executions) delete e.submittedAt
  submitTask(unverified, { id: 'work', phase: 'working', progress: '缺时间旧记录' })
  assert.ok(!projectSubmissions(unverified).some(s => reportSubmitted(oldReport, s)))
})

test('short submit receipts retain original proof across progress, cleanup and retry; decision replies read one saved answer', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'agentboat-submission-')), originalProfile = process.env.ORCA_USER_DATA_PATH
  process.env.ORCA_USER_DATA_PATH = directory
  const p = fresh(refs[0]), caller = 'orca_session_id:lead'
  p.runId = a.runId; p.mainAgentHandle = caller
  for (let i = 0; i < 10; i++) submitTask(p, { id: i ? `noise${i}` : 'work', title: '任务' + i,
    goal: 'n'.repeat(14000), phase: 'working', executions: i ? [] : [a, b] })
  const decision = { id: 'direction', question: '选路线', options: ['甲', '乙'], answer: '乙',
    history: Array.from({ length: 10 }, (_, i) => ({ at: '2020-01-01', revision: i + 1, result: '乙', note: '备注' + i })),
    orcaQuestions: [{ id: 'msg_question', runId: p.runId, from: 'dispatch:' + a.dispatchId }] }
  p.tasks[0].decisions.push(decision)
  const host = mockHost({ storage: { 'project:p1': p as any } })
  let c!: ReturnType<typeof testCoordinator>, bridge!: ReturnType<typeof cliBridge>, storage!: ConstructorParameters<typeof ProjectStore>[0]
  const worker = await mountWorker({ default: api => {
    storage = api.storage; bridge = cliBridge(api)
    c = testCoordinator(bridge.api, { projects: async () => refs, runBinding: async () => ({ owner: caller, generation: 1 }) }, undefined, directory)
  } }, { host })
  const input = { operation: 'submit' as const, projectId: 'p1', revision: 0, requestId: 'confirm-a',
    task: { id: 'work', phase: 'working', progress: '已核对 A', executions: [a] } }
  try {
    await bridge.start()
    const full = await installedRequest('project.agent.read', { projectId: 'p1', full: true })
    const first = await installedRequest('project.agent.submit', input)
    assert.equal(first.ok, true)
    const saved = first.result.result, proof = saved.project.requests[0]
    assert.equal(proof.fingerprint, fingerprint(input))
    assert.deepEqual(saved.submitted.executions.map((e: typeof a) => e.dispatchId), [a.dispatchId])
    assert.equal(saved.project.tasks, undefined)
    assert.ok(bytes(first) < 2500)
    console.log('submit bridge bytes', JSON.stringify({ tasks: 10, before: bytes(full), after: bytes(first) }))
    const r = report('2020-01-01T00:01:00Z')
    const bReport = report(new Date(Date.parse(saved.submitted.submittedAt) + 1).toISOString(), b)
    const laterA = report(new Date(Date.parse(saved.submitted.submittedAt) + 1).toISOString())
    await worker.request('project.agent.submit', { ...input, revision: 1, requestId: 'progress-b', task: { id: 'work', phase: 'working', progress: 'B 仍在执行' } })
    const after = await c.store.get('p1')
    assert.ok(submittedReports(after, [r]).has(r.id))
    assert.ok(!submittedReports(after, [bReport]).has(bReport.id))
    assert.ok(!submittedReports(after, [laterA]).has(laterA.id))
    assert.deepEqual((await installedRequest('project.agent.submit', input)).result.result, saved)
    await assert.rejects(() => worker.request('project.agent.submit', { ...input, task: { ...input.task, progress: '换正文' } }), /不同内容/)
    await assert.rejects(() => worker.request('project.agent.submit', { ...input, requestId: 'stale' }), /项目已更新/)
    // Unreplied decision with orcaQuestions survived both executions-only and progressOnly submits without manual re-push.
    const replyInput = { projectId: 'p1', taskId: 'work', decisionId: 'direction', runId: p.runId, caller }
    const answer = await installedRequest('project.decisionReply', replyInput)
    assert.equal(answer.ok, true)
    assert.deepEqual(answer.result.result.decision.id, decision.id)
    assert.equal(answer.result.result.decision.answer, decision.answer)
    assert.deepEqual(answer.result.result.decision.orcaQuestions, decision.orcaQuestions)
    assert.equal(answer.result.result.project, undefined)
    assert.ok(bytes(answer) < 1000)
    console.log('decision reply bridge bytes', JSON.stringify({ before: bytes(full), after: bytes(answer) }))
    await assert.rejects(() => worker.request('project.decisionReply', { ...replyInput, caller: 'orca_session_id:other' }), /当前绑定/)
    await assert.rejects(() => worker.request('project.decisionReply', { ...replyInput, runId: 'other' }), /当前绑定/)
    await c.store.mutate('p1', undefined, project => {
      for (let i = 0; i < 40; i++) project.requests.push({ id: 'filler' + i, fingerprint: fingerprint(i) })
      for (let i = 0; i < 21; i++) {
        submitTask(project, { id: 'done' + i, title: '结束', goal: '夹具', phase: 'completed' })
        project.tasks.at(-1)!.updatedAt = '2999-01-01'
      }
    })
    const restarted = new ProjectStore(storage, directory), archived = await restarted.get('p1')
    assert.equal(Object.hasOwn(archived, 'archive'), false)
    assert.ok(archived.tasks.some(t => t.id === 'work'))
    // Only the latest 1 completed task is retained alongside active tasks.
    assert.equal(archived.tasks.filter(t => t.id.startsWith('done')).length, 1)
    assert.deepEqual(archived.requests.find(r => r.id === input.requestId), { ...proof, submission: saved.submitted })
    assert.ok(submittedReports(archived, [r]).has(r.id))
    assert.ok(!submittedReports(archived, [bReport]).has(bReport.id))
    await restarted.mutate('p1', 0, () => { throw Error('must not run twice') }, { id: input.requestId, input })
    assert.deepEqual((await installedRequest('project.agent.submit', input)).result.result, saved)
    assert.equal((await worker.request('project.decisionReply', replyInput)).decision.answer, decision.answer)
    const legacy = { ...input, requestId: 'legacy', revision: 0 }
    await c.store.mutate('p1', undefined, project => { project.requests.push({ id: 'legacy', fingerprint: fingerprint(legacy) }) })
    await assert.rejects(() => worker.request('project.agent.submit', legacy), /旧提交缺少本次回执/)
    assert.ok((await c.store.get('p1')).requests.some(r => r.id === 'legacy'))
  } finally {
    bridge.stop(); c.stop(); await worker.deactivate()
    if (originalProfile === undefined) delete process.env.ORCA_USER_DATA_PATH
    else process.env.ORCA_USER_DATA_PATH = originalProfile
    await rm(directory, { recursive: true, force: true })
  }
})

test('retained request submission receipts survive completed task eviction and early-timestamp completion submits', async () => {
  const p = fresh(refs[0])
  p.runId = 'run_project'
  const host = mockHost({ storage: { 'project:p1': p as any } })
  let c!: ReturnType<typeof testCoordinator>
  const worker = await mountWorker({ default: api => { c = testCoordinator(api, { projects: async () => refs }) } }, { host })
  try {
    const t1Input = { operation: 'submit' as const, projectId: 'p1', revision: 0, requestId: 'complete-t1',
      task: { id: 't1', title: '任务1', goal: '目标1', phase: 'completed' } }
    const first = await worker.request('project.agent.submit', t1Input)
    const rev1 = (await c.store.get('p1')).revision
    await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: rev1, requestId: 'complete-t2',
      task: { id: 't2', title: '任务2', goal: '目标2', phase: 'completed' } })
    // t1 was evicted from p.tasks by t2, yet retrying complete-t1 must still return its original submission receipt.
    assert.equal((await c.store.get('p1')).tasks.some(t => t.id === 't1'), false)
    assert.deepEqual(await worker.request('project.agent.submit', t1Input), first)

    // Even when an existing completed task has a far-future timestamp so a newly completed task is evicted immediately on commit,
    // its submission receipt is preserved and the submit succeeds cleanly.
    await c.store.mutate('p1', undefined, row => {
      const t2 = row.tasks.find(t => t.id === 't2')!
      t2.updatedAt = '2999-01-01T00:00:00.000Z'
      t2.submittedAt = '2999-01-01T00:00:00.000Z'
    })
    const rev3 = (await c.store.get('p1')).revision
    const early = await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: rev3, requestId: 'complete-t3',
      task: { id: 't3', title: '早时间戳任务', goal: '目标3', phase: 'completed' } })
    assert.equal(early.submitted.id, 't3')
    assert.equal((await c.store.get('p1')).tasks.some(t => t.id === 't3'), false)
  } finally { c.stop(); await worker.deactivate() }
})
