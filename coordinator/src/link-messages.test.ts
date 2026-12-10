import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Delivery } from './model'
import { testCoordinator as createCoordinator, testFiles } from './test-runtime'
import { LinkMessages } from './link-messages'
import { fingerprint, maxMessageLength } from './store'
import { fileChunkBytes, LinkFiles, maxLinkFileBytes, safeNames } from './link-files'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { refs } from './fixtures'
import type { CoordinatorRuntime } from './runtime'


async function workspace(name: string, bound: boolean, savedDeliveries: Delivery[] = [], files = testFiles(), extra?: Partial<CoordinatorRuntime>) {
  const sends: { runId: string; delivery: Delivery }[] = []
  const host = mockHost({ storage: {
    workspace: { version: 1, revision: 0, runId: bound ? name + '_run' : '', requests: [] },
    ...(savedDeliveries.length ? { 'workspace.messaging': { version: 1, revision: 0,
      feishu: { enabled: false, appId: '', chatIds: [], senderIds: [] }, inbox: [], deliveries: savedDeliveries as any } } : {})
  } })
  let coordinator!: ReturnType<typeof createCoordinator>
  const worker = await mountWorker({ default: (api: OrcaWorkerApi) => {
    coordinator = createCoordinator(api, {
      identify: async handle => ({ handle, title: name, workspace: name, workspaceName: name, path: '/', agent: 'codex', online: 'online' }),
      send: async (runId, delivery) => { if (!delivery.id.startsWith('lead-notice:')) sends.push({ runId, delivery }); return {} },
      ...extra
    }, undefined, undefined, files)
  } }, { host })
  const read = () => worker.request('workspace.links', { operation: 'read' })
  const send = (id: string, requestId: string, text: string, runId = name + '_run', files?: string[]) => worker.request('workspace.links', { operation: 'send', id, runId, requestId, text, ...(files ? { files } : {}) })
  const bind = () => worker.request('workspace.agent', { operation: 'bind', revision: 0, runId: name + '_run', caller: 'test-' + name, requestId: 'test-bind' })
  return { worker, host, coordinator, read, send, bind, sends, files,
    async close() { coordinator.stop(); await worker.deactivate() } }
}

async function pair(a: Awaited<ReturnType<typeof workspace>>, b: Awaited<ReturnType<typeof workspace>>, forward?: (url: string) => Promise<string>) {
  const s = await a.read()
  await a.coordinator.links.configure({ revision: s.revision, name: '邀请方', enabled: true, host: '127.0.0.1', port: 0, publicUrl: '', tls: false })
  if (forward) {
    const current = await a.read()
    await a.coordinator.links.configure({ revision: current.revision, name: current.name, enabled: true, host: current.host,
      port: Number(new URL(current.listening).port), publicUrl: await forward(current.listening), tls: false })
  }
  return (await b.coordinator.links.join((await a.coordinator.links.invite()).invitation!.code)).peers[0].id
}

async function until<T>(check: () => T | Promise<T>, timeout = 2000): Promise<NonNullable<T>> {
  const started = performance.now()
  do {
    const value = await check()
    if (value) return value
    await delay(5)
  } while (performance.now() - started < timeout)
  throw Error('未在 ' + timeout + ' ms 内观察到预期结果')
}

async function loopbackForward(url: string) {
  const sockets = new Set<Socket>(), target = new URL(url)
  const proxy = createServer(client => {
    const upstream = createConnection({ host: target.hostname, port: Number(target.port) })
    sockets.add(client); sockets.add(upstream)
    client.pipe(upstream).pipe(client)
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.on('close', () => { sockets.delete(client); upstream.destroy() })
    upstream.on('close', () => { sockets.delete(upstream); client.destroy() })
  })
  await new Promise<void>((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve) })
  return { url: 'http://127.0.0.1:' + (proxy.address() as AddressInfo).port, close() {
    for (const socket of sockets) socket.destroy()
    proxy.close()
  } }
}

