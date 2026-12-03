import { randomUUID } from 'node:crypto'
import { mkdir, open, stat } from 'node:fs/promises'
import path from 'node:path'
import { awaitingLeadControl, taskState, type Project, type Task, type Workspace, type BackupLead, type SourceEvent } from './model'
import { projectSubmissions, reportSubmitted, type WorkerReport } from '../scripts/worker-reports.mjs'
import { latestArtifacts } from './artifact-versions.mjs'

type Submissions = Map<string, ReturnType<typeof projectSubmissions>[number]>
type Cursor = NonNullable<Project['archive']>
type Position = Pick<Cursor, 'id' | 'start' | 'end'>
type History = { taskId: string; kind: 'acceptance' | 'decisions'; itemId: string; start: number; rows: Task['acceptance'][number]['history'] }
type Owner = Project | Workspace
type Batch = { projectId?: string; leadHistory?: BackupLead['history']; previous?: Position; deliveries: Project['deliveries']; requests: Project['requests']; tasks?: Task[]; events?: SourceEvent[]; history?: History[]; artifacts?: { taskId: string; rows: Task['artifacts'] }[] }
const limit = 200_000
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
function requireFit(p: Project, error?: unknown) {
  if (bytes(p) <= limit) return
  const parts = `任务 ${bytes(p.tasks)}、来源消息 ${bytes(p.events)}、通知 ${bytes(p.deliveries)}、请求凭证 ${bytes(p.requests)} 字节`
  const advice = error ? `归档失败（${String(error)}），请检查归档目录权限和磁盘空间后重试`
    : '剩余记录用于当前工作或最近一次核对，请先处理待办或确认通知状态，缩短本次任务正文并将长文放在成果文件中'
  throw Object.assign(Error(`项目记录 ${bytes(p)} 字节，超过 ${limit} 字节上限（${parts}）。${advice}。原记录已保留`), { code: 'invalid_request' })
}
function fileName(p: Owner, id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw Error('项目归档编号无效')
  return `${'ref' in p ? 'project' : 'workspace'}-${id}.jsonl`
}

const recentLeadHistory = 50
function outstandingControl(p: Owner, deliveries: Project['deliveries']) {
  return deliveries.filter(d => d.state === 'sent' && d.control && awaitingLeadControl(p.backup, d.control)).at(-1)
}
function oldProbes(p: Owner) {
  if ('ref' in p) return []
  const sent = (p.retired ?? []).filter(d => d.state === 'sent' && d.control?.action === 'ready')
  const awaiting = outstandingControl(p, sent)
  return sent.slice(0, -1).filter(d => d !== awaiting)
}
export const needsLeadCompaction = (p: Owner) => (p.backup?.history.length ?? 0) > recentLeadHistory || oldProbes(p).length > 0

export class ProjectArchive {
  private indexes = new Map<string, { end: number; proofs: Map<string, Project['requests'][number]>; taskIds: Set<string>; sourceOwners: Set<string>; questionSources: Set<string> }>()
  private submissions = new Map<string, { end: number; read: Promise<Submissions> }>()
  constructor(private directory: string) {}

  forget(p: Project) {
    if (p.archive) { this.indexes.delete(p.archive.id); this.submissions.delete(p.archive.id) }
  }

  // Only committed cursors are followed. Failed writes may leave unused bytes at EOF.
  private async *batches(p: Owner, stop = 0) {
    if (!p.archive) return
    const head = p.archive
    const file = await open(path.join(this.directory, fileName(p, head.id)), 'r')
    try {
      const { size } = await file.stat()
      let cursor: Position | undefined = head
      while (cursor && cursor.end !== stop) {
        const { start, end } = cursor
        if (cursor.id !== head.id || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > size) throw Error('项目归档位置无效')
        const data = Buffer.alloc(end - start)
        let offset = 0
        while (offset < data.length) {
          const { bytesRead } = await file.read(data, offset, data.length - offset, start + offset)
          if (!bytesRead) throw Error('项目归档不完整，请恢复备份后重试')
          offset += bytesRead
        }
        const batch: Batch = JSON.parse(data.toString())
        if (batch.projectId !== ('ref' in p ? p.ref.id : undefined) || (batch.previous && batch.previous.end > start)) throw Error('项目归档记录不匹配')
        yield { end, batch }
        cursor = batch.previous
      }
    } finally { await file.close() }
  }

  async page(p: Project, end?: number) {
    for await (const row of this.batches(p)) {
      if (end === undefined || row.end === end) return row.batch
    }
    throw Error('归档批次不存在，请重新打开归档')
  }

