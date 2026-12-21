import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { assert, test, mockHost, mountWorker } from 'orca/testing'
import path from 'node:path'
import os from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { test as timedTest } from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile, truncate, symlink } from 'node:fs/promises'
import { artifactChunkBytes, fileChunkBytes, LinkFiles, maxLinkFileBytes, readContainedFile } from './link-files'
import type { OrcaWorkerApi } from 'orca/worker'
import type { ArtifactProgress } from './link-artifacts'
import { WorkspaceLinks, endpoint, invitationHost, report } from './links'
import { roleReminder } from './role-registry'
import { deliverable, refs, sample } from './fixtures'
import { fingerprint, fresh, submitTask, type FeedbackItem } from './store'
import { groupedAttention, taskAttention, type LiveAgent } from './model'
import { testCoordinator as createCoordinator, testFiles } from './test-runtime'

async function instance(name: string, configured = true, chooseHost = () => '127.0.0.1', files = testFiles()) {
  const storage = new Map<string, any>(), secrets = new Map<string, string>()
  const workspaces: { id: string; projectId: string; hostId: string; path: string }[] = []
  const logs: string[] = [], progress: ArtifactProgress[] = []
  const api = { log: (line: string) => logs.push(line), panels: { post: (_: string, value: ArtifactProgress) => { progress.push(value) } },
    host: { call: async (method: string) => { assert.equal(method, 'workspace.list'); return { workspaces, truncated: false } } },
    storage: { get: async (k: string) => structuredClone(storage.get(k) ?? null), set: async (k: string, v: any) => { storage.set(k, structuredClone(v)) } },
    secrets: { get: async (k: string) => secrets.get(k) ?? null, set: async (k: string, v: string) => { secrets.set(k, v) }, delete: async (k: string) => { secrets.delete(k) } } }
  const projects = structuredClone([sample().project!, fresh(refs[1])])
  projects[0].ref.name = name + ' private project'
  const counts = { projects: 0, changes: 0 }
  const create = () => new WorkspaceLinks(api as unknown as OrcaWorkerApi, async () => { counts.projects++; return projects }, () => { counts.changes++ }, chooseHost, undefined, undefined, files)
  const links = create()
  if (configured) {
    const initial = await links.snapshot()
    await links.configure({ revision: initial.revision, name, enabled: true, host: '127.0.0.1', port: 0, publicUrl: '', tls: false })
  }
  return { links, storage, secrets, api, projects, create, logs, progress, counts, workspaces }
}
const unreadableSecret = async () => { throw Error('failed to decrypt stored secret') }
async function until(check: () => boolean | Promise<boolean>) {
  const end = performance.now() + 4000
  while (!await check()) { assert.ok(performance.now() < end, 'timed out waiting for link'); await delay(10) }
}
async function post(url: string, route: string, body: any, token = '') {
  const r = await fetch(url + route, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Connection: 'close' }, body: JSON.stringify(body) })
  await r.text(); return r.status
}

test('multi-MiB feedback travels in both sync directions with Markdown intact and rejects totals above 50 MiB', async () => {
  const details = '## 核对\n\n- 打开网页\n- 查看 `标题`', question = '选择方案\n\n- 甲\n- 乙'
  const progress = '## 当前进度\n\n- 已完成\n- 待确认', note = '## 意见\n\n- 第一行\n- 第二行'
  async function side(name: string) {
    const p = fresh(refs[0])
    p.runId = 'run_fixture'
    submitTask(p, { ...deliverable, acceptance: [{ ...deliverable.acceptance[0], details }] })
    submitTask(p, { id: 'wait', title: '待确认', goal: '选择', phase: 'blocked', progress, decisions: [{ id: 'choice', question, options: ['甲', '乙'] }] })
    const host = mockHost({ storage: { 'project:p1': p as any } })
    let c!: ReturnType<typeof createCoordinator>
    const worker = await mountWorker({ default: api => { c = createCoordinator(api, { projects: async () => refs }) } }, { host })
    await c.links.rename({ revision: (await c.links.snapshot()).revision, name })
    await c.links.start()
    return { c, worker }
  }
  const a = await side('发送方'), b = await side('接收方')
  try {
    const { id } = (await b.c.links.join((await a.c.links.invite()).invitation!.code)).peers[0]
    for (const { c } of [a, b])
      await c.links.share({ id, revision: (await c.links.snapshot()).revision, scope: 'details', projectIds: ['p1'], delegateFeedback: true })
    await b.c.links.refresh()
    const bytes = Buffer.alloc(2 * 1024 ** 2 + 17, 0xab)
    const file = { id: randomUUID(), name: '反馈.bin', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
    for (const [sender, receiver] of [[b, a], [a, b]]) {
      const shared = (await sender.c.links.snapshot()).peers[0].report!.projects[0].feedback!
      const [review, blocked] = shared.tasks, check = review.acceptance[0]
      assert.deepEqual([check.details, blocked.decisions[0].question, blocked.progress], [details, question, progress])
      const target = { taskId: review.id, itemId: check.id, itemRevision: check.revision, fingerprint: check.fingerprint }
      const item: FeedbackItem = { ...target, kind: 'acceptance', result: 'passed', note, attachments: [file] }
      const request = { projectId: 'p1', revision: shared.revision, requestId: randomUUID(), items: [item] }
      const oversized = { ...request, requestId: randomUUID(), items: [{ ...item, attachments: [file,
        { ...file, id: randomUUID(), size: 50 * 1024 ** 2 - file.size + 1 }] }] }
      assert.match((await sender.worker.request('workspace.linkFeedback', { id, ...oversized })).reason!, /总计最多 50 MiB/)
      const rejected = await sender.c.links.submitFeedback(id, oversized, async () => ({}))
      assert.equal(rejected.state, 'rejected')
      assert.match(rejected.reason!, /总计最多 50 MiB/)
      for (let offset = 0; offset < bytes.length; offset += fileChunkBytes)
        await sender.worker.request('panel.feedbackFile', { ...target, projectId: JSON.stringify([id, 'p1']), file, offset,
          data: bytes.subarray(offset, offset + fileChunkBytes).toString('base64') })
      assert.equal((await sender.worker.request('workspace.linkFeedback', { id, ...request })).state, 'submitted')
      assert.equal((await receiver.c.store.get('p1')).tasks[0].acceptance[0].history[0].note, note)
      const hash = createHash('sha256')
      for (let offset = 0; offset < bytes.length; offset += fileChunkBytes) {
        const chunk = await receiver.worker.request('project.feedbackFile', { ...target, projectId: 'p1', attachmentId: file.id, offset })
        assert.ok(typeof chunk === 'string')
        hash.update(chunk, 'base64')
      }
      assert.equal(hash.digest('hex'), file.sha256)
    }
  } finally { a.c.stop(); b.c.stop(); await a.worker.deactivate(); await b.worker.deactivate() }
})

test('delegated feedback applies once in both directions and rechecks sharing on every request', async () => {
  async function open(name: string) {
    const project = sample().project!
    project.tasks[0].artifacts.push({ id: 'local', label: '本机设计稿', version: 'v1', url: '/private/design.md' })
    project.tasks[0].acceptance[0].artifactIds.push('local')
    const second = { ...structuredClone(project), ref: refs[1] }
    const hidden = { ...fresh({ ...refs[1], id: 'hidden' }), hidden: true }
    const host = mockHost({ storage: { 'project:p1': project as any, 'project:p2': second as any, 'project:hidden': hidden as any,
      workspace: { version: 1, revision: 1, runId: `workspace-${name}`, requests: [] } }, results: {
      'workspace.readContext': { workspaceId: 'bot-chat', displayName: 'Bot', branch: '', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'local-wt', kind: 'worktree', name: 'Local', path: refs[0].path, branch: 'main', hostId: 'local' }], truncated: false }
    } })
    const notices: [string, string][] = [], browsed: string[] = []
    let c!: ReturnType<typeof createCoordinator>
    const worker = await mountWorker({ default: api => { c = createCoordinator(api, { projects: async () => [...refs, hidden.ref],
      openArtifactExternally: async file => { browsed.push(file) },
      send: async (run, item) => { notices.push([run, item.body]); return {} } }) } }, { host })
    await c.links.rename({ revision: (await c.links.snapshot()).revision, name })
    await c.links.start()
    return { c, worker, notices, browsed, project }
  }
  const a = await open('甲工作间'), b = await open('乙工作间')
  let resumeReports = () => {}
  const { project } = a, [review, decision] = project.tasks, check = review.acceptance[0], d = decision.decisions[0]
  const note = '按报告里的建议开始修改'
  const items: FeedbackItem[] = [{ taskId: review.id, kind: 'acceptance', itemId: check.id, itemRevision: check.revision, fingerprint: check.fingerprint, result: 'passed', note },
    { taskId: decision.id, kind: 'decision', itemId: d.id, fingerprint: fingerprint([d.question, d.options]), answer: d.options[0] },
    { taskId: decision.id, kind: 'blocked', itemId: decision.id, itemRevision: decision.blockedRevision, note: '已经做好了' }]
  try {
    const invitation = await a.c.links.invite(), { id } = (await b.c.links.join(invitation.invitation!.code)).peers[0]
    const share = async (side: typeof a, delegateFeedback: boolean, scope = 'details', projectIds = ['p1', 'hidden']) =>
      side.c.links.share({ id, revision: (await side.c.links.snapshot()).revision, scope, projectIds, delegateFeedback })
    const request = { projectId: 'p1', revision: project.revision, requestId: 'one', items }
    const send = (side: typeof a, input = request) => side.worker.request('workspace.linkFeedback', { id, ...input })
    await share(a, false)
    assert.equal((await b.c.links.refresh()).peers[0].report?.projects[0].feedback, undefined)
    assert.match((await send(b)).reason!, /未允许/)
    await assert.rejects(() => share(a, true, 'summary'), /含任务详情/)
    await share(a, true)
    const outgoing = report([project], { scope: 'details', allProjects: true, projectIds: [], delegateFeedback: true }, 'local', '测试')
    assert.ok(!Object.hasOwn(outgoing.projects[0].feedback!.tasks[1], 'blockedStatus'))
    await b.c.links.refresh()
    const shared = (await b.worker.request('workspace.overview')).links!.peers[0].report!.projects
    assert.deepEqual(shared.map(p => p.id), ['p1'])
    assert.deepEqual(shared[0].feedback?.tasks[1].decisions[0].options, d.options)
    assert.equal(Object.hasOwn(shared[0].feedback!.tasks[1].decisions[0], 'artifactIds'), false)
    assert.equal(shared[0].feedback?.tasks[1].blockedRevision, decision.blockedRevision)
    assert.ok(!Object.hasOwn(shared[0].feedback!.tasks[1], 'blockedStatus'))
    assert.equal(shared[0].feedback?.tasks[1].progress, decision.goal)
    assert.equal(shared[0].feedback?.tasks[0].acceptance[0].fingerprint, check.fingerprint)
    assert.equal(shared[0].feedback?.tasks[0].acceptance[0].revision, check.revision)
    assert.deepEqual(shared[0].feedback?.tasks[0].artifacts.map(x => [x.label, x.url]), [['首页预览', 'https://example.com/preview'], ['本机设计稿', '']])
    assert.deepEqual(shared[0].feedback?.tasks[0].artifacts.map(x => x.kind), [undefined, 'document'])
    assert.equal(JSON.stringify(outgoing).includes('/private/design.md'), false)
    assert.equal(shared[0].feedback?.tasks[0].artifacts[0].registeredAt, review.artifacts[0].registeredAt)
    const browserRef = { projectId: 'p1', taskId: review.id, artifactId: review.artifacts[0].id }
    assert.equal(await b.c.links.browserArtifact(id, browserRef), 'https://example.com/preview')
    assert.deepEqual(await b.worker.request('project.openArtifact', { connectionId: id, ...browserRef }), { opened: true })
    assert.deepEqual(b.browsed.splice(0), ['https://example.com/preview'])
    await assert.rejects(() => b.c.links.browserArtifact(id, { ...browserRef, projectId: 'p2' }), /未开放/)
    a.c.links.stop()
    const offline = (await b.c.links.refresh()).peers[0]
    assert.equal(offline.status, 'offline')
    assert.equal(offline.offlineFeedback?.[0].feedback?.tasks.length, 2)
    await assert.rejects(() => send(b), /离线/)
    await a.c.links.start()
    await b.c.links.refresh()
    for (const projectId of ['hidden', 'p2']) assert.match((await send(b, { ...request, projectId })).reason!, /未开放或已隐藏/)
    assert.match((await send(b, { ...request, items: [items[0], { ...items[1], fingerprint: 'stale' }] })).reason!, /问题内容已更新/)
    assert.equal((await a.c.store.get('p1')).tasks[0].acceptance[0].status, 'pending')
    const contents = Buffer.from('两个工作间间的验收附件')
    const file = { id: randomUUID(), name: '反馈.txt', size: contents.length, sha256: createHash('sha256').update(contents).digest('hex') }
    const decisionFile = { ...file, id: randomUUID(), name: '决定反馈.txt' }
    const remoteTarget = { projectId: JSON.stringify([id, 'p1']), taskId: review.id, itemId: check.id, itemRevision: check.revision, fingerprint: check.fingerprint }
    const decisionTarget = { ...remoteTarget, kind: 'decision' as const, taskId: decision.id, itemId: d.id, itemRevision: 1,
      presentationRevision: d.presentationRevision, fingerprint: items[1].fingerprint! }
    assert.equal(shared[0].feedback!.tasks[1].decisions[0].presentationRevision, d.presentationRevision)
    await b.worker.request('panel.feedbackFile', { ...remoteTarget, file, offset: 0, data: contents.toString('base64') })
    await b.worker.request('panel.feedbackFile', { ...decisionTarget, file: decisionFile, offset: 0, data: contents.toString('base64') })
    const attached = { ...request, items: [{ ...items[0], attachments: [file] },
      { ...items[1], itemRevision: 1, presentationRevision: d.presentationRevision, attachments: [decisionFile] }, items[2]] }
    assert.match((await send(b, { ...attached, projectId: 'p2' })).reason!, /未开放/)
    assert.match((await send(b, { ...attached, items: [{ ...items[0], attachments: [{ ...file, size: 50 * 1024 ** 2 + 1 }] }] })).reason!, /50 MiB/)
    assert.equal((await a.c.store.get('p1')).tasks[0].acceptance[0].status, 'pending')
    const receiver = a.c.links as any, receive = receiver.receiveFeedback.bind(receiver)
    let attachedPackets = 0
    receiver.receiveFeedback = (peer: unknown, exchange: any) => {
      if (exchange?.attachmentRequest) {
        assert.equal(exchange.request, undefined)
        assert.deepEqual(exchange.attachmentRequest, { request: attached, data: { [file.id]: contents.toString('base64'), [decisionFile.id]: contents.toString('base64') } })
        attachedPackets++
      }
      return receive(peer, exchange)
    }
    const mutate = a.c.store.mutate.bind(a.c.store)
    a.c.store.mutate = async (...args) => {
      const saved = await mutate(...args)
      a.c.store.mutate = mutate
      throw Error(`lost receipt for revision ${saved.revision}`)
    }
    assert.equal((await send(b, attached)).state, 'uncertain')
    assert.equal((await a.c.store.get('p1')).tasks[0].acceptance[0].status, 'passed')
    const updated = (await b.c.links.refresh()).peers[0].report!.projects[0].feedback!.tasks[0]
    assert.equal(updated.blockedStatus, 'replied')
    const joinerStarted = performance.now()
    const receipt = await send(b, attached)
    assert.deepEqual(receipt, { state:'submitted', requestId: request.requestId, fingerprint: fingerprint(attached) })
    const joinerMs = performance.now() - joinerStarted
    assert.equal((await send(b, attached)).state, 'submitted')
    await a.c.flush('p1')
    const savedCheck = (await a.c.store.get('p1')).tasks[0].acceptance[0]
    assert.equal(savedCheck.status, 'passed')
    assert.equal(attachedPackets, 3)
    assert.deepEqual(savedCheck.history.map(h => [h.result, h.revision, h.note]), [['passed', 1, note]])
    assert.deepEqual(savedCheck.history[0].attachments, [file])
    const receivedFile = { projectId: 'p1', taskId: review.id, itemId: check.id, itemRevision: check.revision, attachmentId: file.id }
    assert.equal(await a.worker.request('project.feedbackFile', { ...receivedFile, offset: 0 }), contents.toString('base64'))
    assert.equal(await a.worker.request('project.feedbackFile', { projectId: 'p1', taskId: decision.id, kind: 'decision',
      itemId: d.id, itemRevision: 1, attachmentId: decisionFile.id, offset: 0 }), contents.toString('base64'))
    await assert.rejects(() => b.worker.request('project.feedbackFile', receivedFile), /不属于指定/)
    assert.equal((await a.c.store.get('p1')).tasks[1].decisions[0].history[0].source, '主人在工作间 乙工作间 提交')
    const replies = (await a.c.store.get('p1')).events
    assert.deepEqual(replies.map(e => [e.text, e.taskId, e.senderId]), [['已经做好了', decision.id, '主人在工作间 乙工作间 提交']])
    assert.deepEqual(a.notices.map(([run]) => run), ['run_example'])
    assert.ok(a.notices.every(([, body]) => body.includes('主人在工作间 乙工作间 提交')))
    const projectNotice = a.notices.find(([run]) => run === 'run_example')![1]
    assert.ok(projectNotice.includes(`[项目 p1 / 任务 ${review.id}]\n${review.title}\n${check.title}\n验收通过\n通过留言：${note}`))
    assert.ok(!projectNotice.includes(roleReminder.project))
    assert.ok((await a.c.store.get('p1')).deliveries.every(d => !d.body.includes('你是工作间管理员') && !d.body.includes('你是项目管理员')))

    // The inviter has no endpoint for the joiner; its request rides the existing long poll.
    await share(b, true, 'details', ['p1', 'p2'])
    assert.equal((await a.c.links.snapshot()).peers[0].endpoint, '')
    const listener = a.c.links as any, dialer = b.c.links as any
    const until = async (condition: () => boolean | Promise<boolean>) => {
      const deadline = Date.now() + 3000
      while (!await condition()) { assert.ok(Date.now() < deadline, 'timed out waiting for link update'); await delay(10) }
    }
    await until(() => listener.waiters.has(id) && !dialer.syncing.has(id))
    let watcherReports = 0
    const dialerSync = dialer.sync.bind(dialer)
    dialer.sync = (peerId: string, signal?: AbortSignal, feedbackOnly?: boolean) => {
      if (signal && !feedbackOnly) watcherReports++
      return dialerSync(peerId, signal, feedbackOnly)
    }
    const held = new Promise<void>(resolve => { resumeReports = resolve })
    let dialerReporting = false
    for (const side of [listener, dialer]) {
      const localReport = side.localReport.bind(side)
      side.localReport = async (...args: unknown[]) => {
        if (side === dialer) dialerReporting = true
        await held
        return localReport(...args)
      }
    }
    await a.c.store.mutate('p1', undefined, p => { p.tasks[0].title = '排队中的普通项目报告' })
    a.c.links.localChanged()
    await until(() => dialerReporting && watcherReports === 1)
    await a.c.store.mutate('p1', undefined, p => { p.tasks[0].title = '新的普通项目报告' })
    const mutateReverse = b.c.store.mutate.bind(b.c.store)
    let loseReceipt = true
    const previousVersion = listener.version(id)
    b.c.store.mutate = async (...args) => {
      const saved = await mutateReverse(...args)
      if (args[3]?.id.startsWith('link-feedback:')) {
        if (loseReceipt) { loseReceipt = false; throw Error('lost reverse receipt after writing') }
        if (args[0] === 'p2') {
          a.c.links.localChanged()
          await until(() => listener.version(id) !== previousVersion)
        }
      }
      return saved
    }
    const inviterStarted = performance.now()
    const discarded = items.map(({ answer, ...item }) => ({ ...item, result: 'discarded', note: '旧版' }))
    const reverse = { ...request, requestId: 'reverse', items: discarded }
    const submit = (input: typeof reverse) => Promise.race([
      send(a, input), delay(3000, undefined, { ref: false }).then(() => assert.fail('feedback waited for an ordinary report'))
    ])
    assert.equal((await submit(reverse)).state, 'uncertain')
    assert.deepEqual(await submit(reverse), { state: 'submitted', requestId: reverse.requestId, fingerprint: fingerprint(reverse) })
    assert.equal((await submit({ ...reverse, projectId: 'p2', requestId: 'reverse-second' })).state, 'submitted')
    console.log('T48 loopback feedback receipt ms', JSON.stringify({ joiner: +joinerMs.toFixed(1), inviterBatch: +(performance.now() - inviterStarted).toFixed(1) }))
    const received = await b.c.store.get('p1')
    assert.equal(received.tasks[1].blockedStatus, 'discarded')
    assert.deepEqual(received.tasks[0].acceptance, [])
    assert.deepEqual(received.tasks[1].decisions, [])
    assert.ok(received.deliveries.some(d => d.body.includes('主人在工作间 甲工作间 提交')) || b.notices.some(([, body]) => body.includes('主人在工作间 甲工作间 提交')))
    assert.deepEqual((await b.c.store.get('p2')).tasks[0].acceptance, [])
    resumeReports()
    await until(() => watcherReports >= 2)
    await until(async () => (await b.c.links.snapshot()).peers[0].report?.projects[0].tasks?.[0].title === '新的普通项目报告')
    assert.equal((await send(a, { ...request, revision: received.revision, requestId: 'older-client' })).state, 'rejected')
    await share(a, false, 'summary')
    assert.match((await send(b)).reason!, /未允许/)
    await share(a, false)
    assert.match((await send(b)).reason!, /未允许/)
    await a.c.links.revoke(id)
    await b.c.links.refresh()
    await assert.rejects(() => send(b), /断开/)
  } finally { resumeReports(); a.c.stop(); b.c.stop(); await a.worker.deactivate(); await b.worker.deactivate() }
})