for (const forward of [false, true]) test('long poll delivers immediately over ' + (forward ? 'a loopback TCP forward' : 'direct loopback'), async () => {
  const a = await workspace('a', true), b = await workspace('b', true)
  let proxy: Awaited<ReturnType<typeof loopbackForward>> | undefined
  try {
    await a.coordinator.links.start()
    await b.coordinator.links.start()
    const id = await pair(a, b, forward ? async url => (proxy = await loopbackForward(url)).url : undefined)
    assert.equal((await b.read()).enabled, false)
    const durations: Record<string, string[]> = {}
    for (const [from, to] of [[a, b], [b, a]]) {
      const measured: string[] = []
      durations[from === a ? 'inviter-to-joiner' : 'joiner-to-inviter'] = measured
      for (let i = 0; i < 3; i++) {
        await until(() => (a.coordinator.links as any).waiters.has(id))
        const started = performance.now(), body = 'isolated latency sample ' + i
        const send = from.send(id, 'latency-' + i, body)
        await until(() => to.sends.find(entry => entry.delivery.body.endsWith(body)), 1000)
        const elapsed = performance.now() - started
        assert.ok(elapsed < 1000)
        measured.push(elapsed.toFixed(1))
        await send
      }
    }
    console.log('T38 ' + (forward ? 'loopback TCP forward' : 'direct loopback') + ' latency ms ' + JSON.stringify(durations))
  } finally { await b.close(); await a.close(); proxy?.close() }
})

test('wait replaces the previous request and checks credentials, reconnects and drops a revoked link on 401', async () => {
  const a = await workspace('a', true), b = await workspace('b', true)
  try {
    const id = await pair(a, b), url = (await a.read()).listening
    const token = b.host.data().secrets['workspace-link:' + id]
    const post = (route: string, input: object, credential = token) => fetch(url + route,
      { method: 'POST', headers: { Authorization: 'Bearer ' + credential, Connection: 'close' }, body: JSON.stringify({ id, ...input }) })
    const sync = await post('/sync', { exchange: { messages: [], received: [] } })
    const { version: since } = await sync.json()
    assert.equal((await post('/wait', { since }, 'wrong')).status, 401)
    const first = post('/wait', { since })
    const waiter = await until(() => (a.coordinator.links as any).waiters.get(id))
    const second = post('/wait', { since })
    assert.equal((await first).status, 200)
    await until(() => { const current = (a.coordinator.links as any).waiters.get(id); return current && current !== waiter })
    assert.equal((a.coordinator.links as any).waiters.size, 1)
    await a.send(id, 'wake', 'wakes the next request')
    assert.equal((await second).status, 200)

    await a.coordinator.links.start()
    await b.coordinator.links.start()
    await until(() => b.sends.some(entry => entry.delivery.body.endsWith('wakes the next request')))
    await until(() => (a.coordinator.links as any).waiters.has(id))
    a.coordinator.links.stop()
    assert.equal((await b.send(id, 'offline-wait', 'offline on loopback')).peers[0].pendingMessages, 1)
    await a.coordinator.links.start()
    await until(() => a.sends.some(entry => entry.delivery.body.endsWith('offline on loopback')), 4000)
    await until(() => (a.coordinator.links as any).waiters.has(id))
    await a.coordinator.links.revoke(id)
    await until(async () => (await b.read()).peers.length === 0)
    assert.equal(b.host.data().secrets['workspace-link:' + id], undefined)
  } finally { await b.close(); await a.close() }
})

test('a slow incoming detail sync releases the panel queue and rechecks sharing before sending', async () => {
  let release!: () => void, entered!: () => void
  const gate = new Promise<void>(resolve => { release = resolve }), started = new Promise<void>(resolve => { entered = resolve })
  const a = await workspace('a', true, [], undefined, { projects: async () => refs, agents: async () => {
    entered(); await gate; return { ok: true, at: Date.now(), agents: [] }
  } }), b = await workspace('b', true)
  try {
    const id = await pair(a, b)
    const share = async (scope: string) => a.coordinator.links.share({ id, revision: (await a.read()).revision, scope, projectIds: ['p1'] })
    await share('details')
    const pending = b.coordinator.links.refresh()
    await started
    await Promise.race([a.worker.request('workspace.overview'), delay(800).then(() => { throw Error('overview waiting for peer sync') })])
    await share('none')
    release()
    assert.ok(!(await pending).peers[0].report?.projects.length)
  } finally { release(); await a.close(); await b.close() }
})

