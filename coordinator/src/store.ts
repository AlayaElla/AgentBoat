import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { feedbackClientPath, pluginDataPath } from '../scripts/orca-cli.mjs'
import { mkdir, writeFile } from 'node:fs/promises'
import type { StorageApi } from 'orca'
import { isDeepStrictEqual } from 'node:util'
import type { Delivery } from './model'
import { ProjectArchive, sourceTextRef } from './project-archive'
import { currentArtifactIds } from './artifact-versions.mjs'
import { projectRoleEntries, workspaceRoleEntries } from './role-registry'
import { questionSourceId } from '../scripts/orca-questions.mjs'
import { projectSubmissions, reportSubmitted, type WorkerReport } from '../scripts/worker-reports.mjs'
import type { FeedbackAttachment, FeedbackTarget } from './feedback-drafts'
import { awaitingLeadControl, takeoverActive, blockedRevision, attention, projectSummary, taskState, type Acceptance, type Artifact, type Project, type ProjectRef, type SourceEvent, type Task, type Workspace, type Overview, type Messaging, type AgentSession, type StoredTakeover } from './model'

export function retainRecent<T>(rows: T[], finished: T[], limit = 100, pinned?: (row: T) => boolean) {
  const expired = new Set(finished.slice(0, -limit))
  return expired.size ? rows.filter(row => !expired.has(row) || pinned?.(row)) : rows
}

export const maxMessageLength = 16000
export function fail(message: string): never { throw Object.assign(new Error(message), { code: 'invalid_request' }) }
export function object(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('请求必须是对象')
  return value as Record<string, any>
}
export function text(value: unknown, label: string, max = 8000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(`${label}不能为空，且不能超过 ${max} 字符`)
  return value.trim()
}
export function strings(value: unknown, label: string, max = 100): string[] {
  if (!Array.isArray(value) || value.length > max) fail(`${label}格式不正确`)
  return [...new Set(value.map(x => text(x, label, 512)))]
}
export function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
export { takeoverActive }
export function verifyTakeover(t: StoredTakeover | undefined, token: unknown, session: AgentSession, oldRun: string, newRun: string): StoredTakeover {
  if (!t || !takeoverActive(t) || typeof token !== 'string' || !token || t.tokenHash !== fingerprint(token)) fail('替换主会话需要有效的一次性接管凭据；请让主人重新发起切换')
  if (!t.target.handle) fail('启动回执尚未确认目标会话；请稍后重读绑定状态再试')
  if (t.target.handle !== session.handle) fail('接管凭据不属于当前会话；请在选中的目标会话调用')
  if ((!t.bot && t.target.workspace !== session.workspace) || t.target.agent !== session.agent) fail('目标会话的工作区或 agent 已变化；请重新发起切换')
  if (oldRun === newRun) fail('接管会话必须创建自己的新 Run')
  return t
}
export const projectKey = (hostId: string, repoId: string) => fingerprint([hostId, repoId]).slice(0, 24)
export function fresh(ref: ProjectRef): Project {
  return { version: 1, ref, revision: 0, runId: '', roles: { design: 'codex', code: 'codex', review: 'codex' },
    tasks: [], events: [], deliveries: [], requests: [] }
}
export function localArtifactPath(value: string) {
  return path.isAbsolute(value) && !/^[\\/]{2}|[\u0000-\u001f\u007f]/.test(value) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/][^:"<>|?*]*$/i.test(value))
}

export function artifactUrl(value: unknown, _root: string | string[], label = '成果'): string {
  const url = text(value, `${label}路径`, 4096)
  const invalid = `${label}应为本机绝对路径或 HTTP(S) 链接`
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) fail(invalid)
  if (/^https?:\/\//i.test(url) && URL.canParse(url)) return url
  if (!localArtifactPath(url)) fail(invalid)
  return path.resolve(url)
}


export function overview(projects: Project[], workspace: Workspace, error = ''): Overview {
  const hidden = projects.filter(p => p.hidden).map(p => p.ref)
  projects = projects.filter(p => !p.hidden)
  return { workspace: { revision: workspace.revision, runId: workspace.runId }, attention: projects.flatMap(attention),
    hidden,
    projects: projects.map(projectSummary), ...(error ? { error } : {}) }
}

// Transition keys include acceptance revisions; reads never create notifications.
export const workspaceNotices = (p: Project) => (p.hidden ? [] : p.tasks).flatMap(t => [
    ...t.decisions.filter(d => d.answer === undefined).map(d => ({ key: [t.id, 'decision', d.id], task: t, action: `请向用户确认：${d.question}` })),
    ...t.acceptance.filter(a => t.phase === 'ready' && a.status === 'pending').map(a => ({ key: [t.id, 'review', a.id, a.revision], task: t, action: `请用户验收：${a.title}` })),
    ...((blockedRevision(t) !== undefined || taskState(t) === 'completed') ? [{ key: [t.id, t.phase === 'blocked' ? 'blocked' : 'completed'], task: t, action: t.phase === 'blocked' ? `请协调解除受阻：${t.progress || t.goal}` : '任务已完成，请汇总告知用户' }] : [])
  ])
export function submittedReports(p: Project, reports: WorkerReport[]): Set<string> {
  const submitted = new Set<string>()
  if (!reports.length) return submitted
  const current = projectSubmissions(p)
  for (const r of reports) if (current.some(proof => reportSubmitted(r, proof))) submitted.add(r.id)
  return submitted
}

export function notifyWorkspace(before: Project, after: Project, runId: string): void {
  if (!runId) return
  const actionable = (p: Project) => workspaceNotices(p).filter(n => n.key[1] !== 'completed')
  const prior = new Set(actionable(before).map(n => fingerprint(n.key)))
  const notices = actionable(after).filter(n => !prior.has(fingerprint(n.key)) && !after.deliveries.some(d => d.noticeKeys?.includes(fingerprint(n.key))))
  if (!notices.length) return
  after.deliveries.push({ id: randomUUID(), noticeKeys: notices.map(n => fingerprint(n.key)), targetRunId: runId, subject: `${after.ref.name} · ${notices.map(n => n.task.title).filter((v, i, all) => all.indexOf(v) === i).join('、')}`.slice(0, 200),
    body: notices.map(n => `[项目 ${after.ref.id} / 任务 ${n.task.id}]\n${n.action.replace(/\s+/g, ' ').slice(0, 500)}`).join('\n\n') + '\n请读取工作间总览和项目记录后处理，决定与验收由用户作出。', state: 'pending' })
}

function keepCurrentArtifacts(task: Task) {
  if (!task.artifacts.length) return
  const keep = currentArtifactIds(task)
  task.artifacts = task.artifacts.filter(a => keep.has(a.id))
}

function keepCurrentWorkspace(w: Workspace) {
  if (w.retired) {
    w.retired = w.retired.filter(d => d.state !== 'sent' || d.control && awaitingLeadControl(w.backup, d.control))
    if (!w.retired.length) delete w.retired
  }
  w.requests = w.requests.slice(-32)
}