  private async index(p: Project) {
    if (!p.archive) return
    const head = p.archive
    const index = this.indexes.get(head.id) ?? { end: 0, proofs: new Map<string, Project['requests'][number]>(), taskIds: new Set<string>(), sourceOwners: new Set<string>(), questionSources: new Set<string>() }
    if (index.end !== head.end) {
      for await (const { batch } of this.batches(p, index.end)) {
        for (const r of batch.requests) if (!index.proofs.has(r.id)) index.proofs.set(r.id, r)
        for (const t of batch.tasks ?? []) index.taskIds.add(t.id)
        for (const e of batch.events ?? []) {
          if (e.taskId) index.sourceOwners.add(e.taskId)
          if (e.source === 'orca-question') index.questionSources.add(e.id)
        }
      }
      index.end = head.end
      this.indexes.set(head.id, index)
    }
    return index
  }

  async receipt(p: Project, id: string) {
    return (await this.index(p))?.proofs.get(id)
  }

  async archivedQuestions(p: Project) { return (await this.index(p))?.questionSources }

  private archiveSubmissions(p: Project) {
    const head = p.archive!, cached = this.submissions.get(head.id)
    if (cached?.end === head.end) return cached.read
    const prior = cached && cached.end < head.end ? cached : undefined
    const read = (async () => {
      const latest: Submissions = new Map()
      for await (const { batch } of this.batches(p, prior?.end)) {
        const tasks = batch.tasks ?? []
        projectSubmissions({ tasks }).forEach((proof, i) => {
          if (!latest.has(tasks[i].id)) latest.set(tasks[i].id, proof)
        })
      }
      if (prior) for (const [id, proof] of await prior.read) if (!latest.has(id)) latest.set(id, proof)
      return latest
    })()
    this.submissions.set(head.id, { end: head.end, read })
    void read.catch(() => { if (this.submissions.get(head.id)?.read === read) this.submissions.delete(head.id) })
    return read
  }

  async submittedReports(p: Project, reports: WorkerReport[]) {
    const submitted = new Set<string>()
    if (!reports.length) return submitted
    const current = projectSubmissions(p)
    const remaining: WorkerReport[] = []
    for (const r of reports) {
      if (current.some(proof => reportSubmitted(r, proof))) submitted.add(r.id)
      else remaining.push(r)
    }
    if (remaining.length && p.archive?.taskCount) {
      const live = new Set(p.tasks.map(t => t.id))
      for (const [id, proof] of await this.archiveSubmissions(p)) {
        if (!live.has(id)) for (const r of remaining) if (reportSubmitted(r, proof)) submitted.add(r.id)
      }
    }
    return submitted
  }

  async storedTask(p: Project, id: string) {
    let task = p.tasks.find(t => t.id === id)
    if (!task && p.archive?.taskCount) {
      for await (const { batch } of this.batches(p)) {
        task = batch.tasks?.find(t => t.id === id)
        if (task) break
      }
    }
    return task
  }

  async task(p: Project, id: string) {
    let task = await this.storedTask(p, id)
    if (!task) return
    if (!task.artifactOrder && ![...task.acceptance, ...task.decisions].some(item => item.archivedHistory)) return task
    task = structuredClone(task)
    await this.restoreArtifacts(p, task)
    if (![...task.acceptance, ...task.decisions].some(item => item.archivedHistory)) return task
    for await (const { batch } of this.batches(p)) {
      for (const part of batch.history ?? []) {
        if (part.taskId !== id) continue
        const item = task[part.kind].find(i => i.id === part.itemId)
        if (!item?.archivedHistory || item.archivedHistory !== part.start + part.rows.length) continue
        item.history = [...part.rows, ...item.history]
        if (part.start) item.archivedHistory = part.start
        else delete item.archivedHistory
      }
      if (![...task.acceptance, ...task.decisions].some(item => item.archivedHistory)) return task
    }
    throw Error('任务反馈归档不完整，请恢复备份后重试')
  }

  async restoreArtifacts(p: Project, task: Task, ids = task.artifactOrder ?? []) {
    if (!task.artifactOrder || !ids.length) return
    const present = new Set(task.artifacts.map(a => a.id))
    const wanted = new Set(ids.filter(id => task.artifactOrder!.includes(id) && !present.has(id)))
    if (!wanted.size) return
    for await (const { batch } of this.batches(p)) {
      for (const part of batch.artifacts ?? []) {
        if (part.taskId !== task.id) continue
        for (const artifact of part.rows) if (wanted.delete(artifact.id)) task.artifacts.push(artifact)
      }
      if (!wanted.size) break
    }
    if (wanted.size) throw Error('任务成果归档不完整，请恢复备份后重试')
    const order = new Map(task.artifactOrder.map((id, i) => [id, i]))
    task.artifacts.sort((a, b) => order.get(a.id)! - order.get(b.id)!)
    if (task.artifacts.length === task.artifactOrder.length) delete task.artifactOrder
  }