test('a waiting peer receives Orca project catalog and agent activity changes before the fallback interval', async () => {
  let catalog = refs.slice(0, 1), live: 'work' | 'need' = 'work'
  const a = await workspace('a', true, [], undefined, { projects: async () => catalog,
    agents: async () => ({ ok: true, at: Date.now(), agents: [{ id: 'agent', title: '假项目 Agent', agent: 'codex', role: 'session',
      projectId: 'p1', state: live, rawState: live === 'work' ? 'working' : 'waiting', since: Date.now() }] }) })
  const b = await workspace('b', true)
  try {
    await a.coordinator.links.start()
    await b.coordinator.links.start()
    const id = await pair(a, b)
    await a.coordinator.links.share({ id, revision: (await a.read()).revision, scope: 'details', projectIds: ['p1'] })
    const report = async () => (await b.read()).peers[0].report
    const status = async () => (await report())?.projects[0]?.activity?.agents[0]?.state
    await until(async () => (await status()) === 'work')
    live = 'need'
    await a.worker.emit('agent.status.changed', { workspaceId: 'fake', paneKey: 'fake', state: 'waiting', receivedAt: Date.now() })
    await until(async () => (await status()) === 'need')
    await a.send(id, 'reverse-link', '共享目录退避期间的消息')
    await until(() => b.sends.some(({ delivery }) => delivery.body.includes('共享目录退避期间的消息')))
    catalog = []
    await until(async () => (await report())?.projects.length === 0, 5000)
  } finally { await b.close(); await a.close() }
})

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')

