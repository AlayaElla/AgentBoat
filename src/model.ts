import { taskState } from './task-state.mjs'
export { taskState }

export interface ProjectRef {
  id: string
  name: string
  path: string
  repoId: string
  hostId: string
  workspace: string
}
export interface Artifact { id: string; label: string; url: string; version: string; kind?: import('./artifact-kind').ArtifactKind; registeredAt?: string; expired?: boolean; expiryReason?: string }
interface UserFeedback { at: string; revision: number; result: string; note: string; source?: string; attachments?: import('./feedback-drafts').FeedbackAttachment[]; presentationRevision?: number }
export interface Acceptance {
  id: string; title: string; details: string; summaryImage?: string; artifactIds: string[]; revision: number
  status: 'pending' | 'passed' | 'changes_requested' | 'discarded'; history: UserFeedback[]
  fingerprint: string; submittedAt?: string
}
interface Decision {
  // An omitted answer is pending. Null records a discard without inventing an answer.
  id: string; question: string; summaryImage?: string; options: string[]; artifactIds?: string[]; answer?: string | null; history: UserFeedback[]
  orcaQuestions?: { id: string; runId: string; from: string }[]; presentedAt?: string; presentationRevision?: number
}
export interface Task {
  id: string; title: string; goal: string; progress: string
  phase: 'working' | 'ready' | 'completed' | 'blocked' | 'paused'
  executions: { runId: string; taskId: string; dispatchId: string; agent: string; submittedAt?: string }[]
  artifacts: Artifact[]; acceptance: Acceptance[]; decisions: Decision[]; sourceIds: string[]
  updatedAt: string
  blockedRevision?: number
  blockedStatus?: 'replied' | 'discarded'
  submittedAt?: string
}
export interface TaskSubmission extends Pick<Task, 'id' | 'phase' | 'submittedAt' | 'executions'> {
  runId: string; revision: number; pendingAcceptance: boolean; pendingDecision: boolean; decisionQuestionIds: string[]
}
export interface SourceEvent {
  id: string; source: string; sourceId: string; threadId: string; chatId: string
  senderId: string; text: string; receivedAt: string; taskId?: string
  textRef?: string
  replyToIds?: string[]
  ownerDecision?: { messageId: string; taskId: string; itemId: string }
  worker?: { runId: string; taskId: string; dispatchId: string; projectTaskId: string }
  nativeMail?: { runId: string; messageId?: string; requestId?: string }
}
interface FeedbackTarget {
  projectId: string; taskId: string; kind: 'decision' | 'acceptance'; itemId: string; itemRevision: number; fingerprint: string; presentation?: string
}
export interface Delivery {
  id: string; subject: string; body: string
  noticeKeys?: string[]
  runNotice?: { stage: 'project' | 'workspace'; projectId: string; runId: string; attemptedAt?: number }
  informational?: boolean
  ownerAlert?: boolean
  receiptHash?: string
  linkMessageHash?: string
  control?: { action: LeadAction; cycle: string; handle: string }
  createdAt?: number
  targetRunId?: string
  state: 'pending' | 'sending' | 'sent' | 'uncertain'
  error?: string; requestId?: string
  external?: { channel: 'feishu'; appId: string; chatId: string; replyTo?: string; messageId?: string; target?: FeedbackTarget; artifacts?: Artifact[]; summaryImage?: string; root?: string }
}
export interface FeishuConfig { appId: string; chatIds: string[]; senderIds: string[]; enabled: boolean }
export interface Messaging {
  version: 1; revision: number; feishu: FeishuConfig
  inbox: { appId: string; event: SourceEvent; state: 'pending' | 'done' }[]
  deliveries: Delivery[]
}
export interface MessagingSnapshot extends Messaging { secretSaved: boolean; connection: ConnectionState }
export interface Project {
  version: 1; ref: ProjectRef; revision: number; runId: string
  backup?: BackupLead
  mainAgentHandle?: string
  mainSession?: AgentSession
  leadAgents?: Partial<import('../../workspace/agent-launch.mjs').ProjectLeadAgents>
  takeover?: StoredTakeover
  hidden?: boolean
  updatedAt?: string
  roles: Record<'design' | 'code' | 'review', string>
  tasks: Task[]; events: SourceEvent[]; deliveries: Delivery[]; requests: { id: string; fingerprint: string; submission?: TaskSubmission }[]
  settledExecutions?: { runId: string; taskId: string; dispatchId: string; submittedAt: string }[]
}
export interface ConnectionState { state: 'off' | 'connecting' | 'connected' | 'error'; message: string }
export interface Snapshot {
  mainAgent?: string
  lead?: WorkspaceBinding
  workspaceTarget?: ProjectWorkspace
  projects: ProjectRef[]; project: Project | null; runtimeError?: string
}
export type ProjectWorkspace = { workspaceId: string; multipleConversations?: boolean } | { error: string }
export type LeadAction = 'take' | 'ready' | 'handoff' | 'resume'
export interface LeadContact { id: string; projectId?: string; online?: boolean; workspace: string; primary: string }
export type ContactRoutes = Record<string, { dispatch?: string; error?: string; closing?: boolean; closed?: boolean; projectId?: string }>
export interface BackupLead {
  primary: string; agent: string; handle?: string
  phase: 'unavailable' | 'single' | 'opening' | 'failed' | 'standby' | 'probing' | 'taking' | 'active' | 'handoff' | 'returning'
  since: number; cycle: string; generation?: number; receiptGeneration?: number; contact?: LeadContact; standbyRunId?: string; notified?: string[]; lastProbe?: number; confirmedAt?: number; problem?: string
  credential?: string; consumed?: string
}
export const expectedPhases: Record<LeadAction, BackupLead['phase'][]> = {
  take: ['taking'], ready: ['probing', 'active'], handoff: ['handoff'], resume: ['returning']
}
export const awaitingLeadControl = (b: BackupLead | undefined, c: NonNullable<Delivery['control']>) =>
  b?.cycle === c.cycle && expectedPhases[c.action].includes(b.phase)