test('a failed lightweight receipt leaves ordinary reports and messages available', async () => {
  const a = await instance('listener'), b = await instance('dialer', false)
  let failReceipt = true, writes = 0, receiptFailures = 0
  const listener = a.links as any, dialer = b.links as any
  const receive = listener.receiveFeedback.bind(listener)
  listener.receiveFeedback = (peer: unknown, exchange: any) => {
    if (failReceipt && exchange?.reply) { receiptFailures++; throw Error('temporary receipt RPC failure') }
    return receive(peer, exchange)
  }
  dialer.applyFeedback = async (_peer: unknown, request: unknown) => { writes++; return fingerprint(request) }
  try {
    await a.links.start(); await b.links.start()
    const { id } = (await b.links.join((await a.links.invite()).invitation!.code)).peers[0]
    await b.links.share({ id, revision: (await b.links.snapshot()).revision, scope: 'details', projectIds: ['p1'], delegateFeedback: true })
    const request = { projectId: 'p1', revision: b.projects[0].revision, requestId: 'receipt-retry', items: [] }
    const result = a.links.submitFeedback(id, request)
    const deadline = Date.now() + 3000
    while (!receiptFailures) { assert.ok(Date.now() < deadline, 'receipt was not attempted'); await delay(10) }
    const proof = { requestId: request.requestId, state: 'submitted', fingerprint: fingerprint(request) }
    assert.deepEqual(dialer.feedbackReplies.get(id), proof)
    b.projects[0].ref.name = 'updated while receipt retries'
    await b.links.send({ id, requestId: 'ordinary-message', text: 'queued while receipt retries' })
    await b.links.refresh()
    const peer = (await a.links.snapshot(true)).peers[0]
    assert.equal(peer.report?.projects[0].name, 'updated while receipt retries')
    assert.equal(peer.recentMessages?.find(message => message.requestId === 'ordinary-message')?.state, 'received')
    assert.deepEqual(dialer.feedbackReplies.get(id), proof)
    failReceipt = false
    await b.links.refresh()
    assert.deepEqual(await Promise.race([result, delay(3000, undefined, { ref: false }).then(() => assert.fail('original receipt was not retried'))]), proof)
    assert.equal(writes, 1)
  } finally { a.links.stop(); b.links.stop() }
})

test('feedback from a dialer bypasses an ordinary report still being collected', async () => {
  const a = await instance('listener'), b = await instance('dialer', false)
  const dialer = b.links as any, listener = a.links as any
  let release!: () => void, collecting!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { collecting = resolve })
  const localReport = dialer.localReport.bind(dialer)
  try {
    listener.applyFeedback = async (_peer: unknown, request: unknown) => fingerprint(request)
    await a.links.start(); await b.links.start()
    const { id } = (await b.links.join((await a.links.invite()).invitation!.code)).peers[0]
    await a.links.share({ id, revision: (await a.links.snapshot()).revision, scope: 'details', projectIds: ['p1'], delegateFeedback: true })
    await b.links.refresh()
    dialer.localReport = async (...args: unknown[]) => { collecting(); await held; return localReport(...args) }
    const refresh = b.links.refresh()
    try {
      await started
      const request = { projectId: 'p1', revision: a.projects[0].revision, requestId: 'direct-feedback', items: [] }
      const reply = await Promise.race([b.links.submitFeedback(id, request),
        delay(3000, undefined, { ref: false }).then(() => assert.fail('feedback waited for the ordinary report'))])
      assert.deepEqual(reply, { requestId: request.requestId, state: 'submitted', fingerprint: fingerprint(request) })
    } finally { release(); await refresh }
  } finally { a.links.stop(); b.links.stop() }
})

test('a late ordinary response cannot overwrite a newer report returned with a lightweight receipt', async () => {
  const a = await instance('listener'), b = await instance('dialer', false)
  const listener = a.links as any, dialer = b.links as any
  let resume = () => {}, captured = () => {}
  const held = new Promise<void>(resolve => { resume = resolve })
  const oldReportReady = new Promise<void>(resolve => { captured = resolve })
  try {
    await a.links.start()
    const { id, workspaceId } = (await b.links.join((await a.links.invite()).invitation!.code)).peers[0]
    await a.links.share({ id, revision: (await a.links.snapshot()).revision, scope: 'details', projectIds: ['p1'], delegateFeedback: true })
    const readReport = async () => (await b.links.snapshot()).peers[0].report?.projects[0]
    const localReport = listener.localReport.bind(listener), packet = listener.packet.bind(listener)
    listener.localReport = async (...args: unknown[]) => {
      const oldReport = await localReport(...args)
      captured()
      await held
      return oldReport
    }
    listener.packet = async (...args: any[]) => {
      const response = await packet(...args)
      if (response.feedbackOnly) {
        delete response.feedbackOnly
        response.report = report(a.projects, args[0], workspaceId, 'listener')
      }
      return response
    }
    const ordinary = b.links.refresh()
    await Promise.race([oldReportReady, delay(3000, undefined, { ref: false }).then(() => assert.fail('ordinary report was not captured'))])
    a.projects[0].ref.name = 'new peer report'; a.projects[0].revision++
    dialer.feedbackReplies.set(id, { requestId: 'legacy-receipt', state: 'submitted', fingerprint: 'proof' })
    assert.ok(await dialer.sync(id, undefined, true))
    assert.equal(dialer.feedbackReplies.has(id), false)
    assert.equal((await readReport())?.name, 'new peer report')
    resume()
    await ordinary
    assert.equal((await readReport())?.name, 'new peer report')
    assert.equal((await readReport())?.feedback?.revision, a.projects[0].revision)
  } finally { resume(); a.links.stop(); b.links.stop() }
})

test('plugin storage and Markdown references reject directory junctions and traversal', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'link-isolation-'))
  try {
    const root = path.join(temp, 'plugin'), files = new LinkFiles(root)
    const target = { projectId: 'p1', taskId: 't', itemId: 'a', itemRevision: 1 }
    const bytes = Buffer.from('outside')
    const file = { id: randomUUID(), name: 'draft.png', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
    const outside = path.join(temp, 'external')
    await mkdir(root); await mkdir(outside)
    await writeFile(path.join(outside, file.name), bytes)
    for (const folder of ['received', 'feedback', 'feedback-drafts']) await symlink(outside, path.join(root, folder), 'junction')
    await assert.rejects(() => files.uploadFeedbackPart(target, file, 0, bytes.toString('base64')), /目录不安全/)
    await assert.rejects(() => files.saveFeedback(target, file, bytes), /目录不安全/)
    await assert.rejects(() => files.feedbackFile(target, file), /目录不安全/)
    await assert.rejects(() => files.readArtifact('peer', 'workspace', 'key', 0), /目录不安全/)
    for (const folder of [outside, path.join(root, 'received')]) {
      await assert.rejects(() => readContainedFile(root, path.join(folder, file.name), bytes.length), /超出允许的目录/)
    }
  } finally { await rm(temp, { recursive: true, force: true }) }
})

