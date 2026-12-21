import { reasonText } from './artifact-errors'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP, type AddressInfo, type LookupFunction } from 'node:net'
import { lookup } from 'node:dns'
import { networkInterfaces } from 'node:os'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { actingMain, blockedRevision, projectCounts, attention, compareAgentActivity, groupedAttention, isProjectShared, isActiveAgent, labels, mainStatus, mainAgentStates, taskState, type AgentActivity, type AgentsSnapshot, type MainAgentActivity, type Project, type Task, type WorkspaceBinding } from './model'
import { compareTaskTime, localArtifactPath, fail, fingerprint, object, revision, strings, text, type FeedbackItem } from './store'
import { LinkMessages, type IncomingMessage, type MessageExchange, type WireMessage } from './link-messages'
import { LinkArtifacts, artifactRef, parseSummaryImageArtifactId, streamTimeout, type ArtifactExchange, type ArtifactRef } from './link-artifacts'
import { ArtifactStream } from './artifact-stream'
import { artifactKind, knownArtifactKind } from './artifact-kind'
import { fileType, LinkFiles, maxPreviewImageBytes, previewImageTypes } from './link-files'
import { setTimeout as delay } from 'node:timers/promises'
import { validAgentId } from '../../workspace/agent-launch.mjs'
import { projectArtifactLocation } from './runtime'

type Scope = 'none' | 'summary' | 'details'
const catalogPollMin = 2_000, catalogPollMax = 8_000
const listenRetryMin = 3_000, listenRetryMax = 30_000
export interface Sharing { scope: Scope; allProjects: boolean; projectIds: string[]; delegateFeedback?: boolean }
export type FeedbackTask = Pick<Task, 'id' | 'title' | 'phase' | 'blockedRevision' | 'blockedStatus'> & {
  decisions: (Omit<Task['decisions'][number], 'history'> & { hasSummaryImage?: true })[]
  acceptance: (Omit<Task['acceptance'][number], 'history'> & { hasSummaryImage?: true })[]
  artifacts: Task['artifacts']
  goal?: string; progress?: string; updatedAt?: string; submittedAt?: string
}
type DelegatedProject = { revision: number; tasks: FeedbackTask[] }
export interface DelegatedFeedback { projectId: string; revision: number; requestId: string; items: FeedbackItem[] }
export type FeedbackReply = { requestId: string; state: 'submitted' | 'rejected' | 'uncertain'; fingerprint?: string; reason?: string }
type AttachmentData = Record<string, string>
type FeedbackExchange = { request?: DelegatedFeedback; reply?: FeedbackReply; attachmentRequest?: { request: DelegatedFeedback; data: AttachmentData } }
export interface SharedReport {
  workspaceId: string; name: string; scope: Scope; updatedAt: string
  mainAgent?: MainAgentActivity | null
  feedbackTruncated?: true
  projects: { id: string; name: string; updatedAt: string; counts: Record<string, number>; pending: number
    tasks?: { title: string; blockedPending?: boolean; phase: Task['phase']; state: ReturnType<typeof taskState>; decisions: string[]; acceptance: string[] }[]
    activity?: { agents: AgentActivity[]; truncated: boolean } | null; feedback?: DelegatedProject }[]
}
type LocalActivity = { workspace: WorkspaceBinding; live: AgentsSnapshot }
interface Peer extends Sharing { id: string; workspaceId: string; name: string; endpoint: string; state: 'active' | 'pending'; relation?: 'above' | 'below' | 'peer'; sharingSet?: boolean; lastSyncAt?: string }
interface LinkData {
  version: 1; revision: number; workspaceId: string; name: string
  enabled: boolean; host: string; port: number; publicUrl: string; tls: boolean; peers: Peer[]
}
export interface LinksSnapshot extends Omit<LinkData, 'peers'> {
  listening: string; error: string; detectedHost?: string
  peers: (Peer & { status: 'connected' | 'offline' | 'pending'; receivedAt?: string; report?: SharedReport; offlineFeedback?: Pick<SharedReport['projects'][number], 'id' | 'name' | 'feedback'>[] } & Partial<Awaited<ReturnType<LinkMessages['summarize']>>>)[]
  invitation?: { code: string; expiresAt: string }
}
export const incompatibleLinksDirectory = '工作间连接记录不兼容，请保留数据并检查版本'
const peerFields = new Set<keyof Peer>(['id', 'workspaceId', 'name', 'endpoint', 'state', 'scope', 'allProjects', 'projectIds', 'delegateFeedback', 'relation', 'sharingSet', 'lastSyncAt'])
const defaults = (): Sharing => ({ scope: 'none', allProjects: false, projectIds: [] })
const secretKey = (id: string) => `workspace-link:${id}`
const tlsSecretKey = 'workspace-links-tls'
const tlsSecretError = 'TLS 凭据已失效，请重新填写证书与私钥'
const id = (v: unknown) => {
  const s = text(v, '工作间编号', 64)
  if (!/^[\w-]+$/.test(s)) fail('工作间编号格式不正确')
  return s
}
const equal = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
const tailscale = new BlockList()
tailscale.addSubnet('100.64.0.0', 10, 'ipv4')
tailscale.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6')
const loopback = new BlockList()
loopback.addSubnet('127.0.0.0', 8, 'ipv4')
loopback.addAddress('::1', 'ipv6')

function httpNetwork(host: string): 'loopback' | 'tailscale' | undefined {
  const address = host.replace(/^\[(.*)\]$/, '$1').toLowerCase().replace(/\.$/, '')
  const version = isIP(address), family = version === 6 ? 'ipv6' : 'ipv4'
  if (address === 'localhost' || version && loopback.check(address, family)) return 'loopback'
  if (address.endsWith('.ts.net') || version && tailscale.check(address, family)) return 'tailscale'
}
export function invitationHost(interfaces = networkInterfaces()): string {
  const addresses = Object.values(interfaces).flat().filter(info => info && !info.internal && httpNetwork(info.address) === 'tailscale')
  return (addresses.find(info => info?.family === 'IPv4') ?? addresses[0])?.address ?? '127.0.0.1'
}
export function endpoint(value: unknown): string {
  let u: URL
  try { u = new URL(text(value, '访问地址', 2048)) } catch { return fail('请填写完整的 HTTP(S) 地址') }
  if (u.username || u.password || u.search || u.hash || u.pathname !== '/' ||
    !(u.protocol === 'https:' || u.protocol === 'http:' && httpNetwork(u.hostname))) fail('仅回环或 Tailscale 地址可使用 HTTP，其余地址须使用 HTTPS；地址不能含路径、凭据或参数')
  return u.origin
}
function listenAddress(d: Pick<LinkData, 'host' | 'port'>) {
  return `${isIP(d.host) === 6 ? `[${d.host}]` : d.host}:${d.port}`
}
function tlsError(d: LinkData) {
  return `TLS 证书或私钥无效（${listenAddress(d)}），请检查证书与私钥设置`
}
function validateListener(d: Pick<LinkData, 'host' | 'port' | 'publicUrl' | 'tls' | 'enabled'>) {
  if (!isIP(d.host) || d.host === '0.0.0.0' || /^[:0]+$/.test(d.host) || !Number.isInteger(d.port) || d.port < 0 || d.port > 65535) fail('请填写明确的监听 IP 与 0–65535 端口，不能绑定所有地址')
  if (d.publicUrl) endpoint(d.publicUrl)
  if (d.enabled && !httpNetwork(d.host) && (!d.tls || !d.publicUrl.startsWith('https://'))) fail('此监听地址需要 TLS 和 HTTPS 访问地址')
}
function sharing(raw: unknown): Omit<Sharing, 'projectIds'> & { projectIds?: string[] } {
  const r = object(raw)
  if (!['none', 'summary', 'details'].includes(r.scope)) fail('开放范围不正确')
  if (r.allProjects !== undefined && typeof r.allProjects !== 'boolean') fail('全部项目设置不正确')
  if (r.delegateFeedback !== undefined && typeof r.delegateFeedback !== 'boolean' || r.delegateFeedback && r.scope !== 'details') fail('含任务详情时才能允许对方代为处理')
  return { scope: r.scope, allProjects: r.allProjects === true, projectIds: r.projectIds === undefined ? undefined : strings(r.projectIds, '开放的项目'), delegateFeedback: r.delegateFeedback === true }
}
const LIMIT = 180_000
const FEEDBACK_BODY_LIMIT = 76 * 1024 ** 2
const feedbackTimeout = (bytes: number) => Math.min(120_000, 30_000 + Math.ceil(bytes / 1024 ** 2) * 2000)
const waitTime = 25_000
type Receipts = Omit<MessageExchange, 'messages'>
const noReceipts: Receipts = { received: [] }
const hasReceipts = (r: Receipts) => !!(r.received.length || r.progress?.length || r.rejected?.length)
const maxPeers = 50, maxProjectAgents = 20, maxReportAgents = 100, maxActivityTitle = 200
const knownAgent = (value: unknown): value is string => value === '' || validAgentId(value)
const publicAgent = (value: string) => knownAgent(value) ? value : ''
const reportHash = (r: SharedReport) => fingerprint({ ...r, updatedAt: '' })
const canDelegate = (p: Sharing) => p.scope === 'details' && p.delegateFeedback === true

