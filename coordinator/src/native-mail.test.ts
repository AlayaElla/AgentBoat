import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { testCoordinator } from './test-runtime'
import { fresh, sourceDelivery, submitTask } from './store'
import { refs } from './fixtures'
import { OrcaRuntime } from './runtime'
import type { Delivery, Project, SourceEvent } from './model'
import type { OrcaWorkerApi } from 'orca/worker'
import { projectDeliveryBody } from './role-registry'

test('bound ordinary mail has one source, two writes and one native send across concurrent retries', async () => {
  const project = fresh(refs[0]); project.runId = 'run_project'; project.mainAgentHandle = 'orca_session_id:lead'
  const host = mockHost({ storage: { 'project:p1': project as any,
    workspace: { version: 1, revision: 0, runId: 'run_main', requests: [] } } })
  const writes: Project[] = [], sends: Delivery[] = []
  let c!: ReturnType<typeof testCoordinator>, receiptReads = 0
  const worker = await mountWorker({ default: api => {
    const storage = { ...api.storage, set: async (key: string, value: Parameters<OrcaWorkerApi['storage']['set']>[1]) => {
      if (key === 'project:p1') writes.push(structuredClone(value) as unknown as Project)
      await api.storage.set(key, value)
    } }
    c = testCoordinator({ ...api, storage }, { projects: async () => refs,
      nativeReceipt: async () => { receiptReads++; return undefined },
      send: async (run, delivery) => { assert.equal(run, project.runId); sends.push(delivery); return { messageId: 'msg_native', requestId: 'request' } } })
  } }, { host })
  const input = { projectId: 'p1', requestId: 'same', runId: 'run_main', text: '保留这段原话，请完成工作。' }
  try {
    const receipts = await Promise.all([worker.request('workspace.message.receipt', input), worker.request('workspace.message.receipt', input)])
    const saved = await c.store.get('p1'), source = saved.events[0]
    assert.equal(sends.length, 1); assert.equal(writes.length, 2); assert.equal(receiptReads, 0)
    assert.deepEqual(writes.map(p => [p.revision, p.deliveries.length, p.events.length]), [[1, 0, 1], [1, 0, 1]])
    assert.equal(source.text, input.text)
    assert.deepEqual(receipts[0].nativeMail, { sourceId: source.id, runId: project.runId, messageId: 'msg_native', requestId: 'request', uncertain: false })
    assert.deepEqual(receipts[0], receipts[1])
    assert.equal(saved.requests.length, 1)
    assert.match(sends[0].body, /来源编号：workspace-agent:/)
    assert.ok(!sends[0].body.includes('绑定成功后'))
    await assert.rejects(() => worker.request('workspace.message.receipt', { ...input, text: '其他正文' }), /不同内容/)
    await worker.request('project.agent.submit', { operation: 'submit', projectId: 'p1', revision: saved.revision, requestId: 'task',
      task: { id: 'original', title: '原任务', goal: input.text, phase: 'working', sourceIds: [source.id] } })
    const afterSubmit = await c.store.get('p1')
    assert.equal(afterSubmit.events.some(e => e.id === source.id), false)
    assert.deepEqual(afterSubmit.tasks[0].sourceIds, [])
    await c.start(); await c.flush('p1')
    assert.equal(sends.length, 1)
    console.log('native ordinary cost', JSON.stringify({ sends: sends.length, sourceWrites: 2, outboxRows: saved.deliveries.length,
      nativeBodyBytes: Buffer.byteLength(sends[0].body), previousBodyBytes: Buffer.byteLength(projectDeliveryBody(sends[0].body)),
      retainedSourceBytes: Buffer.byteLength(JSON.stringify(source)) }))
  } finally { c.stop(); await worker.deactivate() }
})

