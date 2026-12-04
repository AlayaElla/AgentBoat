import { open } from 'node:fs/promises'
import path from 'node:path'
import { taskState, type Project, type Task, type Workspace, type BackupLead, type SourceEvent } from './model'
import { projectSubmissions, reportSubmitted, type WorkerReport } from '../scripts/worker-reports.mjs'
import type { FeedbackAttachment, FeedbackTarget } from './feedback-drafts'

type Submissions = Map<string, ReturnType<typeof projectSubmissions>[number]>
type Cursor = NonNullable<Project['archive']>
type Position = Pick<Cursor, 'id' | 'start' | 'end'>
type History = { taskId: string; kind: 'acceptance' | 'decisions'; itemId: string; start: number; rows: Task['acceptance'][number]['history'] }
type Owner = Project | Workspace
export type Batch = { projectId?: string; leadHistory?: BackupLead['history']; previous?: Position; deliveries: Project['deliveries']; requests: Project['requests']; tasks?: Task[]; events?: SourceEvent[]; history?: History[]; artifacts?: { taskId: string; rows: Task['artifacts'] }[] }
function fileName(p: Owner, id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw Error('项目归档编号无效')
  return `${'ref' in p ? 'project' : 'workspace'}-${id}.jsonl`
}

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

  async hasFeedbackFile(p: Project, target: FeedbackTarget, file: FeedbackAttachment) {
    const kind = target.kind === 'decision' ? 'decisions' : 'acceptance'
    const references = (rows?: Task['acceptance'][number]['history']) => rows?.some(h =>
      h.revision === target.itemRevision && (kind === 'acceptance' || h.presentationRevision === target.presentationRevision) &&
      h.attachments?.some(f => f.id === file.id && f.sha256 === file.sha256 && f.size === file.size))
    for await (const { batch } of this.batches(p)) {
      const task = batch.tasks?.find(t => t.id === target.taskId)
      if (references(task?.[kind].find(item => item.id === target.itemId)?.history) ||
        batch.history?.some(h => h.taskId === target.taskId && h.kind === kind && h.itemId === target.itemId && references(h.rows))) return true
    }
    return false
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

}