test('peer artifacts use authenticated loopback in both directions and recheck access for registered external paths', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'peer-artifact-'))
  const received = testFiles(), receive = received.receive.bind(received)
  let chunks = 0, afterChunk: (() => void) | undefined
  received.receive = async (...args) => {
    const result = await receive(...args)
    if (args[5]) { chunks++; afterChunk?.() }
    return result
  }
  const a = await instance('甲'), b = await instance('乙', true, undefined, received)
  await mkdir(path.join(root, 'project'))
  const bytes = Buffer.alloc(fileChunkBytes * 6 + 31, 122)
  const dir = path.join(root, 'project'), file = path.join(dir, 'drawing.md')
  const ref = { projectId: 'p1', taskId: 'task-1', artifactId: 'local' }
  const add = (side: typeof a) => {
    const p = side.projects[0], task = p.tasks[0]
    p.ref.path = dir
    const artifact = { id: 'local', label: '设计图', version: 'v1', url: file, expired: false }
    submitTask(p, { id: task.id, phase: task.phase, artifacts: [artifact, { ...artifact, id: 'unshared' }],
      decisions: [{ id: 'design', question: '选哪套设计？', options: ['甲', '乙'], artifactIds: [artifact.id] }] })
    return p.tasks[0].artifacts.find(a => a.id === artifact.id)!
  }
  const local = add(a), remote = add(b)
  try {
    const official = path.join(root, 'official')
    await mkdir(official)
    for (const side of [a, b]) {
      side.projects[0].ref.path = official
      side.workspaces.push({ id: `${side.projects[0].ref.repoId}::${dir}`, projectId: side.projects[0].ref.repoId, hostId: 'local', path: dir })
    }
    await writeFile(file, bytes)
    await a.links.start(); await b.links.start()
    const { id } = (await b.links.join((await a.links.invite()).invitation!.code)).peers[0]
    const share = async (s: typeof a, projectIds: string[]) => s.links.share({ revision: (await s.links.snapshot()).revision, id, scope: 'details', projectIds, delegateFeedback: true })
    await share(a, ['p1']); await share(b, ['p1'])
    const task = (await b.links.refresh()).peers[0].report!.projects[0].feedback!.tasks[0]
    assert.deepEqual(task.decisions[0].artifactIds, ['local'])
    assert.deepEqual(task.artifacts.find(a => a.id === 'local'), { id: 'local', label: '设计图', version: 'v1', url: '', kind: 'document', registeredAt: local.registeredAt })
    assert.equal(task.artifacts.some(a => a.id === 'unshared'), false)
    // A previous listener returns 404 for the new route. Keep exercising resumable chunks.
    const stream = (a.links as any).stream
    const serve = stream.serve.bind(stream)
    stream.serve = (_peer: unknown, _req: unknown, res: http.ServerResponse) => res.writeHead(404).end()
    for (const route of ['/artifact/get', '/artifact/push']) {
      const unauthenticated = await fetch((await a.links.snapshot()).listening + route, {
        method: 'POST', headers: { 'x-workspace-link': id, 'x-artifact-request': 'test', authorization: 'Bearer invalid' }
      })
      assert.equal(unauthenticated.status, 401)
      await unauthenticated.text()
    }
    const get = (s = b) => s.links.openArtifact(id, ref)
    a.workspaces[0].projectId = 'another-repo'
    const [first, concurrent] = await Promise.all([get(), get()])
    a.workspaces[0].projectId = a.projects[0].ref.repoId
    assert.deepEqual(first, concurrent)
    assert.deepEqual([first.name, first.type, first.size], ['drawing.md', 'text/markdown', bytes.length])
    const parts = []
    for (let offset = 0; offset < bytes.length;) {
      const part = Buffer.from(await b.links.readArtifact(id, first.key, offset), 'base64')
      assert.ok(part.length); parts.push(part); offset += part.length
    }
    assert.deepEqual(Buffer.concat(parts), bytes)
    const sent = Math.ceil(bytes.length / artifactChunkBytes)
    assert.equal(chunks, sent)
    assert.deepEqual(await get(), first)
    assert.equal(chunks, sent)
    local.version = 'v2'
    afterChunk = () => { local.expired = true }
    await assert.rejects(get, /过期/)
    afterChunk = undefined; local.expired = false
    const second = await get()
    assert.notEqual(second.key, first.key)
    assert.equal(chunks, sent * 2)
    assert.equal(second.method, 'chunks')
    stream.serve = serve
    const cached = await get()
    assert.equal(cached.method, 'direct')
    assert.equal(cached.key, second.key)
    const alias = path.join(root, 'project-alias')
    await symlink(dir, alias, 'junction')
    const owned = a.workspaces.splice(0)
    a.projects[0].ref.path = alias
    assert.equal((await get()).key, second.key)
    a.workspaces.push(...owned)
    a.projects[0].ref.path = dir
    const source = stream.source.bind(stream)
    let checks = 0
    stream.source = (...args: any[]) => {
      if (++checks === 2) local.expired = true
      return source(...args)
    }
    local.version = 'expire-before-final-bytes'
    await assert.rejects(get, /过期/)
    stream.source = source
    local.expired = false
    await assert.rejects(() => b.links.readArtifact(id, '../drawing.md', 0), /未找到/)
    assert.equal((await get(a)).size, bytes.length)
    remote.expired = true
    await assert.rejects(() => get(a), /过期/)
    remote.expired = false
    assert.equal((await b.links.snapshot(true)).peers[0].recentMessages?.length, 0)
    await assert.rejects(() => b.links.openArtifact(id, { ...ref, taskId: 'task-2' }), /没有登记/)
    await assert.rejects(() => b.links.openArtifact(id, { ...ref, artifactId: 'unshared' }), /未关联开放/)
    const decision = a.projects[0].tasks[0].decisions[0]
    decision.answer = '甲'; await assert.rejects(get, /未关联开放/); delete decision.answer
    local.expired = true; await assert.rejects(get, /过期/)
    local.expired = false; await share(a, []); await assert.rejects(get, /未开放/)
    await share(a, ['p1'])
    await a.links.share({ id, revision: (await a.links.snapshot()).revision, scope: 'details', projectIds: ['p1'], delegateFeedback: false })
    await assert.rejects(get, /未开放/); await share(a, ['p1'])
    a.projects[0].hidden = true; await assert.rejects(get, /未开放/); a.projects[0].hidden = false
    const outside = path.join(root, 'elsewhere.txt')
    await writeFile(outside, 'test')
    for (const bad of ['file:///elsewhere.txt', 'javascript:alert(1)', 'data:text/plain,test', 'relative.txt']) {
      local.url = bad
      await assert.rejects(get, /成果文件信息无效/)
    }
    local.url = outside
    const external = await get()
    assert.equal(Buffer.from(await b.links.readArtifact(id, external.key, 0), 'base64').toString(), 'test')
    local.url = dir; await assert.rejects(get, /普通文件/)
    const subdir = path.join(root, 'folder')
    await mkdir(subdir); await writeFile(path.join(subdir, 'file'), 'test')
    await symlink(subdir, path.join(dir, 'alias'), 'junction')
    local.url = path.join(dir, 'alias', 'file')
    const linked = await get()
    assert.equal(Buffer.from(await b.links.readArtifact(id, linked.key, 0), 'base64').toString(), 'test')
    local.url = file; await truncate(file, maxLinkFileBytes + 1)
    await assert.rejects(get, /25 MB/)
    await rm(file); await assert.rejects(get, e => e instanceof Error && /不存在/.test(e.message) && !e.message.includes(dir))
    assert.ok(a.logs.some(s => s.includes('stage=open_hash reason=missing')))
    assert.ok(a.logs.some(s => s.includes('stage=authorize reason=expired')))
    assert.ok(b.logs.some(s => s.includes('reason=too_large')))
    assert.ok([...a.logs, ...b.logs].every(s => !s.includes(dir) && !s.includes('drawing.md')))
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a82kAAAAASUVORK5CYII=', 'base64')
    local.url = path.join(dir, 'review.png'); await writeFile(local.url, png)
    await b.links.refresh()
    const cachedImage = await b.links.browserArtifact(id, ref)
    assert.notEqual(cachedImage, local.url)
    assert.deepEqual(await readFile(cachedImage), png)
    const pdf = Buffer.from('%PDF-1.7\nfixture')
    local.url = path.join(dir, 'review.pdf'); await writeFile(local.url, pdf)
    await b.links.refresh()
    const cachedPdf = await b.links.browserArtifact(id, ref)
    assert.notEqual(cachedPdf, local.url)
    assert.deepEqual(await readFile(cachedPdf), pdf)
    const preview = await get()
    assert.equal(preview.type, 'application/pdf')
    assert.deepEqual(Buffer.from(await b.links.readArtifact(id, preview.key, 0), 'base64'), pdf)
    a.links.stop(); await b.links.refresh(); await assert.rejects(get, /离线/)
  } finally { a.links.stop(); b.links.stop(); await rm(root, { recursive: true, force: true }) }
})

test('cross-workspace project.openArtifact opens markdown, html, svg, json, pdf directly and reveals other files', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentboat-remote-open-'))
  const dir = path.join(root, 'peer-project'), exportsDir = path.join(root, 'exports')
  await mkdir(dir, { recursive: true })
  const mdFile = path.join(dir, '诊断报告.md')
  const htmlFile = path.join(dir, '评审页.html')
  const svgFile = path.join(dir, '图表.svg')
  const jsonFile = path.join(dir, 'data.json')
  const zipFile = path.join(dir, 'bundle.zip')
  await writeFile(mdFile, '# 根因排查报告\n\n| 项 | 结果 |\n| --- | --- |\n| 状态 | 正常 |\n')
  await writeFile(htmlFile, '<!doctype html><h1>离线评审页</h1>')
  await writeFile(svgFile, '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>')
  await writeFile(jsonFile, '{"ok":true}')
  await writeFile(zipFile, Buffer.from('PK\x05\x06' + '\x00'.repeat(18)))

  const peerProject = sample().project!
  peerProject.ref = { ...peerProject.ref, path: dir }
  const task = peerProject.tasks[0]
  task.artifacts = [
    { id: 'doc', label: '诊断报告', version: 'v1', url: mdFile },
    { id: 'page', label: '评审页', version: 'v1', url: htmlFile },
    { id: 'svg', label: '图表', version: 'v1', url: svgFile },
    { id: 'json', label: '数据', version: 'v1', url: jsonFile },
    { id: 'zip', label: '压缩包', version: 'v1', url: zipFile }
  ]
  task.acceptance[0].artifactIds = ['doc', 'page', 'svg', 'json', 'zip']

  const browsed: string[] = [], revealed: [string, boolean][] = []
  let peerC!: ReturnType<typeof createCoordinator>, localC!: ReturnType<typeof createCoordinator>
  const peerHost = mockHost({ storage: { 'project:p1': peerProject as any } })
  const localHost = mockHost({ results: {
    'workspace.readContext': { workspaceId: 'bot-chat', displayName: 'Bot', branch: '', terminals: [] },
    'workspace.list': { workspaces: [{ id: 'local-wt', kind: 'worktree', name: 'Local', path: refs[0].path, branch: 'main', hostId: 'local' }], truncated: false }
  } })
  const peerWorker = await mountWorker({ default: api => { peerC = createCoordinator(api, { projects: async () => [peerProject.ref] }, undefined, path.join(root, 'peer-exports'), testFiles()) } }, { host: peerHost })
  const localWorker = await mountWorker({ default: api => { localC = createCoordinator(api, {
    projects: async () => [refs[0]],
    openArtifactExternally: async file => { browsed.push(file) },
    revealArtifact: async (file, directory) => { revealed.push([file, directory]) }
  }, undefined, exportsDir, testFiles()) } }, { host: localHost })
  try {
    await peerC.links.rename({ revision: (await peerC.links.snapshot()).revision, name: 'AlayadeMac' })
    await localC.links.rename({ revision: (await localC.links.snapshot()).revision, name: '本机' })
    await peerC.links.start(); await localC.links.start()
    const inv = await peerC.links.invite()
    const { id } = (await localC.links.join(inv.invitation!.code)).peers[0]
    await peerC.links.share({ id, revision: (await peerC.links.snapshot()).revision, scope: 'details', projectIds: ['p1'], delegateFeedback: true })
    await localC.links.refresh()

    const open = (artifactId: string) => localWorker.request('project.openArtifact', { connectionId: id, projectId: 'p1', taskId: task.id, artifactId })

    // 1. Markdown renders safely to markdown-previews/*.html and opens externally once.
    assert.deepEqual(await open('doc'), { opened: true })
    assert.equal(browsed.length, 1)
    const [mdPreview] = browsed.splice(0)
    assert.equal(localHost.callsOf('workspace.readContext').length, 0)
    assert.equal(path.dirname(mdPreview), path.join(exportsDir, 'markdown-previews'))
    const renderedMd = await readFile(mdPreview, 'utf8')
    assert.match(renderedMd, /<h1>根因排查报告<\/h1>/)
    assert.match(renderedMd, /<td>正常<\/td>/)

    // 2. HTML, SVG, JSON open in the system viewer.
    for (const [artifactId, expectedExt, expectedContent] of [
      ['page', '.html', '<h1>离线评审页</h1>'],
      ['svg', '.svg', '<rect width="4" height="4"/>'],
      ['json', '.json', '{"ok":true}']
    ] as const) {
      assert.deepEqual(await open(artifactId), { opened: true })
      assert.equal(browsed.length, 1)
      const [opened] = browsed.splice(0)
      assert.equal(path.extname(opened).toLowerCase(), expectedExt)
      assert.ok((await readFile(opened, 'utf8')).includes(expectedContent))
    }

    // 3. Non-browser binary archive caches locally and reveals in file manager without blocking.
    assert.deepEqual(await open('zip'), { opened: true })
    assert.equal(browsed.length, 0)
    assert.equal(revealed.length, 1)
    assert.equal(revealed[0][1], false)
    assert.equal(path.extname(revealed[0][0]).toLowerCase(), '.zip')
  } finally {
    peerC.stop(); localC.stop()
    await peerWorker.deactivate(); await localWorker.deactivate()
    await rm(root, { recursive: true, force: true })
  }
})

test('cross-workspace feedback and artifact pull read only the target project, never hold links.serial during applyFeedback, and retry dropped feedback without 20s stall', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentboat-remote-perf-'))
  const dir = path.join(root, 'peer-project')
  await mkdir(dir, { recursive: true })
  const mdFile = path.join(dir, 'fast.md')
  await writeFile(mdFile, '# Fast\n')

  const peerProject = sample().project!
  peerProject.ref = { ...peerProject.ref, path: dir }
  const task = peerProject.tasks[0], check = task.acceptance[0]
  task.artifacts = [{ id: 'doc', label: '文档', version: 'v1', url: mdFile }]
  check.artifactIds = ['doc']

  // Seed 20 unrelated projects on the listener to verify single-project lookup never scans them.
  const noiseRefs = Array.from({ length: 20 }, (_, i) => ({ ...refs[1], id: `noise-${i}`, repoId: `repo-noise-${i}`, path: path.join(root, `noise-${i}`) }))
  const storage: Record<string, any> = { 'project:p1': peerProject as any }
  for (const r of noiseRefs) storage[`project:${r.id}`] = fresh(r) as any

  let noiseReads = 0, targetReads = 0
  const peerHost = mockHost({ storage })
  const dialerAHost = mockHost({}), dialerBHost = mockHost({})
  let peerC!: ReturnType<typeof createCoordinator>, dialerA!: ReturnType<typeof createCoordinator>, dialerB!: ReturnType<typeof createCoordinator>
  let dialerAStorage!: OrcaWorkerApi['storage']
  const peerWorker = await mountWorker({ default: api => {
    const origGet = api.storage.get.bind(api.storage)
    const wrapped = { ...api, storage: { ...api.storage, get: async (k: string) => {
      if (k.startsWith('project:noise-')) noiseReads++
      if (k === 'project:p1') targetReads++
      return origGet(k)
    } } }
    peerC = createCoordinator(wrapped, { projects: async () => [peerProject.ref, ...noiseRefs] }, undefined, path.join(root, 'peer-exports'), testFiles())
  } }, { host: peerHost })
  const workerA = await mountWorker({ default: api => { dialerAStorage = api.storage; dialerA = createCoordinator(api, { projects: async () => [] }, undefined, path.join(root, 'a-exports'), testFiles()) } }, { host: dialerAHost })
  const workerB = await mountWorker({ default: api => { dialerB = createCoordinator(api, { projects: async () => [] }, undefined, path.join(root, 'b-exports'), testFiles()) } }, { host: dialerBHost })
  try {
    await peerC.links.rename({ revision: (await peerC.links.snapshot()).revision, name: 'Listener' })
    await dialerA.links.rename({ revision: (await dialerA.links.snapshot()).revision, name: 'DialerA' })
    await dialerB.links.rename({ revision: (await dialerB.links.snapshot()).revision, name: 'DialerB' })
    await peerC.links.start(); await dialerA.links.start(); await dialerB.links.start()

    const invA = await peerC.links.invite()
    const idA = (await dialerA.links.join(invA.invitation!.code)).peers[0].id
    await peerC.links.share({ id: idA, revision: (await peerC.links.snapshot()).revision, scope: 'details', projectIds: ['p1'], delegateFeedback: true })
    const invB = await peerC.links.invite()
    const idB = (await dialerB.links.join(invB.invitation!.code)).peers[0].id
    await peerC.links.share({ id: idB, revision: (await peerC.links.snapshot()).revision, scope: 'details', projectIds: ['p1'], delegateFeedback: true })
    await Promise.all([dialerA.links.refresh(), dialerB.links.refresh()])

    // 1. Artifact pull reads zero unrelated projects and hits warm ProjectStore cache.
    noiseReads = 0; targetReads = 0
    const opened = await dialerA.links.openArtifact(idA, { projectId: 'p1', taskId: task.id, artifactId: 'doc' })
    assert.equal(opened.method, 'direct')
    assert.equal(noiseReads, 0)
    assert.ok(targetReads <= 2, `expected <=2 target reads for 1KB direct pull, got ${targetReads}`)

    // 2. While applyFeedback is blocked in-flight for DialerA, DialerB's snapshot/sync and listener snapshot are NOT blocked by links.serial().
    let releaseApply!: () => void
    const enteredApply = new Promise<void>(resolve => {
      const origApply = (peerC.links as any).applyFeedback
      ;(peerC.links as any).applyFeedback = async (...args: any[]) => {
        resolve()
        await new Promise<void>(r => { releaseApply = r })
        ;(peerC.links as any).applyFeedback = origApply
        return origApply(...args)
      }
    })
    noiseReads = 0; targetReads = 0
    const feedbackInput = { projectId: 'p1', revision: peerProject.revision, requestId: 'fast-fb-1',
      items: [{ taskId: task.id, kind: 'acceptance' as const, itemId: check.id, itemRevision: check.revision, fingerprint: check.fingerprint, result: 'passed' as const }] }
    const submitting = dialerA.links.submitFeedback(idA, feedbackInput)
    await enteredApply
    const snapDone = await Promise.race([
      peerC.links.snapshot().then(() => true),
      delay(500).then(() => false)
    ])
    assert.equal(snapDone, true, 'links.snapshot() must not block while applyFeedback is running')
    releaseApply()
    const reply = await submitting
    assert.equal(reply.state, 'submitted')
    assert.equal(noiseReads, 0, 'applyFeedback must not scan unrelated projects')

    // 3. Dropped first feedbackOnly /sync retries idempotently instead of hanging 20s; double drop resolves uncertain fast.
    const targetUrl = (await dialerA.links.snapshot()).peers[0].endpoint
    let dropNext = 1, seenDrops = 0
    const proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        if (req.url === '/sync' && body.includes('"feedbackOnly":true') && dropNext > 0) {
          dropNext--; seenDrops++; req.socket?.destroy(); res.destroy(); return
        }
        const hop = http.request(targetUrl + req.url, { method: req.method, headers: req.headers }, up => {
          res.writeHead(up.statusCode!, up.headers); up.pipe(res)
        })
        hop.on('error', () => res.destroy()); hop.end(body)
      })
    })
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
    try {
      const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
      const savedLinks = await dialerAStorage.get('workspace.links') as any
      savedLinks.peers[0].endpoint = proxyUrl
      await dialerAStorage.set('workspace.links', savedLinks)

      const t0 = performance.now()
      const recovered = await dialerA.links.submitFeedback(idA, feedbackInput)
      assert.equal(recovered.state, 'submitted')
      assert.equal(seenDrops, 1)
      assert.ok(performance.now() - t0 < 2000, 'single dropped feedback sync should retry and recover immediately')

      dropNext = 2
      const t1 = performance.now()
      const failed = await dialerA.links.submitFeedback(idA, { ...feedbackInput, requestId: 'double-drop' })
      assert.equal(failed.state, 'uncertain')
      assert.ok(performance.now() - t1 < 2000, 'double dropped feedback sync should fail fast instead of stalling 20s')
    } finally { proxy.closeAllConnections(); proxy.close() }
  } finally {
    peerC.stop(); dialerA.stop(); dialerB.stop()
    await peerWorker.deactivate(); await workerA.deactivate(); await workerB.deactivate()
    await rm(root, { recursive: true, force: true })
  }
})