type SavedAttachment = { target: FeedbackTarget; file: FeedbackAttachment }
function savedAttachments(p: Project) {
  return p.tasks.flatMap(task => (['acceptance', 'decision'] as const).flatMap(kind =>
    (kind === 'acceptance' ? task.acceptance : task.decisions).flatMap(item => {
      const h = item.history.at(-1)
      return h?.attachments?.map(file => ({ target: { projectId: p.ref.id, taskId: task.id, itemId: item.id,
        kind, itemRevision: h.revision, presentationRevision: h.presentationRevision }, file })) ?? []
    })))
}

const executionRetentionMs = 24 * 3600_000
const settledExecutionRetentionMs = 48 * 3600_000
const settledExecutionLimit = 128
type SettledMarks = { repliedAt?: string; locatedAt?: string }
export function markDecisionReplied(decision: Task['decisions'][number], at: string) {
  ;(decision as Task['decisions'][number] & SettledMarks).repliedAt = at
}
export function markItemLocated(item: Acceptance | Task['decisions'][number], at: string) {
  ;(item as (Acceptance | Task['decisions'][number]) & SettledMarks).locatedAt = at
}
export function taskTimestamp(t: Task) {
  const u = Date.parse(t.updatedAt || ''), s = Date.parse(t.submittedAt || '')
  return Math.max(Number.isFinite(u) ? u : 0, Number.isFinite(s) ? s : 0)
}
export const compareTaskTime = (a: Task, b: Task) => taskTimestamp(a) - taskTimestamp(b) || (a.updatedAt || '').localeCompare(b.updatedAt || '')
const hasUnsentFeedbackDelivery = (p: Project, taskId: string) => p.deliveries.some(d =>
  d.state !== 'sent' && !d.external && !d.control && !d.noticeKeys && d.body.includes(`[项目 ${p.ref.id} / 任务 ${taskId}]`))
export function isCompletedTaskPinned(p: Project, t: Task) {
  return hasUnsentFeedbackDelivery(p, t.id) ||
    t.acceptance.some(a => a.status === 'passed' && !!a.history.at(-1)?.attachments?.length) ||
    t.decisions.some(d => d.answer !== undefined && (!!d.history.at(-1)?.attachments?.length || !!d.orcaQuestions?.length))
}

function keepCurrentProject(p: Project) {
  const retired: SourceEvent[] = []
  const now = Date.now()

  for (const task of p.tasks) {
    const unsentFeedback = hasUnsentFeedbackDelivery(p, task.id)
    const submittedAt = Date.parse(task.submittedAt ?? '')
    const keepSettled = (hasAttachments: boolean, hasOrcaQuestions: boolean, feedbackAt: number, marks: SettledMarks) => {
      if (unsentFeedback) return true
      if (!hasAttachments && !hasOrcaQuestions) return false
      const repliedAt = Date.parse(marks.repliedAt ?? '')
      const locatedAt = Date.parse(marks.locatedAt ?? '')
      if (hasOrcaQuestions) {
        if (!Number.isFinite(repliedAt)) return true
        if (!Number.isFinite(submittedAt) || submittedAt <= repliedAt) return true
      }
      if (hasAttachments) {
        const watermark = Number.isFinite(locatedAt)
          ? Math.max(Number.isFinite(feedbackAt) ? feedbackAt : 0, locatedAt)
          : feedbackAt
        if (!Number.isFinite(submittedAt) || (Number.isFinite(watermark) && submittedAt <= watermark)) return true
      }
      return !Number.isFinite(submittedAt) || (Number.isFinite(feedbackAt) && submittedAt <= feedbackAt)
    }
    task.acceptance = task.acceptance.filter(item => {
      if (item.history.length > 1) item.history = item.history.slice(-1)
      if (item.status === 'discarded') return false
      if (item.status === 'passed') {
        const latest = item.history.at(-1)
        return keepSettled(!!latest?.attachments?.length, false, Date.parse(latest?.at ?? ''), item as Acceptance & SettledMarks)
      }
      return true
    })
    task.decisions = task.decisions.filter(item => {
      if (item.history.length > 1) item.history = item.history.slice(-1)
      const hasQuestions = !!item.orcaQuestions?.length
      if (item.answer === null) {
        if (!hasQuestions) return false
        const latest = item.history.at(-1)
        return keepSettled(false, true, Date.parse(latest?.at ?? ''), item as Task['decisions'][number] & SettledMarks)
      }
      if (item.answer !== undefined) {
        const latest = item.history.at(-1)
        return keepSettled(!!latest?.attachments?.length, hasQuestions, Date.parse(latest?.at ?? ''), item as Task['decisions'][number] & SettledMarks)
      }
      return true
    })
    keepCurrentArtifacts(task)
  }

  const completed = p.tasks
    .filter(t => taskState(t) === 'completed')
    .sort(compareTaskTime)
  const retainedTasks = retainRecent(p.tasks, completed, 1, t => isCompletedTaskPinned(p, t))
  const retainedTaskSet = new Set(retainedTasks)
  const evictedTasks = p.tasks.filter(t => !retainedTaskSet.has(t))
  p.tasks = retainedTasks

  const settled = new Map<string, NonNullable<Project['settledExecutions']>[number]>()
  const addSettled = (runId: unknown, taskId: unknown, dispatchId: unknown, submittedAt: unknown) => {
    if (typeof runId !== 'string' || !runId || typeof taskId !== 'string' || !taskId ||
      typeof dispatchId !== 'string' || !dispatchId || typeof submittedAt !== 'string' || !submittedAt) return
    const at = Date.parse(submittedAt)
    if (!Number.isFinite(at) || now - at > settledExecutionRetentionMs) return
    const key = JSON.stringify([runId, taskId, dispatchId])
    const prev = settled.get(key)
    if (!prev || at > Date.parse(prev.submittedAt)) settled.set(key, { runId, taskId, dispatchId, submittedAt })
  }
  if (Array.isArray(p.settledExecutions)) {
    for (const e of p.settledExecutions) addSettled(e?.runId, e?.taskId, e?.dispatchId, e?.submittedAt)
  }
  for (const task of evictedTasks) {
    const taskAt = taskTimestamp(task)
    const fallbackAt = task.submittedAt || task.updatedAt || ''
    const fallbackMs = Date.parse(fallbackAt)
    for (const e of task.executions ?? []) {
      if (e.submittedAt === '') continue
      let submittedAt = ''
      if (e.submittedAt === undefined) {
        submittedAt = fallbackAt
      } else {
        const eAt = Date.parse(e.submittedAt)
        if (!Number.isFinite(eAt)) continue
        submittedAt = taskAt > 0 && eAt > taskAt && Number.isFinite(fallbackMs) ? fallbackAt : e.submittedAt
      }
      addSettled(e.runId, e.taskId, e.dispatchId, submittedAt)
    }
  }
  const settledList = [...settled.values()]
    .sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt) ||
      a.runId.localeCompare(b.runId) || a.taskId.localeCompare(b.taskId) || a.dispatchId.localeCompare(b.dispatchId))
    .slice(-settledExecutionLimit)
  if (settledList.length) p.settledExecutions = settledList
  else delete p.settledExecutions

  const keptTasks = new Map(p.tasks.map(t => [t.id, t]))
  const activeTaskIds = new Set(p.tasks.filter(t => taskState(t) !== 'completed').map(t => t.id))

  for (const task of p.tasks) {
    if (task.executions.length > 8) {
      const cutoff = task.executions.length - 8
      task.executions = task.executions.filter((e, index) => {
        if (index >= cutoff) return true
        const at = Date.parse(e.submittedAt ?? '')
        return Number.isFinite(at) && now - at <= executionRetentionMs
      })
    }
  }

  const activeQuestionSourceIds = new Set(p.tasks.flatMap(t =>
    t.decisions.flatMap(d => (d.orcaQuestions ?? []).map(q => questionSourceId(q.runId, q.id)))))
  const hasUnsentEventDelivery = (e: SourceEvent) => p.deliveries.some(d =>
    d.state !== 'sent' && (d.id === e.id || d.id.startsWith(e.id + ':') ||
      (e.source === 'owner-feedback' && !!e.taskId && !d.external && !d.control && !d.noticeKeys && d.body.includes(`[项目 ${p.ref.id} / 任务 ${e.taskId}]`))))

  const retainedEvents: SourceEvent[] = []
  for (const e of p.events) {
    const waitingNative = !!(e.nativeMail && !e.nativeMail.messageId)
    if (waitingNative || !e.taskId) {
      retainedEvents.push(e)
      continue
    }
    const task = keptTasks.get(e.taskId)
    const unsent = hasUnsentEventDelivery(e)
    if (!task) {
      if (unsent) { retainedEvents.push(e); continue }
      if (e.textRef) retired.push({ ...e })
      continue
    }
    if (e.source === 'orca-question') {
      if (e.textRef) retired.push({ ...e })
      e.text = ''; delete e.textRef
      if (activeQuestionSourceIds.has(e.id) || unsent) retainedEvents.push(e)
      continue
    }
    const accounted = !unsent && task.sourceIds.includes(e.id) &&
      Number.isFinite(Date.parse(task.submittedAt ?? '')) && Date.parse(task.submittedAt!) > Date.parse(e.receivedAt)
    if (accounted) {
      if (e.textRef) retired.push({ ...e })
      e.text = ''; delete e.textRef
    }
    const taskCompleted = !activeTaskIds.has(e.taskId)
    if ((accounted || taskCompleted) && !unsent) {
      if (e.textRef) retired.push({ ...e })
      continue
    }
    retainedEvents.push(e)
  }
  p.events = retainedEvents
  const keptEventIds = new Set(p.events.map(e => e.id))
  for (const task of p.tasks) {
    if (task.sourceIds.length) task.sourceIds = task.sourceIds.filter(id => keptEventIds.has(id))
  }

  const settledFeishuTargets: Delivery[] = []
  p.deliveries = p.deliveries.filter(d => {
    if (d.state !== 'sent') return true
    if (d.control) return awaitingLeadControl(p.backup, d.control)
    const target = d.external?.target
    if (target) {
      const task = keptTasks.get(target.taskId)
      const active = target.kind === 'decision'
        ? !!task?.decisions.some(i => i.id === target.itemId && i.answer === undefined)
        : !!task?.acceptance.some(i => i.id === target.itemId && i.revision === target.itemRevision && i.status === 'pending')
      if (active) return true
      const { channel, appId, chatId, messageId } = d.external!
      d.body = ''; d.subject = ''; delete d.error; delete d.requestId
      d.external = { channel, appId, chatId, ...(messageId ? { messageId } : {}), target }
      settledFeishuTargets.push(d)
      return true
    }
    const event = p.events.find(e => e.id === d.id)
    if (!event || event.taskId) return false
    if (d.body) {
      d.receiptHash ??= fingerprint(d.body)
      d.body = ''
    }
    return true
  })
  if (settledFeishuTargets.length > 16) {
    p.deliveries = retainRecent(p.deliveries, settledFeishuTargets, 16)
  }

  // A delivery without a caller revision needs its original fingerprint even after a later task write.
  const proofs = new Set(p.events.flatMap(e =>
    e.source === 'workspace-agent' ? [e.sourceId] : e.source === 'worker-user' ? [e.id] : []))
  const seen = new Set<string>()
  for (const r of p.requests.slice().reverse()) {
    if (!r.submission || !activeTaskIds.has(r.submission.id)) continue
    for (const key of [JSON.stringify([r.submission.id]), ...r.submission.executions.map(e => JSON.stringify([e.runId, e.taskId, e.dispatchId]))]) {
      if (!seen.has(key)) { seen.add(key); proofs.add(r.id) }
    }
  }
  const withSubmission = p.requests.filter(r => r.submission)
  const lightweight = p.requests.filter(r => !r.submission)
  p.requests = retainRecent(
    retainRecent(p.requests, withSubmission, 32, r => proofs.has(r.id)),
    lightweight, 64, r => proofs.has(r.id)
  )
  return retired
}