  async restore(p: Project, id: string, sources: string[]) {
    if (!p.archive) return
    const cached = this.indexes.get(p.archive.id)
    const index = cached?.end === p.archive.end ? cached : undefined
    let task = p.tasks.find(t => t.id === id)
    const archived = !task && (!index || index.taskIds.has(id)) && await this.storedTask(p, id)
    if (archived) {
      task = archived
      p.tasks.push(archived)
      p.archive.taskCount = (p.archive.taskCount ?? 1) - 1
    }
    const present = new Set(p.events.map(e => e.id))
    const wanted = new Set([...sources, ...(task?.sourceIds ?? [])].filter(key => !present.has(key)))
    const byOwner = task && taskState(task) === 'completed' && (!index || index.sourceOwners.has(id))
    if (!wanted.size && !byOwner) return
    for await (const { batch } of this.batches(p)) {
      for (const e of batch.events ?? []) {
        if (present.has(e.id) || !(wanted.has(e.id) || byOwner && e.taskId === id)) continue
        p.events.push(e)
        present.add(e.id)
        wanted.delete(e.id)
      }
      if (!byOwner && !wanted.size) break
    }
  }

  private async appendTarget(p: Owner) {
    const head = p.archive, id = head?.id ?? randomUUID()
    const previous = head && { id, start: head.start, end: head.end }
    const filename = path.join(this.directory, fileName(p, id))
    const size = previous ? (await stat(filename)).size : 0
    if (size < (previous?.end ?? 0)) throw Error('归档不完整，请恢复备份')
    const gap = size > (previous?.end ?? 0) ? '\n' : ''
    const start = size + gap.length
    return { previous, position: (batch: Batch) => ({ id, start, end: start + bytes(batch) + 1 }),
      write: async (batch: Batch) => {
        await mkdir(this.directory, { recursive: true })
        const file = await open(filename, previous ? 'a' : 'ax')
        try {
          if ((await file.stat()).size !== size) throw Error('归档已变化，请重试')
          await file.appendFile(gap + JSON.stringify(batch) + '\n')
          await file.sync()
        } finally { await file.close() }
      } }
  }

  async leadHistory(p: Owner, end?: number) {
    if (end === undefined) return { history: p.backup?.history ?? [], ...(p.archive && { previousEnd: p.archive.end }) }
    let found = false
    for await (const row of this.batches(p)) {
      if (row.end === end) found = true
      if (found && row.batch.leadHistory?.length) return { history: row.batch.leadHistory, ...(row.batch.previous && { previousEnd: row.batch.previous.end }) }
    }
    if (!found) throw Error('归档批次不存在，请重新读取接管记录')
    return { history: [] }
  }

  async compactLead(p: Owner) {
    if (!('ref' in p) && p.retired) {
      const old = new Set(oldProbes(p))
      if (old.size) p.retired = p.retired.filter(d => !old.has(d))
    }
    const history = p.backup?.history
    const rows = history?.slice(0, -recentLeadHistory)
    if (!rows?.length || !history) return
    try {
      const target = await this.appendTarget(p)
      const batch = { projectId: 'ref' in p ? p.ref.id : undefined, previous: target.previous,
        deliveries: [], requests: [], leadHistory: rows }
      await target.write(batch)
      p.archive = { ...p.archive, ...target.position(batch) }
      history.splice(0, rows.length)
    } catch { /* Keep the history in storage and retry on the next write. */ }
  }