export const backupInCharge = (b?: BackupLead) => !!b && ['active', 'handoff', 'returning'].includes(b.phase)
export interface AgentSession {
  handle: string; title: string; workspace: string; workspaceName: string; path: string; agent: string
  state?: string; stateStartedAt?: number
  online: 'online' | 'offline' | 'unknown'
}
export function actingMain(binding?: Pick<WorkspaceBinding, 'session' | 'backup' | 'bot'>): AgentSession | undefined {
  const s = binding?.session, b = binding?.backup
  return !binding?.bot && s && b?.handle && backupInCharge(b) ? { ...s, handle: b.handle, agent: b.agent, title: '备用主会话', online: 'unknown' } : s
}
export interface MainTakeover {
  id: string; target: AgentSession; expiresAt: string; state: 'sending' | 'waiting' | 'uncertain' | 'expired'
  error?: string; backupAgent?: string
}
export const takeoverActive = (t?: MainTakeover) => !!t && t.state !== 'expired' && Date.parse(t.expiresAt) > Date.now()
export function waitingForProjectLead(binding?: WorkspaceBinding) {
  return !binding?.runId && takeoverActive(binding?.takeover) ? binding?.takeover : undefined
}
export interface BotTarget { id: string; name: string; agent: string; paused: boolean; agents?: string[] }
export interface BotBinding {
  id: string; name?: string; agent?: string; paused?: boolean
  soul?: { home: string; backup?: string; padding?: { prefix: string; length: number } }
  side?: true
  reason?: string; recoveryAt?: number; result?: string
}
export type StoredTakeover = MainTakeover & { replace?: boolean; tokenHash: string; mode?: 'existing' | 'new' | 'bot'; bot?: BotBinding }
export type LeadSwitch = { revision: number; mode: 'existing' | 'new' | 'bot' | 'cancel'; botId?: string; handle?: string; workspace?: string; agent?: string }
export interface InstalledAgent { id: string; name: string; default: boolean }
export const defaultAgent = (list: InstalledAgent[]) => (list.find(a => a.default) ?? list[0])?.id ?? ''
export type LeadResult = { warning?: string; botNote?: string; closed?: boolean }
export interface ProjectLead extends LeadResult {
  binding: WorkspaceBinding
  leadAgents: import('../../workspace/agent-launch.mjs').ProjectLeadAgents
  sessions: AgentSession[]
  availableAgents: InstalledAgent[] | null
  roleAgents: InstalledAgent[] | null
  workspaceError?: string
  backupPrimaryUnavailable?: boolean
}
export interface WorkspaceBinding extends LeadResult {
  revision: number; runId: string; session?: AgentSession; boundAt?: string
  backup?: BackupLead
  bot?: BotBinding
  botStopped?: boolean
  switchingBotAgent?: string
  projectNames?: string[]; takeover?: MainTakeover
  securityBoundary?: string
  check?: { canTakeOver: true; message: string; runId: string; session: AgentSession }
}
export interface Workspace extends WorkspaceBinding {
  version: 1; requests: { id: string; fingerprint: string }[]
  botReceipt?: { consumed: string; confirmedAt: number }
  originalBot?: { agent: string; launch?: Record<string, unknown> }
  botSwitch?: { cycle: string; oldHome: string; agent: string; until: number; credential: string; generation: number; recipient?: string; returning: boolean; side?: true; manual?: true }
  botQuota?: { home: string; recoveryAt?: number }