test('3 MiB peer artifact over a single listener with the production watch and refresh timers', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'artifact-speed-'))
  const a = await instance('listener'), b = await instance('dialer', false)
  const file = path.join(root, 'image.png'), bytes = Buffer.alloc(3 * 1024 ** 2, 73)
  const routes: string[] = []
  let target = '', holdBody: Promise<void> | undefined, release: (() => void) | undefined, breakBody = false
  const proxy = http.createServer(async (req, res) => {
    routes.push(req.url!)
    await delay(40)
    if (res.destroyed) return
    const hop = http.request(target + req.url, { method: req.method, headers: req.headers }, async incoming => {
      incoming.on('error', () => res.destroy())
      await delay(40)
      if (res.destroyed) { incoming.destroy(); return }
      res.writeHead(incoming.statusCode!, incoming.headers)
      if (req.url === '/artifact/get' && (holdBody || breakBody)) {
        for await (const chunk of incoming) {
          res.write(chunk)
          if (breakBody) { await delay(20); res.destroy(); break }
          await holdBody
        }
        if (!res.destroyed) res.end()
      } else incoming.pipe(res)
    })
    hop.on('error', () => res.destroy())
    res.on('close', () => hop.destroy())
    req.pipe(hop)
  })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  try {
    await writeFile(file, bytes)
    for (const side of [a, b]) {
      const p = side.projects[0], t = p.tasks[0]
      p.ref.path = root
      t.artifacts.push({ id: 'drawing', label: '图', url: file, version: 'v1' })
      t.acceptance[0].artifactIds.push('drawing')
      await side.links.start()
    }
    const invite = await a.links.invite()
    target = invite.listening
    const code = JSON.parse(Buffer.from(invite.invitation!.code.slice(4), 'base64url').toString())
    code.url = 'http://127.0.0.1:' + (proxy.address() as AddressInfo).port
    const { id } = (await b.links.join('AB1.' + Buffer.from(JSON.stringify(code)).toString('base64url'))).peers[0]
    for (const side of [a, b]) await side.links.share({ id, revision: (await side.links.snapshot()).revision, scope: 'details', projectIds: ['p1'], delegateFeedback: true })
    assert.equal((await a.links.snapshot()).peers[0].endpoint, '')
    assert.equal((await b.links.snapshot()).enabled, false)
    for (const side of [a, b]) {
      const started = performance.now(), initial = routes.length
      const result = await side.links.openArtifact(id, { projectId: 'p1', taskId: 'task-1', artifactId: 'drawing' })
      const parts = []
      for (let offset = 0; offset < bytes.length;) {
        const part = Buffer.from(await side.links.readArtifact(id, result.key, offset), 'base64')
        assert.ok(part.length); parts.push(part); offset += part.length
      }
      const ms = Math.round(performance.now() - started)
      assert.deepEqual(Buffer.concat(parts), bytes)
      assert.equal(result.method, 'direct')
      assert.deepEqual(routes.slice(initial).filter(route => route.startsWith('/artifact/')), [side === a ? '/artifact/push' : '/artifact/get'])
      assert.ok(ms < 5000)
      assert.ok(side.progress.some(p => p.received > 0 && p.received < bytes.length && p.size === bytes.length))
      console.log('T95 loopback 3 MiB, 80 ms RTT', side === a ? 'from dialer' : 'from listener', { ms, syncs: routes.slice(initial).filter(route => route === '/sync').length })
    }
    await b.links.refresh() // Flush the final verification receipt before inspecting sender logs.
    for (const side of [a, b]) {
      assert.ok(side.logs.every(line => /^peer artifact (send|receive) \w+ id=[a-f0-9]{12} bytes=(unknown|3145728) ms=\d+ stage=\w+$/.test(line)))
      for (const direction of ['send', 'receive']) assert.ok(side.logs.some(s => s.includes(direction + ' complete') && s.includes('bytes=3145728')))
    }

    // A message too large to share a frame with a bulk chunk and a feedback reply both pass mid-transfer.
    a.projects[0].tasks[0].artifacts.at(-1)!.version = 'v2'
    holdBody = new Promise(resolve => { release = resolve })
    b.progress.length = 0
    let complete = false
    const transfer = b.links.openArtifact(id, { projectId: 'p1', taskId: 'task-1', artifactId: 'drawing' }).then(() => { complete = true })
    const until = async (condition: () => Promise<boolean> | boolean) => {
      const end = Date.now() + 5000
      while (!await condition()) { assert.ok(Date.now() < end, 'timed out waiting for concurrent traffic'); await delay(10) }
    }
    await until(() => b.progress.some(p => p.received > 0))
    await a.links.send({ id, requestId: 'during-transfer', text: '图'.repeat(15000) })
    const feedback = await b.links.submitFeedback(id, { projectId: 'p1', revision: 1, requestId: 'feedback-during-transfer', items: [] })
    assert.equal(feedback.state, 'rejected') // This fixture has no feedback handler.
    await until(async () => !!(await b.links.snapshot(true)).peers[0].recentMessages?.some(m => m.requestId === 'during-transfer'))
    assert.equal(complete, false)
    release!()
    await transfer
    holdBody = undefined
    a.projects[0].tasks[0].artifacts.at(-1)!.version = 'v3'
    breakBody = true
    const recovered = await b.links.openArtifact(id, { projectId: 'p1', taskId: 'task-1', artifactId: 'drawing' })
    assert.equal(recovered.method, 'chunks')
    assert.equal(recovered.size, bytes.length)
    assert.deepEqual(Buffer.from(await b.links.readArtifact(id, recovered.key, 0), 'base64'), bytes.subarray(0, 256 * 1024))
  } finally { release?.(); a.links.stop(); b.links.stop(); proxy.closeAllConnections(); proxy.close(); await rm(root, { recursive: true, force: true }) }
})

test('unexpected peer fields cannot enter panel snapshots or be rewritten', async () => {
  const { links, storage } = await instance('shape', false)
  const initial = await links.snapshot(), saved = { ...initial, peers: [{ id: 'peer', workspaceId: 'remote', name: 'remote', endpoint: '', state: 'active', scope: 'none', allProjects: false, projectIds: [], unrecognized: 'not a panel field' }] }
  storage.set('workspace.links', saved)
  await assert.rejects(() => links.snapshot(), /工作间连接记录/)
  assert.deepEqual(storage.get('workspace.links'), saved)
})

test('HTTP addresses and automatic interface choice use the same Tailscale boundaries', () => {
  for (const host of ['127.0.0.1', '[::1]', 'localhost', '100.64.0.0', '100.127.255.255', '[fd7a:115c:a1e0::1]', '[FD7A:115C:A1E0:FFFF:FFFF:FFFF:FFFF:FFFF]', 'host.example.ts.net']) {
    assert.equal(endpoint(`http://${host}:8765`), new URL(`http://${host}:8765`).origin)
  }
  for (const host of ['100.63.255.255', '100.128.0.0', '[fd7a:115c:a1df::1]', '[fd7a:115c:a1e1::1]', '192.168.0.2', '203.0.113.1', 'ts.net', 'host.ts.net.example', 'notts.net']) {
    assert.throws(() => endpoint(`http://${host}:8765`))
    assert.equal(endpoint(`https://${host}:8765`), `https://${host}:8765`)
  }
  const v4 = (address: string) => ({ address, family: 'IPv4' as const, internal: false, netmask: '', mac: '', cidr: null })
  const v6 = { ...v4('fd7a:115c:a1e0::a'), family: 'IPv6' as const, scopeid: 0 }
  const regular = { ethernet: ['100.63.255.255', '100.128.0.0', '192.168.0.2'].map(v4) }
  assert.equal(invitationHost(regular), '127.0.0.1')
  assert.equal(invitationHost({ ...regular, vpn: [v6] }), v6.address)
  assert.equal(invitationHost({ ...regular, vpn: [v6, v4('100.64.0.1')] }), '100.64.0.1')
})

timedTest('listener diagnoses unavailable interfaces, changed Tailscale IPs and permission errors without suggesting TLS', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let detected = '127.0.0.1', code = 'EADDRNOTAVAIL'
  const { links, counts } = await instance('local', false, () => detected)
  const bind = t.mock.method(http.Server.prototype, 'listen', () => { throw Object.assign(Error(), { code }) })
  try {
    await links.start()
    const s = await links.configure({ revision: 0, enabled: true, tls: false, host: '100.110.72.103', port: 50815 })
    assert.match(s.error, /Tailscale 地址 100\.110\.72\.103:50815.*网卡未就绪.*自动重试/)
    assert.equal(s.detectedHost, undefined)
    const changes = counts.changes
    detected = '100.64.0.42'
    t.mock.timers.tick(3000)
    const next = await links.snapshot()
    assert.equal(next.detectedHost, detected)
    assert.ok(next.error.includes(detected))
    assert.equal(counts.changes, changes + 1)
    const local = await links.configure({ ...s, host: '127.0.0.1' })
    assert.match(local.error, /127\.0\.0\.1:50815.*本机未找到该地址/)
    assert.equal(local.detectedHost, undefined)
    code = 'EACCES'
    const denied = await links.retryListen()
    assert.match(denied.error, /没有权限监听 127\.0\.0\.1:50815/)
    code = 'UNKNOWN'
    const unknown = await links.retryListen()
    assert.match(unknown.error, /127\.0\.0\.1:50815.*地址与端口/)
    for (const result of [s, next, local, denied, unknown]) assert.ok(!result.error.includes('TLS'))
    await links.configure({ ...local, enabled: false })
    const attempts = bind.mock.callCount()
    t.mock.timers.tick(30_000)
    assert.equal((await links.snapshot()).error, '')
    assert.equal(bind.mock.callCount(), attempts)
  } finally { links.stop() }
})

test('unreadable TLS credentials explain how to recover and do not prevent disabling TLS', async () => {
  const { links, storage, api } = await instance('local', false)
  const data = { ...await links.snapshot(), enabled: true, tls: true, port: 0 }
  storage.set('workspace.links', data)
  api.secrets.get = unreadableSecret
  try {
    await links.start()
    assert.match((await links.snapshot()).error, /TLS 凭据已失效，请重新填写证书与私钥/)
    await assert.rejects(links.configure(data), /TLS 凭据已失效/)
    const saved = await links.configure({ ...data, tls: false })
    assert.match(saved.listening, /^http:\/\//)
    assert.equal(saved.error, '')
  } finally { links.stop() }
})

test('listener preserves validation messages and rejects missing, corrupt or unusable TLS credentials', async () => {
  const { links, storage, secrets } = await instance('local', false)
  const data = { ...await links.snapshot(), enabled: true, tls: true, port: 50815 }
  try {
    storage.set('workspace.links', { ...data, host: '0.0.0.0' })
    await links.start()
    assert.match((await links.snapshot()).error, /不能绑定所有地址/)
    storage.set('workspace.links', data)
    for (const secret of ['', '{', JSON.stringify({ cert: 'bad', key: 'bad' })]) {
      secrets.set('workspace-links-tls', secret)
      assert.match((await links.retryListen()).error, /TLS 证书或私钥无效.*127\.0\.0\.1:50815/)
    }
  } finally { links.stop() }
})

timedTest('busy startup port backs off, recovers and syncs peers; stop cancels runtime error retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { links, storage, counts } = await instance('local', false)
  const blocker = http.createServer()
  await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve))
  const port = (blocker.address() as AddressInfo).port
  storage.set('workspace.links', { ...await links.snapshot(), enabled: true, port })
  const bind = t.mock.method(http.Server.prototype, 'listen')
  const sync = t.mock.method(links as any, 'refreshPeers')
  try {
    await links.start()
    const failed = await links.snapshot()
    assert.ok(failed.error.includes(`端口 ${port} 已被占用（127.0.0.1:${port}）`))
    assert.ok(!failed.error.includes('TLS'))
    for (const ms of [3000, 6000, 12000, 24000, 30000, 30000]) {
      const attempts = bind.mock.callCount()
      t.mock.timers.tick(ms - 1)
      assert.equal((await links.snapshot()).error, failed.error)
      assert.equal(bind.mock.callCount(), attempts)
      t.mock.timers.tick(1)
      assert.equal((await links.snapshot()).error, failed.error)
      assert.equal(bind.mock.callCount(), attempts + 1)
    }
    assert.equal(counts.changes, 0)
    await new Promise<void>(resolve => blocker.close(() => resolve()))
    t.mock.timers.tick(30_000)
    const restored = await links.snapshot()
    assert.equal(restored.listening, `http://127.0.0.1:${port}`)
    assert.equal(restored.error, '')
    assert.equal(counts.changes, 1)
    assert.equal(sync.mock.callCount(), 1)
    const interrupt = () => (links as any).server.emit('error', Object.assign(Error(), { code: 'EACCES' }))
    interrupt()
    assert.match((await links.snapshot()).error, /没有权限监听/)
    t.mock.timers.tick(3000)
    assert.equal((await links.snapshot()).listening, restored.listening)
    interrupt()
    links.stop()
    const attempts = bind.mock.callCount()
    t.mock.timers.tick(30_000)
    assert.equal((await links.snapshot()).listening, '')
    assert.equal(bind.mock.callCount(), attempts)
    assert.equal((links as any).listenRetry, undefined)
  } finally { blocker.close(); links.stop() }
})

test('retryListen and refresh immediately restore a failed listener without disrupting healthy invitations', async () => {
  const { links } = await instance('local')
  try {
    await links.start()
    for (const operation of ['retryListen', 'refresh'] as const) {
      ;(links as any).server.emit('error', Object.assign(Error(), { code: 'EADDRNOTAVAIL' }))
      assert.equal((await links.snapshot()).listening, '')
      const restored = await links[operation]()
      assert.ok(restored.listening)
      assert.equal(restored.error, '')
      const { invitation } = await links.invite()
      await links[operation]()
      assert.ok((links as any).invitation)
      assert.ok(invitation)
    }
  } finally { links.stop() }
})