  async compact(p: Project, reserveNativeReceipt = false) {
    // A new native send aims for one later receipt; the hard write limit stays unchanged.
    const maximum = limit - (reserveNativeReceipt ? 1024 : 0)
    const awaiting = outstandingControl(p, p.deliveries)
    const finished = p.deliveries.filter(d => {
      if (d.state !== 'sent' || d === awaiting) return false
      const target = d.external?.target
      if (!target) return true
      const task = p.tasks.find(t => t.id === target.taskId)
      return target.kind === 'decision'
        ? !task?.decisions.some(i => i.id === target.itemId && i.answer === undefined)
        : !task?.acceptance.some(i => i.id === target.itemId && i.revision === target.itemRevision && i.status === 'pending')
    })
    const completed = p.tasks.filter(t => taskState(t) === 'completed').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    const previous = p.archive
    const batch: Required<Omit<Batch, 'previous' | 'leadHistory' | 'artifacts'>> & Pick<Batch, 'previous' | 'artifacts'> = { projectId: p.ref.id,
      deliveries: [], requests: [], tasks: [], events: [], history: [] }
    const next = { ...p }
    const collectTasks = (keep: number, pressure: boolean) => {
      batch.tasks = completed.slice(keep)
      const removed = new Set(batch.tasks)
      next.tasks = p.tasks.filter(t => !removed.has(t))
      const active = next.tasks.filter(t => taskState(t) !== 'completed')
      const activeIds = new Set(active.map(t => t.id))
      const owners = new Set(next.tasks.map(t => t.id))
      const pinned = new Set(active.flatMap(t => t.sourceIds))
      const retained = new Set(next.tasks.flatMap(t => t.sourceIds))
      const movedSources = new Set(batch.tasks.flatMap(t => t.sourceIds))
      const eligible = p.events.filter(e => !(e.nativeMail && !e.nativeMail.messageId) && !pinned.has(e.id) && !activeIds.has(e.taskId ?? ''))
      const unassigned = eligible.filter(e => !e.taskId && !retained.has(e.id) && !movedSources.has(e.id))
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || a.id.localeCompare(b.id))
      const recent = new Set(unassigned.slice(0, 24))
      const cutoff = Date.now() - 30 * 86_400_000
      batch.events = eligible.filter(e => pressure || Date.parse(e.receivedAt) < cutoff ||
        !(retained.has(e.id) || owners.has(e.taskId ?? '') || recent.has(e)))
      const events = new Set(batch.events)
      next.events = p.events.filter(e => !events.has(e))
    }
    const collectDeliveries = (keep: number) => {
      batch.deliveries = finished.slice(0, Math.max(0, finished.length - keep))
      const removed = new Set(batch.deliveries)
      next.deliveries = p.deliveries.filter(d => !removed.has(d))
    }
    const collectRequests = (keep: number) => {
      batch.requests = p.requests.slice(0, -keep)
      next.requests = p.requests.slice(batch.requests.length)
    }
    collectDeliveries(24)
    collectRequests(128)
    collectTasks(20, false)
    const summary = () => ({ revision: p.revision, tasks: batch.tasks.length, events: batch.events.length,
      deliveries: batch.deliveries.length, requests: batch.requests.length, history: batch.history.reduce((sum, h) => sum + h.rows.length, 0),
      ...(batch.artifacts?.length && { artifacts: batch.artifacts.reduce((sum, part) => sum + part.rows.length, 0) }) })
    if (!batch.tasks.length && !batch.events.length && !batch.deliveries.length && !batch.requests.length && bytes(p) <= maximum) return

    let target: Awaited<ReturnType<ProjectArchive['appendTarget']>>
    try { target = await this.appendTarget(p) } catch (error) { requireFit(p, error); return }
    batch.previous = target.previous
    const measure = () => {
      next.archive = { ...target.position(batch), taskCount: (previous?.taskCount ?? 0) + batch.tasks.length, last: summary() }
      return bytes(next)
    }
    const collectHistory = () => {
      next.tasks = structuredClone(next.tasks)
      for (const task of next.tasks) for (const kind of ['acceptance', 'decisions'] as const) for (const item of task[kind]) {
        if (item.history.length < 2) continue
        const rows = item.history.splice(0, item.history.length - 1)
        batch.history.push({ taskId: task.id, kind, itemId: item.id, start: item.archivedHistory ?? 0, rows })
        item.archivedHistory = (item.archivedHistory ?? 0) + rows.length
      }
    }
    const collectArtifacts = () => {
      // Exact item links remain live; the existing gallery selector only pins its visible entries.
      next.tasks = next.tasks.map(task => {
        const visible = new Set(latestArtifacts([task], true).map(({ artifact }) => artifact))
        const pinned = new Set([...task.acceptance, ...task.decisions].flatMap(item => item.artifactIds ?? []))
        const rows = task.artifacts.filter(a => !pinned.has(a.id) && !visible.has(a))
        if (!rows.length) return task
        ;(batch.artifacts ??= []).push({ taskId: task.id, rows })
        const removed = new Set(rows)
        return { ...task, artifactOrder: task.artifactOrder ?? task.artifacts.map(a => a.id), artifacts: task.artifacts.filter(a => !removed.has(a)) }
      })
    }
    let remaining = measure()
    for (const stage of [() => collectDeliveries(0), () => collectRequests(1), () => collectTasks(0, true), collectHistory, collectArtifacts]) {
      if (remaining <= maximum) break
      stage()
      remaining = measure()
    }
    if (remaining > maximum) {
      if (bytes(p) <= limit) return
      requireFit(next)
    }
    try { await target.write(batch) } catch (error) { requireFit(p, error); return }
    Object.assign(p, next)
  }
}