export class ProjectStore {
  private chain: Promise<unknown> = Promise.resolve()
  private projects = new Map<string, Project>()
  private projectsLoaded = false
  private loadingAll?: Promise<void>
  private projectGen = new Map<string, number>()
  readonly archive: ProjectArchive
  constructor(private storage: Pick<StorageApi, 'get' | 'set' | 'keys' | 'delete'>,
    private exportDirectory = path.join(pluginDataPath(), 'exports'),
    private updateRoles?: () => Promise<void>,
    private retireFeedbackFile?: (attachment: SavedAttachment) => Promise<void>) { this.archive = new ProjectArchive(exportDirectory) }
  async remove(id: string, expected: number, absent: () => Promise<void>): Promise<string> {
    return this.serial(async () => {
      const project = await this.readFresh(id)
      if (project.revision !== expected) fail('项目已更新，请刷新后再删除')
      await mkdir(this.exportDirectory, { recursive: true })
      // The filename never contains input; an exclusive, flushed export must succeed before deletion.
      const exportPath = path.join(this.exportDirectory, `project-${fingerprint(id).slice(0, 24)}-${randomUUID()}.json`)
      const events = await Promise.all(project.events.map(event => this.archive.readSource(project, event)))
      await writeFile(exportPath, JSON.stringify({ ...project, events }, null, 2) + '\n', { flag: 'wx', flush: true })
      await absent()
      await this.storage.delete(`project:${id}`)
      this.projectGen.set(id, (this.projectGen.get(id) ?? 0) + 1)
      this.projects.delete(id)
      for (const event of project.events) if (event.textRef) await this.archive.retireSource(project, event).catch(() => {})
      await this.updateRoles?.()
      return exportPath
    })
  }
  async messaging(): Promise<Messaging> {
    const value = await this.storage.get('workspace.messaging')
    const m = value ? structuredClone(object(value)) as Messaging : { version: 1 as const, revision: 0, feishu: { appId: '', chatIds: [], senderIds: [], enabled: false }, inbox: [], deliveries: [] }
    if (m.version !== 1 || !Number.isSafeInteger(m.revision) || !Array.isArray(m.inbox) || !Array.isArray(m.deliveries) || !m.feishu) fail('工作间消息记录不兼容，请保留数据并检查版本')
    return m
  }
  async mutateMessaging(fn: (m: Messaging) => void | Promise<void>, expected?: number): Promise<Messaging> {
    return this.serial(async () => {
      const m = await this.messaging()
      if (expected !== undefined && expected !== m.revision) fail('工作间消息已更新，请刷新后再保存')
      await fn(m); m.revision++
      for (const d of m.deliveries) if (d.state === 'pending') d.createdAt ??= Date.now()
      const sent = m.deliveries.filter(d => d.state === 'sent')
      const sentForwardedIds = new Set(sent.filter(d => !d.external).map(d => d.id))
      const replies = new Map(sent.filter(d => d.external?.replyTo && (d.id.startsWith('agent-reply:') || d.id.startsWith('response:')))
        .map(d => [JSON.stringify([d.external!.appId, d.external!.replyTo]), d]))
      const replyFor = (entry: Messaging['inbox'][number]) => replies.get(JSON.stringify([entry.appId, entry.event.sourceId.slice(entry.appId.length + 1)]))
      const finished = m.inbox.filter(entry => entry.state === 'done' && (replyFor(entry) || sentForwardedIds.has(entry.event.id)))
      for (const entry of finished) entry.event.text = ''
      for (const d of sent) {
        if (!d.body) continue
        d.receiptHash = fingerprint([d.body, d.external?.replyTo, d.external?.appId])
        d.body = ''; d.subject = ''; delete d.error
      }
      m.inbox = retainRecent(m.inbox, finished, 16)
      // Retained inbox rows still need their routing and reply receipts; keep link-message, runNotice and setup-hooks isolated.
      const pinned = new Set(m.inbox.flatMap(entry => [entry.event.id, replyFor(entry)?.id]))
      const latestSetupHooks = sent.filter(d => d.id.startsWith('setup-hooks:')).at(-1)?.id
      if (latestSetupHooks) pinned.add(latestSetupHooks)
      const sentLink = sent.filter(d => d.linkMessageHash)
      const sentRunNotice = sent.filter(d => !d.linkMessageHash && d.runNotice)
      const sentOther = sent.filter(d => !d.linkMessageHash && !d.runNotice)
      const isPinned = (d: Delivery) => pinned.has(d.id)
      m.deliveries = retainRecent(
        retainRecent(retainRecent(m.deliveries, sentLink, 16, isPinned), sentRunNotice, 64, isPinned),
        sentOther, 16, isPinned
      )
      if (Buffer.byteLength(JSON.stringify(m)) > 200_000) fail('工作间消息记录已达容量上限；原记录已保留')
      await this.storage.set('workspace.messaging', m as any)
      return m
    })
  }
  async workspace(): Promise<Workspace> {
    const value = await this.storage.get('workspace')
    if (value == null) return { version: 1, revision: 0, runId: '', requests: [] }
    const w = structuredClone(object(value)) as Workspace
    if (w.version !== 1 || !Number.isSafeInteger(w.revision) || w.revision < 0 || typeof w.runId !== 'string' || !Array.isArray(w.requests)) fail('工作间记录格式不兼容，请保留数据并检查插件版本')
    return w
  }
  async mutateWorkspace(fn: (w: Workspace) => void | Promise<void>, expected?: number): Promise<Workspace> {
    return this.serial(async () => {
      const w = await this.workspace()
      if (expected !== undefined && w.revision !== expected) fail('工作间已更新，请刷新后再提交')
      const roles = this.updateRoles && workspaceRoleEntries(w), directory = w.runId && w.session?.path
      await fn(w); w.revision++
      keepCurrentWorkspace(w)
      await this.storage.set('workspace', w as any)
      if (this.updateRoles && (directory !== (w.runId && w.session?.path) || !isDeepStrictEqual(roles, workspaceRoleEntries(w)))) await this.updateRoles()
      return w
    })
  }
  async bindWorkspace(expected: number, runId: string, request: { id: string; input: unknown }, session: AgentSession, token = '', checkOnly = false, bots?: Pick<import('./bot-runtime').LocalBots, 'removeSoul'>): Promise<Workspace> {
    return this.serial(async () => {
      const w = await this.workspace(), hash = fingerprint(request.input), prior = w.requests.find(r => r.id === request.id)
      if (prior && !checkOnly) { if (prior.fingerprint !== hash) fail('同一个请求编号不能用于不同内容'); return w }
      if (prior) fail('检查请求编号已用于绑定；请换一个新的请求编号')
      if (w.revision !== expected) fail('工作间已更新，请刷新后再提交')
      if ((await this.all()).some(p => p.runId === runId)) fail('该 Run 已绑定项目；请在当前会话创建独立的工作间主 agent Run')
      if (w.runId || w.takeover || token) {
        const t = verifyTakeover(w.takeover, token, session, w.runId, runId)
        if (w.botSwitch && !w.botStopped) fail('请等当前工作间接管结束')
        if (checkOnly) return w
        if (w.bot && w.bot.id !== t.bot?.id) {
          try {
            if (!bots) fail('请核对旧 bot 的 SOUL.md，当前无法清理职责说明')
            await bots.removeSoul(w.bot, w.session?.path)
          } catch (e) {
            t.error = (e as Error).message
            w.revision++
            await this.storage.set('workspace', w as any)
            throw e
          }
        }
        w.retired ??= []
        w.retired = w.retired.filter(d => !d.control && !d.id.startsWith('lead-notice:'))
        for (const d of w.retired) {
          if (d.id.startsWith('bot-mail:') && d.state === 'pending' && d.targetRunId === w.runId) d.targetRunId = runId
        }
        if (w.runId) w.retired.push({ id: `retired:${t.id}`, targetRunId: w.runId, subject: '工作间主 agent 已切换',
          body: `你已不再是工作间主 agent。新的主 agent：${session.title || session.handle}\n工作区：${session.workspaceName || session.workspace}\n目录：${session.path}\nAgent：${session.agent}\nRun：${runId}\n请停止承担工作间主 agent。已发送的通知不会补发；新的主 agent 会读取总览补齐事项。`, state: 'pending' })
      }
      if (checkOnly) return w
      if (w.takeover?.bot) w.bot = w.takeover.bot
      else delete w.bot
      delete w.originalBot; delete w.botSwitch; delete w.botQuota; delete w.botStopped; delete w.botReceipt
      delete w.backup
      w.session = session; w.boundAt = new Date().toISOString(); delete w.takeover
      w.runId = runId; w.revision++; w.requests.push({ id: request.id, fingerprint: hash })
      keepCurrentWorkspace(w)
      await this.storage.set('workspace', w as any)
      await this.updateRoles?.()
      return w
    })
  }
  private async readFresh(id: string): Promise<Project> {
    const gen = this.projectGen.get(id) ?? 0
    const value = await this.storage.get(`project:${id}`)
    if (!value) fail('项目尚未绑定，请先在项目列表选择项目')
    const project = structuredClone(object(value)) as Project
    if (project.version !== 1 || !Array.isArray(project.tasks) || project.ref?.id !== id) fail('项目记录格式不兼容，请保留数据并检查插件版本')
    if ((this.projectGen.get(id) ?? 0) === gen) this.projects.set(id, structuredClone(project))
    return project
  }
  async get(id: string): Promise<Project> {
    const cached = this.projects.get(id)
    if (cached) return structuredClone(cached)
    return this.readFresh(id)
  }
  async all(): Promise<Project[]> {
    if (!this.projectsLoaded) {
      this.loadingAll ??= (async () => {
        const keys = (await this.storage.keys()).filter(key => key.startsWith('project:'))
        await Promise.all(keys.map(async key => {
          const id = key.slice(8)
          if (!this.projects.has(id)) {
            const gen = this.projectGen.get(id) ?? 0
            try { await this.get(id) } catch (e) {
              if ((this.projectGen.get(id) ?? 0) === gen) throw e
            }
          }
        }))
        this.projectsLoaded = true
      })().finally(() => { this.loadingAll = undefined })
      await this.loadingAll
    }
    return [...this.projects.values()].map(p => structuredClone(p))
  }
  async register(ref: ProjectRef): Promise<Project> {
    return this.serial(async () => {
      const cached = this.projects.get(ref.id)
      if (cached) return structuredClone(cached)
      const existing = await this.storage.get(`project:${ref.id}`)
      if (existing) return this.get(ref.id)
      const project = fresh(ref)
      await this.storage.set(`project:${ref.id}`, project as any)
      this.projectGen.set(ref.id, (this.projectGen.get(ref.id) ?? 0) + 1)
      this.projects.set(ref.id, structuredClone(project))
      return project
    })
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn)
    this.chain = result.catch(() => {})
    return result
  }
  async mutate(id: string, expected: number | undefined, fn: (project: Project) => void | Promise<void>,
    request?: { id: string; input: unknown; authorize?: (project: Project) => void; submission?: import('./model').TaskSubmission },
    options: { deliveryOnly?: boolean; reserveNativeReceipt?: boolean } = {}): Promise<Project> {
    return this.serial(async () => {
      const project = await this.readFresh(id)
      request?.authorize?.(project)
      const hash = request && fingerprint(request.input)
      const prior = request && project.requests.find(x => x.id === request.id)
      if (prior) {
        if (prior.fingerprint !== hash) fail('同一个请求编号不能用于不同内容')
        return project
      }
      if (expected !== undefined && expected !== project.revision) fail('项目已更新，请刷新后再提交')
      const previous = new Set(project.deliveries.map(d => d.id))
      const roles = this.updateRoles && projectRoleEntries(project)
      const attachments = this.retireFeedbackFile && savedAttachments(project)
      await fn(project)
      for (const d of project.deliveries) if (d.state === 'pending' && !previous.has(d.id)) d.createdAt ??= Date.now()
      // Delivery bookkeeping must not invalidate a version read for a content write.
      if (!options.deliveryOnly) {
        project.revision++
        project.updatedAt = new Date().toISOString()
      }
      if (request) project.requests.push({ id: request.id, fingerprint: hash!, ...(request.submission && { submission: request.submission }) })
      const retired = keepCurrentProject(project)
      const limit = 200_000 - (options.reserveNativeReceipt ? 1024 : 0)
      let size = Buffer.byteLength(JSON.stringify(project))
      const sources: { event: SourceEvent; text: string }[] = []
      if (size > limit) {
        for (const event of project.events) {
          if (!event.textRef && event.text.length >= 256) {
            const text = event.text
            event.text = text.slice(0, 120)
            event.textRef = sourceTextRef(text)
            sources.push({ event, text })
          }
          if (event.textRef) {
            for (const d of project.deliveries) {
              if (!d.body || d.external || d.control || d.noticeKeys) continue
              if (d.id === event.id || (event.worker && d.id.startsWith(event.id + ':'))) {
                d.receiptHash ??= fingerprint(d.body)
                d.body = ''
              }
            }
          }
        }
        size = Buffer.byteLength(JSON.stringify(project))
        if (size > limit && project.settledExecutions?.length) {
          const settled = project.settledExecutions
          while (settled.length && size > limit) {
            let estimated = size
            while (settled.length && estimated > limit) {
              const dropped = settled.shift()!
              estimated -= Buffer.byteLength(JSON.stringify(dropped)) + 1
            }
            if (!settled.length) delete project.settledExecutions
            size = Buffer.byteLength(JSON.stringify(project))
          }
        }
        if (size > limit) fail(`当前项目记录 ${size} 字节，超过 ${limit} 字节上限。本次未写入，原记录已保留`)
        try { await this.archive.saveSources(project, sources) }
        catch {
          for (const { event } of sources) await this.archive.retireSource(project, event).catch(() => {})
          fail('来源正文保存失败。本次未写入，原记录已保留')
        }
      }
      // A persisted reference only becomes visible after its source file is written.
      const key = `project:${id}`
      try {
        await this.storage.set(key, project as any)
        this.projectGen.set(id, (this.projectGen.get(id) ?? 0) + 1)
        this.projects.set(id, structuredClone(project))
      }
      catch (error) {
        this.projectGen.set(id, (this.projectGen.get(id) ?? 0) + 1)
        this.projects.delete(id)
        if (sources.length) {
          // A lost acknowledgement can follow a successful commit.
          const saved = await this.storage.get(key).catch(() => undefined) as Project | undefined
          if (saved?.ref?.id === id && Array.isArray(saved.events)) {
            const refs = new Map(saved.events.map(event => [event.id, event.textRef]))
            for (const { event } of sources) if (refs.get(event.id) !== event.textRef)
              await this.archive.retireSource(project, event).catch(() => {})
          }
        }
        throw error
      }
      for (const event of retired) await this.archive.retireSource(project, event).catch(() => {})
      if (attachments?.length) {
        const retained = new Set(savedAttachments(project).map(fingerprint))
        for (const entry of attachments) if (!retained.has(fingerprint(entry))) {
          try {
            await this.retireFeedbackFile?.(entry)
          } catch { /* Preserve files if retirement fails. */ }
        }
      }
      if (this.updateRoles && !isDeepStrictEqual(roles, projectRoleEntries(project))) await this.updateRoles()
      return project
    })
  }
}