test('one-click invite binds the selected address and keeps the assigned port after restart; joining needs only the code', async () => {
  let chosen = 0
  const a = await instance('A', false, () => { chosen++; return '127.0.0.1' }), b = await instance('B', false)
  const restarted = a.create()
  try {
    const initial = await a.links.snapshot()
    assert.equal(initial.name, '我的工作间')
    assert.equal(initial.enabled, false)
    assert.equal(a.storage.has('workspace.links'), false)
    const s = await a.links.invite()
    assert.equal(s.host, '127.0.0.1')
    assert.ok(s.port > 0)
    assert.equal(s.publicUrl, `http://127.0.0.1:${s.port}`)
    assert.equal(s.listening, s.publicUrl)
    a.links.stop()
    await restarted.start()
    const next = await restarted.invite()
    assert.equal(chosen, 1)
    assert.equal(next.port, s.port)
    assert.equal(next.listening, s.listening)
    const joined = await b.links.join(next.invitation!.code)
    assert.equal(joined.peers[0].status, 'connected')
    assert.equal(joined.enabled, false)
    assert.equal(joined.peers[0].endpoint, s.publicUrl)
    assert.equal(joined.peers[0].scope, 'none')
    assert.equal(Buffer.from(b.secrets.get(`workspace-link:${joined.peers[0].id}`)!, 'base64url').length, 32)
  } finally { a.links.stop(); b.links.stop(); restarted.stop() }
})

test('relations remain local, saved sharing is sticky, offline time survives a new instance', async () => {
  const a = await instance('relation A'), b = await instance('relation B')
  try {
    const s = await b.links.join((await a.links.invite()).invitation!.code), p = s.peers[0]
    assert.equal((await b.links.relate({ revision: s.revision, id: p.id, relation: null })).revision, s.revision)
    const related = await b.links.relate({ revision: s.revision, id: p.id, relation: 'above' })
    assert.equal(related.peers[0].relation, 'above'); assert.equal(related.peers[0].scope, 'none')
    assert.equal((await a.links.snapshot()).peers[0].relation, undefined)
    const shared = await b.links.share({ revision: related.revision, id: p.id, scope: 'summary', projectIds: ['p1'] })
    assert.equal(shared.peers[0].sharingSet, true)
    const changed = await b.links.relate({ revision: shared.revision, id: p.id, relation: 'below' })
    assert.equal(changed.peers[0].scope, 'summary')
    const wire = report(b.projects, changed.peers[0], 'test', 'test')
    assert.equal('relation' in wire, false); assert.equal('sharingSet' in wire, false)
    a.links.stop(); const offline = await b.links.refresh()
    assert.equal(offline.peers[0].status, 'offline'); assert.ok(offline.peers[0].lastSyncAt)
    const api = { storage: { get: async (k: string) => b.storage.get(k), set: async (k: string, v: any) => { b.storage.set(k, v) } }, secrets: { get: async () => null } }
    const restarted = new WorkspaceLinks(api as any, async () => b.projects, () => {}, undefined, undefined, undefined, testFiles())
    assert.equal((await restarted.snapshot()).peers[0].lastSyncAt, offline.peers[0].lastSyncAt)
    await assert.rejects(() => b.links.relate({ revision: changed.revision, id: p.id, relation: 'invalid' }))
  } finally { a.links.stop(); b.links.stop() }
})

test('all projects uses the current visible projects and preserves the explicit selection when switched off', async () => {
  const a = await instance('A'), b = await instance('B')
  try {
    const joined = await b.links.join((await a.links.invite()).invitation!.code), id = joined.peers[0].id
    const share = async (settings: { allProjects?: unknown; projectIds?: string[]; scope?: string }) => {
      const previous = await a.links.snapshot()
      return a.links.share({ id, revision: previous.revision, scope: 'summary', ...settings })
    }
    const reported = async () => (await b.links.refresh()).peers[0].report!.projects.map(p => p.id)
    await share({ projectIds: ['p1'] })
    assert.equal((await a.links.snapshot()).peers[0].allProjects, false)
    assert.deepEqual(await reported(), ['p1'])
    await assert.rejects(() => share({ allProjects: 'true' }), /全部项目设置不正确/)
    const all = await share({ allProjects: true })
    assert.deepEqual(all.peers[0].projectIds, ['p1'])
    assert.deepEqual(await reported(), ['p1', 'p2'])
    a.projects[1].hidden = true
    a.projects.push(fresh({ ...refs[1], id: 'added', name: '新项目' }))
    assert.deepEqual(await reported(), ['p1', 'added'])
    await share({ allProjects: true, scope: 'none' })
    assert.deepEqual(await reported(), [])
    await share({ allProjects: false })
    assert.deepEqual(await reported(), ['p1'])
  } finally { a.links.stop(); b.links.stop() }
})

test('renaming preserves the listener and the next sync persists new names in both directions', async () => {
  const a = await instance('A'), b = await instance('B')
  try {
    const invite = await a.links.invite(), before = structuredClone(a.storage.get('workspace.links'))
    const renamed = await a.links.rename({ revision: invite.revision, name: ' A renamed ', host: 'invalid', port: -1, tls: true })
    assert.equal(renamed.listening, invite.listening)
    assert.deepEqual(a.storage.get('workspace.links'), { ...before, revision: before.revision + 1, name: 'A renamed' })
    // The existing invitation still works and initially advertises A's old name.
    const joined = await b.links.join(invite.invitation!.code)
    assert.equal(joined.peers[0].name, 'A renamed')
    const next = await a.links.rename({ revision: (await a.links.snapshot()).revision, name: 'A again' })
    await b.links.rename({ revision: joined.revision, name: 'B renamed' })
    assert.equal((await a.links.snapshot()).peers[0].name, 'B')
    assert.equal((await b.links.snapshot()).peers[0].name, 'A renamed')
    assert.equal((await b.links.refresh()).peers[0].name, next.name)
    assert.equal((await a.links.snapshot()).peers[0].name, 'B renamed')
    assert.equal((await a.create().snapshot()).peers[0].name, 'B renamed')
    assert.equal((await b.create().snapshot()).peers[0].name, 'A again')
  } finally { a.links.stop(); b.links.stop() }
})

test('unreadable listener secret rejects sync, can be revoked and allows pairing again after peer refresh', async () => {
  const a = await instance('A'), b = await instance('B')
  try {
    const invite = await a.links.invite()
    const { id } = (await b.links.join(invite.invitation.code)).peers[0]
    const key = `workspace-link:${id}`, token = a.secrets.get(key)!
    assert.ok(token)
    const get = a.api.secrets.get
    a.api.secrets.get = k => k === key ? unreadableSecret() : get(k)
    assert.equal(await post(invite.listening, '/sync', { id }, token), 401)
    await a.links.revoke(id)
    assert.equal(a.secrets.has(key), false)
    assert.deepEqual((await a.links.snapshot()).peers, [])
    assert.deepEqual((await b.links.refresh()).peers, [])
    const rejoined = await b.links.join((await a.links.invite()).invitation.code)
    assert.notEqual(rejoined.peers[0].id, id)
    assert.equal(rejoined.peers[0].status, 'connected')
  } finally { a.links.stop(); b.links.stop() }
})

test('unreadable dialer secret marks the peer offline, explains artifact failure and still revokes locally', async () => {
  const a = await instance('A'), b = await instance('B')
  try {
    const { id } = (await b.links.join((await a.links.invite()).invitation.code)).peers[0]
    b.api.secrets.get = unreadableSecret
    assert.equal((await b.links.refresh()).peers[0].status, 'offline')
    await assert.rejects(b.links.openArtifact(id, { projectId: 'p1', taskId: 't1', artifactId: 'doc' }), /本机连接凭据已失效，请断开后重新连接/)
    assert.deepEqual((await b.links.revoke(id)).peers, [])
    assert.equal(b.secrets.has(`workspace-link:${id}`), false)
    assert.equal((await a.links.snapshot()).peers[0].id, id)
  } finally { a.links.stop(); b.links.stop() }
})

test('two loopback workspaces pair once, share only selected local projects, change scopes, reject credentials, revoke immediately', async () => {
  const a = await instance('A'), b = await instance('B'), c = await instance('C')
  try {
    const invitation = await a.links.invite(), code = invitation.invitation!.code
    const joined = await b.links.join(code), peer = joined.peers[0]
    assert.equal(peer.status, 'connected')
    assert.equal((await a.links.snapshot()).peers.length, 1)
    assert.deepEqual(peer.report!.projects, [])
    const token = b.secrets.get(`workspace-link:${peer.id}`)!
    assert.ok(token)
    assert.equal(JSON.stringify([...a.storage, ...b.storage]).includes(token), false)
    const decoded = JSON.parse(Buffer.from(code.slice(4), 'base64url').toString())
    assert.equal(JSON.stringify([...a.storage, ...b.storage]).includes(decoded.token), false)
    assert.equal(await post(invitation.listening, '/pair', { invite: decoded.token }), 401)
    const setA = async (scope: string, projectIds = ['p1']) => {
      const s = await a.links.snapshot()
      await a.links.share({ id: peer.id, revision: s.revision, scope, projectIds })
      return (await b.links.refresh()).peers[0].report!
    }
    let r = await setA('summary')
    assert.deepEqual(r.projects.map(p => p.id), ['p1'])
    assert.equal(r.projects[0].tasks, undefined)
    assert.equal(r.projects[0].pending, 3)
    assert.equal(r.projects[0].counts.completed, undefined)
    assert.equal(JSON.stringify(r).includes('D:\\'), false)
    r = await setA('details')
    assert.equal(r.projects[0].tasks![0].acceptance[0], '首页布局')
    assert.equal(r.projects[0].tasks![1].decisions[0], '首页采用哪种风格？')
    assert.equal((await setA('summary', ['p2'])).projects[0].id, 'p2')
    assert.deepEqual((await setA('none')).projects, [])
    await setA('details')
    // B sees A, then connects to C and opens only B's project. A's report never enters B's own projection.
    await b.links.join((await c.links.invite()).invitation!.code)
    let bs = await b.links.snapshot()
    const bc = bs.peers.find(p => p.workspaceId !== invitation.workspaceId)!
    await b.links.share({ id: bc.id, revision: bs.revision, scope: 'details', projectIds: ['p1'] })
    const thirdParty = (await c.links.snapshot()).peers[0].report!
    assert.equal(thirdParty.projects[0].name, 'B private project')
    assert.equal(JSON.stringify(thirdParty).includes('A private project'), false)
    assert.equal(await post(invitation.listening, '/sync', { id: peer.id }, 'incorrect'), 401)
    assert.equal(await post(invitation.listening, '/dispatch', {}), 404)
    const beforeRestart = [...a.storage]
    a.links.stop(); await a.links.start()
    assert.deepEqual([...a.storage], beforeRestart)
    const address = (await a.links.snapshot()).listening
    assert.equal(address, invitation.listening)
    const otherConnection = structuredClone(b.storage.get('workspace.links').peers.find((p: { id: string }) => p.id === bc.id))
    assert.deepEqual((await a.links.revoke(peer.id)).peers, [])
    assert.deepEqual(a.storage.get('workspace.links').peers, [])
    assert.equal(await post(address, '/sync', { id: peer.id }, token), 401)
    assert.equal(a.secrets.has(`workspace-link:${peer.id}`), false)
    assert.deepEqual((await b.links.refresh()).peers.map(p => p.id), [bc.id])
    assert.deepEqual(b.storage.get('workspace.links').peers, [otherConnection])
    assert.equal(b.secrets.has(`workspace-link:${peer.id}`), false)

    assert.deepEqual((await b.links.revoke(bc.id)).peers, [])
    assert.deepEqual((await c.links.snapshot()).peers, [])
    assert.deepEqual(c.storage.get('workspace.links').peers, [])
    assert.equal(b.secrets.has(`workspace-link:${bc.id}`), false)
    assert.equal(c.secrets.has(`workspace-link:${bc.id}`), false)

    const rejoined = (await b.links.join((await a.links.invite()).invitation!.code)).peers
    assert.equal(rejoined.length, 1)
    assert.notEqual(rejoined[0].id, peer.id)
    assert.equal(rejoined[0].status, 'connected')
    assert.equal((await a.links.snapshot()).peers[0].id, rejoined[0].id)
    assert.equal(await post(address, '/sync', { id: rejoined[0].id }, token), 401)
  } finally { a.links.stop(); b.links.stop(); c.links.stop() }
})

test('details sync shares current main and scoped live agents without local identifiers', async () => {
  const b = await instance('B'), p = sample().project!, hidden = { ...fresh({ ...refs[1], id: 'hidden' }), hidden: true }
  const session = { handle: 'private-handle', title: '统筹会话', workspace: 'private-workspace', workspaceName: 'private-machine', path: '/private/path', agent: 'antigravity', online: 'online' as const }
  const workspace = { version: 1, revision: 1, runId: 'private-run', requests: [], session }
  const host = mockHost({ storage: { 'project:p1': p as any, 'project:hidden': hidden as any, workspace } })
  const now = Date.now()
  const visible: LiveAgent = { id: 'private-live-agent', terminalId: 'private-terminal', workspaceId: 'private-workspace', projectId: 'p1', agent: 'hermes', role: 'worker', state: 'work', rawState: 'working', title: '正在检查', taskId: p.tasks[0].id, since: now }
  let live = [visible, { ...visible, id: 'unselected', projectId: 'p2', title: '未选项目 agent' },
    { ...visible, id: 'hidden', projectId: 'hidden', title: '隐藏项目 agent' },
    { ...visible, id: 'done', state: 'done' as const, title: '已完成 agent' }]
  let reads = 0, online = true, coordinator!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: api => { coordinator = createCoordinator(api, {
    projects: async () => [...refs, hidden.ref],
    targets: async () => ({ workspaces: [], sessions: online ? [session] : [] }),
    agents: async (_, __, acting) => { reads++; return { ok: true, at: Date.now(), agents: live, main: { handle: acting!.handle, status: online ? {state:'work',since:now} : {state:'offline'} } } }
  }) } }, { host })
  try {
    const before = await coordinator.links.snapshot()
    await coordinator.links.configure({ ...before, name: 'A', host: '127.0.0.1', enabled: true })
    const invitation = await coordinator.links.invite(), joined = await b.links.join(invitation.invitation!.code), id = joined.peers[0].id
    const share = async (scope: string, projectIds: string[]) => {
      await coordinator.links.share({ id, revision: (await coordinator.links.snapshot()).revision, scope, projectIds })
      return (await b.links.refresh()).peers[0].report!
    }
    const summary = await share('summary', ['p1', 'hidden'])
    assert.equal('mainAgent' in summary, false)
    assert.equal('activity' in summary.projects[0], false)
    assert.equal(reads, 0)

    const details = await share('details', ['p1', 'hidden'])
    assert.deepEqual(details.mainAgent, { agent: 'antigravity', title: '统筹会话', online: 'online', activity: { state: 'work', since: now } })
    assert.deepEqual(details.projects.map(p => p.id), ['p1'])
    assert.deepEqual(details.projects[0].activity, { truncated: false, agents: [
      { agent: 'hermes', role: 'worker', state: 'work', title: '正在检查', taskTitle: p.tasks[0].title, since: now }
    ] })
    assert.equal(/handle|runId|terminalId|rawState|taskId|private-|[A-Z]:\\\\|未选项目|隐藏项目|已完成 agent/.test(JSON.stringify(details)), false)

    online = false
    live = [{ ...visible, state: 'need', rawState: 'waiting', title: '等你回复' }, ...Array.from({ length: 25 }, (_, i) => ({ ...visible, id: 'copy-' + i }))]
    const posts = worker.posts.length
    await worker.emit('agent.status.changed', { workspaceId: 'fake', paneKey: 'fake', state: 'waiting', receivedAt: Date.now() })
    const deadline = Date.now() + 2000
    while (!worker.posts.slice(posts).some(p => p.event === 'workspace.agentsChanged')) {
      assert.ok(Date.now() < deadline, 'agent activity was not published')
      await delay(10)
    }
    const updated = (await b.links.refresh()).peers[0].report!
    assert.equal(updated.mainAgent?.online, 'offline')
    assert.equal(updated.projects[0].activity?.agents.length, 20)
    assert.equal(updated.projects[0].activity?.agents[0].title, '等你回复')
    assert.equal(updated.projects[0].activity?.truncated, true)

    await coordinator.store.mutateWorkspace(w => { w.session = { ...session, agent: 'gemini', title: '切换后主会话', handle: 'private-next' } })
    online = true
    live = [{ ...visible, title: '保存项目后更新' }]
    await worker.request('project.settings', { projectId: p.ref.id, revision: p.revision, roles: p.roles })
    const active = (await b.links.refresh()).peers[0].report!
    assert.equal(active.projects[0].activity?.agents[0].title, '保存项目后更新')
    assert.deepEqual(active.mainAgent, { agent: 'gemini', title: '切换后主会话', online: 'online', activity: { state: 'work', since: now } })
  } finally { coordinator.stop(); b.links.stop(); await worker.deactivate() }
})