test('unknown native mail is only inspected across restart and lead replacement, never resent', async () => {
  const project = fresh(refs[0]); project.runId = 'run_original'; project.mainAgentHandle = 'orca_session_id:lead'
  const host = mockHost({ storage: { 'project:p1': project as any,
    workspace: { version: 1, revision: 0, runId: 'run_main', requests: [] } } })
  const runs: string[] = [], inspected: string[] = []
  let proof = false, c!: ReturnType<typeof testCoordinator>
  const input = { projectId: 'p1', requestId: 'unknown', runId: 'run_main', text: '原话保留到原任务' }
  const worker = await mountWorker({ default: api => { c = testCoordinator(api, { projects: async () => refs,
    send: async (run, delivery, native) => { runs.push(run); assert.equal(native, true)
      if (delivery.body.includes('后续新请求')) return { messageId: 'msg_new' }
      throw Object.assign(Error('timeout'), { requestId: '12345678-1234-1234-1234-123456789abc' }) },
    nativeReceipt: async (run, delivery) => { inspected.push(run); assert.match(delivery.body, /关联任务：待判断/); return proof ? { messageId: 'msg_verified' } : undefined },
  }) } }, { host })
  try {
    const initial = await worker.request('workspace.message.receipt', input)
    assert.equal(initial.nativeMail?.uncertain, true)
    assert.equal(initial.nativeMail?.requestId, '12345678-1234-1234-1234-123456789abc')
    await c.start(); await c.flush('p1')
    await worker.request('workspace.message.receipt', input)
    const source = (await c.store.get('p1')).events[0]
    await c.store.mutate('p1', undefined, p => {
      const { nativeMail, ...ordinary } = source
      for (let i = 0; i < 30; i++) p.events.push({ ...ordinary, id: 'later-' + i, sourceId: 'later-' + i,
        receivedAt: new Date(Date.now() + i + 1000).toISOString() })
    })
    assert.equal(Object.hasOwn(await c.store.get('p1'), 'archive'), false)
    assert.ok((await c.store.get('p1')).events.some(e => e.id === source.id && e.nativeMail))
    await c.store.mutate('p1', undefined, p => {
      p.runId = 'run_replacement'; p.mainAgentHandle = 'orca_session_id:new'
      submitTask(p, { id: 'original', title: '原任务', goal: input.text, phase: 'working', sourceIds: [source.id] })
    })
    proof = true
    const found = await worker.request('workspace.message.receipt', input)
    assert.deepEqual(runs, ['run_original'])
    assert.deepEqual(inspected, ['run_original', 'run_original'])
    assert.equal(found.nativeMail?.messageId, 'msg_verified')
    assert.equal(found.nativeMail?.runId, 'run_original')
    assert.equal(found.project.runId, 'run_replacement')
    assert.equal((await c.store.get('p1')).deliveries.length, 0)
    await c.store.mutate('p1', undefined, p => {
      p.events.push({ ...source, id: 'other-unknown', sourceId: 'other-unknown' })
      p.deliveries.push({ id: 'old-unknown', state: 'uncertain', targetRunId: p.runId, subject: '旧消息不明', body: '旧原话' })
    })
    const later = await worker.request('workspace.message.receipt', { ...input, requestId: 'new', text: '后续新请求' })
    assert.equal(later.nativeMail?.messageId, 'msg_new')
    assert.deepEqual(runs, ['run_original', 'run_replacement'])
    assert.equal((await c.store.get('p1')).deliveries.length, 1)
  } finally { c.stop(); await worker.deactivate() }
})