function list(value: unknown, label: string, max = 100): Record<string, any>[] {
  if (!Array.isArray(value) || value.length > max) fail(`${label}格式不正确`)
  return value.map(object)
}

export function expireArtifact(task: Task, id: string, reason?: string): void {
  const artifact = task.artifacts.find(a => a.id === id)
  if (!artifact) fail('要标为过期的成果不存在')
  const pending = task.acceptance.find(a => a.status === 'pending' && a.artifactIds.includes(id))
  if (pending) fail(`请先撤下或处理引用该成果的待验收项「${pending.title}」`)
  const decision = task.decisions.find(d => d.answer === undefined && d.artifactIds?.includes(id))
  if (decision) fail(`请先更新成果关联、撤下或处理待决定项「${decision.question}」`)
  artifact.expired = true
  if (reason) artifact.expiryReason = reason
}

export function submitTask(project: Project, raw: unknown, artifactRoots: string[] = [project.ref.path]): void {
  const input = object(raw)
  const id = text(input.id, '任务编号', 200)
  const old = project.tasks.find(x => x.id === id)
  const phase = input.phase
  if (!['working', 'ready', 'completed', 'blocked', 'paused'].includes(phase)) fail('任务阶段不正确')
  const task: Task = old ? structuredClone(old) : { id, title: '', goal: '', progress: '', phase, executions: [], artifacts: [], acceptance: [], decisions: [], sourceIds: [], updatedAt: '' }
  // Freeze legacy proof before a progress edit advances the task timestamp; an empty time stays unverified.
  for (const execution of task.executions) execution.submittedAt ??= Number.isFinite(Date.parse(task.submittedAt ?? '')) ? task.submittedAt! : ''
  task.title = text(input.title === undefined ? old?.title : input.title, '任务标题', 200)
  task.goal = text(input.goal === undefined ? old?.goal : input.goal, '任务目标', 16000)
  task.progress = typeof input.progress === 'string' ? input.progress.slice(0, 16000) : task.progress
  task.phase = phase
  const bookkeepingOnly = !!old && old.phase === phase && Object.keys(input).every(key => ['id', 'phase', 'progress', 'executions'].includes(key))
  const prevFeedbackAt = Math.max(
    0,
    ...[...task.acceptance, ...task.decisions].flatMap(i => [
      Date.parse(i.history.at(-1)?.at ?? '') || 0,
      Date.parse((i as SettledMarks).repliedAt ?? '') || 0,
      Date.parse((i as SettledMarks).locatedAt ?? '') || 0
    ]),
    ...project.events.filter(e => e.taskId === task.id).map(e => Date.parse(e.receivedAt) || 0)
  )
  const submittedAt = new Date(Math.max(Date.now(), prevFeedbackAt + 1)).toISOString()
  const artifacts = list(input.artifacts ?? [], '成果')
  const expirations = new Map<string, string | undefined>()
  for (const a of artifacts) {
    const id = text(a.id, '成果编号', 200)
    if (id.startsWith('summary:')) fail('成果编号不能以 summary: 开头')
    if (a.expired !== undefined && typeof a.expired !== 'boolean') fail('expired 必须是布尔值')
    if (a.expired) {
      if (artifacts.filter(x => text(x.id, '成果编号', 200) === id).length !== 1) fail('同一次提交不能重复标记或更新同一成果')
      expirations.set(id, a.reason === undefined || a.reason === '' ? undefined : text(a.reason, '过期原因'))
      continue
    }
    const artifact: Artifact = { id, label: text(a.label, '成果名称', 200), url: artifactUrl(a.url, artifactRoots), version: text(a.version, '成果版本', 200) }
    const previous = task.artifacts.find(x => x.id === artifact.id)
    if (previous) {
      if (previous.url !== artifact.url || previous.version !== artifact.version) fail('成果编号已存在；新版本请登记新的成果编号')
      previous.label = artifact.label
    } else {
      task.artifacts.push({ ...artifact, registeredAt: submittedAt })
    }
  }
  const withdrawals: FeedbackItem[] = []
  const decisions = list(input.decisions ?? [], '待决定事项', 30)
  const linksOnly = !!old && !artifacts.length && !input.acceptance?.length && !input.executions?.length && !input.sourceIds?.length &&
    task.title === old.title && task.goal === old.goal && decisions.length > 0 &&
    decisions.every(d => (d.artifactIds !== undefined || d.summaryImage !== undefined) && d.discarded !== true && typeof d.id === 'string' &&
      old.decisions.some(x => x.id === d.id.trim() && x.answer === undefined))
  if (!((expirations.size || linksOnly) && old?.phase === 'blocked' && phase === 'blocked' && task.progress === old.progress)) {
    delete task.blockedStatus
    if (phase === 'blocked') task.blockedRevision = project.revision + 1
    else delete task.blockedRevision
  }
  function submittedItems(kind: 'decision' | 'acceptance', entries: Record<string, any>[]) {
    for (const entry of entries) {
      if (entry.discarded !== undefined && typeof entry.discarded !== 'boolean') fail('discarded 必须是布尔值')
      if (!entry.discarded) continue
      const itemId = text(entry.id, '撤下事项编号', 200)
      if (entries.filter(x => text(x.id, '事项编号', 200) === itemId).length !== 1) fail('同一次提交不能重复撤下或更新同一事项')
      const previous = (kind === 'decision' ? task.decisions : task.acceptance).find(x => x.id === itemId)
      if (!previous) fail('要撤下的事项不存在')
      const note = text(entry.reason, '撤下原因')
      if ('status' in previous ? previous.status === 'discarded' : previous.answer === null) continue
      withdrawals.push({ taskId: id, kind, itemId, itemRevision: 'revision' in previous ? previous.revision : undefined, result: 'discarded', note })
    }
    return entries.filter(entry => !entry.discarded)
  }
  for (const a of submittedItems('acceptance', list(input.acceptance ?? [], '验收项', 50))) {
    const artifactIds = strings(a.artifactIds, '关联成果')
    if (!artifactIds.length || artifactIds.some(id => !task.artifacts.some(x => x.id === id))) fail('验收项必须关联本任务已交付的成果')
    const summaryImage = a.summaryImage === undefined ? undefined : artifactUrl(a.summaryImage, artifactRoots, '摘要图')
    let details = ''
    if (a.details !== undefined) {
      if (typeof a.details !== 'string' || a.details.length > 8000) fail('核对方式与预期不能为空，且不能超过 8000 字符')
      details = a.details.trim()
    }
    if (!details && !summaryImage) fail('核对方式与预期不能为空，且不能超过 8000 字符')
    const fields = { title: text(a.title, '验收标题', 200), details, artifactIds, ...(summaryImage ? { summaryImage } : {}) }
    const af = fingerprint(fields)
    const aid = text(a.id, '验收编号', 200)
    const previous = task.acceptance.find(x => x.id === aid)
    if (previous?.fingerprint === af) continue
    if (artifactIds.some(id => task.artifacts.find(x => x.id === id)?.expired)) fail('验收项不能关联已过期的成果')
    const item: Acceptance = { ...previous, id: aid, ...fields, revision: (previous?.revision ?? 0) + 1, status: 'pending',
      history: [], fingerprint: af, submittedAt }
    if (!summaryImage) delete item.summaryImage
    delete (item as Acceptance & SettledMarks).locatedAt
    if (previous) task.acceptance[task.acceptance.indexOf(previous)] = item
    else task.acceptance.push(item)
  }
  for (const d of submittedItems('decision', decisions)) {
    const did = text(d.id, '决定编号', 200)
    const previous = task.decisions.find(x => x.id === did)
    const question = text(d.question === undefined && (d.artifactIds !== undefined || d.summaryImage !== undefined || d.orcaQuestionId !== undefined) ? previous?.question : d.question, '问题', 4000)
    if (previous && previous.question !== question) fail('新问题请使用新的决定编号')
    const options = previous && d.options === undefined ? previous.options : strings(d.options ?? [], '选项', 10).map(x => text(x, '选项', 200))
    if (previous && JSON.stringify(previous.options) !== JSON.stringify(options)) fail('新选项请使用新的决定编号')
    if (previous && d.artifactIds === undefined && d.summaryImage === undefined) continue
    const artifactIds = d.artifactIds === undefined ? previous?.artifactIds : strings(d.artifactIds, '关联成果')
    const changedArtifacts = d.artifactIds !== undefined && JSON.stringify(previous?.artifactIds ?? []) !== JSON.stringify(artifactIds)
    const summaryImage = d.summaryImage === undefined ? previous?.summaryImage : artifactUrl(d.summaryImage, artifactRoots, '摘要图')
    const changedSummaryImage = d.summaryImage !== undefined && previous?.summaryImage !== summaryImage
    if (previous?.orcaQuestions?.length && (changedArtifacts || changedSummaryImage))
      fail(changedArtifacts ? '原 Orca 问题的关联成果已固定，请先撤下原决定再登记新问题' : '原 Orca 问题的摘要图已固定，请先撤下原决定再登记新问题')
    if (previous?.answer !== undefined) {
      if (changedArtifacts) fail('只能更新待决定项的关联成果')
      if (changedSummaryImage) fail('只能更新待决定项的摘要图')
      continue
    }
    if (d.artifactIds !== undefined && artifactIds?.some(id => !task.artifacts.some(a => a.id === id && !a.expired))) fail('待决定项只能关联本任务未过期的成果')
    if (previous) {
      if (d.artifactIds !== undefined) previous.artifactIds = artifactIds
      if (d.summaryImage !== undefined) previous.summaryImage = summaryImage
      if (changedArtifacts || changedSummaryImage) {
        previous.presentedAt = submittedAt
        previous.presentationRevision = project.revision + 1
      }
    }
    else task.decisions.push({ id: did, question, options, ...(summaryImage && { summaryImage }), ...(artifactIds && { artifactIds }), history: [], presentedAt: submittedAt, presentationRevision: project.revision + 1 })
  }
  for (const e of list(input.executions ?? [], '执行记录')) {
    const execution = { runId: text(e.runId, 'Run 编号', 200), taskId: text(e.taskId, 'Orca 任务编号', 200), dispatchId: text(e.dispatchId, '派工编号', 200), agent: text(e.agent, '执行代理', 100), submittedAt }
    const previous = task.executions.find(x => x.dispatchId === execution.dispatchId)
    if (previous) {
      if (previous.runId !== execution.runId || previous.taskId !== execution.taskId || previous.agent !== execution.agent) fail('同一派工编号的执行身份不能更改')
      previous.submittedAt = submittedAt
    } else task.executions.push(execution)
  }
  for (const sourceId of strings(input.sourceIds ?? [], '来源编号')) {
    const event = project.events.find(x => x.id === sourceId)
    if (!event) fail('来源消息不属于当前项目')
    if (event.taskId && event.taskId !== task.id) fail('来源消息已关联其他任务')
    event.taskId = task.id
    if (!task.sourceIds.includes(sourceId)) task.sourceIds.push(sourceId)
  }
  // The lead withdrew these itself, so its own notice is not queued back to it.
  if (withdrawals.length) applyFeedback(project, [task], withdrawals, '项目主会话', true, undefined, undefined, submittedAt)
  for (const [id, reason] of expirations) expireArtifact(task, id, reason)
  if ((phase === 'paused' || phase === 'blocked') && task.decisions.some(d => d.answer === undefined && d.orcaQuestions?.length))
    fail('有待答复的原 Orca 决定，请保持任务可答复')
  if (phase === 'completed' && taskState({ ...task, phase: 'ready' }) !== 'completed') fail('仍有待决定、待验收或需修改的事项，不能标记为完成')
  task.updatedAt = submittedAt
  if (!bookkeepingOnly || !Number.isFinite(Date.parse(task.submittedAt ?? ''))) task.submittedAt = submittedAt
  if (old) project.tasks[project.tasks.indexOf(old)] = task
  else project.tasks.push(task)
}