test('invites expire/cancel, malformed and oversized requests fail closed, explicit binding and scope validation', async () => {
  const a = await instance('A'), b = await instance('B')
  try {
    assert.throws(() => endpoint('http://192.0.2.1:1000'))
    assert.throws(() => endpoint('https://user:secret@example.com'))
    assert.throws(() => endpoint('https://example.com/path'))
    const s = await a.links.snapshot()
    await assert.rejects(() => a.links.configure({ ...s, host: '0.0.0.0' }))
    await assert.rejects(() => a.links.configure({ ...s, host: '0:0:0:0:0:0:0:0' }))
    await assert.rejects(() => a.links.configure({ ...s, host: '192.0.2.1', tls: false }))
    await assert.rejects(() => a.links.configure({ ...s, revision: s.revision + 1 }))
    const invitation = await a.links.invite(), decoded = JSON.parse(Buffer.from(invitation.invitation!.code.slice(4), 'base64url').toString())
    const now = Date.now
    Date.now = () => now() + 120_001
    try { assert.equal(await post(s.listening, '/pair', { invite: decoded.token }), 401) } finally { Date.now = now }
    const cancelled = await a.links.invite(), decodedCancelled = JSON.parse(Buffer.from(cancelled.invitation!.code.slice(4), 'base64url').toString())
    await a.links.cancelInvite()
    assert.equal(await post(s.listening, '/pair', { invite: decodedCancelled.token }), 401)
    assert.equal(await post(s.listening, '/pair', { junk: 'x'.repeat(181000) }), 400)
    await b.links.join((await a.links.invite()).invitation!.code)
    const as = await a.links.snapshot(), p = as.peers[0]
    await assert.rejects(() => a.links.share({ id: p.id, revision: as.revision, scope: 'details', projectIds: ['external-project'] }))
    const token = a.secrets.get(`workspace-link:${p.id}`)!
    const malformed = report([], p, p.workspaceId, 'B')
    const exchange = { messages: [], received: [] }
    for (const route of ['/sync', '/wait'])
      assert.equal(await post(s.listening, route, { id: p.id, exchange, junk: 'x'.repeat(181000) }, token), 400)
    assert.equal(await post(s.listening, '/sync', { id: p.id, report: malformed }, token), 400)
    assert.equal(await post(s.listening, '/sync', { id: p.id, report: malformed, exchange }, token), 200)
    assert.equal(await post(s.listening, '/sync', { id: p.id, report: malformed, exchange: { messages: 'invalid', received: [] } }, token), 400)
    assert.equal(await post(s.listening, '/sync', { id: p.id, report: { ...malformed, workspaceId: 'wrong' }, exchange }, token), 400)
    assert.equal(await post(s.listening, '/sync', { id: p.id, report: { ...malformed, scope: 'none', projects: [{ secret: 'ignored' }] }, exchange }, token), 400)
    const valid = report(b.projects, { scope: 'details', allProjects: false, projectIds: ['p1'] }, p.workspaceId, 'B')
    const agent = { agent: 'A-_' + 'x'.repeat(97), role: 'session', state: 'work', since: Date.now(), title: '检查' }
    const project = { ...valid.projects[0], activity: { truncated: false, agents: [agent] } }
    const mainAgent = { agent: 'qoder', title: '统筹', online: 'online' }
    const packet = { ...valid, mainAgent, projects: [project] }
    assert.equal(await post(s.listening, '/sync', { id: p.id, report: packet, exchange }, token), 200)
    assert.deepEqual(project.tasks?.map(t => t.state), ['review', 'decision'])
    const accepted = (await a.links.snapshot()).peers[0].report
    assert.deepEqual(accepted?.mainAgent, mainAgent)
    assert.deepEqual(accepted?.projects[0].activity, project.activity)
    assert.deepEqual(accepted?.projects[0].tasks, project.tasks)
    const invalidAgentIds = [[], '_agent', 'bad/agent', 'x'.repeat(101)]
    for (const changed of [
      ...[{ state: undefined }, { phase: 'blocked' }].map(change => ({ ...packet, projects: [{ ...project, tasks: [{ ...project.tasks![0], ...change }] }] })),
      { ...packet, mainAgent: undefined }, { ...packet, mainAgent: { ...mainAgent, online: 'somewhere' } },
      { ...packet, projects: [{ ...project, activity: undefined }] },
      { ...packet, projects: [{ ...project, tasks: [{ ...project.tasks![0], state: 'ready' }] }] },
      ...invalidAgentIds.map(agent => ({ ...packet, mainAgent: { ...mainAgent, agent } })),
      ...[...invalidAgentIds.map(agent => ({ agent })), { role: 'owner' }, { state: 'online' }, { since: String(agent.since) }, { title: '甲'.repeat(201) }, { taskTitle: [{}] }]
        .map(change => ({ ...packet, projects: [{ ...project, activity: { truncated: false, agents: [{ ...agent, ...change }] } }] })),
      { ...packet, projects: [{ ...project, activity: { truncated: true, agents: Array(21).fill(agent) } }] },
      { ...packet, projects: Array.from({ length: 6 }, (_, i) => ({ ...project, id: 'p' + i, activity: { truncated: false, agents: Array(20).fill(agent) } })) },
      { ...packet, scope: 'summary' }
    ]) assert.equal(await post(s.listening, '/sync', { id: p.id, report: changed, exchange }, token), 400)
    assert.deepEqual((await a.links.snapshot()).peers[0].report, accepted)
  } finally { a.links.stop(); b.links.stop() }
})

test('Orca catalog controls project visibility, pending counts, writes, notices and the next peer report', async () => {
  const b = await instance('B'), p = sample().project!
  p.deliveries.push({ id: 'queued', state: 'pending', subject: '待发通知', body: '示例' })
  const closed = { ...refs[1], workspace: '' }, replacement = { ...refs[0], id: 'new-p1', repoId: 'new-repo' }
  let catalog = [p.ref, closed], unavailable = true, sends = 0, coordinator!: ReturnType<typeof createCoordinator>
  const host = mockHost({ storage: { 'project:p1': p as any }, results: { 'workspace.list': { workspaces: [], truncated: false } } })
  const worker = await mountWorker({ default: api => { coordinator = createCoordinator(api, {
    projects: async () => { if (unavailable) throw Error('offline'); return catalog },
    send: async (_, d) => { if (!d.id.startsWith('lead-notice:')) sends++; return {} },
    agents: async () => ({ ok: true, at: Date.now(), agents: [{ id: 'test', projectId: 'p1', agent: 'codex', role: 'session', state: 'need', rawState: 'waiting', title: '待处理', since: Date.now() }] })
  }) } }, { host })
  const overview = () => worker.request('workspace.overview')
  try {
    const first = await overview()
    assert.ok(first.error?.includes('无法读取 Orca 项目')); assert.deepEqual(first.projects.map(p => p.ref.id), ['p1'])
    await coordinator.flush('p1'); assert.equal(sends, 0)
    unavailable = false
    const live = await overview()
    assert.deepEqual(live.projects.map(p => p.ref.id), ['p1', 'p2']); assert.ok(live.attention.length > 0)
    const noWorkspace = await worker.request('project.read', { projectId: closed.id })
    assert.deepEqual(noWorkspace.workspaceTarget, { error: '这个项目当前没有工作区' })
    await assert.rejects(() => worker.request('project.openMain', { projectId: closed.id }), /当前没有工作区/)
    assert.deepEqual(host.callsOf('workspace.open'), [])

    const s = await coordinator.links.snapshot()
    await coordinator.links.configure({ ...s, name: 'A', host: '127.0.0.1', enabled: true })
    const joined = await b.links.join((await coordinator.links.invite()).invitation!.code)
    await coordinator.links.share({ id: joined.peers[0].id, revision: (await coordinator.links.snapshot()).revision, scope: 'details', allProjects: true })
    const received = async () => (await b.links.refresh()).peers[0].report
    assert.deepEqual((await received())?.projects.map(p => p.id), ['p1', 'p2'])

    catalog = [closed]
    const input = { projectId: 'p1', revision: p.revision }
    await assert.rejects(() => worker.request('project.agent.submit', { ...input, operation: 'submit', requestId: 'submit', task: {} }), /项目已从 Orca 移除/)
    await assert.rejects(() => worker.request('project.bind', { ...input, operation: 'bind', requestId: 'bind', runId: 'run_p1' }), /项目已从 Orca 移除/)
    await assert.rejects(() => worker.request('project.feedback', { ...input, items: [] }), /项目已从 Orca 移除/)
    await assert.rejects(() => worker.request('workspace.message.receipt', { ...input, requestId: 'message', runId: 'run_main', text: '测试' }), /项目已从 Orca 移除/)
    await assert.rejects(() => worker.request('project.visibility', { ...input, hidden: true }), /项目已从 Orca 移除/)
    await assert.rejects(() => worker.request('project.read', { projectId: 'p1' }), /项目已从 Orca 移除/)
    await coordinator.flush('p1')
    assert.equal(sends, 0)
    assert.deepEqual(await coordinator.store.get('p1'), p)
    const removed = await overview()
    assert.deepEqual(removed.projects.map(p => p.ref.id), ['p2']); assert.deepEqual(removed.attention, [])
    await coordinator.updateStatus()
    assert.equal((host.callsOf('statusBar.update').at(-1) as any).text, '工作间 · 待处理 0')
    assert.deepEqual((await worker.request('workspace.agents')).agents, [])
    assert.deepEqual((await received())?.projects.map(p => p.id), ['p2'])

    unavailable = true
    const cached = await overview()
    assert.ok(cached.error?.includes('无法读取 Orca 项目')); assert.deepEqual(cached.projects.map(p => p.ref.id), ['p2'])
    assert.equal(await received(), undefined)
    unavailable = false
    catalog = []
    assert.deepEqual((await overview()).projects, [])
    unavailable = true
    assert.deepEqual((await overview()).projects, [])
    unavailable = false
    catalog = [replacement, closed]
    const replaced = await overview()
    assert.deepEqual(replaced.projects.map(p => p.ref.id), ['new-p1', 'p2']); assert.deepEqual(replaced.attention, [])
    catalog = [p.ref, closed]
    assert.deepEqual((await worker.request('project.read', { projectId: p.ref.id })).project, p)
    assert.ok((await overview()).attention.length > 0)
    assert.equal(sends, 0)
  } finally { coordinator.stop(); b.links.stop(); await worker.deactivate() }
})

test('the bound main directory leaves the project list, inbox, agents, notices and shared report without losing records', async () => {
  const peer = await instance('B'), p = sample().project!
  p.ref.path = path.resolve('main-folder')
  const other = { ...refs[1], workspace: '', path: path.resolve('other-folder') }
  const nested = { ...other, id: 'nested', path: path.join(p.ref.path, 'separate-project') }
  p.deliveries.push({ id: 'queued', state: 'pending', subject: '待发通知', body: '测试' })
  const session = { handle: 'main', title: '工作间主会话', workspace: 'identity:main', workspaceName: '工作间',
    path: `${process.platform === 'win32' ? p.ref.path.toUpperCase() : p.ref.path}${path.sep}`, agent: 'codex', online: 'online' as const }
  const host = mockHost({ storage: { 'project:p1': p as any } })
  let c!: ReturnType<typeof createCoordinator>, sends = 0
  const worker = await mountWorker({ default: api => { c = createCoordinator(api, {
    projects: async () => [p.ref, other, nested],
    targets: async () => ({ workspaces: [], sessions: [session] }),
    identify: async () => session,
    send: async (_, d) => { if (!d.id.startsWith('lead-notice:')) sends++; return {} },
    agents: async projects => ({ ok: true, at: Date.now(), agents: projects.filter(pr => pr.ref.id === p.ref.id).map(pr => ({ id: 'main', projectId: pr.ref.id,
      agent: 'codex', role: 'session', state: 'need', rawState: 'waiting', title: session.title, since: Date.now() })) })
  }) } }, { host })
  const view = () => worker.request('workspace.overview')
  const ids = async () => (await view()).projects.map(pr => pr.ref.id)
  try {
    assert.deepEqual(await ids(), ['p1', 'p2', 'nested'])
    assert.ok((await view()).attention.some(i => i.projectId === 'p1'))
    const { id } = (await peer.links.join((await c.links.invite()).invitation!.code)).peers[0]
    await c.links.share({ id, revision: (await c.links.snapshot()).revision, scope: 'details', allProjects: true })
    const shared = async () => (await peer.links.refresh()).peers[0].report?.projects.map(p => p.id)
    assert.deepEqual(await shared(), ['p1', 'p2', 'nested'])

    const bound = await worker.request('workspace.agent', { operation: 'bind', revision: 0, runId: 'run_main', currentRunId: 'run_main', caller: session.handle, requestId: 'bind-main' })
    assert.equal(bound.session?.title, session.title)
    assert.deepEqual(await ids(), ['p2', 'nested'])
    assert.equal((await view()).workspace.session?.title, session.title)
    assert.deepEqual((await view()).attention, [])
    assert.deepEqual((await worker.request('projects.list')).projects.map(p => p.id), ['p2', 'nested'])
    await assert.rejects(() => worker.request('project.read', { projectId: 'p1' }), /工作间项目列表/)
    assert.deepEqual((await worker.request('workspace.agents', { refresh: true })).agents, [])
    assert.deepEqual(await shared(), ['p2', 'nested'])
    await c.updateStatus()
    assert.equal((host.callsOf('statusBar.update').at(-1) as any).text, '工作间 · 待处理 0')
    await c.flush('p1')
    assert.equal(sends, 0)
    assert.deepEqual(await c.store.get('p1'), p)

    // Simulate the saved state after takeover; its old-session notice is covered by the takeover tests.
    await c.store.mutateWorkspace(w => { w.session = { ...session, path: other.path } })
    assert.deepEqual(await ids(), ['p1', 'nested'])
    assert.deepEqual(await shared(), ['p1', 'nested'])
    await c.store.mutateWorkspace(w => { w.runId = '' })
    assert.deepEqual(await ids(), ['p1', 'p2', 'nested'])
    assert.deepEqual(await shared(), ['p1', 'p2', 'nested'])
    assert.deepEqual(await c.store.get('p1'), p)
    assert.equal(sends, 0)
  } finally { c.stop(); peer.links.stop(); await worker.deactivate() }
})

test('refresh does not broadcast changes when there is no outbound peer to sync', async () => {
  let changed = 0
  const api = { storage: { get: async (key: string) => key !== 'workspace.links' ? null : ({ version: 1, revision: 0, workspaceId: 'own', name: 'own', enabled: false, host: '127.0.0.1', port: 0, publicUrl: '', tls: false, peers: [] }) } }
  const links = new WorkspaceLinks(api as unknown as OrcaWorkerApi, async () => [], () => { changed++ }, undefined, undefined, undefined, testFiles())
  await links.refresh(); assert.equal(changed, 0); links.stop()
})