test('legacy in-flight mail and unbound projects keep their original queue', async () => {
  const project = fresh(refs[0]); project.runId = 'run_project'; project.mainAgentHandle = 'orca_session_id:lead'
  project.deliveries.push({ id: 'old', targetRunId: project.runId, state: 'sending', subject: '旧转话', body: '旧原话' })
  let c!: ReturnType<typeof testCoordinator>
  const sent: string[] = []
  const worker = await mountWorker({ default: api => { c = testCoordinator(api, { projects: async () => refs,
    nativeReceipt: async () => { throw Error('legacy must not query native receipts') },
    send: async (_run, delivery) => { sent.push(delivery.id); return {} },
  }) } }, { host: mockHost({ storage: { 'project:p1': project as any,
    workspace: { version: 1, revision: 0, runId: 'run_main', requests: [] } } }) })
  try {
    const input = { projectId: 'p1', requestId: 'new', runId: 'run_main', text: '新原话' }
    await worker.request('workspace.message.receipt', input); await c.flush('p1')
    const saved = await c.store.get('p1')
    assert.equal(saved.events[0].nativeMail, undefined)
    assert.equal(saved.deliveries[0].state, 'sending')
    assert.deepEqual(sent, [saved.events[0].id])
    const unbound = await worker.request('workspace.message.receipt', { ...input, projectId: 'p2' })
    assert.ok(unbound.queued)
    await c.flush('p2')
    assert.equal((await c.store.get('p2')).deliveries[0].state, 'pending')
    assert.equal(sent.length, 1)
  } finally { c.stop(); await worker.deactivate() }
})

test('native receipts verify sender, Run, recipient, thread and exact body without retrying', async () => {
  const runtime = new OrcaRuntime(async () => 'unused')
  const event: SourceEvent = { id: 'workspace-agent:source', source: 'workspace-agent', sourceId: 'request', threadId: 'thread',
    chatId: '', senderId: 'run_main', receivedAt: new Date().toISOString(), text: '完整原话', nativeMail: { runId: 'run_project' } }
  const delivery = sourceDelivery(fresh(refs[0]), event)
  const message = { id: 'msg_native', from_handle: 'plugin:alayaella.agentboat', to_handle: 'run:run_project', run_id: 'run_project',
    thread_id: delivery.id, subject: '【项目协作】' + delivery.subject, body: delivery.body, type: 'handoff' }
  const commands: string[][] = []; let messages: any[] = [message], returned: any = message
  ;(runtime as any).call = async (args: string[]) => { commands.push(args); return args[1] === 'inbox' ? { messages } : { message: returned, mutation: { requestId: 'native-request' } } }
  assert.deepEqual(await runtime.send('run_project', delivery, true), { messageId: message.id, requestId: 'native-request' })
  assert.ok(commands[0].includes('--thread-id')); assert.ok(commands[0].includes('handoff'))
  assert.deepEqual(await runtime.nativeReceipt('run_project', delivery), { messageId: message.id })
  assert.deepEqual(commands.at(-1)!.slice(0, 4), ['orchestration', 'inbox', '--terminal', 'run:run_project'])
  for (const changed of [{ from_handle: 'plugin:other' }, { to_handle: 'run:other' }, { thread_id: 'other' }, { body: '截断原话' }, { type: 'status' }]) {
    messages = [{ ...message, ...changed }]
    assert.equal(await runtime.nativeReceipt('run_project', delivery), undefined)
  }
  messages = [message, { ...message, id: 'msg_duplicate' }]
  assert.equal(await runtime.nativeReceipt('run_project', delivery), undefined)
  messages = []
  assert.equal(await runtime.nativeReceipt('run_project', delivery), undefined)
  messages = [{ ...message, created_at: '2026-12-03 07:00:00', read: false }]
  assert.deepEqual((await runtime.mail('run_project')).waiting, [{ at: Date.parse('2026-12-03T07:00:00Z'), title: message.subject }])
  messages[0].read = true
  assert.equal((await runtime.mail('run_project')).waiting.length, 0)
  returned = { ...message, to_handle: 'run:other' }
  await assert.rejects(() => runtime.send('run_project', delivery, true), /回执待核对/)
  assert.equal(commands.filter(args => args[1] === 'send').length, 2)
  assert.deepEqual(await runtime.send('run_project', delivery), { requestId: 'native-request' })
  assert.ok(!commands.at(-1)!.includes('--thread-id'))
  assert.ok(commands.at(-1)!.includes('status'))
})