export interface FeedbackItem { taskId: string; kind: 'acceptance' | 'decision' | 'blocked'; itemId: string; itemRevision?: number; presentationRevision?: number; reviewTotal?: number; fingerprint?: string; result?: string; answer?: string; note?: string; attachments?: FeedbackAttachment[] }
export function feedback(project: Project, raw: unknown, source?: string, event?: SourceEvent, sourceText = event?.text): void {
  const items = object(raw).items
  const sourceTask = event?.worker?.projectTaskId ?? event?.ownerDecision?.taskId
  if (event && (!Array.isArray(items) || items.some(item => item?.taskId !== sourceTask || (event.ownerDecision
    ? item.kind !== 'decision' || item.itemId !== event.ownerDecision.itemId
    : item.kind !== 'decision' && (item.kind !== 'acceptance' || item.result !== 'changes_requested'))))) fail('请只代录来源对应任务的明确意见')
  applyFeedback(project, project.tasks, items, source, false, event, sourceText)
  if (event) {
    const task = project.tasks.find(t => t.id === sourceTask)!
    event.taskId = task.id
    task.sourceIds.push(event.id)
  }
}
function applyFeedback(project: Project, tasks: Task[], items: unknown, source?: string, withdrawal = false, event?: SourceEvent, sourceText?: string, atOverride?: string): void {
  if (!Array.isArray(items) || items.length > 100) fail('反馈条目格式不正确')
  if (!items.length) fail('请至少提交一条反馈')
  const seen = new Set<string>()
  const validated = items.map((rawItem, index) => {
    let input: Record<string, any> = {}
    try {
      input = object(rawItem)
      const key = fingerprint([input.taskId, input.kind, input.itemId])
      if (seen.has(key)) fail('同一事项不能重复提交')
      seen.add(key)
      const task = tasks.find(x => x.id === input.taskId)
      if (!task) fail('任务不属于当前项目')
      if (!withdrawal && task.phase === 'paused') fail('任务已暂停')
      if (input.attachments !== undefined && input.kind !== 'acceptance' && input.kind !== 'decision') fail('附件只能随决定或验收反馈提交')
      const note = sourceText ?? (typeof input.note === 'string' ? input.note.trim().slice(0, 8000) : '')
      const discarded = input.result === 'discarded'
      if (input.kind === 'blocked') {
        const current = blockedRevision(task)
        if (current === undefined || input.itemId !== task.id || input.itemRevision !== current) fail('受阻项已更新，请刷新后确认')
        if (input.answer !== undefined || (input.result !== undefined && !discarded)) fail('受阻项只接受备注或丢弃')
        if (!discarded || input.note !== undefined && input.note !== '') text(input.note, '受阻备注')
        return { task, note: (input.note ?? '') as string, discarded, title: discarded ? '主人丢弃了这项受阻' : '主人答复了这项受阻' }
      }
      if (input.kind === 'acceptance') {
        const item = task.acceptance.find(x => x.id === input.itemId)
        const withdrawingRework = withdrawal && item?.status === 'changes_requested'
        if (!item || item.revision !== input.itemRevision || (!withdrawal && task.phase !== 'ready') || (item.status !== 'pending' && !withdrawingRework)) fail('验收项已更新或不在待验收状态，请刷新后确认')
        if (event && !(Date.parse(event.receivedAt) >= Date.parse(item.submittedAt ?? task.submittedAt ?? task.updatedAt)))
          fail('这条反馈早于当前验收版本，请先核对原版本')
        if (input.reviewTotal !== undefined && input.reviewTotal !== task.acceptance.filter(a => a.status === 'pending').length) fail('待验收项已更新，请刷新后确认')
        if (input.fingerprint !== undefined && input.fingerprint !== item.fingerprint) fail('验收内容已更新')
        if (!['passed', 'changes_requested', 'discarded'].includes(input.result)) fail('验收结论不正确')
        if (input.result === 'changes_requested' && !note) fail('请填写需要修改的内容')
        return { task, item, note, discarded, result: input.result as string, subject: input.result === 'passed' ? '验收通过' : '需要修改', title: item.title, revision: item.revision, attachments: input.attachments as FeedbackAttachment[] | undefined }
      }
      if (input.kind !== 'decision') fail('反馈类型不正确')
      const item = task.decisions.find(x => x.id === input.itemId)
      if (!item || item.answer !== undefined) fail('问题已回答、已丢弃或不存在，请刷新')
      if ((input.fingerprint !== undefined || input.attachments !== undefined) && input.fingerprint !== fingerprint([item.question, item.options])) fail('问题内容已更新')
      if (input.itemRevision !== undefined && input.itemRevision !== 1) fail('决定版本已更新，请刷新后确认')
      if (input.attachments !== undefined && (input.itemRevision !== 1 || input.presentationRevision !== item.presentationRevision)) fail('决定呈现已更新，请核对后重新附上文件')
      if (discarded && input.answer !== undefined) fail('丢弃的决定不能同时填写答案')
      if (input.result && !discarded) fail('决定结论不正确')
      return { task, item, note, discarded, result: discarded ? 'discarded' : text(input.answer, '决定', 8000), subject: '决定已提交', title: item.question,
        revision: 1, attachments: input.attachments as FeedbackAttachment[] | undefined, presentationRevision: item.presentationRevision }
    } catch (e) { return fail(`第 ${index + 1} 条（${input.taskId || '?'} / ${input.itemId || '?'}）：${e instanceof Error ? e.message : '反馈不正确'}`) }
  })
  const maxSubmittedAt = Math.max(0, ...validated.map(v => Date.parse(v.task.submittedAt ?? '') || 0))
  const at = atOverride ?? new Date(Math.max(Date.now(), maxSubmittedAt + 1)).toISOString()
  for (const v of validated) {
    v.task.updatedAt = at
    if (!v.item) {
      v.task.blockedStatus = v.discarded ? 'discarded' : 'replied'
      if (!v.note) continue
      const id = randomUUID()
      recordSource(project, { id, source: 'owner-feedback', sourceId: id, threadId: id, taskId: v.task.id,
        senderId: source ?? '主人', text: v.note, receivedAt: at, chatId: '' })
      continue
    }
    if ('status' in v.item) v.item.status = v.result as Acceptance['status']
    else v.item.answer = v.discarded ? null : v.result
    const actor = source ?? (v.discarded ? '主人' : undefined)
    v.item.history = [{ at, revision: v.revision, result: v.result, note: v.note, ...(actor ? { source: actor } : {}),
      ...(v.attachments?.length && { attachments: v.attachments, ...(v.presentationRevision !== undefined && { presentationRevision: v.presentationRevision }) }) }]
  }
  const reported = withdrawal ? validated.filter(v => v.item && 'orcaQuestions' in v.item) : validated
  if (!reported.length) return
  const client = reported.some(v => v.attachments?.length) ? feedbackClientPath() : undefined
  const windows = process.platform === 'win32'
  const quote = (arg: string) => "'" + (windows ? arg.replace(/['‘’‚‛]/g, "$&$&") : arg.replaceAll("'", "'\\''")) + "'"
  const body = reported.map(v => {
    const result = v.item ? (v.discarded ? '已丢弃' : 'status' in v.item ? v.subject : v.subject + '：' + v.result) + '\n' : ''
    const note = v.item && 'status' in v.item && v.result === 'passed' && v.note ? `通过留言：${v.note}` : v.note
    const questions = v.item && 'orcaQuestions' in v.item && v.item.orcaQuestions?.map(q => `- ${q.runId} / ${q.id} / ${q.from}`).join('\n')
    const followUp = questions ? `\n决定 ${v.item!.id} 的原 Orca 问题\n${questions}\n由项目主会话用 reply-decision 回送已保存的结论与补充说明。` : ''
    const decision = v.item && 'question' in v.item
    let attachments = ''
    if (v.attachments?.length) {
      attachments = `\n\n${decision ? '决定' : '验收'} ${v.item!.id} 的附件（任务详情 → 反馈）\n` + v.attachments.map(f => `- ${f.name}（${f.id}）`).join('\n')
      if (client) {
        const args = [project.ref.id, v.task.id, v.item!.id, String(v.revision), v.attachments[0].id].map(quote).join(' ')
        attachments += `\n\n项目主会话可在自己的 Orca 会话中执行以下${windows ? ' PowerShell' : ''}命令获取附件位置。${v.attachments.length > 1 ? '其余附件请换用上方对应编号。' : ''}\nnode ${quote(client.split(path.sep).join('/'))} feedback-file ${args}${decision ? ' --decision' : ''}`
      }
    }
    return `[项目 ${project.ref.id} / 任务 ${v.task.id}]\n${v.task.title}\n${v.title}\n${result}${note}${attachments}${followUp}`
  }).join('\n\n')
  project.deliveries.push({ id: randomUUID(), subject: `${withdrawal ? '决定撤下' : '用户反馈'} · ${reported.length} 条`, body: source ? `${source}\n\n${body}` : body, state: 'pending' })
}

export function recordSource(project: Project, event: SourceEvent) {
  if (project.events.some(x => x.source === event.source && x.sourceId === event.sourceId)) return false
  const earlier = !event.taskId && project.events.find(x => x.threadId === event.threadId && x.taskId)
  if (earlier) event.taskId = earlier.taskId
  if (event.taskId) {
    const task = project.tasks.find(x => x.id === event.taskId)
    if (task && !task.sourceIds.includes(event.id)) task.sourceIds.push(event.id)
  }
  project.events.push(event)
  return true
}

export function workerFeedbackNotice(project: Project, event: SourceEvent, id = event.id): import('./model').Delivery {
  const w = event.worker!
  return { id, subject: '执行者会话收到用户反馈',
    body: `[Orca 用户消息，待项目主会话核对]\n项目：${project.ref.id}\n项目任务：${w.projectTaskId}\n派工：${w.runId} / ${w.taskId} / ${w.dispatchId}\n来源编号：${event.id}\n会话及消息：${event.senderId} / ${event.sourceId}\n收到时间：${event.receivedAt}\n\n${event.text}`, state: 'pending' }
}

export function receiveEvent(project: Project, event: SourceEvent): void {
  if (!recordSource(project, event)) return
  if (event.worker) { project.deliveries.push(workerFeedbackNotice(project, event)); return }
  project.deliveries.push(sourceDelivery(project, event))
}

export function sourceDelivery(project: Project, event: SourceEvent): Delivery {
  // Receipt matching must survive later task association.
  const taskId = event.nativeMail ? undefined : event.taskId
  return { id: event.id, subject: taskId ? '主 agent任务补充' : '主 agent项目消息',
    body: `[工作间主 agent 转来]\n项目：${project.ref.id}\n来源编号：${event.id}\n关联任务：${taskId ?? '待判断'}\n发送者：${event.senderId}\n${event.text}`, state: 'pending' }
}

export function revision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) fail('请先读取当前版本')
  return value as number
}
export function mergeProjects(saved: Project[], refs: ProjectRef[]): Project[] {
  const byId = new Map(saved.map(p => [p.ref.id, p]))
  return refs.map(ref => ({ ...(byId.get(ref.id) ?? fresh(ref)), ref }))
}
export function feishuConfig(raw: unknown): import('./model').FeishuConfig {
  const f = object(raw)
  if (typeof f.enabled !== 'boolean') fail('飞书启用状态不正确')
  return { enabled: f.enabled, appId: typeof f.appId === 'string' ? f.appId.trim().slice(0, 200) : '', chatIds: strings(f.chatIds, '允许的会话'), senderIds: strings(f.senderIds, '允许的用户') }
}