timedTest('healthy waits skip fallback reports and unchanged heartbeats, then carry changes and cold-start reports', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() })
  const a = await instance('listener'), b = await instance('dialer', false)
  let restarted: WorkspaceLinks | undefined
  try {
    const id = (await b.links.join((await a.links.invite()).invitation!.code)).peers[0].id
    for (const side of [a, b]) await side.links.share({ id, revision: (await side.links.snapshot()).revision, scope: 'summary', projectIds: ['p1'] })
    await a.links.start(); await b.links.start()
    const settled = () => until(() => (a.links as any).waiters.has(id) && !(b.links as any).syncing.size)
    await settled()
    const before = [structuredClone(a.counts), structuredClone(b.counts)]
    const tick = async (ms: number) => { t.mock.timers.tick(ms); await new Promise<void>(resolve => setImmediate(resolve)) }
    for (let i = 0; i < 2; i++) {
      await tick(10_000); await tick(10_000); await tick(5000)
      ;(a.links as any).waiters.get(id)()
      await settled()
      assert.equal((await a.links.snapshot()).peers[0].status, 'connected')
      assert.equal((await b.links.snapshot()).peers[0].status, 'connected')
    }
    assert.deepEqual([a.counts, b.counts], before)
    await b.links.refresh()
    assert.deepEqual([a.counts.changes, b.counts.changes], before.map(c => c.changes))

    a.projects[0].ref.name = 'changed while waiting'
    a.links.localChanged()
    await until(async () => (await b.links.snapshot()).peers[0].report?.projects[0]?.name === 'changed while waiting')
    assert.ok(b.counts.changes > before[1].changes)
    b.links.stop()
    restarted = b.create()
    assert.equal((await restarted.snapshot()).peers[0].report, undefined)
    await restarted.start()
    await until(async () => (await restarted!.snapshot()).peers[0].report?.projects[0]?.name === 'changed while waiting')
    assert.equal((await restarted.snapshot()).peers[0].scope, 'summary')
  } finally { restarted?.stop(); a.links.stop(); b.links.stop() }
})

timedTest('an endpoint without wait keeps fallback repair, offline transitions and revocation', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const a = await instance('old listener'), b = await instance('dialer', false)
  let target = ''
  const proxy = http.createServer((req, res) => {
    if (req.url === '/wait') { req.resume(); res.writeHead(404); res.end('{}'); return }
    const hop = http.request(target + req.url, { method: req.method, headers: req.headers }, incoming => { res.writeHead(incoming.statusCode!, incoming.headers); incoming.pipe(res) })
    hop.on('error', () => res.destroy()); res.on('close', () => hop.destroy()); req.pipe(hop)
  })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  try {
    const invite = await a.links.invite()
    target = invite.listening
    const code = JSON.parse(Buffer.from(invite.invitation!.code.slice(4), 'base64url').toString())
    code.url = 'http://127.0.0.1:' + (proxy.address() as AddressInfo).port
    const id = (await b.links.join('AB1.' + Buffer.from(JSON.stringify(code)).toString('base64url'))).peers[0].id
    await a.links.share({ id, revision: (await a.links.snapshot()).revision, scope: 'summary', projectIds: ['p1'] })
    await b.links.refresh(); await b.links.start()
    await until(() => !(b.links as any).watchers.size)
    a.projects[0].ref.name = 'old peer changed'
    t.mock.timers.tick(10_000)
    await until(async () => (await b.links.snapshot()).peers[0].report?.projects[0]?.name === 'old peer changed')
    a.links.stop(); t.mock.timers.tick(10_000)
    await until(async () => (await b.links.snapshot()).peers[0].status === 'offline')
    const changes = b.counts.changes
    await b.links.refresh(); assert.equal(b.counts.changes, changes)
    await a.links.start(); t.mock.timers.tick(10_000)
    await until(async () => (await b.links.snapshot()).peers[0].status === 'connected')
    assert.deepEqual((await b.links.snapshot()).peers[0].report?.projects.map(p => p.id), ['p1'])
    await a.links.revoke(id); t.mock.timers.tick(10_000)
    await until(async () => (await b.links.snapshot()).peers.length === 0)
    assert.equal(b.secrets.has('workspace-link:' + id), false)
  } finally { a.links.stop(); b.links.stop(); proxy.closeAllConnections(); proxy.close() }
})

test('concurrent refreshes share a report read and sync while unchanged reports do not broadcast', async () => {
  const a = await instance('listener'), b = await instance('dialer')
  let release!: () => void
  try {
    const id = (await b.links.join((await a.links.invite()).invitation!.code)).peers[0].id
    await b.links.share({ id, revision: (await b.links.snapshot()).revision, scope: 'summary', projectIds: ['p1'] })
    const before = structuredClone(b.counts), aChanges = a.counts.changes
    const gate = new Promise<void>(resolve => { release = resolve })
    ;(b.links as any).projects = async () => { b.counts.projects++; await gate; return b.projects }
    const first = b.links.refresh()
    await until(() => b.counts.projects > before.projects)
    const second = b.links.refresh()
    await new Promise<void>(resolve => setImmediate(resolve))
    release(); await Promise.all([first, second])
    assert.equal(b.counts.projects, before.projects + 1)
    assert.equal(b.counts.changes, before.changes)
    assert.equal(a.counts.changes, aChanges)
  } finally { release?.(); a.links.stop(); b.links.stop() }
})

test('a new remote version during a shared sync is repaired before the watcher returns to idle', async () => {
  const a = await instance('listener'), b = await instance('dialer', false)
  let release!: () => void
  try {
    const id = (await b.links.join((await a.links.invite()).invitation!.code)).peers[0].id
    await a.links.share({ id, revision: (await a.links.snapshot()).revision, scope: 'summary', projectIds: ['p1'] })
    await b.links.refresh(); await a.links.start(); await b.links.start()
    await until(() => (a.links as any).waiters.has(id) && !(b.links as any).syncing.size)
    const original = (a.links as any).localReport.bind(a.links)
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered = false
    ;(a.links as any).localReport = async (...args: unknown[]) => {
      const report = await original(...args)
      if (!entered) { entered = true; await gate }
      return report
    }
    const refresh = b.links.refresh()
    await until(() => entered)
    a.projects[0].ref.name = 'updated after report was collected'
    a.links.localChanged()
    await until(() => !(a.links as any).signaling)
    release(); await refresh
    await until(async () => (await b.links.snapshot()).peers[0].report?.projects[0]?.name === 'updated after report was collected')
  } finally { release?.(); a.links.stop(); b.links.stop() }
})

test('a local message queued during a shared sync still gets its own delivery round', async () => {
  const a = await instance('listener'), b = await instance('dialer')
  let release!: () => void
  try {
    const id = (await b.links.join((await a.links.invite()).invitation!.code)).peers[0].id
    const original = (a.links as any).localReport.bind(a.links)
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered = false
    ;(a.links as any).localReport = async (...args: unknown[]) => { entered = true; await gate; return original(...args) }
    const refresh = b.links.refresh()
    await until(() => entered)
    const send = b.links.send({ id, requestId: 'in-flight', text: 'queued after the first packet' })
    await until(async () => (await b.links.snapshot(true)).peers[0].pendingMessages === 1)
    release(); await Promise.all([refresh, send])
    assert.equal((await b.links.snapshot(true)).peers[0].pendingMessages, 0)
    assert.deepEqual((await a.links.snapshot(true)).peers[0].recentMessages?.map(m => [m.requestId, m.state]), [['in-flight', 'received']])
  } finally { release?.(); a.links.stop(); b.links.stop() }
})

test('an attachment packet reads its pending journal once for metadata and its chunk', async () => {
  const files = testFiles(), side = await instance('dialer', false, undefined, files)
  const root = await mkdtemp(path.join(os.tmpdir(), 'link-journal-read-'))
  try {
    const file = path.join(root, 'note.txt'), contents = Buffer.from('one shared journal read')
    await writeFile(file, contents)
    await (side.links as any).messages.send('peer', { requestId: 'file', text: '', files: [file] })
    let reads = 0
    const journal = files.messageJournal.bind(files)
    files.messageJournal = async () => { reads++; return journal() }
    const packet = await (side.links as any).packet({ id: 'peer' }, undefined, { received: [] })
    assert.equal(reads, 1)
    assert.deepEqual(Buffer.from(packet.exchange.messages[0].chunk.data, 'base64'), contents)
    assert.equal(side.counts.projects, 0)
  } finally { side.links.stop(); await rm(root, { recursive: true, force: true }) }
})

timedTest('catalog polling backs off on an idle reverse link and resumes faster after activity', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const peer = { id: 'peer', workspaceId: 'remote', name: 'remote', endpoint: '', state: 'active', scope: 'details', allProjects: true, projectIds: [] }
  const api = { storage: { get: async (key: string) => key !== 'workspace.links' ? null : ({
    version: 1, revision: 0, workspaceId: 'own', name: 'own', enabled: false, host: '127.0.0.1', port: 0, publicUrl: '', tls: false, peers: [peer]
  }) } }
  let reads = 0
  const links = new WorkspaceLinks(api as unknown as OrcaWorkerApi, async () => [], () => {}, undefined, undefined, undefined, testFiles(), async () => { reads++ })
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await new Promise<void>(resolve => setImmediate(resolve)) }
  try {
    await links.start()
    await tick(1000); assert.equal(reads, 0)
    await tick(1000); assert.equal(reads, 1)
    await tick(3999); assert.equal(reads, 1)
    await tick(1); assert.equal(reads, 2)
    await tick(7999); assert.equal(reads, 2)
    await tick(1); assert.equal(reads, 3)
    links.localChanged(); await tick(0)
    await tick(2000); assert.equal(reads, 4)
    links.stop(); await tick(8000); assert.equal(reads, 4)
  } finally { links.stop() }
})

test('report filters old completed tasks to latest 1', () => {
  const p = structuredClone(sample().project!)
  p.tasks.push(
    { id: 'done-1', title: '旧已完成 1', goal: 'g', progress: '', phase: 'completed', executions: [], artifacts: [], acceptance: [], decisions: [], sourceIds: [], updatedAt: '2026-10-01T00:00:00.000Z' },
    { id: 'done-2', title: '最新已完成', goal: 'g', progress: '', phase: 'completed', executions: [], artifacts: [], acceptance: [], decisions: [], sourceIds: [], updatedAt: '2026-11-01T00:00:00.000Z' },
    { id: 'done-3', title: '旧已完成 2', goal: 'g', progress: '', phase: 'completed', executions: [], artifacts: [], acceptance: [], decisions: [], sourceIds: [], updatedAt: '2026-10-15T00:00:00.000Z' }
  )
  const wire = report([p], { scope: 'details', allProjects: true, projectIds: [] }, 'ws-a', 'A')
  assert.equal(wire.projects[0].counts.completed, 3)
  assert.deepEqual(wire.projects[0].tasks?.map(t => t.title), [p.tasks[0].title, p.tasks[1].title, '最新已完成'])
})

test('localChanged skips unchanged reportHash pushes and wakes, and syncs on real shared changes', async () => {
  const a = await instance('listener'), b = await instance('dialer', false)
  let syncRequests = 0, target = ''
  const proxy = http.createServer((req, res) => {
    if (req.url === '/sync') syncRequests++
    const hop = http.request(target + req.url, { method: req.method, headers: req.headers }, incoming => {
      res.writeHead(incoming.statusCode!, incoming.headers); incoming.pipe(res)
    })
    hop.on('error', () => res.destroy()); res.on('close', () => hop.destroy()); req.pipe(hop)
  })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  try {
    await a.links.start(); await b.links.start()
    const invite = await a.links.invite()
    target = invite.listening
    const code = JSON.parse(Buffer.from(invite.invitation!.code.slice(4), 'base64url').toString())
    code.url = 'http://127.0.0.1:' + (proxy.address() as AddressInfo).port
    const { id } = (await b.links.join('AB1.' + Buffer.from(JSON.stringify(code)).toString('base64url'))).peers[0]
    await a.links.share({ id, revision: (await a.links.snapshot()).revision, scope: 'summary', projectIds: ['p1'] })
    await b.links.share({ id, revision: (await b.links.snapshot()).revision, scope: 'summary', projectIds: ['p1'] })
    await until(() => (a.links as any).waiters.has(id) && !(b.links as any).syncing.size)
    const beforeSyncs = syncRequests
    // Mutating an unshared project (p2) or firing localChanged without shared changes skips /sync in both directions.
    b.projects[1].ref.name = 'unshared dialer change'
    a.projects[1].ref.name = 'unshared listener change'
    b.links.localChanged(); a.links.localChanged()
    await until(() => !(b.links as any).signaling && !(a.links as any).signaling)
    await delay(50)
    assert.equal(syncRequests, beforeSyncs)
    // Mutating the shared project (p1) triggers sync immediately.
    b.projects[0].ref.name = 'shared dialer change'
    b.links.localChanged()
    await until(async () => (await a.links.snapshot()).peers[0].report?.projects[0]?.name === 'shared dialer change')
    assert.ok(syncRequests > beforeSyncs)
    const afterDialer = syncRequests
    a.projects[0].ref.name = 'shared listener change'
    a.links.localChanged()
    await until(async () => (await b.links.snapshot()).peers[0].report?.projects[0]?.name === 'shared listener change')
    assert.ok(syncRequests > afterDialer)
  } finally { a.links.stop(); b.links.stop(); proxy.closeAllConnections(); proxy.close() }
})

timedTest('zero-peer links stop both fallback and catalog timers and start them on demand', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const a = await instance('listener'), b = await instance('dialer', false)
  let catalogReads = 0
  ;(a.links as any).checkCatalog = async () => { catalogReads++ }
  ;(b.links as any).checkCatalog = async () => { catalogReads++ }
  try {
    await a.links.start(); await b.links.start()
    assert.equal((a.links as any).timer, undefined)
    assert.equal((a.links as any).catalogTimer, undefined)
    assert.equal((b.links as any).timer, undefined)
    assert.equal((b.links as any).catalogTimer, undefined)
    t.mock.timers.tick(30_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(catalogReads, 0)
    const { id } = (await b.links.join((await a.links.invite()).invitation!.code)).peers[0]
    assert.ok((a.links as any).timer)
    assert.ok((a.links as any).catalogTimer)
    assert.ok((b.links as any).timer)
    assert.ok((b.links as any).catalogTimer)
    await a.links.revoke(id)
    assert.equal((a.links as any).timer, undefined)
    assert.equal((a.links as any).catalogTimer, undefined)
    await b.links.revoke(id)
    assert.equal((b.links as any).timer, undefined)
    assert.equal((b.links as any).catalogTimer, undefined)
  } finally { a.links.stop(); b.links.stop() }
})

test('scheduleCatalog serializes with peer changes (no TOCTOU hasPeers=false) and stop() guards in-flight sentReportHash writes', async () => {
  const a = await instance('listener'), b = await instance('dialer', false)
  let syncCalls = 0, releaseSync!: () => void, syncEntered!: () => void
  const syncGate = new Promise<void>(r => { releaseSync = r })
  const syncStarted = new Promise<void>(r => { syncEntered = r })
  let target = ''
  const proxy = http.createServer((req, res) => {
    if (req.url === '/sync') {
      syncCalls++
      if (syncCalls >= 2) {
        syncEntered()
        void syncGate.then(() => {
          const hop = http.request(target + req.url, { method: req.method, headers: req.headers }, incoming => {
            res.writeHead(incoming.statusCode!, incoming.headers); incoming.pipe(res)
          })
          hop.on('error', () => res.destroy()); req.pipe(hop)
        })
        return
      }
    }
    const hop = http.request(target + req.url, { method: req.method, headers: req.headers }, incoming => {
      res.writeHead(incoming.statusCode!, incoming.headers); incoming.pipe(res)
    })
    hop.on('error', () => res.destroy()); res.on('close', () => hop.destroy()); req.pipe(hop)
  })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  try {
    ;(b.links as any).checkCatalog = async () => {}
    await a.links.start(); await b.links.start()
    const invite = await a.links.invite()
    target = invite.listening
    const code = JSON.parse(Buffer.from(invite.invitation!.code.slice(4), 'base64url').toString())
    code.url = 'http://127.0.0.1:' + (proxy.address() as AddressInfo).port
    const { id } = (await b.links.join('AB1.' + Buffer.from(JSON.stringify(code)).toString('base64url'))).peers[0]
    await b.links.share({ id, revision: (await b.links.snapshot()).revision, scope: 'summary', projectIds: ['p1'] })

    // A-M3: simulate catalogTimer firing right as revoke + re-join happens in serial(); hasPeers must remain true.
    ;(b.links as any).catalogDelay = 5
    ;(b.links as any).scheduleCatalog()
    const invite2 = await a.links.invite()
    const code2 = JSON.parse(Buffer.from(invite2.invitation!.code.slice(4), 'base64url').toString())
    code2.url = 'http://127.0.0.1:' + (proxy.address() as AddressInfo).port
    const revokeAndRejoin = b.links.revoke(id).then(() => b.links.join('AB1.' + Buffer.from(JSON.stringify(code2)).toString('base64url')))
    await delay(20)
    const rejoined = await revokeAndRejoin
    assert.equal(rejoined.peers.length, 1)
    await delay(30)
    assert.equal((b.links as any).hasPeers, true)
    assert.ok((b.links as any).catalogTimer)

    // A-L1: stop() during in-flight /sync must not repopulate sentReportHash after response arrives.
    const peerId = rejoined.peers[0].id
    await b.links.share({ id: peerId, revision: (await b.links.snapshot()).revision, scope: 'summary', projectIds: ['p1'] })
    const inFlight = (b.links as any).syncOne(peerId, undefined, false)
    await syncStarted
    b.links.stop()
    releaseSync()
    await inFlight
    assert.equal((b.links as any).sentReportHash.size, 0)
  } finally { releaseSync?.(); a.links.stop(); b.links.stop(); proxy.closeAllConnections(); proxy.close() }
})