function delegatedProject(p: Project): DelegatedProject {
  const sharedSummaryImage = (value?: string) => {
    if (!value) return {}
    if (/^https?:\/\//i.test(value)) return { summaryImage: value }
    return { hasSummaryImage: true as const }
  }
  return { revision: p.revision, tasks: p.tasks.flatMap(t => {
    if (t.phase === 'paused') return []
    const decisions = t.decisions.filter(d => d.answer === undefined).map(({ id, question, summaryImage, options, artifactIds, presentationRevision, presentedAt }) =>
      ({ id, question, options, ...sharedSummaryImage(summaryImage), ...(presentationRevision !== undefined && { presentationRevision }),
        ...(presentedAt && { presentedAt }),
        ...(artifactIds && { artifactIds: artifactIds.filter(id => t.artifacts.some(a => a.id === id && !a.expired)) }) }))
    const acceptance = t.phase === 'ready' ? t.acceptance.filter(a => a.status === 'pending').map(({ id, title, details, summaryImage, artifactIds, revision, status, fingerprint, submittedAt }) =>
      ({ id, title, details, ...sharedSummaryImage(summaryImage), ...(submittedAt && { submittedAt }), artifactIds, revision, status, fingerprint })) : []
    const version = blockedRevision(t)
    if (!decisions.length && !acceptance.length && version === undefined) return []
    const ids = new Set([...acceptance, ...decisions].flatMap(a => a.artifactIds ?? []))
    const artifacts = t.artifacts.filter(a => ids.has(a.id) && !a.expired).map(a => {
      const { id, label, version, registeredAt } = a, url = /^https?:\/\//i.test(a.url) ? a.url : ''
      const kind = artifactKind(a)
      return { id, label, version, url, ...(kind !== artifactKind({ label, url }) && { kind }), ...(registeredAt && { registeredAt }) }
    })
    return [{ id: t.id, title: t.title, phase: t.phase, decisions, acceptance, artifacts,
      ...(t.submittedAt && { submittedAt: t.submittedAt }),
      ...(t.updatedAt && { updatedAt: t.updatedAt }),
      ...(version !== undefined && { blockedRevision: version, ...(t.blockedStatus && { blockedStatus: t.blockedStatus }), progress: t.progress.trim() || t.goal }) }]
  }) }
}

// The only input is local records and activity, filtered by the same project scope.
export function report(projects: Project[], peer: Sharing, workspaceId: string, name: string, activity?: LocalActivity): SharedReport {
  const details = peer.scope === 'details', allowed = projects.filter(p => isProjectShared(p, peer))
  const result: SharedReport = { workspaceId, name, scope: peer.scope, updatedAt: new Date().toISOString(), projects:
    allowed.map(p => {
      let tasks: SharedReport['projects'][number]['tasks']
      if (details) {
        const states = p.tasks.map(t => taskState(t))
        let latestCompleted = -1
        for (let i = 0; i < p.tasks.length; i++) {
          if (states[i] === 'completed' && (latestCompleted < 0 || compareTaskTime(p.tasks[i], p.tasks[latestCompleted]) >= 0))
            latestCompleted = i
        }
        tasks = []
        for (let i = 0; i < p.tasks.length; i++) {
          if (states[i] === 'completed' && i !== latestCompleted) continue
          const t = p.tasks[i]
          tasks.push({ title: t.title, phase: t.phase, state: states[i],
            ...(t.phase === 'blocked' && { blockedPending: blockedRevision(t) !== undefined }),
            decisions: t.decisions.filter(d => d.answer === undefined).map(d => d.question),
            acceptance: t.phase === 'ready' ? t.acceptance.filter(a => a.status === 'pending').map(a => a.title) : [] })
        }
      }
      return { id: p.ref.id, name: p.ref.name, updatedAt: p.updatedAt || '', counts: Object.fromEntries(Object.entries(projectCounts(p)).filter(([, count]) => count)),
        pending: groupedAttention(attention(p)).length,
        ...(details ? { activity: null, tasks } : {}) }
    }) }
  if (!details) return result
  const workspace = activity?.workspace, session = actingMain(workspace), status = mainStatus(session, activity?.live)
  result.mainAgent = workspace?.runId ? { agent: publicAgent(session?.agent ?? ''), title: (session?.title ?? '').slice(0, maxActivityTitle),
    online: status.state === 'unknown' ? session?.online ?? 'unknown' : status.state === 'offline' ? 'offline' : 'online', activity: status } : null
  const delegate = canDelegate(peer), live = activity?.live
  let remainingBytes = delegate || live?.ok ? LIMIT - 2048 - Buffer.byteLength(JSON.stringify(result)) : 0
  if (delegate) {
    // shortcut: keep each project's actionable report whole within a sync frame; page it if projects exceed the frame.
    for (const [i, p] of allowed.entries()) {
      const feedback = delegatedProject(p)
      const bytes = Buffer.byteLength(JSON.stringify(feedback)) + 12
      if (bytes > remainingBytes) {
        if (!result.feedbackTruncated) { result.feedbackTruncated = true; remainingBytes -= 25 }
        continue
      }
      result.projects[i].feedback = feedback; remainingBytes -= bytes
    }
  }
  if (!live?.ok) return result
  for (const p of result.projects) p.activity = { agents: [], truncated: !!live.truncated }
  // Replacing activity:null with {"agents":[],"truncated":false} adds at most 27 bytes per project.
  let bytes = Math.min(24_000, remainingBytes - result.projects.length * 32), remaining = maxReportAgents
  const byProject = new Map(allowed.map((p, i) => [p.ref.id, { project: p, activity: result.projects[i].activity! }]))
  const agents = live.agents.filter(a => byProject.has(a.projectId) && isActiveAgent(a)).sort(compareAgentActivity)
  for (const a of agents) {
    const { project, activity } = byProject.get(a.projectId)!
    if (!remaining || activity.agents.length >= maxProjectAgents) { activity.truncated = true; continue }
    const taskTitle = a.taskId ? project.tasks.find(t => t.id === a.taskId)?.title : undefined
    const agent: AgentActivity = { agent: publicAgent(a.agent), role: a.role, state: a.state, title: a.title.slice(0, maxActivityTitle), since: a.since,
      ...(taskTitle ? { taskTitle: taskTitle.slice(0, maxActivityTitle) } : {}) }
    const size = Buffer.byteLength(JSON.stringify(agent)) + 1
    if (size > bytes) { activity.truncated = true; continue }
    activity.agents.push(agent); bytes -= size; remaining--
  }
  return result
}
function received(raw: unknown, peer: Peer): SharedReport {
  const r = object(raw)
  if (r.workspaceId !== peer.workspaceId || !['none', 'summary', 'details'].includes(r.scope) || !Array.isArray(r.projects) || r.projects.length > 100 || r.scope === 'none' && r.projects.length) fail('对端上报格式不正确')
  const str = (v: unknown, max = 4000) => typeof v === 'string' && v.length <= max ? v : fail('对端文字格式不正确')
  const titles = (v: unknown) => { if (!Array.isArray(v) || v.length > 100) fail('对端标题格式不正确'); return v.map(x => str(x)) }
  const details = r.scope === 'details'
  let mainAgent: MainAgentActivity | null = null, reportedAgents = 0
  if (details && r.mainAgent !== null) {
    const m = object(r.mainAgent)
    if (!knownAgent(m.agent) || typeof m.online !== 'string' || !Object.hasOwn(mainAgentStates, m.online)) fail('对端主 agent 格式不正确')
    let activity: MainAgentActivity['activity']
    if (m.activity !== undefined) {
      const value = object(m.activity)
      if (value.state === 'work' || value.state === 'need') {
        if (!Number.isSafeInteger(value.since) || value.since <= 0) fail('对端主 agent 时间不正确')
        activity = { state: value.state, since: value.since }
      } else if (['idle', 'offline', 'unknown'].includes(value.state)) activity = { state: value.state }
      else fail('对端主 agent 状态不正确')
    }
    mainAgent = { ...(activity ? { activity } : {}), agent: m.agent, online: m.online as MainAgentActivity['online'], title: str(m.title, maxActivityTitle) }
  }
  if (!details && 'mainAgent' in r || r.feedbackTruncated !== undefined && (!details || r.feedbackTruncated !== true)) fail('对端上报格式不正确')
  return { workspaceId: peer.workspaceId, name: text(r.name, '工作间名称', 200), scope: r.scope, updatedAt: str(r.updatedAt, 100), ...(details ? { mainAgent } : {}), ...(r.feedbackTruncated ? { feedbackTruncated: true } : {}), projects: r.projects.map((raw: unknown) => {
    const p = object(raw), c = object(p.counts), counts: Record<string, number> = {}
    for (const k of Object.keys(labels)) if (c[k] !== undefined) {
      if (!Number.isSafeInteger(c[k]) || c[k] < 0) fail('对端计数不正确'); counts[k] = c[k]
    }
    if (!Number.isSafeInteger(p.pending) || p.pending < 0) fail('对端待处理计数不正确')
    const out: SharedReport['projects'][number] = { id: id(p.id), name: str(p.name, 200), updatedAt: str(p.updatedAt, 100), counts, pending: p.pending }
    if (details) {
      if (!Array.isArray(p.tasks) || p.tasks.length > 1000) fail('对端任务格式不正确')
      out.tasks = p.tasks.map((v: unknown) => {
        const t = object(v), decisions = titles(t.decisions), acceptance = titles(t.acceptance)
        if (!['working', 'ready', 'completed', 'blocked', 'paused'].includes(t.phase) ||
          typeof t.state !== 'string' || !Object.hasOwn(labels, t.state) ||
          t.phase === 'blocked' && typeof t.blockedPending !== 'boolean') fail('对端任务阶段不正确')
        return { title: str(t.title, 200), phase: t.phase, state: t.state as keyof typeof labels, decisions, acceptance,
          ...(t.phase === 'blocked' && { blockedPending: t.blockedPending }) }
      })
      out.activity = null
      if (p.activity !== null) {
        const activity = object(p.activity)
        if (typeof activity.truncated !== 'boolean' || !Array.isArray(activity.agents) || activity.agents.length > maxProjectAgents || (reportedAgents += activity.agents.length) > maxReportAgents) fail('对端 agent 列表格式不正确')
        out.activity = { truncated: activity.truncated, agents: activity.agents.map((raw: unknown) => {
          const a = object(raw)
          if (!knownAgent(a.agent) || !['worker', 'session'].includes(a.role) || !['need', 'work', 'done'].includes(a.state) ||
            !Number.isFinite(a.since) || a.since < 0 || a.since > 8.64e15) fail('对端 agent 状态格式不正确')
          return { agent: a.agent, role: a.role, state: a.state, title: str(a.title, maxActivityTitle), since: a.since,
            ...(a.taskTitle === undefined ? {} : { taskTitle: str(a.taskTitle, maxActivityTitle) }) }
        }) }
      }
      if (p.feedback !== undefined) out.feedback = receivedFeedback(p.feedback)
    } else if ('activity' in p || 'feedback' in p) fail('对端上报格式不正确')
    return out
  }) }
}

function receivedFeedback(raw: unknown): DelegatedProject {
  const r = object(raw)
  const list = (value: unknown, max: number) => Array.isArray(value) && value.length <= max ? value.map(object) : fail('对端待处理列表格式不正确')
  const optTime = (value: unknown, label: string) => {
    if (value === undefined) return undefined
    const s = text(value, label, 100)
    if (!Number.isFinite(Date.parse(s))) fail(`对端${label}不正确`)
    return s
  }
  const optSummaryImage = (item: Record<string, any>) => {
    if (item.hasSummaryImage !== undefined && typeof item.hasSummaryImage !== 'boolean') fail('对端摘要图标记格式不正确')
    const summaryImage = item.summaryImage === undefined ? undefined : text(item.summaryImage, '摘要图链接', 4096)
    if (summaryImage !== undefined) {
      if (!/^https?:\/\//i.test(summaryImage)) fail('对端摘要图链接格式不正确')
      try { new URL(summaryImage) } catch { fail('对端摘要图链接格式不正确') }
    }
    return { ...(item.hasSummaryImage === true && { hasSummaryImage: true as const }), ...(summaryImage && { summaryImage }) }
  }
  return { revision: revision(r.revision), tasks: list(r.tasks, 1000).map(t => {
    if (!['working', 'ready', 'completed', 'blocked'].includes(t.phase)) fail('对端待处理任务状态不正确')
    if (t.blockedRevision !== undefined && (t.phase !== 'blocked' || t.blockedStatus !== undefined && t.blockedStatus !== 'replied')) fail('对端受阻项格式不正确')
    const submittedAt = optTime(t.submittedAt, '任务提交时间')
    const updatedAt = optTime(t.updatedAt, '任务更新时间')
    return { id: text(t.id, '任务编号', 200), title: text(t.title, '任务名称', 200), phase: t.phase,
      ...(submittedAt && { submittedAt }), ...(updatedAt && { updatedAt }),
      ...(t.blockedRevision !== undefined && { blockedRevision: revision(t.blockedRevision), ...(t.blockedStatus && { blockedStatus: t.blockedStatus }), progress: text(t.progress, '受阻说明', 16000) }),
      decisions: list(t.decisions, 100).map(d => {
        const summary = optSummaryImage(d)
        const presentedAt = optTime(d.presentedAt, '决定提出时间')
        return { id: text(d.id, '决定编号', 200), question: text(d.question, '问题', 4000), options: strings(d.options, '选项', 10).map(x => text(x, '选项', 200)),
          ...summary,
          ...(presentedAt && { presentedAt }),
          ...(d.presentationRevision !== undefined && { presentationRevision: revision(d.presentationRevision) }),
          ...(d.artifactIds !== undefined && { artifactIds: strings(d.artifactIds, '关联成果') }) }
      }),
      acceptance: list(t.acceptance, 100).map(a => {
        if (t.phase !== 'ready' || a.status !== 'pending' || typeof a.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(a.fingerprint)) fail('对端验收格式不正确')
        const summary = optSummaryImage(a)
        const submittedAt = optTime(a.submittedAt, '验收提交时间')
        const hasSummary = !!summary.hasSummaryImage || !!summary.summaryImage
        const details = a.details === '' && hasSummary ? '' : text(a.details, '验收步骤', 8000)
        return { id: text(a.id, '验收编号', 200), title: text(a.title, '验收标题', 200), details,
          ...summary,
          ...(submittedAt && { submittedAt }),
          artifactIds: strings(a.artifactIds, '成果编号'), revision: revision(a.revision), fingerprint: a.fingerprint, status: 'pending' }
      }),
      artifacts: list(t.artifacts, 1000).map(a => {
        const url = a.url === '' ? '' : text(a.url, '成果链接', 4096)
        if (url && !/^https?:\/\//i.test(url)) fail('对端成果链接格式不正确')
        if (url) new URL(url)
        const registeredAt = optTime(a.registeredAt, '成果登记时间')
        const kind = knownArtifactKind(a.kind)
        return { id: text(a.id, '成果编号', 200), label: text(a.label, '成果名称', 200), version: text(a.version, '成果版本', 200), url, ...(kind && { kind }), ...(registeredAt && { registeredAt }) }
      }) }
  }) }
}

function feedbackRequest(raw: unknown): DelegatedFeedback {
  const r = object(raw)
  if (!Array.isArray(r.items) || r.items.length > 100) fail('反馈条目格式不正确')
  return { projectId: id(r.projectId), revision: revision(r.revision), requestId: id(r.requestId), items: r.items }
}
function syncPacket(report: SharedReport | undefined, pending: WireMessage[], receipts: Receipts, feedback: FeedbackExchange, id?: string, version?: string, feedbackOnly = false) {
  const exchange: MessageExchange = { messages: [], ...receipts }
  const packet = { id, version, artifact: undefined as ArtifactExchange | undefined, report, exchange,
    feedback: feedback.request || feedback.reply || feedback.attachmentRequest ? feedback : undefined,
    ...(feedbackOnly && { feedbackOnly: true as const }) }
  if (feedbackOnly) return { packet, bytes: 0 } // No messages or artifacts to fit. The transport checks the final serialized size.
  let total = Buffer.byteLength(JSON.stringify(packet))
  const dropReport = () => {
    if (packet.report === undefined) return false
    packet.report = undefined
    total = Buffer.byteLength(JSON.stringify(packet))
    return true
  }
  if (packet.feedback && total > LIMIT) dropReport()
  for (const m of pending) {
    const size = Buffer.byteLength(JSON.stringify(m)) + (exchange.messages.length ? 1 : 0)
    // Let the oldest message through when a large report would crowd it out.
    if (total + size > LIMIT && !exchange.messages.length) dropReport()
    if (total + size > LIMIT) break
    exchange.messages.push(m); total += size
  }
  if (hasReceipts(receipts) && total > LIMIT) dropReport()
  return { packet, bytes: total }
}
function panelChanged(packet: ReturnType<typeof syncPacket>['packet'], reportChanged: boolean) {
  return reportChanged || packet.feedback || packet.exchange.messages.length || hasReceipts(packet.exchange)
}
// Only base64 file contents may exceed the control packet budget, in either direction.
function attachmentPacket(body: any) {
  const attached = body?.feedback?.attachmentRequest
  return body?.feedbackOnly === true && attached?.data && !body.report && !body.artifact &&
    Buffer.byteLength(JSON.stringify({ ...body, feedback: { ...body.feedback, attachmentRequest: { ...attached, data: {} } } })) <= LIMIT
}
async function jsonBody(stream: AsyncIterable<Buffer>, allowAttachments = false): Promise<any> {
  const limit = allowAttachments ? FEEDBACK_BODY_LIMIT : LIMIT
  const chunks: Buffer[] = []; let size = 0
  for await (const c of stream) { size += c.length; if (size > limit) fail('工作间消息过大'); chunks.push(c) }
  const body = object(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  if (size > LIMIT && !attachmentPacket(body)) fail('工作间消息过大')
  return body
}
// Check the actual destination of a plain HTTP hostname before sending credentials.
const lookupHttpHost: LookupFunction = (host, options, callback) => {
  lookup(host, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '', 0)
    const network = httpNetwork(host)
    const safe = addresses.filter(a => network && httpNetwork(a.address) === network)
    if (!safe.length) return callback(new Error('Invalid HTTP address'), '', 0)
    if (options.all) callback(null, safe)
    else callback(null, safe[0].address, safe[0].family)
  })
}
function connect(url: string, route: string, headers: http.OutgoingHttpHeaders, signal?: AbortSignal) {
  const u = new URL(endpoint(url) + route)
  return (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', rejectUnauthorized: true, signal,
    ...(u.protocol === 'http:' && { agent: false, lookup: lookupHttpHost }), headers })
}
async function call(url: string, route: string, body: unknown, token = '', signal?: AbortSignal, timeoutMs = 5000): Promise<any> {
  const data = typeof body === 'string' ? body : JSON.stringify(body), bytes = Buffer.byteLength(data)
  const upload = bytes > LIMIT && route === '/sync' && attachmentPacket(body)
  if (bytes > (upload ? FEEDBACK_BODY_LIMIT : LIMIT)) fail('工作间上报过大，请减少开放的项目')
  return new Promise((resolve, reject) => {
    const req = connect(url, route, { 'Content-Type': 'application/json', 'Content-Length': bytes,
      ...(upload && { 'X-Workspace-Link': object(body).id }), ...(token && { Authorization: 'Bearer ' + token }) }, signal)
    req.once('response', res => {
      if (res.statusCode !== 200) { res.resume(); reject(Object.assign(new Error(res.statusCode === 401 ? '连接已断开或凭据无效' : '对端未接受请求，请核对连接状态'), { status: res.statusCode })); return }
      const download = route === '/sync' && res.headers['x-workspace-feedback'] === 'attachments'
      if (download) res.setTimeout(feedbackTimeout(Number(res.headers['content-length']) || FEEDBACK_BODY_LIMIT), () => res.destroy())
      void jsonBody(res, download).then(resolve, () => reject(new Error('对端未返回有效的工作间消息')))
    })
    req.setTimeout(upload ? feedbackTimeout(bytes) : route === '/wait' ? waitTime + 5000 : timeoutMs, () => req.destroy()); req.once('error', () => reject(new Error('无法连接对端，请核对地址和网络'))); req.end(data)
  })
}

export class WorkspaceLinks {
  private stream: ArtifactStream
  private artifacts: LinkArtifacts
  private messages: LinkMessages
  private receipts = new Map<string, Receipts>()
  private originVersion = randomUUID()
  private versions = new Map<string, string>()
  private waiters = new Map<string, (status?: number) => void>()
  private watchers = new Map<string, { controller: AbortController; waitedAt: number }>()
  private running = false
  private hasPeers = false
  private stopGeneration = 0
  private signaling = false
  private signalAgain = false
  private sentReportHash = new Map<string, string>()
  private lastReport = new Map<string, number>()
  private recentActivity?: { at: number; result: Promise<LocalActivity> }
  private initial: LinkData = { version: 1, revision: 0, workspaceId: randomUUID(), name: '我的工作间', enabled: false, host: '127.0.0.1', port: 0, publicUrl: '', tls: false, peers: [] }
  private server?: http.Server | https.Server
  private detectedHost?: string
  private listenRetry?: ReturnType<typeof setTimeout>
  private listenDelay = listenRetryMin
  private timer?: ReturnType<typeof setInterval>
  private catalogTimer?: ReturnType<typeof setTimeout>
  private catalogDelay = catalogPollMin
  private pollingCatalog = false
  private invitation?: { token: string; expires: number }
  private reportOrder = 0
  private incoming = new Map<string, { report: SharedReport; hash: string; receivedAt: string; order: number; offline?: boolean }>()
  private feedbackPending = new Map<string, { request: DelegatedFeedback; attachmentData?: AttachmentData; sent: boolean; retried?: boolean; finish: (result: FeedbackReply) => void }>()
  private feedbackReplies = new Map<string, FeedbackReply>()
  private chain: Promise<unknown> = Promise.resolve()
  private syncing = new Map<string, { work: Promise<string | undefined>; version: string }>()
  private listening = ''
  private error = ''
  constructor(private orca: Pick<OrcaWorkerApi, 'storage' | 'secrets'> & Partial<Pick<OrcaWorkerApi, 'log' | 'panels' | 'host'>>, private projects: () => Promise<Project[]>, private changed: () => void, private chooseHost = invitationHost, private enqueue?: (peer: Peer, messages: IncomingMessage[]) => Promise<void>, private activity?: () => Promise<LocalActivity>, files = new LinkFiles(), private checkCatalog?: () => Promise<unknown>, private applyFeedback?: (peer: Peer, input: DelegatedFeedback, attachmentData?: unknown) => Promise<string | undefined>, private projectById?: (projectId: string) => Promise<Project | undefined>) {
    this.messages = new LinkMessages(files)
    this.artifacts = new LinkArtifacts(files, line => orca.log?.(line), progress => orca.panels?.post('workspace.artifactProgress', progress))
    this.stream = new ArtifactStream(this.artifacts, connect, async (peerId, ref) => {
      const peer = (await this.data()).peers.find(p => p.id === peerId && p.state === 'active')
      if (!peer) fail(reasonText('offline'))
      return this.artifactSource(peer, ref)
    })
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> { const p = this.chain.then(fn); this.chain = p.catch(() => {}); return p }
  private async data(): Promise<LinkData> {
    const raw = await this.orca.storage.get('workspace.links')
    if (raw == null) return structuredClone(this.initial)
    const d = structuredClone(object(raw)) as LinkData
    if (d.version !== 1 || !Array.isArray(d.peers) || d.peers.some(p => !p || Object.keys(p).some(key => !peerFields.has(key as keyof Peer)) || !['active', 'pending'].includes(p.state) || typeof p.allProjects !== 'boolean' || !Array.isArray(p.projectIds) || p.delegateFeedback !== undefined && typeof p.delegateFeedback !== 'boolean')) fail(incompatibleLinksDirectory)
    return d
  }
  private async save(d: LinkData) { if (Buffer.byteLength(JSON.stringify(d)) > 100_000) fail('连接记录已达上限'); await this.orca.storage.set('workspace.links', d as any) }
  private async recordIncoming(d: LinkData, peer: Peer, report: SharedReport, order = ++this.reportOrder) {
    const previous = this.incoming.get(peer.id), hash = reportHash(report)
    const changed = !previous || previous.offline || Date.now() - Date.parse(previous.receivedAt) >= 35_000 ||
      previous.hash !== hash
    const receivedAt = new Date().toISOString()
    if (!peer.lastSyncAt || peer.name !== report.name) {
      peer.name = report.name; peer.lastSyncAt = receivedAt; await this.save(d)
    }
    this.incoming.set(peer.id, { report: changed ? report : previous!.report, hash: changed ? hash : previous!.hash, receivedAt, order })
    return changed
  }
  private heartbeat(peerId: string) {
    const incoming = this.incoming.get(peerId)
    if (!incoming || incoming.offline || Date.now() - Date.parse(incoming.receivedAt) >= 35_000) return false
    incoming.receivedAt = new Date().toISOString()
    return true
  }
  async snapshot(includeMessages = false): Promise<LinksSnapshot> {
    const { d, summaries } = await this.serial(async () => {
      const d = await this.data()
      const records = includeMessages ? await this.messages.data() : undefined
      const summaries = records ? await Promise.all(d.peers.map(p => this.messages.summarize(records, p.id))) : []
      return { d, summaries }
    })
    return { ...d, listening: this.listening, error: this.error, ...(this.detectedHost && { detectedHost: this.detectedHost }), peers: d.peers.map((p, i) => {
      const incoming = this.incoming.get(p.id), fresh = incoming && !incoming.offline && Date.now() - Date.parse(incoming.receivedAt) < 35_000
      const offlineFeedback = !fresh && incoming ? incoming.report.projects.filter(p => p.feedback?.tasks.length).map(({ id, name, feedback }) => ({ id, name, feedback })) : []
      return { ...p, status: fresh ? 'connected' : p.state === 'pending' ? 'pending' : 'offline',
        ...(incoming ? { receivedAt: incoming.receivedAt, lastSyncAt: incoming.receivedAt } : {}), ...(p.state === 'active' && fresh ? { report: incoming!.report } : {}),
        ...(offlineFeedback.length ? { offlineFeedback } : {}),
        ...summaries[i] }
    }) }
  }
  private async readSecret(key: string, onError?: string) {
    try { return await this.orca.secrets.get(key) }
    catch {
      if (onError) fail(onError)
      return null
    }
  }
  async configure(input: Record<string, any>) {
    const generation = this.stopGeneration
    await this.serial(async () => {
      const d = await this.data()
      if (d.revision !== input.revision) fail('连接设置已更新，请刷新后再保存')
      if (typeof input.enabled !== 'boolean' || typeof input.tls !== 'boolean') fail('监听与 TLS 设置不正确')
      const publicUrl = input.publicUrl ? endpoint(input.publicUrl) : ''
      const next = { ...d, name: input.name === undefined ? d.name : text(input.name, '工作间名称', 200), enabled: input.enabled, host: input.host, port: input.port, publicUrl, tls: input.tls, revision: d.revision + 1 }
      validateListener(next)
      let tlsSecret: string | undefined
      if (input.certificate || input.privateKey) {
        if (!input.certificate || !input.privateKey) fail('请同时填写证书与私钥')
        // Validate before changing either live listener or secret storage.
        try { https.createServer({ cert: input.certificate, key: input.privateKey }).close() }
        catch { fail(tlsError(next)) }
        tlsSecret = JSON.stringify({ cert: input.certificate, key: input.privateKey })
        await this.orca.secrets.set(tlsSecretKey, tlsSecret)
      } else if (next.enabled && next.tls) {
        tlsSecret = await this.readSecret(tlsSecretKey, tlsSecretError) || fail('请填写 TLS 证书与私钥')
      }
      await this.save(next)
      if (generation !== this.stopGeneration) return
      this.resetListenRetry()
      await this.listen(next, tlsSecret)
    })
    this.changed(); return this.snapshot()
  }
  async rename(input: Record<string, any>) {
    const name = text(input.name, '工作间名称', 200)
    await this.serial(async () => {
      const d = await this.data()
      if (d.revision !== input.revision) fail('连接设置已更新，请刷新后再保存')
      if (d.name !== name) await this.save({ ...d, name, revision: d.revision + 1 })
    })
    this.localChanged(); this.changed(); return this.snapshot()
  }
  async start() {
    const generation = this.stopGeneration
    await this.serial(async () => {
      if (this.running || generation !== this.stopGeneration) return
      const d = await this.data()
      if (generation !== this.stopGeneration) return
      this.running = true
      await this.listen(d)
      if (generation !== this.stopGeneration) { this.closeListener(); return }
      for (const p of d.peers) this.watch(p)
      this.syncTimers(d.peers)
    })
  }
  private syncTimers(peers: Peer[]) {
    this.hasPeers = peers.length > 0
    if (!this.running || !this.hasPeers) {
      clearInterval(this.timer); this.timer = undefined
      clearTimeout(this.catalogTimer); this.catalogTimer = undefined
      return
    }
    if (!this.timer) {
      this.timer = setInterval(() => { void this.refreshPeers(true).catch(() => {}) }, 10_000)
      this.timer.unref()
    }
    if (!this.catalogTimer && !this.pollingCatalog && this.checkCatalog) {
      this.catalogDelay = catalogPollMin
      this.scheduleCatalog()
    }
  }
  private scheduleCatalog() {
    clearTimeout(this.catalogTimer); this.catalogTimer = undefined
    if (!this.running || !this.hasPeers || !this.checkCatalog || this.pollingCatalog) return
    // shortcut: Orca has no project catalog event; poll while sharing until one is available.
    this.catalogTimer = setTimeout(async () => {
      this.pollingCatalog = true
      this.catalogDelay = Math.min(this.catalogDelay * 2, catalogPollMax)
      try {
        const d = await this.serial(() => this.data())
        this.syncTimers(d.peers)
        if (!this.running || !this.hasPeers) return
        if (d.peers.some(p => p.state === 'active' && p.scope !== 'none')) await this.checkCatalog!()
      } catch { /* Check the catalog again on the next poll. */ }
      finally {
        this.pollingCatalog = false
        this.scheduleCatalog()
      }
    }, this.catalogDelay)
    this.catalogTimer.unref()
  }
  private activeCatalog() {
    if (this.catalogDelay === catalogPollMin) return
    this.catalogDelay = catalogPollMin
    this.scheduleCatalog()
  }
  private resetListenRetry() {
    clearTimeout(this.listenRetry)
    this.listenRetry = undefined
    this.listenDelay = listenRetryMin
  }
  private scheduleListenRetry() {
    if (!this.running || this.listening || this.listenRetry) return
    const timer = setTimeout(() => {
      void this.restoreListener(timer).catch(() => {
        // A transient storage failure must not end recovery.
        if (this.listenRetry !== timer) return
        this.listenRetry = undefined
        this.scheduleListenRetry()
      })
    }, this.listenDelay)
    timer.unref()
    this.listenRetry = timer
    this.listenDelay = Math.min(this.listenDelay * 2, listenRetryMax)
  }
  private async restoreListener(timer?: ReturnType<typeof setTimeout>, sync = true) {
    const generation = this.stopGeneration
    await this.serial(async () => {
      if (generation !== this.stopGeneration || this.listening || timer && timer !== this.listenRetry) return
      const d = await this.data()
      if (generation !== this.stopGeneration) return
      if (!d.enabled) { this.resetListenRetry(); return }
      if (timer) this.listenRetry = undefined
      else this.resetListenRetry()
      const { error, detectedHost } = this
      await this.listen(d)
      if (generation !== this.stopGeneration) return
      if (this.listening || this.error !== error || this.detectedHost !== detectedHost) this.changed()
      if (this.listening && sync) void this.refreshPeers().catch(() => {})
    })
  }
  async retryListen() {
    await this.restoreListener()
    return this.snapshot()
  }
  private listenFailed(d: LinkData, cause: unknown) {
    this.closeListener()
    this.detectedHost = undefined
    const address = listenAddress(d), code = (cause as NodeJS.ErrnoException)?.code
    if (code === 'invalid_request' && cause instanceof Error) this.error = cause.message
    else if (code === 'EADDRNOTAVAIL') {
      if (httpNetwork(d.host) === 'tailscale') {
        const detected = this.chooseHost()
        if (detected !== d.host && httpNetwork(detected) === 'tailscale') {
          this.detectedHost = detected
          this.error = `监听地址 ${address} 不可用，检测到当前 Tailscale 地址已变为 ${detected}，请在连接设置中更新监听地址`
        } else this.error = `无法监听 Tailscale 地址 ${address}（网卡未就绪，请检查 Tailscale 是否在线，就绪后将自动重试）`
      } else this.error = `无法监听 ${address}（本机未找到该地址，请检查监听 IP，就绪后将自动重试）`
    } else if (code === 'EADDRINUSE') this.error = `端口 ${d.port} 已被占用（${address}），请更换监听端口后重试`
    else if (code === 'EACCES') this.error = `没有权限监听 ${address}，请更换监听端口`
    else if (d.tls && (cause instanceof SyntaxError || /^ERR_(OSSL|TLS)_/.test(code || ''))) this.error = tlsError(d)
    else this.error = `无法监听 ${address}，请检查监听地址与端口${d.tls ? '和 TLS 证书' : ''}`
    this.scheduleListenRetry()
  }
  private async listen(d: LinkData, tlsSecret?: string) {
    const generation = this.stopGeneration
    this.closeListener()
    this.error = ''
    this.detectedHost = undefined
    if (!d.enabled) return this.resetListenRetry()
    try {
      validateListener(d)
      const network = d.tls ? undefined : httpNetwork(d.host)
      const serve = (q: http.IncomingMessage, s: http.ServerResponse) => {
        if (network === 'tailscale' && httpNetwork(q.socket.remoteAddress || '') !== network) { s.writeHead(403).end(); return }
        void this.serve(q, s)
      }
      let server: http.Server | https.Server
      if (d.tls) {
        const saved = tlsSecret ?? await this.readSecret(tlsSecretKey, tlsSecretError)
        try {
          const credentials = JSON.parse(saved || '{}')
          if (!credentials.cert || !credentials.key) fail(tlsError(d))
          server = https.createServer(credentials, serve)
        } catch { fail(tlsError(d)) }
      } else server = http.createServer(serve)
      if (generation !== this.stopGeneration) { server.close(); return }
      server.requestTimeout = feedbackTimeout(FEEDBACK_BODY_LIMIT); server.headersTimeout = 5000; server.maxConnections = 4 * maxPeers + 16
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(d.port, d.host, () => { server.off('error', reject); resolve() })
      })
      if (generation !== this.stopGeneration) { server.close(); return }
      this.server = server
      this.listening = `${d.tls ? 'https' : 'http'}://${listenAddress({ host: d.host, port: (server.address() as AddressInfo).port })}`
      this.resetListenRetry()
      server.on('error', cause => {
        if (server !== this.server) return
        this.listenFailed(d, cause)
        this.changed()
      })
    } catch (cause) {
      if (generation === this.stopGeneration) this.listenFailed(d, cause)
    }
  }
  private closeListener() { this.server?.closeAllConnections(); this.server?.close(); this.server = undefined; this.listening = ''; this.invitation = undefined }
  stop() {
    this.running = false
    this.resetListenRetry()
    this.hasPeers = false
    this.signalAgain = false
    this.stopGeneration++
    this.stream.stop()
    this.artifacts.stop()
    clearInterval(this.timer); this.timer = undefined
    clearTimeout(this.catalogTimer); this.catalogTimer = undefined
    for (const watcher of this.watchers.values()) watcher.controller.abort()
    this.watchers.clear()
    this.sentReportHash.clear()
    for (const { request, finish } of this.feedbackPending.values()) finish({ requestId: request.requestId, state: 'uncertain', reason: '连接已停止，请重试核对' })
    this.feedbackReplies.clear()
    this.closeListener()
  }
  async invite() {
    const invitation = await this.serial(async () => {
      const d = await this.data(), enabled = d.enabled
      if (!enabled && d.host === this.initial.host && !d.tls && !d.publicUrl) d.host = this.chooseHost()
      d.enabled = true
      if (!this.listening) await this.listen(d)
      if (!this.listening) fail(this.error || '无法启动工作间连接监听')
      try {
        const url = endpoint(d.publicUrl || this.listening)
        if (!enabled || !d.port || !d.publicUrl) {
          d.port = (this.server!.address() as AddressInfo).port
          d.publicUrl = url
          d.revision++
          await this.save(d)
        }
        this.invitation = { token: randomBytes(32).toString('base64url'), expires: Date.now() + 120_000 }
        return { code: `AB1.${Buffer.from(JSON.stringify({ workspaceId: d.workspaceId, name: d.name, url, token: this.invitation.token })).toString('base64url')}`, expiresAt: new Date(this.invitation.expires).toISOString() }
      } catch (e) { if (!enabled) this.closeListener(); throw e }
    })
    this.changed()
    return { ...await this.snapshot(), invitation }
  }
  async cancelInvite() { await this.serial(async () => { await this.data(); this.invitation = undefined }); return this.snapshot() }
  async join(code: string) {
    let c: Record<string, any>
    try { if (!code.startsWith('AB1.') || code.length > 6000) throw Error(); c = object(JSON.parse(Buffer.from(code.slice(4), 'base64url').toString('utf8'))) } catch { return fail('连接码格式不正确') }
    const url = endpoint(c.url), workspaceId = id(c.workspaceId), name = text(c.name, '对端名称', 200), token = randomBytes(32).toString('base64url'), connectionId = randomUUID()
    text(c.token, '连接码', 100)
    const d = await this.serial(async () => {
      const d = await this.data()
      if (d.workspaceId === workspaceId || d.peers.some(p => p.workspaceId === workspaceId)) fail('工作间已连接或结果待核对，请刷新原连接')
      if (d.peers.length >= maxPeers) fail('连接数量已达上限')
      await this.orca.secrets.set(secretKey(connectionId), token)
      d.peers.push({ id: connectionId, workspaceId, name, endpoint: url, state: 'pending', ...defaults() }); d.revision++; await this.save(d)
      this.syncTimers(d.peers)
      return d
    })
    try {
      const result = await call(url, '/pair', { invite: c.token, id: connectionId, workspaceId: d.workspaceId, name: d.name, token })
      if (result.workspaceId !== workspaceId) fail('对端身份与连接码不一致')
      await this.serial(async () => {
        const d = await this.data(), p = d.peers.find(p => p.id === connectionId)
        if (p) { p.state = 'active'; d.revision++; await this.save(d) }
      })
      await this.sync(connectionId)
      this.watch({ id: connectionId, endpoint: url })
    } catch { /* Pairing may have succeeded remotely. Refresh the pending connection. */ }
    this.changed(); return this.snapshot()
  }
  async share(input: Record<string, any>) {
    const { projectIds, ...setting } = sharing(input), own = await this.projects()
    await this.serial(async () => {
      const d = await this.data()
      if (input.revision !== d.revision) fail('连接已更新，请刷新后再保存')
      const p = d.peers.find(p => p.id === input.id && p.state === 'active')
      if (!p) fail('请选择有效连接')
      const knownIds = new Set([...p.projectIds, ...own.map(p => p.ref.id)])
      if (projectIds?.some(id => !knownIds.has(id))) fail('只能开放本工作间自己的项目')
      Object.assign(p, setting, { projectIds: projectIds ?? p.projectIds, sharingSet: true }); d.revision++; await this.save(d)
      this.syncTimers(d.peers)
      this.stream.stop(p.id) // In-flight senders must observe the new sharing scope immediately.
    })
    this.wake(input.id); await this.sync(input.id); this.changed(); return this.snapshot()
  }
  async relate(input: Record<string, any>) {
    if (input.relation !== null && !['above', 'below', 'peer'].includes(input.relation)) fail('请选择有效关系')
    await this.serial(async () => {
      const d = await this.data(), p = d.peers.find(p => p.id === input.id && p.state === 'active')
      if (input.revision !== d.revision) fail('连接已更新，请刷新后再保存')
      if (!p) fail('请选择有效连接')
      if (input.relation === null && !p.relation) return
      if (input.relation === null) delete p.relation
      else p.relation = input.relation
      d.revision++; await this.save(d)
    })
    this.changed(); return this.snapshot()
  }
  async revoke(connectionId: string) {
    const p = await this.serial(async () => {
      const d = await this.data(), p = d.peers.find(p => p.id === connectionId)
      if (!p) fail('连接不存在')
      const token = await this.readSecret(secretKey(p.id))
      await this.removePeer(d, p.id)
      return { ...p, token }
    })
    if (p.endpoint && p.token) { try { await call(p.endpoint, '/revoke', { id: p.id }, p.token) } catch { /* Local authorization is already revoked; offline peers learn on their next sync. */ } }
    this.changed(); return this.snapshot()
  }
  async send(input: Record<string, any>) {
    const connectionId = id(input.id)
    await this.serial(async () => {
      const d = await this.data(), p = d.peers.find(p => p.id === connectionId && p.state === 'active')
      if (!p) fail('请选择有效连接')
      await this.messages.send(p.id, input)
      this.wake(p.id)
    })
    if (this.running) void this.sync(connectionId).catch(() => {})
    else await this.sync(connectionId)
    this.changed(); return this.snapshot(true)
  }
  async openArtifact(connectionId: string, input: ArtifactRef) {
    const ref = artifactRef(input)
    const { result } = await this.serial(async () => {
      const p = (await this.data()).peers.find(p => p.id === connectionId && p.state === 'active')
      if (!p) fail(reasonText('offline'))
      const token = await this.readSecret(secretKey(p.id), '本机连接凭据已失效，请断开后重新连接')
      const last = this.incoming.get(p.id)
      if (!last || last.offline || Date.now() - Date.parse(last.receivedAt) >= 35_000) fail('对方离线，暂时无法获取成果')
      if (!token) fail(reasonText('offline'))
      const wake = () => {
        this.wake(p.id)
        if (p.endpoint) void this.sync(p.id).catch(() => {})
      }
      return { result: this.artifacts.start(p.id, ref, p.endpoint ? (offer, signal) => this.stream.pull(p, token, offer, signal) : undefined, wake) }
    })
    return result
  }
  async readArtifact(connectionId: string, key: string, offset: number) {
    const peer = (await this.data()).peers.find(p => p.id === connectionId && p.state === 'active')
    if (!peer) fail(reasonText('offline'))
    return this.artifacts.files.readArtifact(peer.id, peer.workspaceId, key, offset)
  }
  async browserArtifact(connectionId: string, input: ArtifactRef) {
    const ref = artifactRef(input), link = (await this.snapshot()).peers.find(p => p.id === connectionId && p.state === 'active')
    const artifact = (link?.report?.projects ?? link?.offlineFeedback)?.find(p => p.id === ref.projectId)?.feedback?.tasks
      .find(t => t.id === ref.taskId)?.artifacts.find(a => a.id === ref.artifactId)
    if (!link || !artifact) fail(reasonText('denied'))
    if (artifact.url) return artifact.url
    const file = await this.openArtifact(connectionId, ref)
    if (!(await this.data()).peers.some(p => p.id === connectionId && p.state === 'active')) fail(reasonText('offline'))
    return this.artifacts.files.artifactPath(link.id, link.workspaceId, file.key)
  }
  private async artifactSource(peer: Peer, ref: ArtifactRef) {
    const project = this.projectById ? await this.projectById(ref.projectId) : (await this.projects()).find(p => p.ref.id === ref.projectId)
    if (!project || project.ref.hostId !== 'local' || !canDelegate(peer) || !isProjectShared(project, peer)) fail(reasonText('denied'))
    const task = project.tasks.find(t => t.id === ref.taskId)
    const directArtifact = task?.artifacts.find(a => a.id === ref.artifactId)
    const summaryTarget = directArtifact ? undefined : parseSummaryImageArtifactId(ref.artifactId)
    if (summaryTarget) {
      const delegatedTask = delegatedProject(project).tasks.find(t => t.id === ref.taskId)
      if (!task || !delegatedTask) fail(reasonText('withdrawn'))
      let summaryImage: string | undefined
      let version: string
      if (summaryTarget.kind === 'acceptance') {
        const item = task.acceptance.find(a => a.id === summaryTarget.itemId)
        if (!item?.summaryImage) fail(reasonText('unregistered'))
        const delegatedItem = delegatedTask.acceptance.find(a => a.id === summaryTarget.itemId)
        if (!delegatedItem) fail(reasonText('withdrawn'))
        if (/^https?:/i.test(item.summaryImage)) fail(reasonText('web'))
        if (!delegatedItem.hasSummaryImage) fail(reasonText('withdrawn'))
        summaryImage = item.summaryImage
        version = `summary:acceptance:${item.revision}:${item.fingerprint.slice(0, 16)}`
      } else {
        const item = task.decisions.find(d => d.id === summaryTarget.itemId)
        if (!item?.summaryImage) fail(reasonText('unregistered'))
        const delegatedItem = delegatedTask.decisions.find(d => d.id === summaryTarget.itemId)
        if (!delegatedItem) fail(reasonText('withdrawn'))
        if (/^https?:/i.test(item.summaryImage)) fail(reasonText('web'))
        if (!delegatedItem.hasSummaryImage) fail(reasonText('withdrawn'))
        summaryImage = item.summaryImage
        version = `summary:decision:${item.presentationRevision ?? 1}:${fingerprint(summaryImage).slice(0, 16)}`
      }
      if (!localArtifactPath(summaryImage)) fail(reasonText('invalid'))
      if (!previewImageTypes.has(fileType(summaryImage))) fail(reasonText('preview_type'))
      const { root, url } = await projectArtifactLocation(this.orca.host, project.ref, summaryImage)
      return { root, file: url, version, maxBytes: maxPreviewImageBytes, imageOnly: true as const }
    }
    if (!directArtifact) fail(reasonText('unregistered'))
    if (directArtifact.expired) fail(reasonText('expired'))
    if (!delegatedProject(project).tasks.find(t => t.id === ref.taskId)?.artifacts.some(a => a.id === ref.artifactId)) fail(reasonText('withdrawn'))
    if (/^https?:/i.test(directArtifact.url)) fail(reasonText('web'))
    if (!localArtifactPath(directArtifact.url)) fail(reasonText('invalid'))
    const { root, url } = await projectArtifactLocation(this.orca.host, project.ref, directArtifact.url)
    return { root, file: url, version: directArtifact.version }
  }
  async submitFeedback(connectionId: string, input: unknown, loadAttachments?: (request: DelegatedFeedback) => Promise<AttachmentData>): Promise<FeedbackReply> {
    const request = feedbackRequest(input)
    const reject = (reason: string): FeedbackReply => ({ requestId: request.requestId, state: 'rejected', reason })
    const attached = request.items.filter(item => item?.attachments !== undefined)
    const { endpoint, result } = await this.serial(async () => {
      const p = (await this.data()).peers.find(p => p.id === connectionId && p.state === 'active')
      if (!p) fail('连接已断开')
      if (this.feedbackPending.has(p.id)) fail('正在确认上次提交，请稍候')
      // A reconnect can carry the original request even if its item is now finished.
      const incoming = this.incoming.get(p.id)
      if (!incoming || incoming.offline || Date.now() - Date.parse(incoming.receivedAt) >= 35_000) fail('对方离线，暂不能提交')
      let attachmentData: AttachmentData | undefined
      if (attached.length) {
        const visible = incoming.report.projects.find(pr => pr.id === request.projectId)?.feedback
        if (!visible) return { result: Promise.resolve(reject('对方未开放此项目的反馈提交')) }
        for (const item of attached) {
          if (item.kind !== 'acceptance' && item.kind !== 'decision') return { result: Promise.resolve(reject('附件只能随决定或验收反馈提交')) }
        }
        if (!loadAttachments) return { result: Promise.resolve(reject('请从工作间面板提交附件')) }
        try { attachmentData = await loadAttachments(request) }
        catch (e) { return { result: Promise.resolve(reject(e instanceof Error ? e.message : '附件无法读取')) } }
      }
      const requestBytes = Buffer.byteLength(JSON.stringify({ request }))
      const bytes = requestBytes + (attachmentData ? Object.values(attachmentData).reduce((sum, data) => sum + data.length, 0) : 0)
      if (requestBytes > LIMIT - 16_000 || bytes > FEEDBACK_BODY_LIMIT - 16_000)
        return { result: Promise.resolve(reject('反馈和附件内容过大，请减少本次提交内容')) }
      const offline: FeedbackReply = { requestId: request.requestId, state: 'uncertain', reason: '连接超时或断开，请重试核对' }
      const result = new Promise<FeedbackReply>(resolve => {
        const finish = (result: FeedbackReply) => { clearTimeout(timer); this.feedbackPending.delete(p.id); resolve(result) }
        // Allow a 10s fallback refresh and two 5s sync legs on a reverse connection.
        const timer = setTimeout(() => finish(offline), 20_000 + (attachmentData ? feedbackTimeout(bytes) : 0))
        this.feedbackPending.set(p.id, { request, attachmentData, sent: false, finish })
      })
      this.wake(p.id, false)
      return { endpoint: p.endpoint, result }
    })
    if (endpoint) void this.sync(connectionId, undefined, true).then(() => {
      if (this.unsentFeedback(connectionId)) return this.sync(connectionId, undefined, true)
    }).catch(() => {})
    return result
  }
  private async receiveFeedback(p: Peer, raw: unknown) {
    if (raw === undefined) return
    const exchange = object(raw)
    if (exchange.reply !== undefined) {
      const r = object(exchange.reply), pending = this.feedbackPending.get(p.id)
      if (pending && r.requestId === pending.request.requestId && ['submitted', 'rejected', 'uncertain'].includes(r.state)) {
        if (r.state === 'submitted' && r.fingerprint !== fingerprint(pending.request))
          pending.finish({ requestId: r.requestId, state: 'uncertain', reason: '缺少匹配的写入凭证' })
        else pending.finish({ requestId: r.requestId, state: r.state, ...(r.state === 'submitted' ? { fingerprint: r.fingerprint } : {}), ...(typeof r.reason === 'string' ? { reason: r.reason.slice(0, 1000) } : {}) })
      }
    }
    if (exchange.request === undefined && exchange.attachmentRequest === undefined) return
    const attached = exchange.attachmentRequest === undefined ? undefined : object(exchange.attachmentRequest)
    const request = feedbackRequest(attached ? attached.request : exchange.request)
    const requestId = request.requestId
    try {
      if (!canDelegate(p) || !this.applyFeedback) fail('对方未允许代为处理')
      if (attached && (exchange.request !== undefined || attached.data === undefined || !request.items.some(item => item?.attachments !== undefined)))
        fail('对方未传来完整的反馈附件')
      const fingerprint = await this.applyFeedback(p, request, attached?.data)
      if (!fingerprint) throw Error('没有写入凭证')
      return { requestId, state: 'submitted', fingerprint } as const
    } catch (e) {
      if (e instanceof Error && (e as Error & { code?: string }).code === 'invalid_request')
        return { requestId, state: 'rejected', reason: e.message.slice(0, 1000) } as const
      return { requestId, state: 'uncertain', reason: '对端未能确认写入，请重试核对' } as const
    }
  }
  private async removePeer(d: LinkData, connectionId: string) {
    await this.orca.secrets.delete(secretKey(connectionId))
    this.stream.stop(connectionId)
    await this.artifacts.stop(connectionId)
    await this.messages.revoke(connectionId)
    this.waiters.get(connectionId)?.(401)
    this.watchers.get(connectionId)?.controller.abort()
    this.lastReport.delete(connectionId)
    this.sentReportHash.delete(connectionId)
    this.versions.delete(connectionId)
    this.receipts.delete(connectionId)
    this.feedbackReplies.delete(connectionId)
    const pending = this.feedbackPending.get(connectionId)
    pending?.finish({ requestId: pending.request.requestId, state: 'uncertain', reason: '连接已断开，请在对方工作间核对' })
    this.incoming.delete(connectionId)
    d.peers = d.peers.filter(p => p.id !== connectionId)
    d.revision++
    await this.save(d)
    this.syncTimers(d.peers)
  }
  private receiveMessages(peer: Peer, exchange: unknown) {
    return this.messages.receive(peer.id, exchange, messages => this.enqueue?.(peer, messages) ?? Promise.resolve(), peer.workspaceId)
  }
  private getActivity(): Promise<LocalActivity> | undefined {
    if (!this.activity) return undefined
    if (!this.recentActivity || Date.now() - this.recentActivity.at >= 2000)
      this.recentActivity = { at: Date.now(), result: this.activity() }
    return this.recentActivity.result
  }
  private async localReport(p: Peer, d: LinkData) {
    // Most bulk rounds only carry bytes. Refresh the report periodically on longer transfers.
    if (this.artifacts.hasData(p.id) && Date.now() - (this.lastReport.get(p.id) ?? 0) < 5000) return
    this.lastReport.set(p.id, Date.now())
    const activity = p.scope === 'details' ? await this.getActivity() : undefined
    return report(p.scope === 'none' ? [] : await this.projects(), p, d.workspaceId, d.name, activity)
  }
  private version(peerId: string) { return this.versions.get(peerId) ?? this.originVersion }
  private unsentFeedback(peerId: string) {
    const pending = this.feedbackPending.get(peerId)
    return pending && !pending.sent ? pending : undefined
  }
  private wake(peerId: string, advanceVersion = true) {
    this.activeCatalog()
    if (advanceVersion) this.versions.set(peerId, randomUUID())
    this.waiters.get(peerId)?.()
  }
  private async notifyPeers() {
    if (!this.running) return
    const d = await this.serial(() => this.data())
    this.syncTimers(d.peers)
    if (!this.running || !d.peers.length) return
    let pendingMessagePeers: Promise<Set<string>> | undefined
    const getPendingMessagePeers = () => pendingMessagePeers ??= this.messages.data().then(rows => new Set(rows.filter(m => m.state === 'pending').map(m => m.peerId)))
    let cachedProjects: Promise<Project[]> | undefined
    const getProjects = () => cachedProjects ??= this.projects()
    let cachedActivity: Promise<LocalActivity | undefined> | undefined
    const getActivity = () => cachedActivity ??= Promise.resolve(this.getActivity())
    for (const p of d.peers) {
      if (!this.running) return
      const previousHash = this.sentReportHash.get(p.id)
      const mustSync = previousHash === undefined || this.syncing.has(p.id) ||
        hasReceipts(this.receipts.get(p.id) ?? noReceipts) ||
        this.artifacts.hasData(p.id) || !!this.artifacts.offer(p.id) ||
        !!this.unsentFeedback(p.id) || this.feedbackReplies.has(p.id) ||
        (await getPendingMessagePeers()).has(p.id)
      if (!mustSync) {
        try {
          const projected = report(p.scope === 'none' ? [] : await getProjects(), p, d.workspaceId, d.name, p.scope === 'details' ? await getActivity() : undefined)
          if (reportHash(projected) === previousHash) continue
        } catch { continue }
      }
      this.wake(p.id)
      if (p.endpoint) void this.sync(p.id).catch(() => {})
    }
  }
  localChanged() {
    this.recentActivity = undefined
    if (!this.running || !this.hasPeers) return
    if (this.signaling) { this.signalAgain = true; return }
    this.signaling = true
    setImmediate(() => {
      void this.notifyPeers().catch(() => {}).finally(() => {
        this.signaling = false
        if (this.signalAgain) { this.signalAgain = false; this.localChanged() }
      })
    })
  }
  private watch(p: Pick<Peer, 'id' | 'endpoint'>) {
    if (!this.running || !p.endpoint || this.watchers.has(p.id)) return
    const state = new AbortController(), signal = state.signal
    const watcher = { controller: state, waitedAt: 0 }
    this.watchers.set(p.id, watcher)
    void (async () => {
      let backoff = 250, pushCount = 0
      let version: string | undefined = this.originVersion, refresh = false
      const wait = async (since: string) => {
        try {
          const token = await this.orca.secrets.get(secretKey(p.id))
          return { token, update: token ? await call(p.endpoint, '/wait', { id: p.id, since }, token, signal) : undefined }
        } catch (error) { return { error } }
      }
      type Update = Awaited<ReturnType<typeof wait>> | { synced: string | undefined }
      const updates: Update[] = []
      let waiting = false, reporting = false
      let notify: (() => void) | undefined
      const wake = () => { notify?.(); notify = undefined }
      const post = (update: Update) => { updates.push(update); wake() }
      signal.addEventListener('abort', wake, { once: true })
      const retry = async () => {
        await delay(backoff, undefined, { signal, ref: false })
        backoff = Math.min(backoff * 2, 10_000)
      }
      let pushing = Promise.resolve()
      while (!signal.aborted) {
        try {
          if (refresh && !reporting) {
            refresh = false
            reporting = true
            void this.sync(p.id, signal, false, version).then(synced => post({ synced }), () => post({ synced: undefined }))
          }
          if (version && !waiting) {
            waiting = true
            void wait(version).then(post)
          }
          if (!updates.length) await new Promise<void>(resolve => { notify = resolve })
          if (signal.aborted) return
          const next = updates.shift()!
          if ('synced' in next) {
            reporting = false
            if (!next.synced) throw Error()
            version ??= next.synced
            continue
          }
          waiting = false
          if ('error' in next) throw next.error
          const { token, update: waited } = next
          if (!token) return
          const announced = waited.version === undefined ? undefined : id(waited.version)
          watcher.waitedAt = announced ? Date.now() : 0
          // Advancing the long poll only queues a report. It never completes one in flight.
          if (!announced || announced !== version || !this.heartbeat(p.id)) refresh = true
          version = announced
          if (waited.offer && pushCount < 2) {
            // The next open can arrive before the previous push's HTTP acknowledgement.
            pushCount++
            pushing = pushing.then(async () => {
              if (signal.aborted) return
              const peer = (await this.data()).peers.find(peer => peer.id === p.id && peer.state === 'active')
              if (peer) await this.stream.push(peer, token, waited.offer)
            }).catch(() => {}).finally(() => { pushCount-- })
          }
          if (waited.feedback === true && !await this.sync(p.id, signal, true)) await retry()
          else backoff = 250
        } catch (e) {
          if (signal.aborted) return
          watcher.waitedAt = 0
          refresh = true
          if ((e as { status?: number }).status === 404) return
          if (await this.syncFailed(p.id, e)) this.changed()
          await retry()
        }
      }
    })().catch(() => {}).finally(() => { if (this.watchers.get(p.id) === watcher) this.watchers.delete(p.id) })
  }
  private async refreshPeers(background = false) {
    const d = await this.serial(async () => {
      const d = await this.data()
      // Persist expired heartbeats during sync, keeping panel snapshots read-only.
      let changed = false
      for (const p of d.peers) {
        const incoming = this.incoming.get(p.id)
        if (incoming && Date.now() - Date.parse(incoming.receivedAt) >= 35_000 && p.lastSyncAt !== incoming.receivedAt) { p.lastSyncAt = incoming.receivedAt; changed = true }
      }
      if (changed) await this.save(d)
      return d
    })
    const peers = d.peers.filter(p => p.endpoint && (!background || this.incoming.get(p.id)?.offline ||
      !this.incoming.has(p.id) || Date.now() - (this.watchers.get(p.id)?.waitedAt ?? 0) >= 35_000))
    await Promise.all(peers.map(p => this.sync(p.id)))
  }
  async refresh() {
    if (!this.listening) await this.restoreListener(undefined, false)
    await this.refreshPeers()
    return this.snapshot()
  }
  private async packet(p: Peer, outgoing: SharedReport | undefined, receipts: Receipts, version?: string, reply?: FeedbackReply, feedbackOnly = false, includeFeedback = true) {
    const sending = includeFeedback ? this.unsentFeedback(p.id) : undefined
    const artifact = feedbackOnly ? undefined : await this.artifacts.packet(p.id, ref => this.artifactSource(p, ref))
    // Older receivers only process request. They must never record the text from an attachment request.
    const feedback = sending?.attachmentData ? { attachmentRequest: { request: sending.request, data: sending.attachmentData }, reply }
      : { request: sending?.request, reply }
    const records = feedbackOnly ? [] : await this.messages.data()
    let { packet, bytes } = syncPacket(outgoing, feedbackOnly ? [] : await this.messages.pending(p.id, records), receipts,
      feedback, version === undefined ? p.id : undefined, version, feedbackOnly)
    const m = packet.exchange.messages.find(m => m.files)
    if (m) {
      const chunk = await this.messages.chunk(p.id, m, records)
      if (chunk) {
        const chunkBytes = Buffer.byteLength(JSON.stringify(chunk)) + 9
        m.chunk = chunk
        if (bytes + chunkBytes > LIMIT) {
          const tooLarge = () => (bytes = Buffer.byteLength(JSON.stringify(packet))) > LIMIT
          if (tooLarge()) packet.report = undefined
          while (tooLarge() && packet.exchange.messages.at(-1) !== m) packet.exchange.messages.pop()
          if (tooLarge()) { delete m.chunk; bytes = Buffer.byteLength(JSON.stringify(packet)) }
        } else bytes += chunkBytes
      }
    }
    packet.artifact = artifact
    if (artifact) {
      const artifactBytes = Buffer.byteLength(JSON.stringify(artifact)) + 12
      if (bytes + artifactBytes > LIMIT) {
        packet.report = undefined
        if (Buffer.byteLength(JSON.stringify(packet)) > LIMIT) {
          // The receiver repeats its offset. Messages, file attachments and feedback go first.
          packet.artifact = { request: artifact.request, receipt: artifact.receipt, deferred: artifact.reply?.requestId }
          if (Buffer.byteLength(JSON.stringify(packet)) > LIMIT) packet.artifact = undefined
        }
      }
    }
    if (sending) sending.sent = true
    return packet
  }
  private async sync(connectionId: string, signal?: AbortSignal, feedbackOnly = false, expectedVersion?: string): Promise<string | undefined> {
    signal ??= this.watchers.get(connectionId)?.controller.signal
    if (signal?.aborted) return
    const key = feedbackOnly ? `${connectionId}:feedback` : connectionId
    const running = this.syncing.get(key)
    if (running) {
      const synced = await running.work
      if (feedbackOnly ? !this.unsentFeedback(connectionId) && !this.feedbackReplies.has(connectionId)
        : running.version === this.version(connectionId) && (!expectedVersion || synced === expectedVersion)) return synced
      return this.sync(connectionId, signal, feedbackOnly, expectedVersion)
    }
    const work = (async () => {
      while (!signal?.aborted) {
        if (!feedbackOnly && this.feedbackReplies.has(connectionId)) void this.sync(connectionId, signal, true).catch(() => {})
        const result = await this.syncOne(connectionId, signal, feedbackOnly)
        if (!result || !result.more && !(feedbackOnly && (this.feedbackReplies.has(connectionId) || this.unsentFeedback(connectionId)))) return result?.version
      }
    })()
    this.syncing.set(key, { work, version: this.version(connectionId) })
    try { return await work } finally { if (this.syncing.get(key)?.work === work) this.syncing.delete(key) }
  }
  private async syncOne(connectionId: string, signal: AbortSignal | undefined, feedbackOnly: boolean) {
    const generation = this.stopGeneration
    try {
      const d = await this.serial(() => this.data()), p = d.peers.find(p => p.id === connectionId)
      if (!p?.endpoint) return
      const token = await this.orca.secrets.get(secretKey(p.id))
      if (!token) throw Error()
      const outgoing = feedbackOnly ? undefined : await this.localReport(p, d)
      const packet = await this.serial(async () => {
        if ((await this.data()).revision !== d.revision || signal?.aborted || generation !== this.stopGeneration) return
        return feedbackOnly ? this.packet(p, undefined, noReceipts, undefined, this.feedbackReplies.get(p.id), true)
          : this.packet(p, outgoing, this.receipts.get(p.id) ?? noReceipts, undefined, undefined, false, false)
      })
      if (!packet) return
      const sentRequestId = packet.feedback?.request?.requestId ?? packet.feedback?.attachmentRequest?.request.requestId
      const order = ++this.reportOrder
      let result: any
      try {
        result = await call(p.endpoint, '/sync', packet, token, signal, feedbackOnly || sentRequestId ? 12_000 : 5000)
      } catch (e) {
        if (sentRequestId && (e as { status?: number }).status !== 401) {
          const pending = this.feedbackPending.get(connectionId)
          if (pending?.request.requestId === sentRequestId) {
            if (!pending.retried) { pending.sent = false; pending.retried = true }
            else pending.finish({ requestId: pending.request.requestId, state: 'uncertain', reason: '连接超时或断开，请重试核对' })
          }
        }
        throw e
      }
      if (packet.report && !signal?.aborted && generation === this.stopGeneration) this.sentReportHash.set(p.id, reportHash(packet.report))
      const version = id(result.version)
      let reportChanged = false
      const state = await this.serial(async () => {
        const now = await this.data(), current = now.peers.find(x => x.id === p.id)
        if (!current || signal?.aborted || generation !== this.stopGeneration) return
        const incoming = result.report !== undefined && order > (this.incoming.get(p.id)?.order ?? 0) ? received(result.report, current) : undefined
        const lightweight = result.feedbackOnly === true
        const { more, ...acknowledgements } = lightweight ? { ...noReceipts, more: false }
          : await this.receiveMessages(incoming ? { ...current, name: incoming.name } : current, result.exchange)
        if (hasReceipts(acknowledgements)) this.receipts.set(p.id, acknowledgements)
        else if (!feedbackOnly && !lightweight) this.receipts.delete(p.id)
        if (current.state === 'pending') { current.state = 'active'; now.revision++; await this.save(now) }
        if (incoming) reportChanged = await this.recordIncoming(now, current, incoming, order)
        if (this.feedbackReplies.get(p.id) === packet.feedback?.reply) this.feedbackReplies.delete(p.id)
        this.artifacts.sent(p.id, packet.artifact)
        const nextReceipt = hasReceipts(acknowledgements) && JSON.stringify(acknowledgements) !== JSON.stringify(this.exchangeReceipts(packet.exchange))
        const nextArtifact = await this.artifacts.receive(p.id, p.workspaceId, result.artifact)
        if (result.exchange.messages.length || result.feedback || result.artifact) this.activeCatalog()
        return { current, lightweight, more, nextArtifact, nextReceipt, acknowledgements }
      })
      if (!state) return { version, more: false }
      const reply = await this.receiveFeedback(state.current, result.feedback)
      const more = await this.serial(async () => {
        if (signal?.aborted || generation !== this.stopGeneration) return false
        if (reply) this.feedbackReplies.set(p.id, reply)
        return !!reply || !feedbackOnly && (state.lightweight || state.nextArtifact || state.more || state.nextReceipt && (this.running || !!state.acknowledgements.progress?.length))
      })
      if (result.feedbackOnly === true ? result.feedback : panelChanged(result, reportChanged)) this.changed()
      return { version, more }
    } catch (e) {
      if (!signal?.aborted && (!feedbackOnly || (e as { status?: number }).status === 401) && await this.syncFailed(connectionId, e)) this.changed()
    }
  }
  private exchangeReceipts({ messages, ...receipts }: MessageExchange): Receipts { return receipts }
  private async syncFailed(connectionId: string, e: unknown) {
    return this.serial(async () => {
      const last = this.incoming.get(connectionId)?.receivedAt, d = await this.data(), p = d.peers.find(p => p.id === connectionId)
      if (!p) return
      if ((e as { status?: number }).status === 401) { await this.removePeer(d, connectionId); return true }
      this.sentReportHash.delete(connectionId)
      if (last && p.lastSyncAt !== last) { p.lastSyncAt = last; await this.save(d) }
      const incoming = this.incoming.get(connectionId)
      const changed = incoming && !incoming.offline
      if (incoming) incoming.offline = true
      return changed
    })
  }
  private async authenticated(d: LinkData, peerId: unknown, authorization: string | undefined) {
    const p = d.peers.find(p => p.id === peerId && p.state === 'active')
    const token = p && await this.readSecret(secretKey(p.id))
    return p && token && equal(authorization || '', 'Bearer ' + token) ? p : undefined
  }
  private async serve(req: http.IncomingMessage, res: http.ServerResponse) {
    const length = Number(req.headers['content-length'])
    const upload = req.url === '/sync' && !!req.headers['x-workspace-link'] && length > 0 && length <= FEEDBACK_BODY_LIMIT
    const timer = setTimeout(() => req.destroy(), req.url === '/artifact/push' ? streamTimeout : upload ? feedbackTimeout(length) : 5000)
    req.once('end', () => clearTimeout(timer)).once('close', () => clearTimeout(timer))
    const reply = (status: number, body: unknown) => {
      const payload = JSON.stringify(body), bytes = Buffer.byteLength(payload)
      const download = req.url === '/sync' && attachmentPacket(body)
      if (bytes > (download ? FEEDBACK_BODY_LIMIT : LIMIT)) fail('工作间上报过大')
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': bytes,
        ...(download && { 'X-Workspace-Feedback': 'attachments' }) })
      res.end(payload)
    }
    try {
      if (req.method === 'POST' && (req.url === '/artifact/get' || req.url === '/artifact/push')) {
        const p = await this.authenticated(await this.data(), req.headers['x-workspace-link'], req.headers.authorization)
        if (!p) { req.resume(); reply(401, {}); return }
        await this.stream.serve(p, req, res, req.url === '/artifact/get' ? await jsonBody(req) : undefined)
        return
      }
      if (req.method !== 'POST' || !['/pair', '/sync', '/revoke', '/wait'].includes(req.url || '')) { req.resume(); reply(404, { error: 'Not found' }); return }
      if (upload) {
        const peer = await this.authenticated(await this.data(), req.headers['x-workspace-link'], req.headers.authorization)
        if (!peer) { req.resume(); reply(401, {}); return }
        if (!canDelegate(peer)) { req.resume(); reply(403, {}); return }
      }
      const body = await jsonBody(req, upload)
      if (upload && body.id !== req.headers['x-workspace-link']) fail('工作间连接不匹配')
      const sync = await this.serial(async () => {
        const d = await this.data()
        if (req.url === '/pair') {
          if (!this.invitation || this.invitation.expires <= Date.now() || typeof body.invite !== 'string' || !equal(body.invite, this.invitation.token)) { reply(401, { error: 'Unauthorized' }); return }
          const workspaceId = id(body.workspaceId), connectionId = id(body.id), token = text(body.token, '凭据', 100)
          if (!/^[A-Za-z0-9_-]{43}$/.test(token) || workspaceId === d.workspaceId || d.peers.some(p => p.id === connectionId || p.workspaceId === workspaceId) || d.peers.length >= maxPeers) fail('连接请求不正确')
          const name = text(body.name, '工作间名称', 200)
          this.invitation = undefined
          await this.orca.secrets.set(secretKey(connectionId), token)
          d.peers.push({ id: connectionId, workspaceId, name, endpoint: '', state: 'active', ...defaults() }); d.revision++; await this.save(d)
          this.syncTimers(d.peers)
          reply(200, { workspaceId: d.workspaceId }); this.changed(); return
        }
        const p = await this.authenticated(d, body.id, req.headers.authorization)
        if (!p) { reply(401, { error: 'Unauthorized' }); return }
        if (req.url === '/wait') {
          const since = id(body.since)
          this.waiters.get(p.id)?.()
          const update = () => ({ version: this.version(p.id), offer: this.artifacts.takeOffer(p.id), feedback: this.unsentFeedback(p.id) ? true : undefined })
          if (since !== this.version(p.id) || this.artifacts.offer(p.id) || this.unsentFeedback(p.id)) { reply(200, update()); return }
          const cleanup = () => {
            clearTimeout(timer)
            if (this.waiters.get(p.id) === finish) this.waiters.delete(p.id)
          }
          const finish = (status = 200) => { cleanup(); if (!res.destroyed) { if (status === 200) this.heartbeat(p.id); reply(status, status === 200 ? update() : {}) } }
          const timer = setTimeout(finish, waitTime)
          res.once('close', cleanup)
          this.waiters.set(p.id, finish)
          return
        }
        if (req.url === '/revoke') {
          await this.removePeer(d, p.id); reply(200, {}); this.changed(); return
        }
        const lightweight = body.feedbackOnly === true
        const incoming = lightweight || body.report === undefined ? undefined : received(body.report, p)
        const { more: _, ...acknowledgements } = lightweight ? { ...noReceipts, more: false }
          : await this.receiveMessages(incoming ? { ...p, name: incoming.name } : p, body.exchange)
        if (!lightweight) await this.artifacts.receive(p.id, p.workspaceId, body.artifact)
        const reportChanged = incoming ? await this.recordIncoming(d, p, incoming) : false
        if (body.exchange?.messages?.length || body.feedback || body.artifact) this.activeCatalog()
        const version = this.version(p.id)
        return { lightweight, p, d, acknowledgements, version, reportChanged }
      })
      if (!sync) return
      const feedback = await this.receiveFeedback(sync.p, body.feedback)
      if (sync.lightweight || this.unsentFeedback(sync.p.id)) {
        const sent = await this.serial(async () => {
          if (!(await this.data()).peers.some(x => x.id === sync.p.id && x.state === 'active')) { reply(401, {}); return false }
          const response = await this.packet(sync.p, undefined, noReceipts, this.version(sync.p.id), feedback, true)
          reply(200, response)
          return true
        })
        if (sent && (sync.lightweight ? body.feedback : panelChanged(body, sync.reportChanged))) this.changed()
        return
      }
      const outgoing = await this.localReport(sync.p, sync.d)
      await this.serial(async () => {
        if ((await this.data()).revision !== sync.d.revision) fail('工作间连接已更新')
        const response = await this.packet(sync.p, outgoing, sync.acknowledgements, sync.version, feedback)
        const payload = JSON.stringify(response)
        if (Buffer.byteLength(payload) > LIMIT) fail('工作间上报过大')
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(payload)
        if (response.report) this.sentReportHash.set(sync.p.id, reportHash(response.report))
        this.artifacts.sent(sync.p.id, response.artifact)
        if (panelChanged(body, sync.reportChanged)) this.changed()
      })
    } catch { if (!res.headersSent) reply(400, { error: 'Invalid workspace request' }); req.resume() }
  }
}