  takeover?: StoredTakeover
  retired?: Delivery[]
}
type TaskState = ReturnType<typeof taskState>
export type Attention = {
  projectId: string; taskId: string
  itemId: string; title: string; summary: string; submittedAt?: string
} & ({ kind: 'review'; itemRevision: number; fingerprint: string } |
  { kind: 'decision'; signature: string; presentationRevision?: number } |
  { kind: 'blocked'; itemRevision: number; replied?: boolean } | { kind: 'rework' })
export interface OwnerQuestion { id: string; projectId: string; runId: string; from: string; title: string; body: string; at: number; report?: import('../scripts/worker-reports.mjs').WorkerReport }
export interface Overview {
  versionLabel?: string
  connections?: import('./connections').Connection[]
  connectionsError?: string
  machines?: { id: string; name: string; role: 'host' | 'client'; online?: boolean }[]
  hidden?: ProjectRef[]
  links?: import('./links').LinksSnapshot
  linksError?: string
  workspace: WorkspaceBinding
  attention: Attention[]
  questions?: OwnerQuestion[]
  reports?: OwnerQuestion[]
  projects: {
    ref: ProjectRef; revision: number; counts: Record<TaskState, number>; updatedAt: string; bound: boolean
  }[]
  error?: string
}

export function blockedRevision(task: Pick<Task, 'phase' | 'blockedStatus' | 'blockedRevision'>) {
  return task.phase === 'blocked' && task.blockedStatus !== 'discarded' ? task.blockedRevision ?? 0 : undefined
}

export function attention(project: Project): Attention[] {
  return project.hidden ? [] : project.tasks.flatMap(task => taskAttention(project.ref.id, task))
}
export function taskAttention(projectId: string, task: Task): Attention[] {
  const base = { projectId, taskId: task.id, title: task.title }
  const withTime = (at?: string) => (at ? { submittedAt: at } : {})
  const items: Attention[] = task.decisions.filter(d => task.phase !== 'paused' && d.answer === undefined).map(d => ({ ...base, kind: 'decision',
    itemId: d.id, summary: d.question, signature: JSON.stringify([d.question, d.options]),
    ...withTime(d.presentedAt || task.submittedAt || task.updatedAt || undefined),
    ...(d.presentationRevision !== undefined && { presentationRevision: d.presentationRevision }) }))
  items.push(...task.acceptance.filter(a => a.status === 'pending' && task.phase === 'ready').map(a => ({ ...base, kind: 'review' as const, itemId: a.id, summary: a.title, itemRevision: a.revision, fingerprint: a.fingerprint, ...withTime(a.submittedAt || task.submittedAt || task.updatedAt || undefined) })))
  items.push(...task.acceptance.filter(a => a.status === 'changes_requested').map(a => ({ ...base, kind: 'rework' as const, itemId: a.id, summary: a.history.at(-1)?.note || a.title, ...withTime(a.history.at(-1)?.at || a.submittedAt || task.updatedAt || undefined) })))
  const version = blockedRevision(task)
  if (version !== undefined) items.push({ ...base, kind: 'blocked', itemRevision: version, replied: task.blockedStatus === 'replied', itemId: task.id, summary: task.progress || task.goal, ...withTime(task.submittedAt || task.updatedAt || undefined) })
  return items.map(item => ({ ...item, summary: item.summary.replace(/\s+/g, ' ').slice(0, 300) }))
}
export function projectCounts(p: Project) {
  const counts: Overview['projects'][number]['counts'] = { working: 0, decision: 0, review: 0, rework: 0, completed: 0, blocked: 0, paused: 0 }
  for (const task of p.tasks) counts[taskState(task)]++
  return counts
}