test('peer links share hasSummaryImage without leaking local paths, preserve empty details, and reject invalid summary images directly without fallback', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'link-summary-image-'))
  const root = path.join(temp, 'project'), shots = path.join(temp, 'shots')
  await mkdir(root); await mkdir(shots)
  await symlink(shots, path.join(root, 'mounted'), 'junction')
  const accBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6])
  const decBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"></svg>')
  const accPath = path.join(shots, 'comic-acc.png'), decPath = path.join(root, 'mounted', 'comic-dec.svg')
  const mdPath = path.join(shots, 'not-image.md'), realPath = path.join(shots, 'report.md')
  const hugePath = path.join(shots, 'huge-comic.png')
  await writeFile(accPath, accBytes); await writeFile(decPath, decBytes)
  await writeFile(mdPath, '# nope'); await writeFile(realPath, '# real deliverable')
  await writeFile(hugePath, Buffer.alloc(10 * 1024 ** 2 + 1, 0x42))

  const a = await instance('listener'), b = await instance('dialer')
  try {
    const p = fresh({ ...refs[0], id: 'p1', path: root })
    submitTask(p, {
      id: 't-comic', title: '漫画验收', goal: '跨工作间同步', phase: 'ready',
      artifacts: [{ id: 'doc', label: '说明文档', url: realPath, version: 'v1' }],
      acceptance: [
        { id: 'acc-1', title: '图卡一', details: '', summaryImage: accPath, artifactIds: ['doc'] },
        { id: 'acc-md', title: '非法图', details: '文本', summaryImage: mdPath, artifactIds: ['doc'] },
        { id: 'acc-huge', title: '超大图', details: '文本', summaryImage: hugePath, artifactIds: ['doc'] },
        { id: 'acc-web', title: '外链图', details: '文本', summaryImage: 'https://example.com/comic.png', artifactIds: ['doc'] }
      ],
      decisions: [
        { id: 'dec-1', question: '选方案', summaryImage: decPath, options: ['甲', '乙'] }
      ]
    })
    a.projects.splice(0, a.projects.length, p)
    b.projects.splice(0, b.projects.length, p)
    await a.links.start(); await b.links.start()
    const invite = await a.links.invite()
    const peerId = (await b.links.join(invite.invitation!.code)).peers[0].id
    await a.links.share({ id: peerId, revision: (await a.links.snapshot()).revision, scope: 'details', projectIds: ['p1'], delegateFeedback: true })
    await b.links.share({ id: peerId, revision: (await b.links.snapshot()).revision, scope: 'details', projectIds: ['p1'], delegateFeedback: true })
    await b.links.refresh()

    const reportObj = (await b.links.snapshot()).peers[0].report!
    const serialized = JSON.stringify(reportObj)
    assert.equal(serialized.includes(temp), false)
    assert.equal(serialized.includes('comic-acc.png'), false)
    assert.equal(serialized.includes('comic-dec.svg'), false)

    const remoteTask = reportObj.projects[0].feedback!.tasks[0]
    assert.deepEqual(remoteTask.artifacts.map(x => x.id), ['doc'])
    assert.equal(remoteTask.acceptance[0].hasSummaryImage, true)
    assert.equal(remoteTask.acceptance[0].summaryImage, undefined)
    assert.equal(remoteTask.acceptance[0].details, '')
    assert.equal(remoteTask.decisions[0].hasSummaryImage, true)
    assert.equal(remoteTask.decisions[0].summaryImage, undefined)

    // Stream both acceptance and decision summary images over workspace.linkArtifact.
    const accFile = await b.links.openArtifact(peerId, { projectId: 'p1', taskId: 't-comic', artifactId: 'summary:acceptance:acc-1' })
    assert.equal(accFile.type, 'image/png')
    assert.equal(accFile.method, 'direct')
    const accChunk = await b.links.readArtifact(peerId, accFile.key, 0)
    assert.deepEqual(Buffer.from(accChunk, 'base64'), accBytes)

    const decFile = await b.links.openArtifact(peerId, { projectId: 'p1', taskId: 't-comic', artifactId: 'summary:decision:dec-1' })
    assert.equal(decFile.type, 'image/svg+xml')
    assert.equal(decFile.method, 'direct')
    const decChunk = await b.links.readArtifact(peerId, decFile.key, 0)
    assert.deepEqual(Buffer.from(decChunk, 'base64'), decBytes)

    // Pull-mode direct failures return exact preview reasons without falling back to chunks.
    const logs: string[] = []
    const origRecord = (b.links as any).artifacts.record.bind((b.links as any).artifacts)
    ;(b.links as any).artifacts.record = (dir: string, state: string, ...rest: unknown[]) => {
      logs.push(`${dir}:${state}`)
      return origRecord(dir, state, ...rest)
    }
    await assert.rejects(() => b.links.openArtifact(peerId, { projectId: 'p1', taskId: 't-comic', artifactId: 'summary:acceptance:acc-md' }), /仅支持预览 PNG、JPEG、GIF、WebP 或 SVG/)
    await assert.rejects(() => b.links.openArtifact(peerId, { projectId: 'p1', taskId: 't-comic', artifactId: 'summary:acceptance:acc-huge' }), /图片超过 10 MiB 预览上限/)
    await assert.rejects(() => b.links.openArtifact(peerId, { projectId: 'p1', taskId: 't-comic', artifactId: 'summary:acceptance:acc-web' }), /此成果是网页链接/)
    await assert.rejects(() => b.links.openArtifact(peerId, { projectId: 'p1', taskId: 't-comic', artifactId: 'summary:acceptance:unknown' }), /没有登记此成果/)
    p.tasks[0].decisions[0].answer = null
    await assert.rejects(() => b.links.openArtifact(peerId, { projectId: 'p1', taskId: 't-comic', artifactId: 'summary:decision:dec-1' }), /未关联开放/)
    assert.equal(logs.includes('receive:fallback'), false)

    // Push-mode (listener A requesting from dialer B) rejects immediately without hitting the 5s fallback timeout.
    const started = Date.now()
    await assert.rejects(() => a.links.openArtifact(peerId, { projectId: 'p1', taskId: 't-comic', artifactId: 'summary:acceptance:acc-md' }), /仅支持预览 PNG、JPEG、GIF、WebP 或 SVG/)
    assert.ok(Date.now() - started < 3000, 'push-mode rejection must not wait for 5s fallback timeout')
  } finally { a.links.stop(); b.links.stop(); await rm(temp, { recursive: true, force: true }) }
})

test('taskAttention and groupedAttention propagate submittedAt and retain the latest valid timestamp per group', () => {
  const project = structuredClone(sample().project!)
  const reviewTask = project.tasks[0]
  reviewTask.phase = 'ready'
  reviewTask.updatedAt = '2026-12-01T08:00:00.000Z'
  reviewTask.submittedAt = '2026-12-05T09:00:00.000Z'
  reviewTask.decisions = [
    { id: 'd-old', question: '旧决定', options: ['甲'], presentedAt: '2026-12-06T10:00:00.000Z', history: [] },
    { id: 'd-new', question: '新决定', options: ['乙'], presentedAt: '2026-12-10T11:30:00.000Z', history: [] },
    { id: 'd-fallback', question: '兜底决定', options: ['丙'], history: [] }
  ]
  reviewTask.acceptance = [
    { id: 'a-old', title: '旧验收', details: '旧', artifactIds: [], revision: 1, status: 'pending', history: [], fingerprint: 'a'.repeat(64), submittedAt: '2026-12-07T08:00:00.000Z' },
    { id: 'a-new', title: '新验收', details: '新', artifactIds: [], revision: 2, status: 'pending', history: [], fingerprint: 'b'.repeat(64), submittedAt: '2026-12-10T14:20:00.000Z' },
    { id: 'a-rework', title: '返修项', details: '改', artifactIds: [], revision: 1, status: 'changes_requested', history: [{ at: '2026-12-09T18:00:00.000Z', revision: 1, result: 'changes_requested', note: '重做' }], fingerprint: 'c'.repeat(64), submittedAt: '2026-12-04T00:00:00.000Z' }
  ]
  const blockedTask = structuredClone(project.tasks[1])
  blockedTask.id = 't-blocked'
  blockedTask.phase = 'blocked'
  blockedTask.blockedRevision = 1
  blockedTask.decisions = []
  blockedTask.acceptance = []
  blockedTask.submittedAt = '2026-12-08T16:45:00.000Z'
  blockedTask.updatedAt = '2026-12-02T00:00:00.000Z'

  const items = [...taskAttention('p1', reviewTask), ...taskAttention('p1', blockedTask)]
  assert.equal(items.find(i => i.itemId === 'd-old')?.submittedAt, '2026-12-06T10:00:00.000Z')
  assert.equal(items.find(i => i.itemId === 'd-fallback')?.submittedAt, '2026-12-05T09:00:00.000Z')
  assert.equal(items.find(i => i.itemId === 'a-old')?.submittedAt, '2026-12-07T08:00:00.000Z')
  assert.equal(items.find(i => i.itemId === 'a-rework')?.submittedAt, '2026-12-09T18:00:00.000Z')
  assert.equal(items.find(i => i.kind === 'blocked')?.submittedAt, '2026-12-08T16:45:00.000Z')

  const grouped = groupedAttention([
    { projectId: 'p1', taskId: reviewTask.id, itemId: 'r-bad', title: '坏时间', summary: '坏', kind: 'review', itemRevision: 1, fingerprint: '0'.repeat(64), submittedAt: 'not-a-date' },
    ...items
  ])
  assert.deepEqual(grouped.map(g => g.kind), ['decision', 'blocked', 'review'])
  assert.equal(grouped.find(g => g.kind === 'decision')?.submittedAt, '2026-12-10T11:30:00.000Z')
  assert.equal(grouped.find(g => g.kind === 'blocked')?.submittedAt, '2026-12-08T16:45:00.000Z')
  assert.equal(grouped.find(g => g.kind === 'review')?.submittedAt, '2026-12-10T14:20:00.000Z')
})

test('peer links pass through delegated submittedAt/presentedAt/updatedAt, accept legacy peers, and reject invalid timestamps', async () => {
  const a = await instance('listener'), b = await instance('dialer')
  try {
    const p = fresh({ ...refs[0], id: 'p1' })
    submitTask(p, {
      id: 't-review', title: '跨工作间验收', goal: '验证提交时间', phase: 'ready',
      artifacts: [{ id: 'doc', label: '核对说明', url: 'https://example.com/doc', version: 'v1' }],
      acceptance: [{ id: 'acc-1', title: '检查时间', details: '核对时间展示', artifactIds: ['doc'] }],
      decisions: [{ id: 'dec-1', question: '选择方向', options: ['甲', '乙'] }]
    })
    submitTask(p, { id: 't-blocked', title: '跨工作间受阻', goal: '等待操作', progress: '请确认权限', phase: 'blocked' })
    p.tasks[0].submittedAt = '2026-12-10T09:10:00.000Z'
    p.tasks[0].updatedAt = '2026-12-10T09:12:00.000Z'
    p.tasks[0].acceptance[0].submittedAt = '2026-12-10T09:15:00.000Z'
    p.tasks[0].decisions[0].presentedAt = '2026-12-10T09:20:00.000Z'
    p.tasks[1].submittedAt = '2026-12-10T08:05:00.000Z'
    p.tasks[1].updatedAt = '2026-12-10T08:06:00.000Z'
    a.projects.splice(0, a.projects.length, p)

    const invite = await a.links.invite()
    const peerId = (await b.links.join(invite.invitation!.code)).peers[0].id
    await a.links.share({ id: peerId, revision: (await a.links.snapshot()).revision, scope: 'details', projectIds: ['p1'], delegateFeedback: true })
    await b.links.refresh()

    const receivedTasks = (await b.links.snapshot()).peers[0].report!.projects[0].feedback!.tasks
    const remoteReview = receivedTasks.find(t => t.id === 't-review')!
    const remoteBlocked = receivedTasks.find(t => t.id === 't-blocked')!
    assert.equal(remoteReview.submittedAt, '2026-12-10T09:10:00.000Z')
    assert.equal(remoteReview.updatedAt, '2026-12-10T09:12:00.000Z')
    assert.equal(remoteReview.acceptance[0].submittedAt, '2026-12-10T09:15:00.000Z')
    assert.equal(remoteReview.decisions[0].presentedAt, '2026-12-10T09:20:00.000Z')
    assert.equal(remoteBlocked.submittedAt, '2026-12-10T08:05:00.000Z')
    assert.equal(remoteBlocked.updatedAt, '2026-12-10T08:06:00.000Z')

    // Legacy peer omitting all optional timestamp fields on delegated tasks/items is 100% accepted.
    const aPeer = (await a.links.snapshot()).peers[0]
    const token = a.secrets.get(`workspace-link:${peerId}`)!
    const baseReport = report([p], { scope: 'details', allProjects: true, projectIds: [], delegateFeedback: true }, aPeer.workspaceId, 'B')
    const legacyReport = structuredClone(baseReport)
    for (const task of legacyReport.projects[0].feedback!.tasks) {
      delete task.submittedAt
      delete task.updatedAt
      for (const acc of task.acceptance) delete acc.submittedAt
      for (const dec of task.decisions) delete dec.presentedAt
    }
    assert.equal(await post(invite.listening, '/sync', { id: peerId, report: legacyReport, exchange: { messages: [], received: [] } }, token), 200)
    const legacyReceived = (await a.links.snapshot()).peers[0].report!.projects[0].feedback!.tasks[0]
    assert.equal(legacyReceived.submittedAt, undefined)
    assert.equal(legacyReceived.updatedAt, undefined)
    assert.equal(legacyReceived.acceptance[0].submittedAt, undefined)
    assert.equal(legacyReceived.decisions[0].presentedAt, undefined)

    // Invalid timestamp strings are rejected with 400.
    const invalidPayloads = [
      (r: typeof baseReport) => { r.projects[0].feedback!.tasks[0].submittedAt = 'not-a-timestamp' },
      (r: typeof baseReport) => { r.projects[0].feedback!.tasks[0].updatedAt = '' },
      (r: typeof baseReport) => { r.projects[0].feedback!.tasks[0].decisions[0].presentedAt = '2026-13-99T99:99:99Z' },
      (r: typeof baseReport) => { r.projects[0].feedback!.tasks[0].acceptance[0].submittedAt = 'x'.repeat(101) }
    ]
    for (const mutate of invalidPayloads) {
      const bad = structuredClone(baseReport)
      mutate(bad)
      assert.equal(await post(invite.listening, '/sync', { id: peerId, report: bad, exchange: { messages: [], received: [] } }, token), 400)
    }
  } finally { a.links.stop(); b.links.stop() }
})