test('files stream through sync in both directions and verified local paths reach the fake main agent', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentboat-t38-'))
  const image = randomBytes(fileChunkBytes * 2 + 23)
  const a = await workspace('a', true, [], new LinkFiles(path.join(root, 'a')))
  const b = await workspace('b', true, [], new LinkFiles(path.join(root, 'b'), { outgoing: 300_000, received: image.length }))
  try {
    const source = path.join(root, 'image.png')
    await writeFile(source, image)
    await a.coordinator.links.start()
    await b.coordinator.links.start()
    const id = await pair(a, b)
    await assert.rejects(() => a.send(id, 'wrong-run-file', '', 'wrong_run', [path.join(root, 'does-not-exist')]), /已绑定的工作间主 agent Run/)
    for (const [from, to, fromName, toName] of [[a, b, 'a', 'b'], [b, a, 'b', 'a']] as const) {
      const received = path.join(root, toName, 'received', (await from.read()).workspaceId)
      const prepare = from.files.prepare.bind(from.files)
      let copies = 0
      from.files.prepare = (...args) => { if (args[3]) copies++; return prepare(...args) }
      await Promise.all(Array.from({ length: 3 }, () => from.send(id, 'image', '', fromName + '_run', [source])))
      assert.equal(copies, 1)
      await assert.rejects(() => from.send(id, 'image', '', 'wrong_run', [source]), /已绑定的工作间主 agent Run/)
      const delivery = (await until(() => to.sends[0], 6000)).delivery
      const [directory] = await readdir(received)
      const destination = path.join(received, directory, 'image.png')
      assert.equal(sha(await readFile(destination)), sha(image))
      assert.ok(delivery.body.includes(destination))
      assert.ok(delivery.body.includes('image/png'))
      assert.ok(delivery.body.includes(String(image.length)))
      assert.ok(delivery.body.includes('附件（不执行、不自动打开）：'))
      const message = await until(async () => (await from.read()).peers[0].recentMessages?.find(m => m.state === 'delivered'), 5000)
      assert.deepEqual(message.files, [{ name: 'image.png', size: image.length, type: 'image/png', transferred: image.length }])
      await from.send(id, 'image', '', fromName + '_run', [source])
      assert.equal(to.sends.length, 1)
    }
    await a.send(id, 'over-incoming-quota', '', 'a_run', [source])
    const rejection = await until(() => b.sends[1], 5000)
    assert.ok(rejection.delivery.body.includes('1 GB 接收上限'))
    await until(async () => (await a.read()).peers[0].recentMessages?.some(m => m.requestId === 'over-incoming-quota' && m.state === 'failed'))
    assert.equal((await readdir(path.join(root, 'b', 'received', (await a.read()).workspaceId))).length, 1)
  } finally { await b.close(); await a.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('attachment retries validate pending, delivered and failed receipts without copying or rewriting them', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentboat-retry-'))
  const files = new LinkFiles(root), messages = new LinkMessages(files)
  const source = path.join(root, 'original.txt'), renamed = path.join(root, 'renamed.txt')
  const data = Buffer.from('original contents'), input = { requestId: 'retry', text: '附件', files: [source] }
  const copies: boolean[] = [], prepare = files.prepare.bind(files)
  files.prepare = (...args) => { copies.push(args[3]); return prepare(...args) }
  try {
    await writeFile(source, data); await writeFile(renamed, data)
    await messages.send('peer', input)
    const [original] = await messages.data()
    const spool = path.join(root, 'outgoing', 'peer', original.spool!)
    for (const state of ['pending', 'delivered', 'failed'] as const) {
      if (state !== 'pending') await messages.receive('peer', { messages: [], received: state === 'delivered' ? [input.requestId] : [],
        rejected: state === 'failed' ? [{ requestId: input.requestId, reason: 'capacity' }] : [] }, async () => {})
      const receipt = await readFile(path.join(root, 'link-messages.json'), 'utf8')
      await new LinkMessages(files).send('peer', input)
      await assert.rejects(() => messages.send('peer', { ...input, text: '变更正文' }), /消息编号已用于其他内容/)
      await assert.rejects(() => messages.send('other-peer', input), /消息编号已用于其他内容/)
      await assert.rejects(() => messages.send('peer', { ...input, files: [renamed] }), /消息编号已用于其他内容/)
      await writeFile(source, Buffer.from('modified contents'))
      await assert.rejects(() => messages.send('peer', input), /消息编号已用于其他内容/)
      await writeFile(source, data)
      await rm(source)
      await assert.rejects(() => messages.send('peer', input), /ENOENT/)
      await writeFile(source, data)
      assert.equal(await readFile(path.join(root, 'link-messages.json'), 'utf8'), receipt)
      if (state === 'pending') assert.deepEqual(await readFile(path.join(spool, '0')), data)
      else await assert.rejects(() => stat(spool), /ENOENT/)
      if (state === 'delivered') {
        // Exercise the failed receipt through the same pending-message transition.
        const [row] = await messages.data()
        await files.saveMessageJournal([{ ...row, state: 'pending' }])
      }
    }
    assert.equal((await messages.data())[0].state, 'failed')
    assert.equal(copies.filter(Boolean).length, 1)
    assert.deepEqual(await readdir(path.join(root, 'outgoing', 'peer')), [])
    await assert.rejects(() => messages.send('peer', { ...input, files: ['relative.txt'] }), /绝对路径/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('attachment disk offsets survive restarts, unsafe names are cleaned and revocation keeps finalized files', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentboat-t38-'))
  try {
    const data = Buffer.from('checksummed contents'), files = new LinkFiles(root, { outgoing: 36, received: 80 })
    const file = { name: '../CON.txt', type: 'text/plain', size: data.length, sha256: sha(data) }
    const part = (offset: number, bytes: Buffer) => ({ index: 0, offset, data: bytes.toString('base64') })
    const source = path.join(root, 'local.txt'), large = path.join(root, 'large.txt')
    await writeFile(source, data)
    await writeFile(large, '')
    await truncate(large, maxLinkFileBytes + 1)
    const staged = await files.prepare('peer', [source], 0, true)
    assert.ok(staged.spool)
    await assert.rejects(() => files.prepare('peer', [large], 0, true), /25 MB/)
    await assert.rejects(() => files.prepare('peer', [source], data.length, true), /100 MB/)
    assert.equal((await stat(path.join(root, 'outgoing', 'peer', staged.spool, '0'))).size, data.length)
    assert.deepEqual(safeNames(['../CON.txt', '..\\bad\u0001.png', 'A.txt', 'a.txt', '..']), ['_CON.txt', 'bad_.png', 'A.txt', 'a-2.txt', '附件'])
    assert.deepEqual(await files.receive('peer', 'work', 'resume', 'hash-r', [file], part(0, data.subarray(0, 7))), { offsets: [7] })
    const restarted = new LinkFiles(root, { outgoing: 36, received: 80 })
    assert.deepEqual(await restarted.receive('peer', 'work', 'resume', 'hash-r', [file], part(0, data.subarray(0, 7))), { offsets: [7] })
    const done = await restarted.receive('peer', 'work', 'resume', 'hash-r', [file], part(7, data.subarray(7)))
    if (!('files' in done)) throw Error('附件未完成')
    assert.equal(path.basename(done.files[0].path), '_CON.txt')
    assert.equal(sha(await readFile(done.files[0].path)), file.sha256)
    assert.deepEqual(await restarted.receive('peer', 'work', 'bad', 'hash-b', [{ ...file, sha256: '0'.repeat(64) }], part(0, data)), { error: 'checksum' })
    assert.equal((await readdir(path.join(root, 'received', 'work'))).length, 1)
    await restarted.receive('peer', 'work', 'partial', 'hash-p', [file], part(0, data.subarray(0, 7)))
    await restarted.revoke('peer')
    await assert.rejects(() => stat(path.join(root, 'outgoing', 'peer')), /ENOENT/)
    await assert.rejects(() => stat(path.join(root, 'receiving', 'peer')), /ENOENT/)
    assert.equal(sha(await readFile(done.files[0].path)), file.sha256)
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('receive quota evicts the oldest artifact copy and preserves message attachments and the original', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentboat-evict-'))
  try {
    const files = new LinkFiles(root, { received: 3, outgoing: 4 }), data = Buffer.from('x')
    const source = path.join(root, 'source.txt')
    await writeFile(source, data)
    const file = { name: 'source.txt', size: 1, type: 'text/plain', sha256: sha(data) }
    const save = async (id: string) => {
      const result = await files.receive('peer', 'work', id, id, [file], { index: 0, offset: 0, data: data.toString('base64') })
      if (!('files' in result)) throw Error('接收未完成')
      return result.files[0].path
    }
    const attachment = await save('message'), old = await save('artifact:' + 'a'.repeat(64))
    const newest = await save('artifact:' + 'b'.repeat(64)), next = await save('message-2')
    await assert.rejects(() => stat(old), /ENOENT/)
    for (const retained of [source, attachment, newest, next]) assert.deepEqual(await readFile(retained), data)
    assert.deepEqual(await files.receive('peer', 'work', 'oversize', 'hash', [{ ...file, size: 4 }]), { error: 'capacity' })
    const note = path.join(path.dirname(newest), 'my-notes.txt')
    await writeFile(note, data)
    assert.deepEqual(await files.receive('peer', 'work', 'no-room', 'new', [file]), { error: 'capacity' })
    assert.deepEqual(await readFile(note), data)
    assert.deepEqual(await readFile(newest), data)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the disk journal deduplicates received messages while dropping settled text', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentboat-t38-'))
  const body = '中文'.repeat(100)
  try {
    const messages = new LinkMessages(new LinkFiles(root))
    let delivered = 0
    const queue = async (batch: unknown[]) => { delivered += batch.length }
    for (let p = 0; p < 10; p++) for (let i = 0; i < 20; i += 10) {
      const batch = Array.from({ length: 10 }, (_, n) => ({ requestId: 'message-' + (i + n), text: body }))
      await messages.receive('peer-' + p, { messages: batch, received: [] }, queue)
    }
    assert.ok((await stat(path.join(root, 'link-messages.json'))).size < 64 * 1024)
    const restarted = new LinkMessages(new LinkFiles(root))
    assert.deepEqual((await restarted.receive('peer-0', { messages: [{ requestId: 'message-19', text: body }], received: [] }, queue)).received, ['message-19'])
    assert.equal(delivered, 200)
    assert.equal((await restarted.data()).length, 160)
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('both main agents exchange messages on one listener, with durable offline delivery and replay protection', async () => {
  const a = await workspace('a', false), b = await workspace('b', true)
  try {
    const id = await pair(a, b)
    assert.equal((await b.read()).enabled, false)
    await assert.rejects(() => a.send(id, 'unbound', '未绑定'), /已绑定的工作间主 agent Run/)
    await assert.rejects(() => b.send(id, 'wrong-run', '其他 Run', 'run_other'), /已绑定的工作间主 agent Run/)
    await assert.rejects(() => b.worker.request('workspace.links', { operation: 'send', id, requestId: 'no-run', text: '缺少 Run' }), /已绑定的工作间主 agent Run/)
    assert.equal((await a.read()).peers[0].pendingMessages, 0)
    assert.equal((await b.read()).peers[0].pendingMessages, 0)
    a.coordinator.links.stop()
    const queued = await b.send(id, 'one', '加入方的文字')
    assert.equal(queued.peers[0].pendingMessages, 1)
    assert.equal(queued.peers[0].recentMessages![0].state, 'pending')
    assert.deepEqual((await b.send(id, 'one', '加入方的文字')).peers[0].recentMessages, queued.peers[0].recentMessages)
    await assert.rejects(() => b.send(id, 'one', '改过的正文'), /消息编号已用于其他内容/)
    assert.equal(a.sends.length, 0)

    await a.coordinator.links.start()
    await b.coordinator.links.refresh()
    assert.equal((await b.read()).peers[0].pendingMessages, 0)
    assert.equal((await b.read()).peers[0].recentMessages![0].state, 'delivered')
    const afterRestart = await a.read(), origin = await b.read()
    const resend = async (text: string) => {
      const response = await fetch(afterRestart.listening + '/sync', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + b.host.data().secrets['workspace-link:' + id], Connection: 'close' },
        body: JSON.stringify({ id, report: { workspaceId: origin.workspaceId, name: origin.name, scope: 'none', updatedAt: '', projects: [] },
          exchange: { messages: [{ requestId: 'one', text }], received: [] } })
      })
      return { status: response.status, body: await response.json() }
    }
    assert.deepEqual((await resend('加入方的文字')).body.exchange.received, ['one'])
    assert.equal((await resend('冒用原编号')).status, 400)
    await b.send(id, 'one', '加入方的文字')
    await a.coordinator.flushMailbox()
    assert.equal(a.sends.length, 0)
    assert.equal((await a.coordinator.store.messaging()).deliveries.length, 1)
    assert.equal((await a.coordinator.store.messaging()).deliveries[0].state, 'pending')
    await a.bind()
    await a.coordinator.flushMailbox()
    assert.equal(a.sends.length, 1)
    assert.equal(a.sends[0].runId, 'a_run')
    assert.equal(a.sends[0].delivery.subject, '来自工作间「' + origin.name + '」的主 agent')
    assert.equal(a.sends[0].delivery.body, `回复用 links-send，id 填 ${id}。\n\n加入方的文字`)

    await a.send(id, 'one', '邀请方的文字')
    await b.coordinator.links.refresh()
    assert.equal((await a.read()).peers[0].pendingMessages, 1)
    await b.coordinator.links.refresh()
    assert.equal((await a.read()).peers[0].pendingMessages, 0)
    await b.coordinator.flushMailbox()
    assert.equal(b.sends.length, 1)
    assert.equal(b.sends[0].runId, 'b_run')
    assert.equal(b.sends[0].delivery.subject, '来自工作间「邀请方」的主 agent')
    await a.send(id, 'one', '邀请方的文字')
    await b.coordinator.links.refresh()
    await b.coordinator.flushMailbox()
    assert.equal(b.sends.length, 1)
    assert.equal(a.sends.length, 1)
  } finally { await a.close(); await b.close() }
})

test('per-link pending cap preserves the queue, and revocation discards it in both directions', async () => {
  const a = await workspace('a', true), b = await workspace('b', true)
  try {
    const id = await pair(a, b)
    await b.send(id, 'delivered', '已经送达')
    await a.coordinator.flushMailbox()
    assert.equal((await b.read()).peers[0].recentMessages![0].state, 'delivered')
    a.coordinator.links.stop()
    await assert.rejects(() => b.send(id, 'oversize', '中'.repeat(maxMessageLength + 1)), /16000/)
    for (let i = 0; i < 10; i++) await b.send(id, 'pending-' + i, '文字')
    const full = (await b.read()).peers[0]
    assert.equal(full.pendingMessages, 10)
    await assert.rejects(() => b.send(id, 'overflow', '文字'), /待送达的消息已达上限/)
    await b.send(id, 'pending-0', '文字')
    assert.deepEqual((await b.read()).peers[0].recentMessages, full.recentMessages)
    await a.send(id, 'offline', '撤销前的文字')
    await a.coordinator.links.revoke(id)
    await a.coordinator.links.start()
    await b.coordinator.links.refresh()
    for (const w of [a, b]) {
      assert.deepEqual((await w.read()).peers, [])
      assert.deepEqual(await w.files.messageJournal(), [])
      assert.equal(w.host.data().secrets[`workspace-link:${id}`], undefined)
      await assert.rejects(() => w.send(id, 'removed', '文字'), /请选择有效连接/)
      assert.equal(w.sends.length, w === a ? 1 : 0)
    }
  } finally { await a.close(); await b.close() }
})

test('pending previews disappear on delivery while the agent receives the full body', async () => {
  const a = await workspace('a', true), b = await workspace('b', true)
  try {
    const id = await pair(a, b)
    const preview = '💬'.repeat(200), body = preview + '\u0001'.repeat(12_000)
    await a.send(id, 'large-1', body)
    const queued = await a.send(id, 'large-2', body)
    assert.deepEqual(queued.peers[0].recentMessages?.map(m => [m.state, m.preview, 'text' in m]),
      [['pending', preview, false], ['pending', preview, false]])
    for (const pending of [2, 0]) {
      await b.coordinator.links.refresh()
      assert.equal((await a.read()).peers[0].pendingMessages, pending)
    }
    await b.coordinator.flushMailbox()
    assert.equal(b.sends.length, 2)
    assert.ok(b.sends.every(({ delivery }) => delivery.body.endsWith(body)))
    for (const [side, state] of [[a, 'delivered'], [b, 'received']] as const) {
      const { recentMessages } = (await side.read()).peers[0]
      assert.deepEqual(recentMessages?.map(m => [m.state, 'preview' in m, 'text' in m]), [[state, false, false]])
    }
  } finally { await a.close(); await b.close() }
})

test('receive compacts oversized old copies and keeps a bounded receipt window', async () => {
  const files = testFiles()
  await files.saveMessageJournal(Array.from({ length: 1250 }, (_, i) => ({
    peerId: 'peer', requestId: 'old-' + i, hash: 'x'.repeat(64), at: '2026-11-18T00:00:00.000Z', state: 'delivered'
  })))
  const messages = new LinkMessages(files)
  assert.ok(Buffer.byteLength(JSON.stringify(await messages.data())) > 200_000)
  const queued: string[] = [], untouched = { requestId: 'untouched', text: '留在待送达队列' }
  const first = { requestId: 'first', text: '旧历史满时仍能接收' }
  assert.deepEqual((await messages.receive('peer', { messages: [first], received: [] },
    async batch => { queued.push(...batch.map(m => m.requestId)) })).received, ['first'])
  assert.equal((await messages.data()).length, 16)
  await messages.send('peer', untouched)
  await messages.send('other-peer', { requestId: 'other', text: '另一条连接' })
  const exchange = async (i: number) => {
    const sent = { requestId: 'sent-' + i, text: '发'.repeat(9000) }
    const incoming = { requestId: 'received-' + i, text: '收'.repeat(9000) }
    await messages.send('peer', sent)
    assert.deepEqual((await messages.receive('peer', { messages: [incoming], received: [sent.requestId] },
      async batch => { queued.push(...batch.map(m => m.requestId)) })).received, [incoming.requestId])
    return { sent, incoming }
  }
  let last = await exchange(0)
  for (let i = 1; i < 20; i++) last = await exchange(i)
  assert.equal(queued.length, 21)
  const records = await messages.data(), history = records.filter(m => m.peerId === 'peer' && m.state !== 'pending')
  assert.equal(history.length, 16)
  assert.ok(history.every(m => !('text' in m) && !('preview' in m)))
  assert.equal(history[0].requestId, 'sent-12')
  assert.ok(Buffer.byteLength(JSON.stringify(records)) < 25_000)
  const summary = await messages.summarize(records, 'peer')
  assert.equal(summary.pendingMessages, 1)
  assert.equal(summary.recentMessages.length, 2)
  assert.ok(summary.recentMessages.some(m => m.requestId === untouched.requestId && m.state === 'pending' && m.preview === untouched.text))
  const settledSummary = summary.recentMessages.find(m => m.state !== 'pending')!
  assert.equal(settledSummary.requestId, last.incoming.requestId)
  assert.equal('preview' in settledSummary, false)
  const before = await messages.data()
  await messages.send('peer', last.sent)
  await assert.rejects(() => messages.send('peer', { ...last.sent, text: '改写' }), /消息编号已用于其他内容/)
  const enqueue = async () => { throw new Error('重放不应再次入队') }
  assert.deepEqual((await messages.receive('peer', { messages: [last.incoming], received: [] }, enqueue)).received, [last.incoming.requestId])
  const older = history[1]
  assert.deepEqual((await messages.receive('peer', { messages: [{ requestId: older.requestId, text: last.incoming.text }], received: [] }, enqueue)).received, [older.requestId])
  await assert.rejects(() => messages.receive('peer', { messages: [{ ...last.incoming, text: '改写' }], received: [] }, enqueue), /正文不同/)
  assert.deepEqual(await messages.data(), before)
  assert.deepEqual(await messages.pending('peer'), [untouched])
  await messages.revoke('peer')
  assert.deepEqual((await messages.data()).map(m => m.peerId), ['other-peer'])
})

test('all connections share a 150 KB pending body budget and can receive when it is full', async () => {
  const messages = new LinkMessages(testFiles())
  const body = '中'.repeat(16_000)
  for (const peer of ['a', 'b', 'c']) await messages.send(peer, { requestId: peer, text: body })
  const last = { requestId: 'd', text: '"'.repeat(3000) }
  await messages.send('d', last)
  const full = JSON.stringify(await messages.data())
  await messages.send('d', last)
  await assert.rejects(() => messages.send('e', { requestId: 'e', text: 'x' }), /待送达的消息已达容量上限/)
  assert.equal(JSON.stringify(await messages.data()), full)
  const inbound = { requestId: 'remote', text: body }
  assert.deepEqual((await messages.receive('e', { messages: [inbound], received: [] }, async batch => {
    assert.deepEqual(batch, [inbound])
  })).received, ['remote'])
  await messages.receive('a', { messages: [], received: ['a'] }, async () => {})
  await messages.send('e', { requestId: 'e', text: 'x' })
  assert.deepEqual(await messages.pending('e'), [{ requestId: 'e', text: 'x' }])
})

test('old completed mailbox receipts cannot block link traffic and unrelated receipts stay intact', async () => {
  const unrelated: Delivery = { id: 'feishu-test', subject: '已处理', body: '历史', state: 'sent' }
  const old: Delivery[] = Array.from({ length: 1250 }, (_, i) => ({
    id: 'link-message:' + String(i).padStart(64, '0'), linkMessageHash: 'a'.repeat(64), subject: '', body: '', state: 'sent'
  }))
  assert.ok(Buffer.byteLength(JSON.stringify(old)) > 200_000)
  const a = await workspace('a', true, [unrelated, ...old]), b = await workspace('b', true)
  try {
    const id = await pair(a, b)
    const sent = await b.send(id, 'survives-history', '历史很长时仍送达')
    assert.equal(sent.peers[0].pendingMessages, 0)
    await a.coordinator.flushMailbox()
    const { deliveries } = await a.coordinator.store.messaging()
    assert.deepEqual(deliveries.find(d => d.id === unrelated.id), { ...unrelated, body: '', subject: '', receiptHash: fingerprint([unrelated.body, undefined, undefined]) })
    assert.equal(deliveries.filter(d => d.linkMessageHash).length, 16)
    assert.equal(a.sends.length, 1)
  } finally { await a.close(); await b.close() }
})