export function projectSummary(p: Project): Overview['projects'][number] {
  return { ref: p.ref, revision: p.revision, counts: projectCounts(p), bound: !!p.runId, updatedAt: p.updatedAt || '' }
}

export function groupedAttention(items: Attention[]) {
  const groups = new Map<string, Attention & { count: number }>()
  for (const item of items.filter(i => i.kind !== 'rework')) {
    const key = JSON.stringify([item.projectId, item.taskId, item.kind]), prior = groups.get(key)
    if (prior) {
      prior.count++
      const next = item.submittedAt ? Date.parse(item.submittedAt) : NaN
      const prev = prior.submittedAt ? Date.parse(prior.submittedAt) : NaN
      if (Number.isFinite(next) && (!Number.isFinite(prev) || next > prev)) prior.submittedAt = item.submittedAt
    }
    else groups.set(key, { ...item, count: 1 })
  }
  const order = { decision: 0, blocked: 1, review: 3, rework: 4 }
  return [...groups.values()].sort((a, b) => order[a.kind] - order[b.kind])
}

export const labels = { working: '进行中', decision: '待决定', review: '待验收', rework: '修改中', completed: '已完成', blocked: '受阻', paused: '已暂停' }
export const roles = { design: '设计', code: '代码', review: '审查' }
const agentNames: Record<string, string> = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', qoder: 'Qoder CLI', gemini: 'Gemini', antigravity: 'Antigravity', hermes: 'Hermes' }
export const agentName = (v = '') => Object.hasOwn(agentNames, v) ? agentNames[v] : v || '未知'
export const scopes = { none: '不开放', summary: '项目摘要', details: '含任务详情' }
export function isProjectShared(project: Pick<Project, 'ref' | 'hidden'>, sharing: Pick<import('./links').Sharing, 'scope' | 'allProjects' | 'projectIds'>): boolean {
  return !project.hidden && sharing.scope !== 'none' && (sharing.allProjects === true || sharing.projectIds.includes(project.ref.id))
}
export const statuses = { connected: '已连接', offline: '离线', pending: '待核对' }
export const connectionStates = { off: '未启用', connecting: '连接中', connected: '已连接', error: '连接异常', unchecked: '未检查' }

export const mainAgentStates = { online: '在线', unknown: '状态未知', offline: '离线' } as const
export interface LiveAgent {
  id: string; projectId: string; agent: string; role: 'worker' | 'session'
  state: 'need' | 'work' | 'done'; rawState: string
  title: string; taskId?: string; taskTitle?: string; since: number
  workspaceId?: string; terminalId?: string
}
export type MainStatus = { state: 'work' | 'need'; since: number } | { state: 'idle' | 'offline' | 'unknown' }
export type MainAgentActivity = Pick<AgentSession, 'agent' | 'title' | 'online'> & { activity?: MainStatus }
export function mainStatus(session: AgentSession | undefined, live?: AgentsSnapshot): MainStatus {
  if (!session) return { state: 'unknown' }
  if (live?.ok && live.main?.handle === session.handle) return live.main.status
  return { state: session.online === 'offline' ? 'offline' : 'unknown' }
}
export type AgentActivity = Pick<LiveAgent, 'agent' | 'role' | 'state' | 'title' | 'since' | 'taskTitle'>
export const isActiveAgent = (a: Pick<AgentActivity, 'state'>) => a.state !== 'done'
const agentPriority = { need: 0, work: 1, done: 2 }
export const compareAgentActivity = (a: AgentActivity, b: AgentActivity) => agentPriority[a.state] - agentPriority[b.state] || b.since - a.since
export interface AgentsSnapshot { ok: boolean; at: number; agents: LiveAgent[]; main?: { handle: string; status: MainStatus }; error?: string; truncated?: boolean }
