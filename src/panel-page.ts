import type {} from 'orca/frame'
import { el, keyed, row, section, sectionCard, agentLine, attentionCard, cardActions, cardArtifacts, small, mutedText, card, dot, pill, tag, callout, icon, item, check, expansion, skeleton, note,
  bodyText, renderMarkdown, emptyState, heading, toolbar, pageLayer, detailPane, previewFailure, createPanelUI } from './panel-ui'
import type { ProjectArtifactRef } from './protocol'
import { previewArtifact, previewImageUrl, previewableImageTypes, readArtifactBytes, type PreviewFileInfo } from './artifact-preview'
import { artifactKind, artifactKindLabels } from './artifact-kind'
import { artifactTitle, latestTaskArtifacts } from './artifact-versions.mjs'
import { actingMain, backupInCharge, blockedRevision, attention, taskAttention, projectSummary, defaultAgent, agentName, compareAgentActivity, groupedAttention, isProjectShared, isActiveAgent, labels, taskState, scopes, statuses, connectionStates, roles, mainStatus, mainAgentStates, type InstalledAgent } from './model'
import type { Acceptance, AgentSession, Artifact, MainTakeover, Overview, Project, ProjectLead, ProjectWorkspace, WorkspaceBinding } from './model'
import type { ProjectLeadSwitch, SetupPreview, WorkspaceSwitchChoice } from './protocol'
import type { FeedbackItem } from './store'
import type { AgentActivity, AgentsSnapshot, MainAgentActivity } from './model'
import type { DelegatedFeedback, FeedbackTask, LinksSnapshot, SharedReport, Sharing } from './links'

const routes = ['home', 'project', 'task', 'project-settings', 'peer', 'links', 'main', 'connection', 'settings'] as const
type Page = { kind: typeof routes[number]; projectId?: string; id?: string; pid?: string; inboxRow?: string; fromInbox?: boolean }
import { applyDelta, delegatedFeedbackFileBytes, emptySheet, feedbackBatchBytes, feedbackFailure, feedbackFileBytes, feedbackFileCount, feedbackPartBytes, staleCleanupDelta, versionOf, type Attempt, type Delta, type Draft, type FeedbackAttachment, type FeedbackTarget, type InboxRow, type Sheets } from './feedback-drafts'
const root = document.getElementById('panel')!
const req = (name: string, input?: any, timeoutMs?: number): Promise<any> => input === undefined
  ? orca.plugin.request(name as any)
  : orca.plugin.request(name as any, JSON.parse(JSON.stringify(input)), timeoutMs ? { timeoutMs } : undefined)
type PageData = { current: Project | null; task?: FeedbackTask | null; lead?: WorkspaceBinding; leadPanel?: ProjectLead; workspace?: ProjectWorkspace; connection?: any; targets?: any }
type Frame = { key: string; page: Page; form: Record<string, any>; data?: PageData; error?: string; load?: number; opener?: HTMLElement; dirty?: boolean; mounted?: boolean; approvalMode?: string | null }
let frameId = 0
const frameFor = (page: Page): Frame => ({ key: 'page-' + ++frameId, page, form: {} })
const homeFrame = frameFor({ kind: 'home' })
let stack = [homeFrame], active = homeFrame
let page = active.page, form = active.form
let all: Overview, live: AgentsSnapshot = { ok: false, at: 0, agents: [] }, current: Project | null = null
let projectLead: WorkspaceBinding | undefined, projectLeadPanel: ProjectLead | undefined, workspaceTarget: ProjectWorkspace | undefined
let detail: any, targets: any
let opened: Record<string, boolean> = { self: true }, wideInbox = false
const tabsOf: Record<string, string> = {}
let drafts: Record<string, Record<string, Draft>> = {}
let feedbackRequests: Record<string, Attempt> = {}
let sheets: Sheets = {}, sheetRead = 0, draftGeneration = 0, pendingEdits = 0, draftFailure = '', draftsDirty = false, draftsNeedRead = false
let edits: Promise<void> = Promise.resolve()
const draftDebounceMs = 250, searchDebounceMs = 180
const bufferedDrafts = new Map<string, Map<string, Draft>>()
const draftTimers = new Map<string, number>()
let searchRenderTimer = 0
function scheduleSearchRender() {
  clearTimeout(searchRenderTimer)
  searchRenderTimer = window.setTimeout(() => {
    searchRenderTimer = 0
    if (all) render()
  }, searchDebounceMs)
}
function useSheets(next: Sheets) {
  sheets = next
  drafts = Object.fromEntries(Object.entries(next).map(([id, sheet]) => [id, sheet.entries]))
  feedbackRequests = Object.fromEntries(Object.entries(next).flatMap(([id, sheet]) => sheet.attempt ? [[id, sheet.attempt]] : []))
}
async function readSheets() {
  const read = ++sheetRead, generation = draftGeneration, next = await req('panel.feedbackState', {})
  if (read === sheetRead && !pendingEdits && !bufferedDrafts.size && !busy && generation === draftGeneration) useSheets(next)
}
function changeFor(id: string, values: [string, Draft | null | undefined][], attempt?: Attempt | null): Delta {
  const sheet = sheets[id] ?? emptySheet()
  return { projectId: id, items: values.map(([key, value]) => ({ key, version: versionOf(sheet, key), value })),
    ...(attempt !== undefined ? { attempt: { version: versionOf(sheet, 'attempt'), value: attempt } } : {}) }
}
function finishPendingEdit() {
  pendingEdits--
  if (pendingEdits || bufferedDrafts.size || !draftsDirty) return
  const needRead = draftsNeedRead
  draftsDirty = false
  draftsNeedRead = false
  if (needRead && !busy) {
    void readSheets().then(() => { render(); void cleanupStaleDrafts() }).catch(e => { error = e.message; render() })
  } else {
    render()
    void cleanupStaleDrafts()
  }
}
function editChoices(id: string, values: [string, Draft | null][]) {
  const buffered = bufferedDrafts.get(id)
  if (buffered) {
    clearTimeout(draftTimers.get(id))
    draftTimers.delete(id)
    bufferedDrafts.delete(id)
    const incoming = new Set(values.map(([k]) => k))
    const extra = [...buffered.entries()].filter(([k]) => !incoming.has(k))
    if (extra.length) values = [...extra, ...values]
  }
  const existing = sheets[id]?.entries ?? {}
  values = values.filter(([k, v]) => v !== null || Object.hasOwn(existing, k))
  if (!values.length) return
  const previous = feedbackRequests[id]
  if (previous?.input && !previous.rejected) { error = '上次提交还没确认，请先重试核对'; render(); return }
  const change = changeFor(id, values, previous ? null : undefined), generation = ++draftGeneration
  applyDelta(sheets, change); useSheets(sheets); pendingEdits++
  edits = edits.then(async () => {
    const next = await req('panel.feedbackState', { change })
    if (generation === draftGeneration) useSheets(next)
  }).catch(e => { draftFailure = error = '草稿保存失败：' + e.message; render() }).finally(finishPendingEdit)
}
function flushDrafts(projectId?: string) {
  const ids = projectId ? (bufferedDrafts.has(projectId) ? [projectId] : []) : [...bufferedDrafts.keys()]
  for (const id of ids) {
    const buffered = bufferedDrafts.get(id)
    if (!buffered?.size) continue
    editChoices(id, [...buffered.entries()])
  }
}
let cleaningDrafts = false
async function cleanupStaleDrafts() {
  if (!all || all.error || busy || pendingEdits || cleaningDrafts) return
  const projectIds = Object.keys(sheets).filter(projectId =>
    !bufferedDrafts.has(projectId) && !!staleCleanupDelta(sheets, projectId, draft => feedbackDraftState(projectId, draft) === 'stale'))
  if (!projectIds.length) return
  cleaningDrafts = true
  let updated = false
  try {
    for (const projectId of projectIds) {
      if (busy || bufferedDrafts.has(projectId)) continue
      const change = staleCleanupDelta(sheets, projectId, draft => feedbackDraftState(projectId, draft) === 'stale')
      if (!change) continue
      const generation = ++draftGeneration
      applyDelta(sheets, change); useSheets(sheets); updated = true; pendingEdits++
      let failed = false
      const task = edits.then(async () => {
        const next = await req('panel.feedbackState', { change })
        if (generation === draftGeneration) useSheets(next)
      }).catch(() => { failed = true }).finally(finishPendingEdit)
      edits = task
      await task
      if (failed) try { await readSheets() } catch {}
    }
  } finally {
    cleaningDrafts = false
    if (updated) render()
  }
}
async function saveSubmission(change: Delta) {
  ++draftGeneration
  const next = await req('panel.feedbackState', { change })
  useSheets({ ...sheets, [change.projectId]: next[change.projectId] })
}
function clearChoices(id: string) { editChoices(id, Object.keys(choices(id)).map(key => [key, null])) }
const inlineRows = new Map<string, Frame>()
const expandedRows = new Set<string>()
const collapsedInboxGroups = new Set<string>()
const expandedGalleries = new Set<string>()
let error = '', notice = '', busy = false, more = false, nav = 0, refreshSeq = 0
let refreshing: false | 'manual' | 'background' = false
let changesDuringFeedback: Map<string, number> | undefined
let overviewIssue = '', lastOverviewAt = 0
let direction = '', leaving: Frame | undefined, lastInline = '', organizationScroll = 0, trayOpen = false
let toastAction: { label: string; run: () => void } | undefined, toastTimer = 0, toastText = ''
let clickedAction = '', busyAction = ''
const { button, entityChip, artifactRow, input, select, tabButtons, fold, beginRender, returnButton, detailsToggle } = createPanelUI({
  get form() { return form }, get key() { return active.key }, get busy() { return busy }, get busyAction() { return busyAction },
  clicked(id) { clickedAction = id }, markDirty, render
})
let persistChain: Promise<unknown> = Promise.resolve()
const persist = (key: string, value: any) => {
  const copy = structuredClone(value)
  persistChain = persistChain.catch(() => {}).then(() => orca.storage.set(key, copy)).catch(e => {
    if (!error.startsWith('草稿保存失败')) { error = `草稿保存失败：${e.message}`; render() }
  })
}
const remember = () => persist('panel.home', {
  at: Date.now(), ...(railWidth !== undefined && { railWidth }), pages: stack.map(f => f.page), opened, tabs: tabsOf, more, collapsedInboxGroups: [...collapsedInboxGroups],
  inlineInbox: [...expandedRows].flatMap(id => {
    const p = id.startsWith(homeFrame.key + '[') ? inlineRows.get(id)?.page : undefined
    return p?.kind === 'task' ? [p] : []
  })
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { flushDrafts(); if (all) remember() }
  else syncIfStale(2000)
})
window.addEventListener('focus', () => syncIfStale(2000))
const key = (t: string, k: string, id: string) => JSON.stringify([t, k, id])
const draftProjectIds = () => bufferedDrafts.size ? [...new Set([...Object.keys(drafts), ...bufferedDrafts.keys()])] : Object.keys(drafts)
const choices = (id: string) => {
  const base = drafts[id]
  const buffered = bufferedDrafts.get(id)
  if (!buffered?.size) return base ?? {}
  return { ...base, ...Object.fromEntries(buffered) }
}
const peers = () => all.links?.peers ?? []
const peer = () => peers().find(p => p.id === page.id)
const remoteKey = (peerId: string, projectId: string) => JSON.stringify([peerId, projectId])
const isRemote = (projectId?: string) => projectId?.startsWith('[') === true
const computeRemoteProjects = () => peers().flatMap(peer => (peer.report?.projects ?? peer.offlineFeedback ?? [])
  .flatMap(project => project.feedback ? [{ ...project, feedback: project.feedback, peer, key: remoteKey(peer.id, project.id) }] : []))
const remoteProjects = () => renderCache ? (renderCache.remoteProjects ??= computeRemoteProjects()) : computeRemoteProjects()
function remoteSource(key: string, sources = peers()) {
  const [peerId, projectId] = JSON.parse(key), peer = sources.find(p => p.id === peerId)
  const project = (peer?.report?.projects ?? peer?.offlineFeedback)?.find(p => p.id === projectId)
  return { peer, project }
}
const remoteFeedback = (key: string) => remoteSource(key).project?.feedback
function remoteUnavailable(key: string) {
  if (all.linksError) return all.linksError
  const { peer, project } = remoteSource(key)
  if (!peer) return '连接已断开'
  if (peer.status !== 'connected') return `「${peer.name}」离线，暂不能提交`
  return project?.feedback ? '' : '对方未开放此项目的待处理项'
}
const sharesAllProjects = (p: LinksSnapshot['peers'][number]) => p.state === 'active' && p.scope !== 'none' && p.allProjects
type RenderCache = {
  grouped?: ReturnType<typeof groupedAttention>
  pendingByProject?: Map<string, ReturnType<typeof groupedAttention>>
  needs?: AgentsSnapshot['agents']
  needsByProject?: Map<string, AgentsSnapshot['agents']>
  activeAgents?: AgentsSnapshot['agents']
  activeAgentsByProject?: Map<string, AgentsSnapshot['agents']>
  remoteProjects?: ReturnType<typeof computeRemoteProjects>
  inboxAll?: InboxRow[]
  inboxByProject: Map<string, InboxRow[]>
  projectCounts: Map<string, number>
}
let renderCache: RenderCache | undefined
function cachedGroupedAttention() {
  if (!renderCache) return groupedAttention(all.attention)
  if (!renderCache.grouped) {
    renderCache.grouped = groupedAttention(all.attention)
    const map = renderCache.pendingByProject = new Map<string, ReturnType<typeof groupedAttention>>()
    for (const item of renderCache.grouped) {
      let list = map.get(item.projectId)
      if (!list) map.set(item.projectId, list = [])
      list.push(item)
    }
  }
  return renderCache.grouped
}
const pending = (p?: string) => {
  if (!renderCache) return groupedAttention(all.attention).filter(a => !p || a.projectId === p)
  const allGrouped = cachedGroupedAttention()
  return p ? renderCache.pendingByProject!.get(p) ?? [] : allGrouped
}
let visibleProjectIds = new Set<string>()
const needs = () => {
  if (!renderCache) return live.ok ? live.agents.filter(a => a.state === 'need' && visibleProjectIds.has(a.projectId)) : []
  if (!renderCache.needs) {
    renderCache.needs = live.ok ? live.agents.filter(a => a.state === 'need' && visibleProjectIds.has(a.projectId)) : []
    const map = renderCache.needsByProject = new Map<string, AgentsSnapshot['agents']>()
    for (const a of renderCache.needs) {
      let list = map.get(a.projectId)
      if (!list) map.set(a.projectId, list = [])
      list.push(a)
    }
  }
  return renderCache.needs
}
const agentInboxKey = (id: string) => JSON.stringify(['agent', id])
const total = () => inboxRows().length
const projectCount = (id: string) => {
  if (!renderCache) return new Set(pending(id).map(row => row.taskId)).size + needs().filter(a => a.projectId === id).length
  let count = renderCache.projectCounts.get(id)
  if (count === undefined) {
    cachedGroupedAttention(); needs()
    count = new Set(renderCache.pendingByProject!.get(id)?.map(row => row.taskId)).size + (renderCache.needsByProject!.get(id)?.length ?? 0)
    renderCache.projectCounts.set(id, count)
  }
  return count
}
const projectAgents = (id?: string) => {
  if (!renderCache) return live.ok ? live.agents.filter(a => (!id || a.projectId === id) && visibleProjectIds.has(a.projectId) && isActiveAgent(a)) : []
  if (!renderCache.activeAgents) {
    renderCache.activeAgents = live.ok ? live.agents.filter(a => visibleProjectIds.has(a.projectId) && isActiveAgent(a)) : []
    const map = renderCache.activeAgentsByProject = new Map<string, AgentsSnapshot['agents']>()
    for (const a of renderCache.activeAgents) {
      let list = map.get(a.projectId)
      if (!list) map.set(a.projectId, list = [])
      list.push(a)
    }
  }
  return id ? renderCache.activeAgentsByProject!.get(id) ?? [] : renderCache.activeAgents
}
function formatRelativeDiff(diff: number, overDay: () => string) {
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return overDay()
}
const relative = (at?: number | string) => {
  if (!at) return '未知'
  const diff = Date.now() - (typeof at === 'number' ? at : Date.parse(at))
  return Number.isFinite(diff) ? formatRelativeDiff(diff, () => new Date(at).toLocaleString()) : '未知'
}
const pad2 = (n: number) => String(n).padStart(2, '0')
const firstValidTime = (...values: (string | undefined)[]) => values.find(v => !!v && Number.isFinite(Date.parse(v)))
function latestTime(values: (string | undefined)[]): string | undefined {
  let best: string | undefined, bestMs = -Infinity
  for (const v of values) {
    if (!v) continue
    const ms = Date.parse(v)
    if (Number.isFinite(ms) && ms > bestMs) { best = v; bestMs = ms }
  }
  return best
}
type CompactTime = { text: string; full: string; iso: string; ms: number }
function formatCompactTime(at?: string): CompactTime | undefined {
  if (!at) return undefined
  const ms = Date.parse(at)
  if (!Number.isFinite(ms)) return undefined
  const d = new Date(ms), now = new Date()
  const mm = pad2(d.getMonth() + 1), dd = pad2(d.getDate()), hh = pad2(d.getHours()), min = pad2(d.getMinutes())
  const text = d.getFullYear() === now.getFullYear() ? `${mm}-${dd} ${hh}:${min}` : `${d.getFullYear()}-${mm}-${dd} ${hh}:${min}`
  const full = `${d.getFullYear()}-${mm}-${dd} ${hh}:${min}:${pad2(d.getSeconds())}`
  return { text, full, iso: d.toISOString(), ms }
}
const relativeHint = (ms: number) => {
  const diff = Date.now() - ms
  return Number.isFinite(diff) && diff >= 0 ? formatRelativeDiff(diff, () => `${Math.floor(diff / 86_400_000)} 天前`) : ''
}
function submittedTimeEl(at: string | CompactTime | undefined, cls: string, prefix = '') {
  const formatted = typeof at === 'string' ? formatCompactTime(at) : at
  if (!formatted) return null
  const rel = relativeHint(formatted.ms)
  const tip = rel ? `提交于 ${formatted.full}（${rel}）` : `提交于 ${formatted.full}`
  return el('time', { class: `xs muted ${cls}`, datetime: formatted.iso, title: tip }, prefix ? `${prefix}${formatted.text}` : formatted.text)
}
const nodeKey = (n: Node) => n instanceof HTMLElement ? n.dataset.key ?? n.dataset.action ?? (n.id || undefined) : undefined
type PendingAnimation = { node: HTMLElement; entering: boolean; kind: string }
let pendingAnimations: PendingAnimation[] | undefined
function updateChildren(parent: HTMLElement, next: HTMLElement) {
  const old = Array.from(parent.childNodes)
  const move = (parent as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void }).moveBefore
  const keyed = new Map(old.flatMap(n => !(n instanceof HTMLElement && n.dataset.leaving !== undefined) && nodeKey(n) ? [[nodeKey(n), n] as const] : []))
  const loose = old.filter(n => !nodeKey(n))
  const remaining = new Set(old.filter(n => !(n instanceof HTMLElement && n.dataset.leaving !== undefined)))
  // Keep outgoing slots in place until their grid track closes. Moving them
  // behind retained rows would make the rest of the list jump immediately.
  const nextKeys = parent.dataset.animate === 'row' ? new Set(Array.from(next.childNodes, nodeKey)) : null
  let cursor = parent.firstChild
  const queue = pendingAnimations
  const localAnimations: PendingAnimation[] | undefined = queue ? undefined : []
  const pushAnimation = (entry: PendingAnimation) => { (queue ?? localAnimations!).push(entry) }
  for (const incoming of Array.from(next.childNodes)) {
    const k = nodeKey(incoming)
    const match = k ? keyed.get(k) : loose.find(n => remaining.has(n) && n.nodeName === incoming.nodeName)
    const existing = match && remaining.has(match) ? match : undefined
    let n = incoming
    if (existing && existing.nodeName === incoming.nodeName) {
      remaining.delete(existing)
      updateNode(existing, incoming)
      n = existing
    }
    while (nextKeys && cursor && (!nextKeys.has(nodeKey(cursor)) ||
      cursor instanceof HTMLElement && cursor.hasAttribute('data-leaving'))) cursor = cursor.nextSibling
    if (n === cursor) cursor = n.nextSibling
    else if (n.parentNode === parent && move) move.call(parent, n, cursor)
    else parent.insertBefore(n, cursor)
    if (!existing && parent.dataset.animate === 'row' && n instanceof HTMLElement && parent.isConnected) pushAnimation({ node: n, entering: true, kind: 'row' })
  }
  for (const n of remaining) {
    if (parent.dataset.animate !== undefined && !(parent.dataset.animate === 'fade' && next.childElementCount) && n instanceof HTMLElement && parent.isConnected) {
      n.dataset.leaving = ''; n.inert = true; n.setAttribute('aria-hidden', 'true')
      pushAnimation({ node: n, entering: false, kind: parent.dataset.animate })
    } else n.parentNode?.removeChild(n)
  }
  if (localAnimations?.length) flushAnimations(localAnimations)
}
function flushAnimations(list: PendingAnimation[]) {
  if (!list.length) return
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    for (const item of list) if (!item.entering) item.node.remove()
    return
  }
  for (const { node, entering, kind } of list) {
    const full = kind === 'fade' ? { opacity: 1 } : { gridTemplateRows: '1fr', opacity: 1 }
    const empty = kind === 'fade' ? { opacity: 0 } : { gridTemplateRows: '0fr', opacity: 0 }
    const animation = node.animate(entering ? [empty, full] : [full, empty], {
      duration: kind === 'fade' ? 150 : entering ? 200 : 180, fill: entering ? 'none' : 'forwards',
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)'
    })
    if (!entering) animation.onfinish = animation.oncancel = () => node.remove()
  }
}
function updateNode(old: Node, next: Node) {
  if (!(old instanceof HTMLElement) || !(next instanceof HTMLElement)) {
    if (!old.isEqualNode(next)) old.nodeValue = next.nodeValue
    return
  }
  for (const { name } of Array.from(old.attributes)) if (name !== 'data-navigating' && !(name === 'open' && old instanceof HTMLDetailsElement) && !next.hasAttribute(name)) old.removeAttribute(name)
  for (const { name, value } of Array.from(next.attributes)) if (old.getAttribute(name) !== value) old.setAttribute(name, value)
  for (const event of ['onclick', 'onchange', 'oninput', 'onblur', 'onkeydown', 'oncontextmenu', 'onpaste', 'ondragover', 'ondrop', 'onload', 'onerror'] as const) (old as any)[event] = next[event]
  if (next.dataset.skip !== undefined) return
  updateChildren(old, next)
  if (old instanceof HTMLInputElement && next instanceof HTMLInputElement) {
    if (old.checked !== next.checked) old.checked = next.checked
    if (old.indeterminate !== next.indeterminate) old.indeterminate = next.indeterminate
  }
  if ('value' in old && 'value' in next && old.value !== next.value && old !== document.activeElement) old.value = next.value
}
function agentSelect(list: InstalledAgent[], label = 'Agent', saved?: string) {
  const options = Object.fromEntries(list.map(a => [a.id, a.name]))
  if (!Object.hasOwn(options, form[label])) form[label] = saved === undefined ? defaultAgent(list) : Object.hasOwn(options, saved) ? saved : ''
  return select(label, options, form[label], saved === undefined ? undefined : () => render(),
    !form[label] && saved ? `${agentName(saved)} 已不可用，请选择` : undefined)
}
const catalogIssue = (list?: InstalledAgent[] | null) => list === null ? '无法读取 Orca 代理列表，请刷新重试' : '当前工作区没有可用代理'
const tabOf = (id: string, count = inboxRows(id).length) => tabsOf[id] ?? (count ? 'inbox' : 'tasks')
type ProjectTab = { count: number; body: () => any }
function projectTabs(projectId: string, views: Partial<Record<'inbox' | 'tasks' | 'artifacts', ProjectTab>>) {
  const names = { inbox: '待处理', tasks: '任务', artifacts: '成果' }
  const entries = Object.entries(views) as [keyof typeof names, ProjectTab][]
  const [selected, view] = entries.find(([id]) => id === tabOf(projectId, views.inbox?.count ?? 0)) ?? entries[0]
  return [tabButtons('项目页面', entries.map(([id, { count }]) => ({ id, name: names[id], count })), selected, id => { flushDrafts(); closeArtifactMenu(); tabsOf[projectId] = id; remember(); render() }),
    el('div', { role: 'tabpanel', id: active.key + '-tab', class: 'stack g3 fade', 'data-key': selected }, view.body())]
}
function clearToast() {
  clearTimeout(toastTimer)
  error = ''; notice = ''; toastText = ''; toastAction = undefined
}
function dismiss() { clearToast(); render() }
async function act(work: () => Promise<void>, completionNotice = true) {
  if (busy) return
  busy = true; busyAction = clickedAction; dismiss()
  try {
    await work()
    if (completionNotice && !notice && !error) notice = '已完成'
  } catch (e) { error = e instanceof Error ? e.message : '未完成，请刷新核对；不要重复发送' }
  finally {
    busy = false; busyAction = ''; render()
  }
}
function useFrame(f: Frame) {
  if (active !== f) closeArtifactMenu()
  active = f; page = f.page; form = f.form
  current = f.data?.current ?? null; projectLead = f.data?.lead; projectLeadPanel = f.data?.leadPanel
  workspaceTarget = f.data?.workspace; detail = f.data?.connection; targets = f.data?.targets
}
async function loadPage(f = active, taskReads?: Map<string, Promise<FeedbackTask | null>>) {
  const p = f.page, request = (f.load ?? 0) + 1, overview = all
  f.load = request
  try {
    const local = p.projectId && !isRemote(p.projectId)
    let taskRead
    if (local && p.kind === 'task' && p.inboxRow) {
      const key = JSON.stringify([p.projectId, p.id])
      taskRead = taskReads?.get(key) ?? req('project.task', { projectId: p.projectId, taskId: p.id })
      taskReads?.set(key, taskRead)
    }
    const [task, snapshot, connection, sessions, leadPanel] = await Promise.all([
      taskRead, local && !taskRead ? req('project.read', { projectId: p.projectId }) : null,
      p.kind === 'connection' && p.id ? req('workspace.connections', { operation: 'read', connectionId: p.id, includeApprovalMode: false }) : null,
      p.kind === 'main' ? req('workspace.agent.targets', { workspace: f.form['工作区'] }) : null,
      (p.kind === 'project-settings' || p.kind === 'project' && local && f.form.leadPicker) && p.projectId ? req('project.lead', { projectId: p.projectId }) : undefined
    ])
    if (request !== f.load) return
    if (local && overview && overview === all && !all.error) {
      const project: Project | undefined = snapshot?.project
      const observed = all.projects.find(project => project.ref.id === p.projectId)
      if (project && !snapshot.runtimeError && observed && project.revision > observed.revision) updateFeedbackOverview(project)
      if (taskRead && observed) {
        const previous = all.attention.filter(item => item.projectId === p.projectId && item.taskId === p.id)
        const items = task ? taskAttention(p.projectId!, task) : []
        if (JSON.stringify(previous) !== JSON.stringify(items)) {
          all.attention = all.attention.filter(item => item.projectId !== p.projectId || item.taskId !== p.id).concat(items)
          if (!taskReads) await refreshOverview()
          if (request !== f.load) return
        }
      }
    }
    if (sessions) f.form['工作区'] = sessions.agentWorkspace
    f.data = { current: snapshot?.project ?? null, task, lead: snapshot?.lead, workspace: snapshot?.workspaceTarget, connection, targets: sessions, leadPanel }
    f.error = undefined
    if (connection?.a2a && f.approvalMode === undefined) {
      f.approvalMode = null
      void req('workspace.hermesApprovalMode').then(mode => { f.approvalMode = mode }, () => { f.approvalMode = '暂时无法读取' })
        .finally(() => { if (f === active) render() })
    }
    if (f === active) useFrame(f)
  } catch (e) {
    if (request !== f.load) return
    f.error = (e as Error).message
  }
}
function animatePage(dir: string, prior?: Frame) {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches
  direction = reduce ? '' : dir
  leaving = reduce ? undefined : prior
  render()
  if (reduce) return
  setTimeout(() => {
    if (leaving === prior && direction === dir) { leaving = undefined; direction = ''; render() }
  }, 180)
}
function focusHeading() {
  root.querySelector<HTMLElement>(wideInbox && active !== homeFrame ? '.pane-top [data-heading]' : '.top [data-heading]')?.focus({ preventScroll: true })
}
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function go(next: Page, reset = false, keyboard = false) {
  flushDrafts()
  const n = ++nav
  if (!reset && JSON.stringify(page) === JSON.stringify(next)) return
  const prior = active, opener = document.activeElement as HTMLElement | null
  const f = reset && next.kind === 'home' ? homeFrame : frameFor(next)
  f.opener = opener ?? undefined
  const ready = loadPage(f)
  if (next.kind === 'project' && Date.now() - live.at >= 60_000) loadAgents(false)
  opener?.setAttribute('data-navigating', '')
  if (!next.inboxRow && !settingsDetail(next)) await Promise.race([ready, wait(150)])
  opener?.removeAttribute('data-navigating')
  if (n !== nav) return
  const fromHome = Boolean(opener?.closest('.home-layer')) || prior === homeFrame
  if (prior === homeFrame) organizationScroll = root.querySelector<HTMLElement>('.home-layer')?.scrollTop ?? 0
  if (reset || fromHome) stack = [homeFrame]
  if (f !== homeFrame) {
    if (stack.length >= 3) stack.pop()
    stack.push(f)
  }
  useFrame(f); remember()
  animatePage(f === homeFrame && wideInbox ? 'fade' : wideInbox && fromHome ? 'up' : 'fwd', prior !== f ? prior : undefined)
  if (!keyboard) focusHeading()
  await ready
  if (n === nav) render()
}
function markDirty() { active.dirty = true }
function markSaved() { active.dirty = false }
function back(toHome = false, preserveToast = false) {
  flushDrafts()
  ++nav
  if (active === homeFrame) return
  const previous = active, keep = toHome ? 1 : stack.length - 1
  const removed = stack.splice(keep)
  useFrame(stack.at(-1)!)
  if (!preserveToast) clearToast()
  remember(); animatePage(wideInbox && active === homeFrame ? 'fade' : 'back', previous)
  if (wideInbox && active === homeFrame) {
    const layer = root.querySelector<HTMLElement>('.home-layer')
    if (layer) layer.scrollTop = organizationScroll
  }
  const opener = removed[0]?.opener
  if (opener?.isConnected && !opener.closest('[inert]')) opener.focus({ preventScroll: true })
  else focusHeading()
  const restored = active
  if (previous.dirty && !preserveToast) {
    notice = `「${titleOf(previous)}」的改动还没保存`
    toastAction = { label: '继续编辑', run: () => {
      if (active !== restored) return
      clearToast(); stack.push(...removed); useFrame(previous); remember(); animatePage('fwd', restored); focusHeading()
    } }
    render()
  }
  void loadPage(restored).then(() => { if (active === restored) render() })
}
async function readOverview(seq: number, manual = false) {
  if (!manual) refreshing = 'background'
  for (const delay of [0, 400, 1200]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay))
    if (seq !== refreshSeq) return false
    try {
      const next: Overview = await req('workspace.overview')
      if (seq !== refreshSeq) return false
      const prevPeers = new Map((all?.links?.peers ?? []).map(p => [p.id, p.status]))
      pruneRemoteFeedbackLinks(next.links)
      all = next
      for (const p of next.links?.peers ?? []) {
        if (p.status === 'connected' && prevPeers.get(p.id) !== 'connected') clearInlineImageErrors(p.id)
      }
      visibleProjectIds = new Set(next.projects.map(p => p.ref.id))
      overviewIssue = ''
      lastOverviewAt = Date.now()
      return true
    } catch (e) {
      if (seq !== refreshSeq) return false
      if (manual) { overviewIssue = `总览刷新失败：${(e as Error).message}`; return false }
    }
  }
  overviewIssue = all ? '总览暂时无法更新，当前显示上次的内容' : '总览暂时无法读取'
  return false
}
async function refreshOverview() {
  const seq = ++refreshSeq
  const updated = await readOverview(seq)
  if (seq === refreshSeq) { refreshing = false; render(); if (updated) void reconcileFeedback() }
}
let readingAgents: Promise<void> | undefined
let agentsChangedWhileReading = false
const agentsReloadThrottleMs = 250
let agentsPageReloadTimer = 0
let agentsPageReloading = false
let agentsPageReloadPending = false
let agentsPageReloadFrame: Frame | undefined
function shouldReloadOnAgentsChanged(f = active) {
  if (f.page.kind === 'project-settings') return true
  if (f.page.kind === 'project') return !!f.data?.lead?.session
  return false
}
function scheduleAgentsPageReload() {
  const target = active
  if (!all || !shouldReloadOnAgentsChanged(target)) return
  if (agentsPageReloading) { agentsPageReloadPending = true; return }
  if (agentsPageReloadTimer && agentsPageReloadFrame === target) return
  clearTimeout(agentsPageReloadTimer)
  agentsPageReloadFrame = target
  agentsPageReloadTimer = window.setTimeout(() => {
    agentsPageReloadTimer = 0
    agentsPageReloadFrame = undefined
    if (!all || active !== target || !shouldReloadOnAgentsChanged(target)) return
    agentsPageReloading = true
    agentsPageReloadPending = false
    void loadPage(target).then(() => {
      if (active === target) render()
    }).finally(() => {
      agentsPageReloading = false
      if (agentsPageReloadPending) {
        agentsPageReloadPending = false
        scheduleAgentsPageReload()
      }
    })
  }, agentsReloadThrottleMs)
}
function loadAgents(force: boolean) {
  if (readingAgents) return
  const prevOk = live.ok
  readingAgents = req('workspace.agents', { refresh: force }, 15_000)
    .then(agents => {
      live = agents
      if (!prevOk && live.ok && active.page.kind === 'project' && active.data?.lead?.session?.online === 'unknown') {
        scheduleAgentsPageReload()
      }
    }, () => { live = { ok: false, at: Date.now(), agents: [] } })
    .finally(() => {
      readingAgents = undefined
      if (all) render()
      if (agentsChangedWhileReading) { agentsChangedWhileReading = false; loadAgents(false) }
    })
}
let queuedProjects: Set<string> | undefined, readingChanges = false
function syncIfStale(minAgeMs: number) {
  if ((!all && !overviewIssue) || document.hidden || busy || refreshing || readingChanges || changesDuringFeedback) return
  if (pendingEdits || bufferedDrafts.size || (!overviewIssue && Date.now() - lastOverviewAt < minAgeMs)) return
  if (root.clientWidth) refreshChanged([''])
}
function refreshChanged(projectIds: Iterable<string> = []) {
  queuedProjects ??= new Set()
  for (const id of projectIds) queuedProjects.add(id)
  if (readingChanges) return
  readingChanges = true
  void Promise.resolve().then(async () => {
    while (queuedProjects) {
      const ids = queuedProjects
      queuedProjects = undefined
      await refresh(false, ids)
    }
  }).finally(() => { readingChanges = false })
}
async function refresh(forceAgents = false, projectIds?: ReadonlySet<string>) {
  const n = ++refreshSeq
  if (forceAgents) {
    refreshing = 'manual'
    clearInlineImageErrors()
    if (active.approvalMode !== null) active.approvalMode = undefined
    render()
  }
  try {
    if (forceAgents) flushDrafts()
    if (forceAgents && !pendingEdits && !busy) { await readSheets(); draftFailure = '' }
    if (!projectIds) loadAgents(forceAgents)
    if (!await readOverview(n, forceAgents) || n !== refreshSeq) return
    opened = Object.fromEntries(Object.entries(opened).filter(([id]) => id === 'self' || peers().some(p => p.id === id)))
    if (settingsDetail(page)) render()
    const shown = new Set(inboxRows().map(r => r.id))
    for (const [id, f] of inlineRows) if (f !== active && !shown.has(f.page.inboxRow!)) {
      inlineRows.delete(id); expandedRows.delete(id); if (lastInline === id) lastInline = ''
    }
    const visible = active === homeFrame && !wideInbox
    const read = new Map<string, Promise<FeedbackTask | null>>()
    const details = visible ? [...inlineRows].filter(([id, f]) => id.startsWith(active.key + '[') && expandedRows.has(id) && f.page.projectId && !isRemote(f.page.projectId)) : []
    const reload = (f: Frame) => !projectIds || projectIds.has('') || (f.page.projectId && projectIds.has(f.page.projectId))
    await Promise.all([active, ...details.map(([, f]) => f)].filter(reload).map(f => loadPage(f, read)))
  } catch (e) { if (n === refreshSeq) error = `读取失败：${(e as Error).message}` }
  finally {
    if (n === refreshSeq) { refreshing = false; render(); void reconcileFeedback() }
  }
}
function matchesFeedbackVersion(draft: Draft, item: { itemRevision?: number; fingerprint?: string; signature?: string; presentationRevision?: number } | undefined, reviewTotal?: number) {
  if (!item) return false
  if (draft.kind === 'decision') return draft.signature === item.signature && draft.presentationRevision === item.presentationRevision
  return draft.itemRevision !== undefined && draft.itemRevision === item.itemRevision && (draft.kind === 'blocked' ||
    draft.fingerprint === item.fingerprint && (draft.reviewTotal === undefined || draft.reviewTotal === reviewTotal))
}
function validDraft(task: FeedbackTask | undefined, draft: Draft, remote: boolean) {
  if (!task || task.phase === 'paused') return false
  if (draft.kind === 'blocked') return draft.itemId === task.id && matchesFeedbackVersion(draft, { itemRevision: remote ? task.blockedRevision : blockedRevision(task) })
  if (draft.kind === 'acceptance') {
    const items = pendingAcceptances(task), item = items.find(a => a.id === draft.itemId)
    return !!item && matchesFeedbackVersion(draft, { itemRevision: item.revision, fingerprint: item.fingerprint }, items.length)
  }
  const item = task.decisions.find(d => d.id === draft.itemId)
  return !!item && item.answer === undefined && matchesFeedbackVersion(draft, { signature: JSON.stringify([item.question, item.options]), presentationRevision: item.presentationRevision })
}
const pendingAcceptances = (task?: FeedbackTask) => task?.phase === 'ready' ? task.acceptance.filter(a => a.status === 'pending') : []
function feedbackDraftState(projectId: string, draft: Draft, links = all.links): 'selected' | 'stale' | 'unavailable' {
  if (isRemote(projectId)) {
    if (!links) return 'unavailable'
    const { peer, project } = remoteSource(projectId, links.peers)
    if (!peer) return 'stale'
    if (peer.status !== 'connected' || !peer.report) return 'unavailable'
    if (!project?.feedback) return project && peer.report.feedbackTruncated ? 'unavailable' : 'stale'
    return validDraft(project.feedback.tasks.find(t => t.id === draft.taskId), draft, true) ? 'selected' : 'stale'
  }
  if (all.error) return 'unavailable'
  const kind = draft.kind === 'acceptance' ? 'review' : draft.kind
  const items = all.attention.filter(item => item.projectId === projectId && item.taskId === draft.taskId && item.kind === kind)
  const item = items.find(item => item.itemId === draft.itemId)
  return item?.kind !== 'rework' && matchesFeedbackVersion(draft, item, items.length) ? 'selected' : 'stale'
}
function openAttempt(id: string) {
  const attempt = feedbackRequests[id]
  return attempt?.input && !attempt.rejected ? attempt : undefined
}
function attemptUnavailable(id: string) {
  if (!isRemote(id)) return ''
  const unavailable = remoteUnavailable(id)
  return unavailable || (remoteSource(id).peer?.report ? '' : '正在等待对方同步')
}
const selectedChoices = (id: string, row?: InboxRow) => openAttempt(id) ? [] : Object.entries(choices(id)).filter(([, draft]) =>
  (!row || matchesRow(draft, row)) && feedbackDraftState(id, draft) === 'selected')
const attemptChoices = (id: string, attempt: Attempt) => attempt.keys.map(key => [key, choices(id)[key]] as [string, Draft])
const draftIdentity = (d: Draft) => key(d.taskId, d.kind, d.itemId)
const matchingChoice = (entries: [string, Draft][], draft: Draft, match: (saved: Draft) => boolean) =>
  entries.find(([, saved]) => draftIdentity(saved) === draftIdentity(draft) && match(saved))
const acceptanceDraft = (taskId: string, a: Pick<Acceptance, 'id' | 'revision' | 'fingerprint' | 'title'>): Draft =>
  ({ taskId, kind: 'acceptance', itemId: a.id, itemRevision: a.revision, fingerprint: a.fingerprint, signature: a.fingerprint, title: a.title })
async function digest(value: string | ArrayBuffer) {
  const bytes = await crypto.subtle.digest('SHA-256', typeof value === 'string' ? new TextEncoder().encode(value) : value)
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')
}
function feedbackItems(drafts: Draft[]): Promise<FeedbackItem[]> {
  return Promise.all(drafts.map(async d => ({
    taskId: d.taskId, kind: d.kind, itemId: d.itemId, itemRevision: d.kind === 'decision' && !d.attachments?.length ? undefined : d.itemRevision,
    reviewTotal: d.reviewTotal, result: d.result, note: d.note, answer: d.answer,
    fingerprint: d.kind === 'decision' ? await digest(d.signature) : d.fingerprint, attachments: d.attachments,
    ...(d.attachments?.length && d.kind === 'decision' && d.presentationRevision !== undefined && { presentationRevision: d.presentationRevision })
  })))
}
function resolveChoiceUpdates(projectId: string, items: Draft[]): [string, Draft | null][] {
  const entries = Object.entries(choices(projectId))
  return items.flatMap((item): [string, Draft | null][] => {
    const base = draftIdentity(item)
    const saved = matchingChoice(entries, item, old => matchesFeedbackVersion(old, item, item.reviewTotal) ||
      matchesFeedbackVersion(old, item, old.reviewTotal) && feedbackDraftState(projectId, old) === 'selected')
    if (saved) return [[saved[0], item]]
    const stale = entries.filter(([k, old]) => k !== base && draftIdentity(old) === base).map(([k]): [string, null] => [k, null])
    return [...stale, [base, item]]
  })
}
function choose(projectId: string, ...items: Draft[]) {
  editChoices(projectId, resolveChoiceUpdates(projectId, items))
}
function chooseBuffered(projectId: string, item: Draft, forceRender = false) {
  const previous = feedbackRequests[projectId]
  if (previous?.input && !previous.rejected) { error = '上次提交还没确认，请先重试核对'; render(); return }
  const updates = resolveChoiceUpdates(projectId, [item])
  if (previous || updates.length !== 1 || updates[0][1] === null) {
    editChoices(projectId, updates)
    render()
    return
  }
  const [entryKey, next] = updates[0] as [string, Draft]
  const old = choices(projectId)[entryKey]
  let map = bufferedDrafts.get(projectId)
  if (!map) bufferedDrafts.set(projectId, map = new Map())
  map.set(entryKey, next)
  clearTimeout(draftTimers.get(projectId))
  draftTimers.set(projectId, window.setTimeout(() => {
    draftTimers.delete(projectId)
    flushDrafts(projectId)
  }, draftDebounceMs))
  if (forceRender || !old || missingFeedbackField(old) !== missingFeedbackField(next)) render()
}
function choosePasses(projectId: string, items: Draft[]) {
  const selected = selectedChoices(projectId)
  choose(projectId, ...items.map(item => {
    const saved = matchingChoice(selected, item, d => matchesFeedbackVersion(d, item, item.reviewTotal))?.[1]
    return saved
      ? { ...item, note: saved?.result === 'passed' ? saved.note : undefined, attachments: saved?.attachments } : item
  }))
}
function removeChoice(projectId: string, itemKey: string) {
  editChoices(projectId, [[itemKey, null]]); render()
}
function activityStyle(activity: { state: string; since?: number }) {
  const state = activity.state
  if (state === 'need' || state === 'work') return { label: (state === 'need' ? '等你' : '工作中') + ' · ' + relative(activity.since) + '开始', tone: state }
  return { label: state === 'offline' ? '离线' : state === 'idle' ? '待命' : '未知', tone: '' }
}
function agentRow(a: AgentActivity, projectName?: string) {
  const name = agentName(a.agent), title = a.title?.trim()
  const generic = !title || title === '会话'
  const line = agentLine(generic ? name + ' 会话' : title, generic ? relative(a.since) : name + ' · ' + relative(a.since),
    a.state, a.state === 'need' ? '等你' : '工作中')
  const context = [projectName, a.taskTitle !== a.title && a.taskTitle].filter(Boolean).join(' · ')
  return projectName ? el('article', { class: 'aitem', 'data-st': a.state }, line,
    el('span', { class: 'muted trunc', title: context }, context)) : line
}
function agentColumns<T extends AgentActivity>(list: T[], projectName: (a: T) => string) {
  return el('div', { class: 'agent-columns' }, [['need', '需要你'], ['work', '工作中']].map(([state, label]) => {
    const agents = list.filter(a => a.state === state).sort(compareAgentActivity)
    return el('section', { class: 'acol', 'aria-label': label }, row(el('h2', { class: 'h2' }, label), tag(String(agents.length))), agents.map(a => agentRow(a, projectName(a))), !agents.length ? emptyState('暂无') : null)
  }))
}
const agentStatusText = () => live.at || !readingAgents ? 'agent 状态暂时读不到' : '正在读取 agent 状态…'
function openAgent(agent: AgentsSnapshot['agents'][number]) {
  return act(async () => {
    try {
      const result = await req('workspace.agent.open', { id: agent.id })
      notice = result.focusedTerminal ? '已打开会话' : '已打开工作区，请选择会话后回答'
    } catch (e) { await refresh(true); throw e }
  })
}
function projectCard(p: { id: string; name: string; count: number; agents?: AgentActivity[]; note?: string; summary?: string }, open: () => void) {
  const agents = [...(p.agents ?? [])].sort(compareAgentActivity).slice(0, 3)
  return el('article', { class: 'pcard', 'data-project': p.id, 'data-key': p.id },
    el('button', { type: 'button', class: 'pcard-h', title: p.name, 'aria-label': p.name, 'aria-description': p.summary ?? (p.count ? `待处理 ${p.count}` : undefined), onclick: open }, el('span', { class: 'name grow trunc' }, p.name), pill(p.count), p.summary ? bodyText(p.summary) : null, icon('chevron')),
    agents.length || p.note ? el('div', { class: 'pcard-b' }, agents.map(a => agentRow(a)), p.note ? bodyText(p.note) : null) : null)
}
function localMainStyle(session: AgentSession | undefined) {
  const status = mainStatus(session, live)
  if (status.state !== 'unknown') return activityStyle(status)
  const online = session?.online
  return { label: online && online !== 'unknown' ? mainAgentStates[online] : live.at ? '状态暂时无法读取' : '正在获取状态', tone: online === 'online' ? 'ok' : '' }
}
function mainAgentInfo(agent: MainAgentActivity | null | undefined, bound = !!agent, style?: ReturnType<typeof activityStyle>) {
  const { label, tone } = style ?? activityStyle(agent?.activity ?? { state: agent?.online === 'offline' ? 'offline' : 'unknown' })
  const title = agent ? [agentName(agent.agent), agent.title, label].filter(Boolean).join(' · ') : bound ? '已绑定' : '未绑定'
  return { title, tone }
}
function botStatus(bot: WorkspaceBinding['bot']) {
  if (!bot) return ''
  return [bot.name || bot.id, bot.agent ? agentName(bot.agent) : 'bot 状态未知', bot.paused && '已暂停', bot.reason,
    bot.recoveryAt ? '预计恢复 ' + new Date(bot.recoveryAt).toLocaleString() : bot.reason?.includes('额度') ? '恢复时间未知' : '', bot.result].filter(Boolean).join(' · ')
}
function mainAgentLine(agent: MainAgentActivity | null | undefined, open?: () => void, bound = !!agent, showLabel = true) {
  const active = open ? actingMain(all.workspace) : undefined
  const { title: primary, tone } = mainAgentInfo(active ?? agent, bound, open ? localMainStyle(active) : undefined)
  const title = [primary, open && all.workspace.backup && backupDescription(all.workspace), open && botStatus(all.workspace.bot)].filter(Boolean).join(' · ')
  return el(open ? 'button' : 'div', { class: 'lead', type: open ? 'button' : undefined, 'aria-label': open ? showLabel ? '主 agent' : '管理主 agent' : undefined, onclick: open }, dot(tone), showLabel ? el('span', { class: 't' }, '主 agent') : null, el('span', { class: 'grow any', title }, title), open ? icon('chevron') : null)
}
const activityNote = (activity: SharedReport['projects'][number]['activity']) => activity === null ? 'agent 状态读不到' : activity?.truncated ? 'agent 未全部列出' : undefined
function ownProjects() {
  const projects = all.projects.filter(p => !homeFrame.form['找项目'] || p.ref.name.toLowerCase().includes(homeFrame.form['找项目'].toLowerCase()))
  const cardFor = (p: Overview['projects'][number]) => projectCard({ ...p.ref, count: projectCount(p.ref.id), agents: projectAgents(p.ref.id) }, () => { void go({ kind: 'project', projectId: p.ref.id }) })
  return [all.projects.length > 12 ? input('找项目', '', 'search', scheduleSearchRender, '输入项目名', homeFrame.form) : null, ...(all.machines ?? [{ id: 'local', name: '', role: 'host' }]).map(m => {
    const list = projects.filter(p => p.ref.hostId === m.id), active = list.filter(p => Object.values(p.counts).some(Boolean) || projectAgents(p.ref.id).length), idle = list.filter(p => !active.includes(p))
    return el('div', { class: 'stack g2' }, (all.machines?.length ?? 0) > 1 ? bodyText(`${m.role === 'host' ? '主机' : '电脑'} · ${m.name}`) : null, el('div', { class: 'cards' }, active.sort((a, b) => projectCount(b.ref.id) - projectCount(a.ref.id)).map(cardFor)), idle.length ? fold('idle-' + m.id, `还没有任务的项目 ${idle.length} 个`, () => el('div', { class: 'cards' }, idle.map(cardFor)), { defaultOpen: !!homeFrame.form['找项目'] }) : null)
  }), !all.projects.length ? emptyState('还没有项目，在 Orca 中添加项目后会显示在这里。') : null]
}
const connectionTone = (state: string) => state === 'connected' ? 'ok' : state === 'error' ? 'bad'
  : state === 'pending' ? 'need' : state === 'connecting' ? 'work' : ''
function connectionChips(compact = false) {
  return all.connections?.map(c => keyed(entityChip(c.name, () => go({ kind: 'connection', id: c.id }),
    connectionTone(c.state), c.state === 'error' ? '异常' : c.state === 'off' ? '停用' : connectionStates[c.state], compact), c.id))
}
function workspaceNode(p?: LinksSnapshot['peers'][number]) {
  const id = p?.id ?? 'self', open = opened[id] ?? false, active = !p || p.status === 'connected', report = active ? p?.report : null
  const flagged = p?.relation === 'below' && report?.scope === 'details' && report.projects.some(pr => pr.tasks?.some(t => t.phase === 'blocked'))
  const body = !p ? [fold('all-agents', '全部 agent', () => live.ok
    ? agentColumns(projectAgents(), a => all.projects.find(p => p.ref.id === a.projectId)?.ref.name || '其他项目')
    : null, { asButton: true }),
    mainAgentLine(all.workspace.session, () => { void go({ kind: 'main' }) }, !!all.workspace.runId),
    el('div', { class: 'under' }, !all.connectionsError ? row(el('span', { class: 'muted' }, '外部连接'), connectionChips(true),
      button('+ 添加', () => go({ kind: 'connection' }), 'sm', false, '添加连接')) : null, ownProjects())]
    : [row(button('连接设置', () => go({ kind: 'peer', id }), 'sm')),
      report?.scope === 'details' ? mainAgentLine(report.mainAgent) : report?.scope === 'summary' ? bodyText('仅开放项目摘要') : null,
      section('项目', !active ? emptyState('未知') : !report?.projects.length ? emptyState('对方没有向你开放项目') : el('div', { class: 'cards' }, report.projects.map(pr => {
        const agents = pr.activity?.agents.filter(isActiveAgent)
        const count = report.scope === 'details' ? pr.pending + (agents?.filter(a => a.state === 'need').length ?? 0) : 0
        const summary = report.scope === 'summary' ? pr.counts.working ? `在做 ${pr.counts.working}` : pr.counts.review ? '等对方验收' : '项目进展' : undefined
        return projectCard({ id: pr.id, name: pr.name, count, agents, note: activityNote(pr.activity), summary }, () => { void go({ kind: 'project', id, pid: pr.id }) })
      })))]
  return el('article', { class: `wsr ${p ? '' : 'me'}`, 'data-workspace': id, 'data-key': id }, el('div', { class: 'wsr-top' },
    el('button', { type: 'button', class: 'wsr-h', 'aria-expanded': String(open), 'aria-controls': `workspace-${id}`, title: p ? `${p.name} · ${p.relation ? { above: '你标的上级', below: '你标的下级', peer: '你标的平级' }[p.relation] : '还没标关系'}` : '我的工作间', onclick: () => { opened[id] = !open; remember(); render() } },
      p ? dot(connectionTone(p.status)) : null, flagged ? dot('bad flag', '有受阻的任务') : null,
      el('span', { class: 'name trunc' }, p?.name ?? all.links?.name ?? '我的工作间'),
      p ? el('span', { class: 'sum any' }, active ? '已连接 · ' + relative(p.receivedAt) + '同步' : '离线 · 最后同步 ' + relative(p.lastSyncAt)) : tag('本机', 'solid'),
      icon('chevron', 'turn')),
    p && !p.relation ? button('标关系', () => go({ kind: 'peer', id }), 'sm') : null), expansion(open, open || id in opened ? el('div', { class: 'wsr-b', id: `workspace-${id}`, 'data-skip': open ? undefined : '' }, open ? body : null) : null))
}

const inboxProjectName = (id: string, includeWorkspace = true) => {
  if (isRemote(id)) {
    const { peer, project } = remoteSource(id)
    return [project?.name ?? '对方项目', includeWorkspace && peer?.name].filter(Boolean).join(' · ')
  }
  return all.projects.find(p => p.ref.id === id)?.ref.name ?? all.hidden?.find(p => p.id === id)?.name ?? id
}
// Remote project keys already include the peer ID. Keep the row stable when
// one of several kinds of work clears, including across restore and retry.
const inboxKey = (projectId: string, taskId: string) => JSON.stringify([projectId, taskId, 'task'])
const finishing = new Map<string, { row: InboxRow; index: number }>()
function matchesRow(d: Draft, row: InboxRow) {
  return row.kind !== 'agent' && d.taskId === row.taskId
}
type DisplayRow = InboxRow & { details?: string[]; combined?: string }
function rowStatus(row: DisplayRow): string {
  return row.combined ?? (row.kind === 'review' ? `${row.count} 项成果` : row.kind === 'decision' ? '待决定' : row.replied ? '已答复，等项目处理' : '受阻')
}
function combineTaskRows(rows: DisplayRow[]) {
  const grouped = new Map<string, DisplayRow>()
  for (const row of rows) {
    const prior = grouped.get(row.id)
    if (!prior) { grouped.set(row.id, row); continue }
    // Only pure reviews can be selected for quick approval.
    const kind = prior.kind === 'decision' || row.kind === 'decision' ? 'decision' : 'blocked'
    grouped.set(row.id, { ...prior, kind, combined: rowStatus(prior) + ' · ' + rowStatus(row),
      ...(prior.details && { details: prior.details.concat(row.details ?? []) }),
      ...(row.submittedAt && { submittedAt: latestTime([prior.submittedAt, row.submittedAt]) }) })
  }
  return [...grouped.values()]
}
function computeInboxRows(projectId?: string): InboxRow[] {
  const entries: InboxRow[] = [
    ...(projectId ? (renderCache ? (needs(), renderCache.needsByProject!.get(projectId) ?? []) : needs().filter(a => a.projectId === projectId)) : needs())
      .map(a => ({ id: agentInboxKey(a.id), kind: 'agent' as const, title: a.title, agent: a, projectId: a.projectId })),
    ...pending(projectId).map(a => ({ ...a, id: inboxKey(a.projectId, a.taskId) }))
  ]
  for (const p of remoteProjects().filter(p => !projectId || p.key === projectId)) {
    const projectUpdatedAt = 'updatedAt' in p && typeof p.updatedAt === 'string' && p.updatedAt ? p.updatedAt : undefined
    for (const t of p.feedback.tasks) for (const [kind, count] of [
      ['decision', t.decisions.length], ['review', t.acceptance.length], ['blocked', Number(t.blockedRevision !== undefined)]
    ] as const) if (count) {
      const submittedAt = firstValidTime(
        kind === 'decision' ? latestTime(t.decisions.map(d => d.presentedAt))
          : kind === 'review' ? latestTime(t.acceptance.map(a => a.submittedAt)) : undefined,
        t.submittedAt, t.updatedAt, projectUpdatedAt
      )
      entries.push({ id: inboxKey(p.key, t.id), title: t.title, projectId: p.key, taskId: t.id, kind, count, replied: kind === 'blocked' && t.blockedStatus === 'replied', ...(submittedAt ? { submittedAt } : {}) })
    }
  }
  for (const [id, receipt] of Object.entries(feedbackRequests)) if (!receipt.rejected && (!projectId || id === projectId)) for (const row of receipt.rows ?? []) {
    if (!row.taskId) continue
    const key = inboxKey(id, row.taskId)
    if (!entries.some(r => r.id === key) && Object.values(choices(id)).some(d => matchesRow(d, row))) entries.push({ ...row, id: key })
  }
  for (const [id, { row, index }] of finishing) {
    if ((!projectId || row.projectId === projectId) && !entries.some(x => x.id === id)) entries.splice(index, 0, row)
  }
  return combineTaskRows(entries)
}
function inboxRows(projectId?: string): InboxRow[] {
  if (!renderCache) return computeInboxRows(projectId)
  if (!projectId) return renderCache.inboxAll ??= computeInboxRows()
  let rows = renderCache.inboxByProject.get(projectId)
  if (!rows) renderCache.inboxByProject.set(projectId, rows = computeInboxRows(projectId))
  return rows
}
function reviewDrafts(r: InboxRow) {
  if (r.projectId && isRemote(r.projectId)) return pendingAcceptances(remoteFeedback(r.projectId)?.tasks.find(t => t.id === r.taskId))
    .map(a => ({ ...acceptanceDraft(r.taskId!, a), result: 'passed', reviewTotal: r.count }))
  return all.attention.flatMap(i => i.kind === 'review' && i.projectId === r.projectId && i.taskId === r.taskId
    ? [{ ...acceptanceDraft(i.taskId, { id: i.itemId, revision: i.itemRevision, fingerprint: i.fingerprint, title: i.summary }), result: 'passed', reviewTotal: r.count }] : [])
}
function selectReview(r: InboxRow, checked: boolean) {
  if (checked) choosePasses(r.projectId!, reviewDrafts(r))
  else editChoices(r.projectId!, selectedChoices(r.projectId!, r).map(([key]) => [key, null]))
}
function rowPage(r: InboxRow): Page {
  return { kind: 'task', projectId: r.projectId, id: r.taskId, inboxRow: r.id }
}
function openInbox(r: InboxRow, scope: string, keyboard = false, reveal = false) {
  if (r.agent) return keyboard ? undefined : openAgent(r.agent)
  flushDrafts()
  if (wideInbox && scope === homeFrame.key) return go(rowPage(r), reveal, keyboard)
  const k = scope + r.id
  if (!reveal && expandedRows.delete(k)) {
    if (k === lastInline) lastInline = ''
    if (scope === homeFrame.key) remember()
    render(); return
  }
  expandedRows.add(k)
  if (scope === homeFrame.key) lastInline = k
  const f = inlineRows.get(k) ?? frameFor(rowPage(r))
  inlineRows.set(k, f)
  if (scope === homeFrame.key) remember()
  let ready
  if (active.page.projectId && active.page.projectId === r.projectId && active.data) { f.data = active.data; f.error = undefined }
  else if (!reveal || !f.data || f.error) { f.data = undefined; f.error = undefined; ready = loadPage(f).then(render) }
  render()
  if (!reveal) requestAnimationFrame(() => root.querySelector<HTMLElement>(`[data-expansion="${CSS.escape(k)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'instant' }))
  return ready
}
function inboxBody(f: Frame) {
  const p = f.page
  if (p.projectId && isRemote(p.projectId)) {
    const task = remoteFeedback(p.projectId)?.tasks.find(t => t.id === p.id), reason = remoteUnavailable(p.projectId)
    if (reason) return [!page.pid ? callout(reason) : null,
      task?.decisions.map(d => renderMarkdown(d.question)), task?.acceptance.map(a => bodyText(a.title)),
      task?.blockedRevision !== undefined ? renderMarkdown(task.progress ?? '任务受阻') : null]
    return task ? feedbackCards(p.projectId, [task], f.key) : bodyText(feedbackRequests[p.projectId]?.input && !feedbackRequests[p.projectId]?.rejected ? '待核对' : '这项已不在待处理清单')
  }
  const currentProject = active.data?.current
  const project = currentProject && currentProject.ref.id === p.projectId ? currentProject : f.data?.current
  const task = project ? project.tasks.find(t => t.id === p.id) : f.data?.task
  if (f.error) return loadIssue(f)
  if (!project && !f.data) return section('要你处理',
    all.attention.filter(a => a.projectId === p.projectId && a.taskId === p.id && a.kind !== 'rework').map(a => renderMarkdown(a.summary)),
    skeleton())
  if (!task) return bodyText('这项已不在待处理清单')
  return [feedbackCards(p.projectId!, [task], f.key), button('任务详情', () => go({ kind: 'task', projectId: p.projectId, id: p.id, fromInbox: true }), 'task-details', false, '任务详情', 'chevron')]
}
function renderInboxRow(r: DisplayRow, scope: string) {
  const k = scope + r.id, review = r.kind === 'review', inRail = scope === homeFrame.key && wideInbox
  const picked = inRail && page.inboxRow === r.id, open = !inRail && expandedRows.has(k)
  if (finishing.has(r.id)) return el('article', { class: 'irow submitted', 'data-key': k }, bodyText(`${r.title} · ✓ 已提交`))
  const selected = selectedChoices(r.projectId ?? '', r).map(([, draft]) => draft)
  const unavailable = !r.details && r.projectId && isRemote(r.projectId) ? remoteUnavailable(r.projectId) : ''
  const checks = review && !r.details ? reviewDrafts(r) : []
  const awaiting = r.projectId ? openAttempt(r.projectId) : undefined
  const statusDrafts = awaiting ? attemptChoices(r.projectId!, awaiting).flatMap(([, d]) => d && matchesRow(d, r) ? [d] : []) : selected
  const checked = checks.length ? checks.every(d => statusDrafts.some(saved => saved.result === 'passed' && draftIdentity(saved) === draftIdentity(d) && matchesFeedbackVersion(saved, d, d.reviewTotal))) :
    !!awaiting && statusDrafts.filter(d => d.result === 'passed').length === r.count
  const summary = r.kind === 'agent' && r.details ? 'Agent · 需要你' : r.agent ? `${agentName(r.agent.agent)} · ${relative(r.agent.since)}开始等待`
    : `${rowStatus(r)} · ${inboxProjectName(r.projectId!, scope !== homeFrame.key)}${unavailable && scope === homeFrame.key ? ' · 暂不可提交' : ''}`
  const formattedTime = !r.agent ? formatCompactTime(r.submittedAt) : undefined
  const timeEl = submittedTimeEl(formattedTime, 'item-time')
  const subtitle = timeEl ? el('span', { class: 'irow-meta' }, el('span', { class: 'irow-summary trunc muted' }, summary), timeEl) : mutedText(summary)
  const description = formattedTime ? `${summary} · ${formattedTime.text}` : summary
  const action = item(r.title, summary, () => {
    if (!r.details) return openInbox(r, scope)
    if (open) expandedRows.delete(k)
    else expandedRows.add(k)
    render()
  }, review ? null : dot('need'), subtitle, description)
  action.dataset.inboxRow = r.id
  if (!r.agent) {
    action.setAttribute('aria-expanded', String(open || picked))
    action.setAttribute('aria-controls', inRail ? 'detail-pane' : `detail-${k}`)
  }
  if (statusDrafts.length) action.querySelector('.body')?.append(
    bodyText(awaiting ? '待核对' : review ? '已选 ' + Object.entries(feedbackActions).flatMap(([result, label]) => {
      const count = selected.filter(d => d.result === result).length
      return count ? [`${label} ${count}`] : []
    }).join(' · ') : '已选'))
  return el('article', { class: `irow${open ? ' open' : ''}${picked ? ' picked' : ''}`, 'data-key': k },
    el('div', { class: 'irow-h' }, review ? el('input', { type: 'checkbox', 'aria-label': `选择验收 · ${r.title} · ${inboxProjectName(r.projectId!)}`,
      checked, indeterminate: !checked && statusDrafts.length > 0, disabled: busy || !!awaiting || !!r.details || !!unavailable,
      onchange: (e: Event) => { selectReview(r, (e.target as HTMLInputElement).checked); render() } }) : null,
    action, r.agent ? button('去回答', () => openAgent(r.agent!), 'sm') : null),
    inRail || r.agent ? null : expansion(open, r.details ? el('div', { id: `detail-${k}`, class: 'irow-b' }, r.details.map(renderMarkdown)) : inlineRows.has(k) ? el('div', { id: `detail-${k}`, class: 'irow-b', 'data-skip': !open ? '' : undefined },
      open ? inboxBody(inlineRows.get(k)!) : null) : null, k))
}
function animatedSlot(content: HTMLElement) {
  return el('div', { class: 'row-slot', 'data-key': content.dataset.key }, content)
}
function inboxList(rows: DisplayRow[], scope: string) {
  return el('div', { class: 'irows', 'data-animate': 'row' }, rows.map(r => animatedSlot(renderInboxRow(r, scope))))
}
const inboxGroupId = (peerId?: string) => peerId ? 'peer-' + peerId : 'local'
function inboxGroups(entries: DisplayRow[]) {
  const groups = new Map<string, { name: string; count: number; previewCount: number; rows: DisplayRow[] }>()
  entries.forEach((r, i) => {
    const [peerId] = r.projectId && isRemote(r.projectId) ? JSON.parse(r.projectId) as [string, string] : []
    const id = inboxGroupId(peerId)
    let group = groups.get(id)
    if (!group) {
      const name = peerId ? peers().find(p => p.id === peerId)?.name ?? (all.linksError ? '暂时无法读取的工作间' : '已断开的工作间') : all.links?.name ?? '我的工作间'
      groups.set(id, group = { name, count: 0, previewCount: 0, rows: [] })
    }
    // Keep the narrow preview useful for workspaces that start after its first three rows.
    const preview = !group.count || i < 3 || expandedRows.has(homeFrame.key + r.id)
    group.count++
    if (preview) group.previewCount++
    if (wideInbox || more || preview) group.rows.push(r)
  })
  let remaining = 0
  const body = el('div', { class: 'inbox-groups', 'data-animate': 'row' }, Array.from(groups, ([id, { name, count, previewCount, rows }]) => {
    const open = !collapsedInboxGroups.has(id), bodyId = 'inbox-workspace-' + id
    if (groups.size === 1 && id === 'local') {
      remaining += count - previewCount
      return el('div', { class: 'inbox-group', id: bodyId, 'data-key': bodyId }, inboxList(rows, homeFrame.key))
    }
    if (open) remaining += count - previewCount
    return el('div', { class: 'inbox-group', 'data-key': bodyId },
      el('button', { type: 'button', class: 'fold-h', 'aria-expanded': String(open), 'aria-controls': bodyId, 'aria-label': `${name}，${count} 条待处理`, title: name, onclick: (e: MouseEvent) => {
        if (open) {
          const toggle = e.currentTarget as HTMLButtonElement
          if (toggle.parentElement?.contains(document.activeElement)) toggle.focus({ preventScroll: true })
          collapsedInboxGroups.add(id)
        } else collapsedInboxGroups.delete(id)
        remember(); render()
      } }, icon('chevron', 'turn'), el('span', { class: 'grow trunc' }, name), el('span', { class: 'muted xs', 'aria-hidden': 'true' }, count)),
      expansion(open, el('div', { id: bodyId }, inboxList(rows, homeFrame.key))))
  }).map(animatedSlot))
  return { body, remaining }
}
function inbox(projectId?: string, entries: DisplayRow[] = inboxRows(projectId)) {
  const scope = projectId ? active.key : homeFrame.key
  const reviews = entries.filter(r => r.kind === 'review' && !r.details && !finishing.has(r.id) && !(r.projectId && isRemote(r.projectId) && remoteUnavailable(r.projectId)))
  const { body, remaining } = projectId ? { body: inboxList(entries, scope), remaining: 0 } : inboxGroups(entries)
  const move = (e: KeyboardEvent) => {
    if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return
    const host = e.currentTarget as HTMLElement, buttons = Array.from(host.querySelectorAll<HTMLElement>('[data-inbox-row]:not([disabled])')).filter(button => !button.closest('[inert]'))
    const at = buttons.indexOf(e.target as HTMLElement), next = buttons[at + (e.key === 'ArrowUp' ? -1 : 1)]
    if (at < 0 || !next) return
    e.preventDefault(); next.focus({ preventScroll: true }); next.scrollIntoView({ block: 'nearest' })
    if (wideInbox && page.inboxRow && !projectId) {
      const r = entries.find(r => r.id === next.dataset.inboxRow)
      if (r) openInbox(r, scope, true)
    }
  }
  return el('section', { class: `inbox${entries.length ? '' : ' none'}`, 'aria-label': '等你处理', 'data-key': 'inbox', onkeydown: move },
    el('div', { class: 'sec-h between' }, projectId ? null : row(el('h2', { class: 'h2' }, '等你处理'), pill(entries.length)),
      reviews.length >= 2 ? button('全选验收', () => { for (const r of reviews) selectReview(r, true); render() }, 'sm') : null),
    !projectId ? peers().filter(p => p.report?.feedbackTruncated).map(p => bodyText(`「${p.name}」开放的待处理内容超过同步上限，部分项目暂未列出`)) : null,
    body,
    !wideInbox && remaining ? keyed(button(more ? '收起' : `再看 ${remaining} 条`, () => { more = !more; remember(); render() }, 'text sm'), 'inbox-more') : null,
    !entries.length ? emptyState('没有要你处理的事') : null)
}
function home() {
  const linksIssue = all.linksError || all.links?.error
  return [el('div', { class: 'notes', 'data-key': 'notes' },
    !all.workspace.runId ? note('还没有主 agent', '去绑定', () => go({ kind: 'main' })) : null,
    peers().some(p => p.status === 'pending') ? note('有工作间连接待核对', '去核对', () => go({ kind: 'links' })) : null,
    all.error ? note(all.error, '重试', () => refresh(true), true) : null,
    linksIssue ? note(linksIssue, '去核对', () => go({ kind: 'links' }), true) : null,
    all.connectionsError ? note(all.connectionsError, '去核对', () => go({ kind: 'settings' }), true) : null,
    all.connections?.filter(c => c.enabled && c.state === 'error').map(c => note(`外部连接「${c.name}」异常`, '去核对', () => go({ kind: 'connection', id: c.id }), true)),
    !live.ok ? note(agentStatusText(), '重试', () => refresh(true)) : live.truncated ? note('agent 状态未全部读取，数量仅含已读取的工作区', '重试', () => refresh(true)) : null),
    el('div', { class: wideInbox ? 'home wide' : 'home', 'data-key': 'home' }, inbox(),
      el('div', { class: 'organization', inert: wideInbox && active !== homeFrame, 'aria-hidden': wideInbox && active !== homeFrame ? 'true' : undefined }, organization()))]
}
function organization() {
  const direct = peers().filter(p => ['connected', 'offline'].includes(p.status)), up = direct.filter(p => p.relation === 'above'), down = direct.filter(p => p.relation === 'below').sort((a, b) => Number(a.status === 'offline') - Number(b.status === 'offline')), side = direct.filter(p => p.relation === 'peer'), free = direct.filter(p => !p.relation)
  return section('组织', button('＋ 连接', () => go({ kind: 'links' }), 'sm'), el('div', { class: 'org' }, up.length ? el('div', { class: 'org-up', role: 'group', 'aria-label': '上级' }, up.map(p => workspaceNode(p))) : null,
    el('div', { class: `org-in ${up.length || side.length ? 'l1' : ''} ${up.length ? 'up' : ''}` }, el('div', { class: `org-self ${side.length ? 'sib' : ''}` }, workspaceNode(), down.length ? el('div', { class: 'org-kids', role: 'group', 'aria-label': '下级' }, down.length > 8 ? el('div', { class: 'org-tools' }, input('找工作间', '', 'search', scheduleSearchRender, undefined, homeFrame.form)) : null, down.filter(p => !homeFrame.form['找工作间'] || p.name.includes(homeFrame.form['找工作间'])).map(p => workspaceNode(p))) : null), side.length ? el('div', { class: 'org-side', role: 'group', 'aria-label': '平级' }, side.map(p => workspaceNode(p))) : null), free.length ? el('div', { class: 'org-free', role: 'group', 'aria-label': '还没标关系' }, free.map(p => workspaceNode(p))) : null))
}
function launchArtifact(projectId: string, taskId: string, artifact: Artifact) {
  return act(async () => {
    try {
      const [connectionId, sourceProject] = isRemote(projectId) ? JSON.parse(projectId) : [undefined, projectId]
      if (!(await req('project.openArtifact', { projectId: sourceProject, taskId, artifactId: artifact.id, connectionId }, connectionId ? 120_000 : undefined)).opened) {
        throw Error('Orca 未打开文件')
      }
    } catch (e) {
      toastAction = { label: '重试', run: () => launchArtifact(projectId, taskId, artifact) }
      throw Error(`打不开「${artifact.label}」：${e instanceof Error ? e.message : '请在 Orca 桌面应用中重试'}`)
    }
  }, false)
}
function openArtifactExternal(url: string) {
  return act(async () => {
    if (!orca.shell) throw Error('请在 Orca 桌面应用中打开链接')
    const result = await orca.shell.openExternal(url)
    if (!result.opened && result.reason !== 'cancelled') throw Error('请在 Orca 窗口可见时重试')
  }, false)
}
function previewSharedArtifact(projectId: string, taskId: string, artifact: Artifact) {
  const [id, sourceProject] = JSON.parse(projectId)
  const ref = { id, projectId: sourceProject, taskId, artifactId: artifact.id }
  return previewArtifact(artifactTitle(artifact), ref,
    () => req('workspace.linkArtifact', ref, 120_000),
    (key, offset) => req('workspace.readLinkArtifact', { id, key, offset }))
}
function openArtifactFolder(input: ProjectArtifactRef, label: string) {
  return act(async () => {
    try {
      if (!(await req('project.openArtifactFolder', input)).opened) throw Error('文件管理器未打开')
    } catch (e) {
      toastAction = { label: '重试', run: () => openArtifactFolder(input, label) }
      throw Error(`打不开「${label}」所在文件夹：${e instanceof Error ? e.message : '请在 Orca 桌面应用中重试'}`)
    }
  }, false)
}
let artifactMenu: { node: HTMLElement; opener: HTMLElement } | undefined
function closeArtifactMenu(restoreFocus = false) {
  if (!artifactMenu) return
  const { node, opener } = artifactMenu
  artifactMenu = undefined
  node.remove()
  if (restoreFocus) opener.focus({ preventScroll: true })
}
function attachArtifactMenu(entry: HTMLElement, projectId: string, taskId: string, artifact: Artifact) {
  const ref = current?.ref.id === projectId ? current.ref : all.projects.find(p => p.ref.id === projectId)?.ref
  const web = /^https?:\/\//i.test(artifact.url), sharedFile = isRemote(projectId) && !artifact.url
  const reveal = !isRemote(projectId) && ref?.hostId === 'local' && !!artifact.url && !web
  if (!reveal && !web && !sharedFile) return entry
  entry.title = [entry.title, reveal ? '右键打开所在文件夹' : '右键查看操作'].filter(Boolean).join(' · ')
  entry.setAttribute('aria-haspopup', 'menu')
  function show(opener: HTMLElement, x: number, y: number) {
    closeArtifactMenu()
    const action = (label: string, run: () => void) => el('button', { type: 'button', class: 'btn text', role: 'menuitem', tabIndex: -1,
      onclick: () => { clickedAction = ''; closeArtifactMenu(true); run() } }, label)
    const extra = reveal ? action('打开所在文件夹', () => openArtifactFolder({ projectId, taskId, artifactId: artifact.id }, artifact.label)) : web
      ? action('在系统浏览器打开', () => openArtifactExternal(artifact.url))
      : action('预览或保存共享文件', () => previewSharedArtifact(projectId, taskId, artifact))
    const open = action('打开成果', () => launchArtifact(projectId, taskId, artifact))
    const node = el('div', { class: 'artifact-menu', role: 'menu', 'aria-label': '成果操作', onkeydown: (e: KeyboardEvent) => {
      if (e.key === 'Tab') { closeArtifactMenu(true); return }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      e.preventDefault()
      const next = document.activeElement === extra ? open : extra
      next.focus()
    } }, extra, open)
    artifactMenu = { node, opener }
    document.body.append(node)
    const { width, height } = node.getBoundingClientRect()
    node.style.left = `${Math.max(4, Math.min(x, innerWidth - width - 4))}px`
    node.style.top = `${Math.max(4, Math.min(y, innerHeight - height - 4))}px`
    extra.focus({ preventScroll: true })
  }
  entry.oncontextmenu = e => { e.preventDefault(); if (!busy) show(e.currentTarget as HTMLElement, e.clientX, e.clientY) }
  entry.onkeydown = e => {
    if (busy || !(e.key === 'ContextMenu' || e.shiftKey && e.key === 'F10')) return
    e.preventDefault()
    const opener = e.currentTarget as HTMLElement, bounds = opener.getBoundingClientRect()
    show(opener, bounds.left, bounds.bottom)
  }
  return entry
}
function artifactEntry(entry: HTMLElement, projectId: string, taskId: string, artifact: Artifact) {
  const kind = artifactKindLabels[artifactKind(artifact)]
  const badge = tag(kind, 'artifact-kind')
  badge.setAttribute('aria-hidden', 'true')
  entry.insertBefore(badge, entry.querySelector('.chev'))
  entry.setAttribute('aria-description', [kind, entry.getAttribute('aria-description')].filter(Boolean).join(' · '))
  return attachArtifactMenu(entry, projectId, taskId, artifact)
}
function artifactButton(projectId: string, taskId: string, artifact: Artifact, prefix?: string) {
  return attachArtifactMenu(artifactRow(artifactTitle(artifact), artifact.label, artifact.version, artifactKindLabels[artifactKind(artifact)],
    () => launchArtifact(projectId, taskId, artifact), prefix), projectId, taskId, artifact)
}
function artifactButtons(projectId: string, t: FeedbackTask, ids?: string[]) {
  return t.artifacts.filter(ar => ids?.includes(ar.id) && !ar.expired).map(ar =>
    artifactButton(projectId, t.id, ar))
}
const maxInlineImageBytes = 10 * 1024 ** 2, maxInlineCachedImages = 40, maxInlineCachedBytes = 64 * 1024 ** 2
const maxLocalImageConcurrency = 3
const inlineImageExt = /\.(?:png|jpe?g|gif|webp|svg)$/i
type InlineImageEntry = {
  status: 'loading' | 'ready' | 'error'
  url?: string; blob?: Blob; name?: string; type?: string; size?: number; fluid?: boolean
  method?: import('./link-artifacts').StreamMethod; error?: string; promise?: Promise<void>
}
type InlineImageSpec =
  | { kind: 'artifact'; projectId: string; taskId: string; artifact: Artifact }
  | { kind: 'summary'; projectId: string; taskId: string; itemKind: 'acceptance' | 'decision'; itemId: string; title: string; summaryImage?: string; hasSummaryImage?: true }
const summaryImageArtifactId = (kind: 'acceptance' | 'decision', itemId: string) => `summary:${kind}:${itemId}`
const inlineImages = new Map<string, InlineImageEntry>()
const inlineImageSpecs = new Map<string, InlineImageSpec>()
const renderedInlineKeys = new Set<string>()
const httpSummaryImageErrors = new Set<string>()
const httpSummaryImageRetries = new Map<string, number>()
let inlineImageBytes = 0, previewRenderScheduled = false
function schedulePreviewRender() {
  if (previewRenderScheduled || !all) return
  previewRenderScheduled = true
  requestAnimationFrame(() => { previewRenderScheduled = false; if (all) render() })
}
function touchInlineImage(cacheKey: string, entry: InlineImageEntry) {
  inlineImages.delete(cacheKey)
  inlineImages.set(cacheKey, entry)
}
function clearInlineImageErrors(peerId?: string) {
  for (const [k, entry] of inlineImages) {
    if (entry.status !== 'error') continue
    if (peerId) {
      const spec = inlineImageSpecs.get(k)
      if (!spec || !isRemote(spec.projectId) || JSON.parse(spec.projectId)[0] !== peerId) continue
    }
    inlineImages.delete(k)
  }
  if (!peerId) httpSummaryImageErrors.clear()
}
function evictInlineImages() {
  for (const [k, entry] of inlineImages) {
    if (inlineImages.size <= maxInlineCachedImages && inlineImageBytes <= maxInlineCachedBytes) break
    if (entry.status === 'loading' || renderedInlineKeys.has(k)) continue
    if (entry.url) URL.revokeObjectURL(entry.url)
    inlineImageBytes = Math.max(0, inlineImageBytes - (entry.size ?? 0))
    inlineImages.delete(k)
    inlineImageSpecs.delete(k)
  }
  if (inlineImageSpecs.size > maxInlineCachedImages * 2) {
    for (const k of inlineImageSpecs.keys()) {
      if (!inlineImages.has(k) && !renderedInlineKeys.has(k)) inlineImageSpecs.delete(k)
    }
  }
}
window.addEventListener('pagehide', () => {
  for (const entry of inlineImages.values()) if (entry.url) URL.revokeObjectURL(entry.url)
  inlineImages.clear()
  inlineImageSpecs.clear()
  httpSummaryImageErrors.clear()
  httpSummaryImageRetries.clear()
  inlineImageBytes = 0
})
function svgHasIntrinsicWidth(bytes: Uint8Array) {
  const head = new TextDecoder().decode(bytes.subarray(0, 2048))
  const openTag = head.match(/<svg\b[^>]*>/i)?.[0]
  return !!openTag && /\bwidth\s*=\s*["']\s*(?:\d+(?:\.\d+)?|\.\d+)\s*(?:px|pt|pc|mm|cm|in|em|rem)?\s*["']/i.test(openTag)
}
function ensureFluidSvgVisible(e: Event) {
  const img = e.currentTarget as HTMLImageElement
  if (img.naturalWidth === 0 || img.getBoundingClientRect().width === 0) img.classList.add('is-svg')
}
function markInlineImageDecodeError(cacheKey: string, expectedUrl: string) {
  const currentEntry = inlineImages.get(cacheKey)
  if (currentEntry && currentEntry.url && currentEntry.url === expectedUrl) {
    URL.revokeObjectURL(currentEntry.url)
    inlineImageBytes = Math.max(0, inlineImageBytes - (currentEntry.size ?? 0))
    inlineImages.set(cacheKey, { status: 'error', error: '图片无法解码' })
    schedulePreviewRender()
  }
}
let activeLocalImageLoads = 0
const localImageQueue: (() => void)[] = []
function runLocalImageLoad<T>(work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      activeLocalImageLoads++
      work().then(resolve, reject).finally(() => {
        activeLocalImageLoads--
        localImageQueue.shift()?.()
      })
    }
    if (activeLocalImageLoads < maxLocalImageConcurrency) start()
    else localImageQueue.push(start)
  })
}
const remoteImageByPeer = new Map<string, Promise<unknown>>()
function runRemoteImageLoad<T>(peerId: string, work: () => Promise<T>): Promise<T> {
  const prior = remoteImageByPeer.get(peerId) ?? Promise.resolve()
  const next = prior.then(work, work)
  const settled = next.then(() => {}, () => {})
  remoteImageByPeer.set(peerId, settled)
  void settled.finally(() => { if (remoteImageByPeer.get(peerId) === settled) remoteImageByPeer.delete(peerId) })
  return next
}
const inlineImageCacheKey = (projectId: string, taskId: string, ar: Artifact) =>
  JSON.stringify([projectId, taskId, ar.id, ar.version, ar.url])
const summaryImageCacheKey = (projectId: string, taskId: string, itemKind: 'acceptance' | 'decision', itemId: string, versionTag: string, sourceTag: string) =>
  JSON.stringify(['summary', projectId, taskId, itemKind, itemId, versionTag, sourceTag])
function hasCardSummaryImage(projectId: string, item: { summaryImage?: string; hasSummaryImage?: true }) {
  if (isRemote(projectId)) return item.hasSummaryImage === true || !!(item.summaryImage && /^https?:\/\//i.test(item.summaryImage))
  return !!item.summaryImage
}
function isInlineImageArtifact(projectId: string, ar: Artifact): boolean {
  if (ar.expired || artifactKind(ar) !== 'image' || /^https?:\/\//i.test(ar.url)) return false
  if (isRemote(projectId)) return !ar.url
  const trimmed = ar.url.trim()
  return !!trimmed && (!/\.\w+$/.test(trimmed) || inlineImageExt.test(trimmed))
}
function previewTransport(spec: InlineImageSpec) {
  const { projectId, taskId } = spec
  if (isRemote(projectId)) {
    const [peerId, sourceProject] = JSON.parse(projectId) as [string, string]
    const artifactId = spec.kind === 'artifact' ? spec.artifact.id : summaryImageArtifactId(spec.itemKind, spec.itemId)
    const ref = { id: peerId, projectId: sourceProject, taskId, artifactId }
    return {
      peerId, ref,
      oversizeMessage: '图片超过 10 MiB，请点击打开查看',
      getFile: () => req('workspace.linkArtifact', ref, 120_000) as Promise<PreviewFileInfo>,
      read: (key: string, offset: number) => req('workspace.readLinkArtifact', { id: peerId, key, offset }) as Promise<string>
    }
  }
  if (spec.kind === 'summary') {
    const ref = { projectId, taskId, kind: spec.itemKind, itemId: spec.itemId }
    return {
      peerId: undefined, ref: undefined,
      oversizeMessage: '图片超过 10 MiB 预览上限',
      getFile: () => req('project.summaryImagePreview', ref) as Promise<PreviewFileInfo>,
      read: (key: string, offset: number) => req('project.summaryImagePreview', { ...ref, key, offset }) as Promise<string>
    }
  }
  const ref = { projectId, taskId, artifactId: spec.artifact.id }
  return {
    peerId: undefined, ref: undefined,
    oversizeMessage: '图片超过 10 MiB，请点击打开查看',
    getFile: () => req('project.artifactPreview', ref) as Promise<PreviewFileInfo>,
    read: (key: string, offset: number) => req('project.artifactPreview', { ...ref, key, offset }) as Promise<string>
  }
}
async function fetchInlineImageBytes(
  getFile: () => Promise<PreviewFileInfo>,
  read: (key: string, offset: number) => Promise<string>,
  oversizeMessage: string
) {
  const info = await getFile()
  if (!(previewableImageTypes as readonly string[]).includes(info.type)) throw Error('此图片格式暂不支持内联预览')
  if (info.size > maxInlineImageBytes) throw Error(oversizeMessage)
  const data = await readArtifactBytes(info, read)
  return { info, data }
}
function loadInlineImage(cacheKey: string, retry = false): Promise<void> {
  const existing = inlineImages.get(cacheKey)
  if (existing && (!retry || existing.status === 'loading')) {
    if (existing.status === 'ready') touchInlineImage(cacheKey, existing)
    return existing.promise ?? Promise.resolve()
  }
  const spec = inlineImageSpecs.get(cacheKey)
  if (!spec) return Promise.resolve()
  const { projectId } = spec
  if (isRemote(projectId)) {
    const unavailable = remoteUnavailable(projectId)
    if (unavailable) {
      if (retry) { inlineImages.set(cacheKey, { status: 'error', error: unavailable }); schedulePreviewRender() }
      return Promise.resolve()
    }
  }
  if (existing?.url) {
    URL.revokeObjectURL(existing.url)
    inlineImageBytes = Math.max(0, inlineImageBytes - (existing.size ?? 0))
  }
  const entry: InlineImageEntry = { status: 'loading' }
  const { peerId, getFile, read, oversizeMessage } = previewTransport(spec)
  const work = async () => {
    try {
      const fetchTask = () => fetchInlineImageBytes(getFile, read, oversizeMessage)
      const { info: file, data: bytes } = peerId ? await runRemoteImageLoad(peerId, fetchTask) : await runLocalImageLoad(fetchTask)
      if (!bytes) throw Error('图片读取未完成')
      const blob = new Blob([bytes], { type: file.type })
      const url = URL.createObjectURL(blob)
      const fluid = file.type === 'image/svg+xml' && !svgHasIntrinsicWidth(bytes)
      inlineImageBytes += file.size
      Object.assign(entry, { status: 'ready', url, blob, name: file.name, type: file.type, size: file.size, fluid, method: file.method, error: undefined, promise: undefined })
      touchInlineImage(cacheKey, entry)
      evictInlineImages()
    } catch (e) {
      Object.assign(entry, { status: 'error', error: e instanceof Error ? e.message : '预览加载失败', promise: undefined })
    }
    schedulePreviewRender()
  }
  entry.promise = work()
  inlineImages.set(cacheKey, entry)
  if (retry) schedulePreviewRender()
  return entry.promise
}
const observedPreviewNodes = new WeakSet<Element>()
const previewObserver = typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver((entries, observer) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue
    const node = entry.target as HTMLElement
    observer.unobserve(node)
    observedPreviewNodes.delete(node)
    if (node.closest('[inert]')) continue
    const k = node.dataset.previewKey
    if (k) void loadInlineImage(k)
  }
}, { rootMargin: '100px 0px', threshold: 0 }) : undefined
function observePendingPreviews() {
  for (const node of Array.from(root.querySelectorAll<HTMLElement>('[data-preview-key]'))) {
    if (node.closest('[inert]')) continue
    const k = node.dataset.previewKey
    if (!k || inlineImages.has(k)) continue
    if (!previewObserver) { void loadInlineImage(k); continue }
    if (observedPreviewNodes.has(node)) continue
    observedPreviewNodes.add(node)
    previewObserver.observe(node)
  }
}
function cachedPreviewOf(cacheKey: string) {
  const cached = inlineImages.get(cacheKey)
  if (cached?.status === 'ready' && cached.blob && cached.name && cached.type) {
    touchInlineImage(cacheKey, cached)
    return { name: cached.name, type: cached.type, size: cached.size ?? cached.blob.size, blob: cached.blob, method: cached.method }
  }
}
function previewInlineImage(cacheKey: string, label: string, spec: InlineImageSpec) {
  if (document.querySelector('dialog.artifact-preview[open]')) return
  const { ref, getFile, read } = previewTransport(spec)
  const cached = cachedPreviewOf(cacheKey)
  const currentEntry = inlineImages.get(cacheKey)
  const pending = !cached && currentEntry?.status === 'loading' && currentEntry.promise
    ? async () => { await currentEntry.promise; return cachedPreviewOf(cacheKey) }
    : undefined
  return previewArtifact(label, ref, getFile, read, { cached, pending })
}
function summaryImageBlock(
  projectId: string,
  taskId: string,
  itemKind: 'acceptance' | 'decision',
  itemId: string,
  title: string,
  summaryImage: string | undefined,
  hasSummaryImage: true | undefined,
  versionTag: string
) {
  if (summaryImage && /^https?:\/\//i.test(summaryImage)) {
    const httpKey = summaryImageCacheKey(projectId, taskId, itemKind, itemId, versionTag, summaryImage)
    if (httpSummaryImageErrors.has(httpKey)) {
      return el('div', { class: 'summary-image-wrap is-error', 'data-key': `summary-img-${itemKind}-${itemId}` },
        previewFailure('summary-image-fallback', `${title} · 结果图加载失败`,
          button('重试预览', () => {
            httpSummaryImageErrors.delete(httpKey)
            httpSummaryImageRetries.set(httpKey, (httpSummaryImageRetries.get(httpKey) ?? 0) + 1)
            render()
          }, 'sm')))
    }
    const retryCount = httpSummaryImageRetries.get(httpKey) ?? 0
    return el('div', { class: 'summary-image-wrap', 'data-key': `summary-img-${itemKind}-${itemId}` },
      el('button', {
        type: 'button', class: 'summary-image-btn', title, 'aria-label': `预览结果图 · ${title}`,
        onclick: () => { previewImageUrl(title, summaryImage) }
      }, el('span', { class: 'summary-image-media' },
        el('img', {
          class: 'summary-image-img', 'data-key': `img-${retryCount}`, src: summaryImage, alt: title, loading: 'lazy', decoding: 'async',
          onload: ensureFluidSvgVisible,
          onerror: () => { httpSummaryImageErrors.add(httpKey); schedulePreviewRender() }
        }))))
  }
  const cacheKey = summaryImageCacheKey(projectId, taskId, itemKind, itemId, versionTag, hasSummaryImage ? 'peer' : summaryImage ?? '')
  const spec: InlineImageSpec = { kind: 'summary', projectId, taskId, itemKind, itemId, title, summaryImage, hasSummaryImage }
  renderedInlineKeys.add(cacheKey)
  inlineImageSpecs.set(cacheKey, spec)
  const entry = inlineImages.get(cacheKey)
  if (entry?.status === 'error') {
    return el('div', { class: 'summary-image-wrap is-error', 'data-key': `summary-img-${itemKind}-${itemId}` },
      previewFailure('summary-image-fallback', `${title} · ${entry.error || '结果图加载失败'}`,
        button('重试预览', () => { void loadInlineImage(cacheKey, true) }, 'sm')))
  }
  const media = entry?.status === 'ready' && entry.url
    ? el('img', {
        class: `summary-image-img${entry.fluid ? ' is-svg' : ''}`, 'data-key': 'img', src: entry.url, alt: title, decoding: 'async',
        onload: ensureFluidSvgVisible,
        onerror: () => markInlineImageDecodeError(cacheKey, entry.url!)
      })
    : el('span', { class: 'summary-image-sk', 'data-key': 'sk', role: 'status', 'aria-label': `正在加载结果图 · ${title}` })
  return el('div', {
    class: 'summary-image-wrap', 'data-key': `summary-img-${itemKind}-${itemId}`,
    'data-preview-key': entry ? undefined : cacheKey
  }, el('button', {
    type: 'button', class: 'summary-image-btn', title, 'aria-label': `预览结果图 · ${title}`,
    onclick: () => { void previewInlineImage(cacheKey, title, spec) }
  }, el('span', { class: 'summary-image-media' }, media)))
}
function plainTextDetails(detailKey: string, textValue: string) {
  if (!textValue.trim()) return null
  const bodyId = `${active.key}-plain-${shortHash(detailKey)}`
  const { expanded, control } = detailsToggle('plain:' + detailKey, bodyId, '查看纯文字版 ▾', '收起纯文字版 ▴')
  return el('div', { class: 'card-details-wrap summary-plain-wrap', 'data-key': 'plain-' + detailKey },
    control,
    expansion(expanded, el('div', { id: bodyId, 'data-skip': expanded ? undefined : '' },
      expanded ? el('div', { class: 'summary-plain-text' }, renderMarkdown(textValue)) : null)))
}
function attentionArtifacts(projectId: string, t: FeedbackTask, itemKey: string, ids?: string[]) {
  const matched = t.artifacts.filter(ar => ids?.includes(ar.id) && !ar.expired)
  if (!matched.length) return null
  const images = matched.filter(ar => isInlineImageArtifact(projectId, ar))
  const others = matched.filter(ar => !isInlineImageArtifact(projectId, ar))
  const otherButtons = others.map(ar =>
    artifactButton(projectId, t.id, ar))
  if (!images.length) return cardArtifacts(otherButtons)
  const galleryKey = JSON.stringify([projectId, t.id, itemKey])
  const showAll = expandedGalleries.has(galleryKey)
  const visible = images.length > 4 && !showAll ? images.slice(0, 4) : images
  const remaining = images.length - visible.length
  const single = images.length === 1
  const thumbs = visible.map(ar => {
    const cacheKey = inlineImageCacheKey(projectId, t.id, ar)
    const spec: InlineImageSpec = { kind: 'artifact', projectId, taskId: t.id, artifact: ar }
    renderedInlineKeys.add(cacheKey)
    inlineImageSpecs.set(cacheKey, spec)
    const entry = inlineImages.get(cacheKey)
    const title = artifactTitle(ar)
    if (entry?.status === 'error') {
      return el('div', { class: 'artifact-thumb is-error', 'data-key': ar.id },
        previewFailure('artifact-thumb-fallback', `${title} · ${entry.error || '预览加载失败'}`,
          button('重试预览', () => { void loadInlineImage(cacheKey, true) }, 'sm'),
          button('打开成果', () => launchArtifact(projectId, t.id, ar), 'sm')))
    }
    const media = entry?.status === 'ready' && entry.url
      ? el('img', {
          class: `artifact-thumb-img${entry.fluid ? ' is-svg' : ''}`, 'data-key': 'img', src: entry.url, alt: title, decoding: 'async',
          onload: ensureFluidSvgVisible,
          onerror: () => markInlineImageDecodeError(cacheKey, entry.url!)
        })
      : el('span', { class: 'artifact-thumb-sk', 'data-key': 'sk', role: 'status', 'aria-label': `正在加载图片 · ${title}` })
    const trigger = el('button', {
      type: 'button', class: 'artifact-thumb-btn', title, 'aria-label': `打开成果 · ${title}`,
      onclick: () => launchArtifact(projectId, t.id, ar)
    }, el('span', { class: 'artifact-thumb-media' }, media),
      el('span', { class: 'artifact-thumb-cap' }, el('span', { class: 'trunc' }, title)))
    attachArtifactMenu(trigger, projectId, t.id, ar)
    return el('div', { class: 'artifact-thumb', 'data-key': ar.id, 'data-preview-key': entry ? undefined : cacheKey }, trigger)
  })
  const toggle = images.length > 4
    ? button(showAll ? '收起图片' : `展开其余 ${remaining} 张`, () => {
        if (showAll) expandedGalleries.delete(galleryKey)
        else expandedGalleries.add(galleryKey)
        render()
      }, 'text sm artifact-gallery-more')
    : null
  return cardArtifacts(
    el('div', { class: `artifact-gallery ${single ? 'single' : 'grid'}`, 'data-key': 'gallery-' + itemKey },
      el('div', { class: 'artifact-gallery-grid' }, thumbs), toggle),
    ...otherButtons)
}
const isLongDetails = (value: string) => value.trim().length > 120 || value.split(/\r?\n/).length > 3
function shortHash(value: string) {
  let hash = 2166136261
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619)
  return (hash >>> 0).toString(36)
}
function collapsibleDetails(detailKey: string, textValue: string, question = false) {
  if (!textValue) return null
  const body = renderMarkdown(textValue)
  if (question) {
    body.classList.add('grow')
    const first = body.firstElementChild
    if (first?.matches('p')) {
      first.classList.add('h2')
      first.setAttribute('role', 'heading')
      first.setAttribute('aria-level', '3')
    }
  }
  if (!isLongDetails(textValue)) return body
  const bodyId = `${active.key}-details-${shortHash(detailKey)}`
  const { expanded, control } = detailsToggle(detailKey, bodyId, '展开说明', '收起')
  return el('div', { class: 'card-details-wrap', 'data-key': 'details-' + detailKey },
    el('div', { id: bodyId, class: `card-details${expanded ? '' : ' clamped'}` }, body),
    control)
}
function formatFileLimit(bytes: number) {
  return bytes >= 1024 * 1024 ? Math.round(bytes / 1024 / 1024) + ' MiB' : Math.round(bytes / 1024) + ' KiB'
}
const feedbackActions: Record<string, string> = { passed: '通过', changes_requested: '需要修改', discarded: '丢弃' }
const feedbackNoteLabels: Record<string, string> = { passed: '通过留言（选填）', changes_requested: '修改意见', discarded: '丢弃原因（选填）' }
const decisionAnswerLabel = '你的决定', blockedNoteLabel = '受阻备注'
const acceptanceStatuses: Record<string, string> = { pending: '待验收', passed: '已通过', changes_requested: '需要修改', discarded: '已丢弃' }
function previewFeedbackFile(target: FeedbackTarget, file: FeedbackAttachment) {
  const input = { ...target, attachmentId: file.id }
  return previewArtifact(file.name, undefined, async () => ({ ...await req('project.feedbackFile', input), key: file.id }),
    (_key, offset) => req('project.feedbackFile', { ...input, offset }))
}
function bytesToBase64(bytes: Uint8Array) {
  let binary = ''
  const chunk = 0x1000
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  return btoa(binary)
}
async function addFeedbackFiles(projectId: string, k: string, draft: Draft, files: File[]) {
  if (!files.length || draft.kind === 'blocked') return
  if (busy) { error = '正在处理反馈，请稍后再附上文件'; render(); return }
  flushDrafts(projectId)
  clickedAction = ''
  await act(async () => {
    const remote = isRemote(projectId), attempt = feedbackRequests[projectId], decision = draft.kind === 'decision'
    if (attempt?.input && !attempt.rejected) throw Error('上次提交还没确认，请先重试核对')
    const same = (current?: Draft): current is Draft => !!current && current.signature === draft.signature && (decision
      ? !current.attachments?.length || current.presentationRevision === draft.presentationRevision : current.itemRevision === draft.itemRevision)
    const current = choices(projectId)[k]
    if (!same(current)) throw Error('草稿已更新，请重新附上文件')
    const unavailable = remote ? remoteUnavailable(projectId) : ''
    if (unavailable) throw Error(unavailable)
    let total = selectedChoices(projectId).flatMap(([, d]) => d.attachments ?? []).reduce((sum, f) => sum + f.size, 0)
    for (const f of files) if (f.size > feedbackFileBytes) throw Error(`「${f.name}」超过 ${formatFileLimit(feedbackFileBytes)}`)
    const staged: FeedbackAttachment[] = [], selected = current.attachments ?? []
    const target = { projectId, taskId: draft.taskId, itemId: draft.itemId, itemRevision: decision ? 1 : draft.itemRevision,
      fingerprint: decision ? await digest(draft.signature) : draft.fingerprint,
      ...(decision && { kind: 'decision', presentationRevision: draft.presentationRevision }) }
    try {
      for (const f of files) {
        const bytes = await f.arrayBuffer()
        const file = { id: crypto.randomUUID(), name: f.name, size: f.size, sha256: await digest(bytes) }
        if ([...selected, ...staged].some(other => other.name === file.name && other.sha256 === file.sha256)) continue
        if (selected.length + staged.length >= feedbackFileCount) throw Error('每项反馈最多附上 10 个文件')
        total += file.size
        if (remote && total > delegatedFeedbackFileBytes) throw Error('跨工作间附件总计最多 ' + formatFileLimit(delegatedFeedbackFileBytes))
        if (total > feedbackBatchBytes) throw Error('本次反馈的附件总计最多 ' + formatFileLimit(feedbackBatchBytes))
        staged.push(file)
        for (let offset = 0; offset < Math.max(file.size, 1); offset += feedbackPartBytes) {
          const part = new Uint8Array(bytes, offset, Math.min(feedbackPartBytes, file.size - offset))
          await req('panel.feedbackFile', { ...target, file, offset, data: bytesToBase64(part) })
        }
      }
      if (!staged.length) return
      const latest = choices(projectId)[k]
      if (!same(latest)) throw Error('草稿已更新，请重新附上文件')
      choose(projectId, { ...latest, ...(decision && { itemRevision: 1, presentationRevision: draft.presentationRevision, fingerprint: target.fingerprint }),
        attachments: [...(latest.attachments ?? []), ...staged] })
      await edits
      if (draftFailure) throw Error(draftFailure)
    } catch (e) {
      await Promise.allSettled(staged.map(file => req('panel.feedbackFile', { ...target, file, offset: 0, data: null })))
      throw e
    }
  }, false)
}
function feedbackCards(projectId: string, tasks: FeedbackTask[], frameKey = active.key) {
  const entries = Object.entries(choices(projectId)), remote = isRemote(projectId)
  const remoteProject = remote ? remoteSource(projectId).project : undefined
  const remoteProjectUpdatedAt = remoteProject && 'updatedAt' in remoteProject && typeof remoteProject.updatedAt === 'string' && remoteProject.updatedAt ? remoteProject.updatedAt : undefined
  function resultButton(k: string, base: Draft, draft: Draft | undefined, result: string) {
    const b = button(feedbackActions[result], () => {
      const latest = choices(projectId)[k] ?? draft
      choose(projectId, { ...base, result, reviewTotal: latest?.reviewTotal, note: latest?.result === result ? latest.note : '', attachments: latest?.attachments,
        fingerprint: base.fingerprint ?? latest?.fingerprint }); render()
    }, 'sm ' + (result === 'passed' ? 'tone-pass' : result === 'changes_requested' ? 'tone-rework' : 'tone-discard'))
    b.setAttribute('aria-pressed', String(draft?.result === result))
    return b
  }
  function noteField(k: string, draft?: Draft) {
    if (!draft) return null
    const label = draft.result && Object.hasOwn(feedbackNoteLabels, draft.result) ? feedbackNoteLabels[draft.result]
      : draft.kind === 'decision' && draft.answer !== undefined ? '补充说明（选填）' : undefined
    if (!label) return null
    return input(`${label} ${k}`, draft.note ?? '', 'textarea', note => {
      const latest = choices(projectId)[k] ?? draft
      chooseBuffered(projectId, { ...latest, note })
    }, undefined, {}, true, () => flushDrafts(projectId))
  }
  function feedbackCard(k: string, draft: Draft | undefined, ...content: any[]) {
    const node = keyed(attentionCard(content), k)
    if (!draft || openAttempt(projectId)) return node
    const controls = row()
    if (draft.kind !== 'blocked') {
      const add = (files: FileList) => void addFeedbackFiles(projectId, k, draft, Array.from(files))
      node.onpaste = e => {
        if (!e.clipboardData?.files.length) return
        e.preventDefault(); add(e.clipboardData.files)
      }
      node.ondragover = e => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault() }
      node.ondrop = e => { if (e.dataTransfer?.files.length) { e.preventDefault(); add(e.dataTransfer.files) } }
      controls.append(button('添加附件', () => {
        const picker = document.createElement('input')
        picker.type = 'file'
        picker.multiple = true
        picker.onchange = () => { if (picker.files) add(picker.files) }
        picker.click()
      }, 'sm'))
      for (const file of draft.attachments ?? []) {
        const remove = button('移除', () => {
          const latest = choices(projectId)[k] ?? draft
          const next = (latest.attachments ?? []).filter(f => f.id !== file.id)
          choose(projectId, { ...latest, attachments: next.length ? next : undefined }); render()
        }, 'text sm')
        remove.setAttribute('aria-label', '移除 ' + file.name)
        node.append(keyed(row(bodyText(file.name), remove), file.id))
      }
    }
    controls.append(button('撤销', () => removeChoice(projectId, k), 'text sm'))
    if (!missingFeedbackField(draft) && feedbackDraftState(projectId, draft) === 'selected') {
      controls.append(button('提交', () => submitFeedback({ projectId, key: k }), 'primary submit-one'))
    }
    node.append(controls)
    return node
  }
  return tasks.map(t => {
    const acceptance = pendingAcceptances(t)
    const decisions = t.phase === 'paused' ? [] : t.decisions.filter(d => d.answer === undefined)
    const version = isRemote(projectId) ? t.blockedRevision : blockedRevision(t)
    const blocked = version !== undefined
    if (!acceptance.length && !decisions.length && !blocked) return null
    const base: Draft = { taskId: t.id, kind: 'blocked', itemId: t.id, itemRevision: version, title: t.title, signature: String(version) }
    const currentChoice = (base: Draft) => matchingChoice(entries, base, saved => validDraft(t, saved, remote))
    const [k, draft] = currentChoice(base) ?? [draftIdentity(base), undefined]
    const taskTime = firstValidTime(t.submittedAt, t.updatedAt, remoteProjectUpdatedAt)
    const blockedTime = submittedTimeEl(taskTime, 'card-time', '提交于 ')
    const cards = section('要你处理', acceptance.length > 1 ? button(`这 ${acceptance.length} 项全部通过`, () => {
      choosePasses(projectId, acceptance.map(a => ({ ...acceptanceDraft(t.id, a), result: 'passed', reviewTotal: acceptance.length }))); render()
    }, 'sm') : null, decisions.map(d => {
      const base: Draft = { taskId: t.id, kind: 'decision', itemId: d.id, itemRevision: 1, title: d.question,
        signature: JSON.stringify([d.question, d.options]), presentationRevision: d.presentationRevision }
      const [k, draft] = currentChoice(base) ?? [draftIdentity(base), undefined]
      const answer = (value: string, debounced = false) => {
        const latest = choices(projectId)[k] ?? draft
        const next: Draft = { ...base, answer: value, note: latest?.answer === undefined ? '' : latest.note ?? '',
          attachments: latest?.attachments, fingerprint: latest?.fingerprint }
        if (debounced) {
          const optionMatched = (v?: string) => v !== undefined && d.options.includes(v)
          chooseBuffered(projectId, next, optionMatched(latest?.answer) !== optionMatched(value))
        } else { choose(projectId, next); render() }
      }
      // Controls can also be mounted in an inline row of the same task.
      const group = `${frameKey}-${projectId}-${k}`
      const hasSummary = hasCardSummaryImage(projectId, d)
      const summaryTitle = d.question.split(/\r?\n/, 1)[0].replace(/^#{1,6}\s+/, '') || '待决定说明图'
      const decisionTime = submittedTimeEl(firstValidTime(d.presentedAt, taskTime), 'card-time', '提交于 ')
      return feedbackCard(k, draft,
        hasSummary
          ? [
              el('div', { class: 'card-head' }, el('h3', { class: 'h2 grow trunc decision-title', title: summaryTitle }, summaryTitle), decisionTime),
              summaryImageBlock(projectId, t.id, 'decision', d.id, summaryTitle, d.summaryImage, d.hasSummaryImage, String(d.presentationRevision ?? 1)),
              plainTextDetails(JSON.stringify([projectId, t.id, 'decision', d.id]), d.question)
            ]
          : el('div', { class: 'card-head' }, collapsibleDetails(JSON.stringify([projectId, t.id, 'decision', d.id]), d.question, true), decisionTime),
        attentionArtifacts(projectId, t, `decision-${d.id}`, d.artifactIds),
        cardActions([...d.options, '其他'].map(option => check(option, option === '其他' ? draft?.answer !== undefined && !d.options.includes(draft.answer) : draft?.answer === option,
          () => answer(option === '其他' ? '' : option), { type: 'radio', name: group, value: option })),
        draft?.answer !== undefined && !d.options.includes(draft.answer)
          ? input(`${decisionAnswerLabel} ${k}`, draft.answer, 'textarea', value => answer(value, true), undefined, {}, true, () => flushDrafts(projectId)) : null, noteField(k, draft),
        row(resultButton(k, base, draft, 'discarded'))))
    }), acceptance.map(a => {
      const base = acceptanceDraft(t.id, a)
      const [k, draft] = currentChoice(base) ?? [draftIdentity(base), undefined]
      const hasSummary = hasCardSummaryImage(projectId, a)
      const acceptanceTime = submittedTimeEl(firstValidTime(a.submittedAt, taskTime), 'card-time', '提交于 ')
      return feedbackCard(k, draft, el('div', { class: 'card-head' }, el('h3', { class: 'h2 any grow' }, a.title), acceptanceTime),
        hasSummary
          ? [
              summaryImageBlock(projectId, t.id, 'acceptance', a.id, a.title, a.summaryImage, a.hasSummaryImage, `${a.revision}:${a.fingerprint}`),
              plainTextDetails(JSON.stringify([projectId, t.id, 'acceptance', a.id]), a.details)
            ]
          : collapsibleDetails(JSON.stringify([projectId, t.id, 'acceptance', a.id]), a.details),
        attentionArtifacts(projectId, t, `acceptance-${a.id}`, a.artifactIds),
        cardActions(row(...Object.keys(feedbackActions).map(result => resultButton(k, base, draft, result))), noteField(k, draft)))
    }), blocked ? feedbackCard(k, draft, blockedTime, (() => {
      const blockedText = t.progress || t.goal || '任务受阻'
      return callout(collapsibleDetails(JSON.stringify([projectId, t.id, 'blocked', t.id]), blockedText)!, 'danger')
    })(),
      cardActions(draft?.result === 'discarded' ? noteField(k, draft) : input(`${blockedNoteLabel} ${k}`, draft?.note ?? '', 'textarea', note => {
        const latest = choices(projectId)[k]
        chooseBuffered(projectId, { ...(latest?.result === 'discarded' ? base : latest ?? base), note })
      }, undefined, {}, true, () => flushDrafts(projectId)), row(resultButton(k, base, draft, 'discarded')))) : null)
    cards.dataset.feedbackProject = projectId
    return cards
  })
}
function missingFeedbackField(d: Draft) {
  if (d.result === 'discarded') return
  if (d.kind === 'decision') return d.answer?.trim() ? undefined : decisionAnswerLabel
  if (d.note?.trim()) return
  if (d.kind === 'blocked') return blockedNoteLabel
  if (d.result === 'changes_requested') return feedbackNoteLabels.changes_requested
}
async function revealFeedbackField(projectId: string, id: string, draft: Draft, field: string) {
  const findEditor = () => root.querySelector<HTMLElement>(
    `[data-feedback-project="${CSS.escape(projectId)}"] [data-focus="${CSS.escape(`${field} ${id}`)}"]:not([inert] *)`)
  trayOpen = false; render()
  if (!findEditor()) {
    const row = inboxRows(projectId).find(row => matchesRow(draft, row))
    if (!row) return
    const shownProject = page.kind === 'project' ? page.pid ? remoteKey(page.id!, page.pid) : page.projectId : undefined
    let ready
    if (shownProject === projectId) {
      if (tabOf(projectId) !== 'inbox') { tabsOf[projectId] = 'inbox'; remember() }
      ready = openInbox(row, active.key, false, true)
    } else if (page.inboxRow === row.id) {
      ready = loadPage().then(render)
    } else if (active === homeFrame || wideInbox) {
      collapsedInboxGroups.delete(inboxGroupId(isRemote(projectId) ? remoteSource(projectId).peer?.id : undefined))
      ready = openInbox(row, homeFrame.key, false, true)
    } else {
      ready = go(rowPage(row))
    }
    const navigation = nav
    await ready
    if (nav !== navigation) return
  }
  const editor = findEditor()
  if (!editor) return
  editor.focus({ preventScroll: true })
  const expansions = Array.from(root.querySelectorAll('.xp.open')).filter(expansion => expansion.contains(editor))
  await Promise.allSettled(expansions.flatMap(expansion => expansion.getAnimations().map(animation => animation.finished)))
  if (document.activeElement === editor) editor.closest('label')?.scrollIntoView({ block: 'center', behavior: 'instant' })
}
function previewDraftFile(projectId: string, key: string, file: FeedbackAttachment) {
  const input = { projectId, key, attachmentId: file.id }
  return previewArtifact(file.name, undefined, async () => ({ ...await req('panel.feedbackDraftFile', input), key: file.id }),
    (_key, offset) => req('panel.feedbackDraftFile', { ...input, offset }))
}
const feedbackSelection = () => draftProjectIds().flatMap(id => {
  const items = selectedChoices(id)
  return items.length ? [{ id, items }] : []
})
function dockItemTitle(raw: string) {
  const line = raw.trimStart().split(/[\r\n]/, 1)[0]
    .replace(/^(?:#{1,6}\s+|>\s*|(?:[-+*]|\d+\.)\s+)+/, '')
    .replace(/\[([^\[\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|~~|`/g, '').replace(/\s+/g, ' ').trim()
  const chars = Array.from(line)
  return chars.length > 24 ? chars.slice(0, 24).join('') + '…' : line
}
function dock() {
  const groups = feedbackSelection(), selectedKeys = new Set(groups.flatMap(g => g.items.map(([k]) => `${g.id}\0${k}`)))
  const items = groups.flatMap(({ id: projectId, items }) => items.map(([id, d]) => ({ projectId, id, d, title: dockItemTitle(d.title), field: missingFeedbackField(d) })))
  const saved = draftProjectIds().flatMap(projectId => Object.entries(choices(projectId)).flatMap(([id, d]) => {
    if (selectedKeys.has(`${projectId}\0${id}`)) return []
    const attempt = openAttempt(projectId), state = feedbackDraftState(projectId, d)
    // Stale drafts without an active attempt are auto-cleaned; keep only pending-verification and offline/unsynced drafts in the drawer.
    if (!attempt && state !== 'unavailable') return []
    return [{ projectId, id, d, attempt, state }]
  }))
  const attempts = Object.keys(feedbackRequests).filter(id => openAttempt(id))
  const count = items.length, missing = items.filter(({ field }) => field), firstMissing = missing[0], firstField = firstMissing?.field
  const label = [count && `已选 ${count} 条`, saved.length ? `${saved.length} 条保留草稿` : count && `${groups.length} 个项目`].filter(Boolean).join(' · ')
  const failures = Object.entries(feedbackRequests).filter(([id, record]) => record.reason && feedbackFailure(record) !== sheets[id].dismissed && Object.keys(choices(id)).length)
  const savedError = failures.map(([id, record]) => '「' + inboxProjectName(id) + '」未确认提交：' + record.reason).join('。')
  const message = [error, !busy && savedError, !error && notice].filter(Boolean).join('。')
  async function closeToast() {
    let clearedRejected = false
    try {
      if (!busy) for (const [id, record] of failures) {
        if (record.rejected) {
          const sheet = sheets[id]
          if (sheet?.attempt) {
            await saveSubmission({ projectId: id, items: [], attempt: { version: versionOf(sheet, 'attempt'), value: null } })
            clearedRejected = true
          }
        } else {
          await saveSubmission({ projectId: id, items: [], dismiss: feedbackFailure(record) })
        }
      }
      dismiss()
    } catch (e) { error = (e as Error).message; render() }
    finally { if (clearedRejected) void cleanupStaleDrafts() }
  }
  if (message !== toastText) {
    clearTimeout(toastTimer); toastText = message
    if (message && !error && !savedError) toastTimer = window.setTimeout(dismiss, toastAction?.label === '继续编辑' ? 6000 : 3200)
  }
  const action = toastAction ?? (error || savedError ? { label: error ? '重试' : '去核对', run: () => { dismiss(); void refresh(true) } } : undefined)
  return el('footer', { class: 'dock', 'data-key': 'dock' },
    el('div', { class: 'toasts', 'aria-live': 'polite', 'data-animate': 'fade' }, message ? el('div', { class: `toast${error || savedError ? ' danger' : ''}`, 'data-key': message, role: error || savedError ? 'alert' : 'status' },
      el('span', { class: 'grow any' }, message), action ? button(action.label, action.run, 'sm') : null,
      button('', closeToast, 'text sm icon', false, '关闭提示', 'close')) : overviewIssue ? el('div', { class: 'toast', role: 'status' },
        el('span', { class: 'grow any' }, overviewIssue), button('重试', () => refresh(true), 'sm')) : null),
    expansion(count > 0 || saved.length > 0 || attempts.length > 0, el('section', { class: 'sheet', 'aria-label': count ? '待提交' : '反馈草稿', 'data-sheet': '' },
      expansion(trayOpen && !!label, el('div', { class: 'tray-list' }, items.map(({ projectId, id, d, title, field }) => keyed(el('div', { class: 'tray-row' },
        tag(d.result ? feedbackActions[d.result] : d.kind === 'blocked' ? '受阻答复' : '决定'), el('span', { class: 'grow trunc' }, [title, field && `缺${field}`, inboxProjectName(projectId)].filter(Boolean).join(' · ')),
        button('', () => removeChoice(projectId, id), 'text icon sm', false, `移除 ${title}`, 'close')), projectId + id)), saved.map(({ projectId, id, d, attempt }) => {
        const status = attempt && attempt.keys.includes(id) ? '待核对' : '待同步'
        const title = [dockItemTitle(d.title), inboxProjectName(projectId)].filter(Boolean).join(' · ')
        return keyed(el('div', { class: 'row g2' }, el('details', { class: 'grow any' },
          el('summary', { class: 'trunc' }, `${status} · ${title}`), d.result ? tag(feedbackActions[d.result]) : null,
          [d.answer, d.note].filter(Boolean).map(value => el('div', { class: 'any', style: 'white-space:pre-wrap' }, value)),
          (d.attachments ?? []).map(file => button(file.name, () => previewDraftFile(projectId, id, file), 'sm'))),
          button('', () => removeChoice(projectId, id), 'text icon sm', !!attempt, `移除 ${title}`, 'close')), projectId + id)
      }))),
      attempts.map(id => {
        const attempt = openAttempt(id)!, checking = (attempt.checkingUntil ?? 0) > Date.now()
        const unavailable = attemptUnavailable(id)
        return keyed(el('div', { class: 'row g2' }, el('span', { class: 'grow any' }, unavailable || `${inboxProjectName(id)} · ${checking ? '正在核对' : '待核对'}`),
          button('核对提交', () => retryFeedback(id, attempt), 'sm', checking || !!unavailable)), id)
      }),
      firstField ? el('div', { class: 'row g2', 'data-key': 'missing-feedback' },
        el('span', { class: 'grow row', role: 'status' }, trayOpen ? `${missing.length} 条待填写` : [
          el('span', { class: 'trunc', title: firstMissing.title }, firstMissing.title),
          el('span', { class: 'missing-field' }, ` · 缺${firstField}`)]),
        button('去填写', () => revealFeedbackField(firstMissing.projectId, firstMissing.id, firstMissing.d, firstField))) : null,
      label ? el('div', { class: 'row g2' }, el('button', { class: 'btn text grow trunc tray-toggle', type: 'button', disabled: busy, title: label, 'aria-expanded': String(trayOpen), onclick: () => { trayOpen = !trayOpen; render() } }, label),
        count ? button('清空', () => { for (const { id, items } of groups) editChoices(id, items.map(([key]) => [key, null])); trayOpen = false; render() }, 'sm') : null,
        count ? button(`提交 ${count} 条`, submitFeedback, count > 1 ? 'primary' : '', !!firstMissing) : null) : null)))
}
function updateFeedbackOverview(project: Project) {
  all.projects = all.projects.map(p => p.ref.id === project.ref.id ? projectSummary(project) : p)
  all.attention = [...all.attention.filter(item => item.projectId !== project.ref.id), ...attention(project)]
  void cleanupStaleDrafts()
}
function updateSubmittedProject(project: Project) {
  ++refreshSeq; refreshing = false
  for (const frame of [...stack, ...inlineRows.values()]) {
    if (frame.page.inboxRow && frame.page.projectId === project.ref.id) frame.data = { current: project }
    else if (frame.data?.current?.ref.id === project.ref.id) frame.data.current = project
    else continue
    frame.load = (frame.load ?? 0) + 1
  }
  if (current?.ref.id === project.ref.id) current = project
  updateFeedbackOverview(project)
}
type ConfirmedRemote = { revision: number; keys: Set<string>; repliedBlocked: Set<string>; at: number }
const confirmedRemote = new Map<string, ConfirmedRemote>()
function pruneRemoteFeedbackLinks(links?: LinksSnapshot) {
  if (!links || !confirmedRemote.size) return
  const now = Date.now()
  for (const [projectId, record] of confirmedRemote) {
    if (now - record.at > 60_000) { confirmedRemote.delete(projectId); continue }
    const [peerId, pid] = JSON.parse(projectId) as [string, string]
    const peer = links.peers.find(p => p.id === peerId)
    const lists = [peer?.report?.projects, peer?.offlineFeedback].filter(Boolean) as NonNullable<LinksSnapshot['peers'][number]['offlineFeedback']>[]
    let matched = false
    for (const list of lists) {
      const project = list.find(p => p.id === pid)
      if (!project?.feedback || project.feedback.revision !== record.revision) continue
      matched = true
      project.feedback.tasks = project.feedback.tasks.flatMap(t => {
        const acceptance = t.acceptance.filter(a => !record.keys.has(`acceptance:${t.id}:${a.id}`))
        const decisions = t.decisions.filter(d => !record.keys.has(`decision:${t.id}:${d.id}`))
        const discardedBlocked = record.keys.has(`blocked:${t.id}`)
        const blockedRevision = discardedBlocked ? undefined : t.blockedRevision
        const blockedStatus = discardedBlocked ? undefined : record.repliedBlocked.has(t.id) ? 'replied' : t.blockedStatus
        if (!acceptance.length && !decisions.length && blockedRevision === undefined) return []
        return [{ ...t, acceptance, decisions, blockedRevision, ...(blockedStatus ? { blockedStatus } : { blockedStatus: undefined }) }]
      })
    }
    if (!matched) confirmedRemote.delete(projectId)
  }
}
function recordConfirmedRemote(projectId: string, revision: number | undefined, entries: Draft[]) {
  if (revision === undefined || !entries.length) return
  let record = confirmedRemote.get(projectId)
  if (!record || record.revision !== revision) {
    record = { revision, keys: new Set(), repliedBlocked: new Set(), at: Date.now() }
    confirmedRemote.set(projectId, record)
  } else record.at = Date.now()
  for (const d of entries) {
    if (d.kind === 'acceptance') record.keys.add(`acceptance:${d.taskId}:${d.itemId}`)
    else if (d.kind === 'decision') record.keys.add(`decision:${d.taskId}:${d.itemId}`)
    else if (d.kind === 'blocked') {
      if (d.result === 'discarded') record.keys.add(`blocked:${d.taskId}`)
      else record.repliedBlocked.add(d.taskId)
    }
  }
  pruneRemoteFeedbackLinks(all?.links)
}
function closeClearedDetail(origin: Frame, finishedRows: ReadonlySet<string>) {
  const stillPending = new Set(inboxRows().map(r => r.id))
  for (const k of expandedRows) if ([...finishedRows].some(id => !stillPending.has(id) && k.endsWith(id))) expandedRows.delete(k)
  if (origin === active && active !== homeFrame && page.projectId && !openAttempt(page.projectId)) {
    if (page.inboxRow) {
      if (finishedRows.has(page.inboxRow) && !stillPending.has(page.inboxRow)) { back(false, true); return true }
    } else if (page.kind === 'task' && page.id && finishedRows.has(inboxKey(page.projectId, page.id)) &&
      (stack.at(-2) === homeFrame || !!stack.at(-2)?.page.inboxRow) &&
      !inboxRows(page.projectId).some(r => r.taskId === page.id)) {
      back(true, true)
      return true
    }
  }
  return false
}
const submittedRows = (projectId: string, entries: Draft[]) => new Set(entries.map(d => inboxKey(projectId, d.taskId)))
const feedbackByPeer = new Map<string, Promise<unknown>>()
function submitGroup(projectId: string, choices: [string, Draft][], rows: InboxRow[], previous?: Attempt, automatic = false) {
  const submit = () => writeFeedbackGroup(projectId, choices, rows, previous, automatic)
  if (!isRemote(projectId)) return submit()
  const [peer] = JSON.parse(projectId)
  const result = (feedbackByPeer.get(peer) ?? Promise.resolve()).then(submit, submit)
  feedbackByPeer.set(peer, result)
  return result.finally(() => { if (feedbackByPeer.get(peer) === result) feedbackByPeer.delete(peer) })
}
async function writeFeedbackGroup(projectId: string, selected: [string, Draft][], rows: InboxRow[], previous?: Attempt, automatic = false) {
  const remote = isRemote(projectId)
  if (openAttempt(projectId) !== previous) throw Error('上次提交状态已更新，请刷新后核对')
  if ((previous?.checkingUntil ?? 0) > Date.now()) throw Error('正在核对上次提交')
  if (previous) {
    const unavailable = attemptUnavailable(projectId)
    if (unavailable) throw Error(unavailable)
  }
  let revision: number | undefined
  if (!previous) {
    const overview = all, links: LinksSnapshot | undefined = remote ? await req('workspace.links', { operation: 'read' }) : undefined
    if (links) pruneRemoteFeedbackLinks(links)
    if (links && overview === all) all = { ...all, links }
    const project = links ? remoteSource(projectId, links.peers).project?.feedback : all.projects.find(p => p.ref.id === projectId)
    if (!project) throw Error('项目已隐藏或读不到')
    revision = project.revision
    selected = selected.filter(([, draft]) => feedbackDraftState(projectId, draft, links) === 'selected')
    if (!selected.length) return []
    if (openAttempt(projectId)) throw Error('上次提交还没确认，请先重试核对')
  }
  if (!selected.length || !selected.every(([key, entry]) => entry && JSON.stringify(choices(projectId)[key]) === JSON.stringify(entry))) throw Error('选择已更新，请核对')
  const entries = selected.map(([, draft]) => draft), keys = selected.map(([key]) => key)
  const prepare = { ...changeFor(projectId, Object.keys(choices(projectId)).map(key => [key, undefined]), null), exact: true }
  const version = prepare.attempt!.version
  const signature = await digest(JSON.stringify(entries))
  let input = previous?.input
  let rejected = false
  // A confirmed partial review reduces the expected pending count for the
  // remaining checked siblings. Keep the original count until receipt proof.
  const remaining = (key: string) => {
    if (keys.includes(key)) return null
    const draft = choices(projectId)[key]
    if (draft?.kind !== 'acceptance' || !draft.reviewTotal) return
    const submitted = entries.filter(d => d.kind === 'acceptance' && d.taskId === draft.taskId && d.reviewTotal === draft.reviewTotal)
    if (submitted.length) return { ...draft, reviewTotal: draft.reviewTotal - submitted.length }
  }
  const finish = (value: Attempt | null) => saveSubmission({ ...prepare, items: prepare.items.map(item => ({ ...item, value: value ? undefined : remaining(item.key) })),
    attempt: { version: version + 1, value } })
  if (input && previous?.signature !== signature) throw Error('上次提交的选择与当前不同，请刷新后核对')
  if (!input) input = JSON.parse(JSON.stringify({ projectId: remote ? JSON.parse(projectId)[1] : projectId, revision, requestId: crypto.randomUUID(), items: await feedbackItems(entries) })) as DelegatedFeedback
  const attempt = { signature, input, keys, ...(remote ? { rows: rows.filter(row => entries.some(d => matchesRow(d, row))) } : {}), reason: previous?.reason || '上次提交尚未核实' }
  const timeoutMs = input.items.some(item => item.attachments?.length) ? 150_000 : 30_000
  // Another panel may recover an abandoned request only after the entire transfer and receipt window.
  await saveSubmission({ ...prepare, attempt: { version, value: remote ? { ...attempt, checkingUntil: Date.now() + timeoutMs + 30_000 } : attempt } })
  const changes = changesDuringFeedback
  let updated: Project | undefined
  let receiptChange = false
  try {
    const expected = await digest(JSON.stringify(input))
    let proof: string | undefined
    if (remote) {
      const reply = await req('workspace.linkFeedback', { id: JSON.parse(projectId)[0], ...input }, timeoutMs)
      if (reply.requestId !== input.requestId) throw Error('待核对：回执编号不匹配')
      if (reply.state !== 'submitted') { rejected = reply.state === 'rejected'; throw Error(reply.reason || '对端未确认提交') }
      proof = reply.fingerprint
    } else {
      const local: Project | undefined = previous?.input ? (await req('project.read', { projectId })).project : undefined
      const prior = local?.requests.find(record => record.id === input!.requestId)
      if (prior) { proof = prior.fingerprint; rejected = proof !== expected; updated = local }
      else {
        const before = changes?.get(projectId) ?? 0
        const reply = await req('project.feedback', input)
        proof = reply?.project?.ref?.id === projectId ? reply.project.requests?.find((record: {id: string}) => record.id === input!.requestId)?.fingerprint : undefined
        if (proof === expected) {
          updated = reply.project
          receiptChange = (changes?.get(projectId) ?? 0) > before
        }
      }
    }
    if (proof !== expected) throw Error('待核对：缺少匹配的写入凭证')
  } catch (exception) {
    const reason = exception instanceof Error ? exception.message : '提交未确认'
    await finish({ ...attempt, reason, rejected: rejected || (!remote && (exception as any)?.code === 'invalid_request'), ...(automatic || previous?.autoChecked ? { autoChecked: true } : {}) })
    throw Error(reason)
  }
  await finish(null)
  // Local feedback posts one project change before returning its committed snapshot.
  if (receiptChange && changes) {
    const count = changes.get(projectId)!
    if (count > 1) changes.set(projectId, count - 1)
    else changes.delete(projectId)
  }
  if (updated) updateSubmittedProject(updated)
  else if (remote) recordConfirmedRemote(projectId, input.revision, entries)
  return entries
}
let reconciling = false, reclaimTimer = 0
async function reconcileFeedback() {
  if (!all || busy || pendingEdits || reconciling) return
  reconciling = true
  let earliestClaim = Infinity
  try {
    if (all.links) for (const id of Object.keys(feedbackRequests)) {
      const a = openAttempt(id)
      if (busy || !isRemote(id) || !a) continue
      if (a.checkingUntil && a.checkingUntil > Date.now()) {
        earliestClaim = Math.min(earliestClaim, a.checkingUntil)
        continue
      }
      if (a.autoChecked || attemptUnavailable(id)) continue
      try {
        const origin = active
        const sent = await submitGroup(id, attemptChoices(id, a), a.rows ?? [], a, true)
        notice = `已提交 ${sent.length} 条`
        closeClearedDetail(origin, submittedRows(id, sent))
      } catch { await readSheets() } // Another panel may already own or have resolved the attempt.
    }
  } catch (e) { error = (e as Error).message }
  finally {
    clearTimeout(reclaimTimer)
    if (Number.isFinite(earliestClaim)) reclaimTimer = window.setTimeout(() => void refresh(true), earliestClaim - Date.now())
    reconciling = false; render()
    void cleanupStaleDrafts()
  }
}
async function actOnFeedback(work: () => Promise<void>, needsOverview: () => boolean) {
  if (busy) return
  const changes = changesDuringFeedback = new Map<string, number>()
  await act(work, false)
  changesDuringFeedback = undefined
  if (changes.size) refreshChanged(changes.keys())
  else if (needsOverview()) void refreshOverview()
  void readSheets().then(() => { render(); void cleanupStaleDrafts() }).catch(() => {})
}
async function retryFeedback(id: string, attempt: Attempt) {
  flushDrafts()
  const origin = active
  await actOnFeedback(async () => {
    await edits
    if (draftFailure) throw Error(draftFailure)
    try {
      const sent = await submitGroup(id, attemptChoices(id, attempt), attempt.rows ?? [], attempt)
      notice = `已提交 ${sent.length} 条`
      closeClearedDetail(origin, submittedRows(id, sent))
    } catch (e) { if (feedbackRequests[id]?.reason !== (e as Error).message) throw e }
  }, () => isRemote(id) || !!feedbackRequests[id]?.rejected)
}
async function submitFeedback(only?: { projectId: string; key: string }) {
  flushDrafts()
  const groups = feedbackSelection().flatMap(group => {
    if (!only) return [group]
    if (group.id !== only.projectId) return []
    const items = group.items.filter(([key]) => key === only.key)
    return items.length ? [{ ...group, items }] : []
  })
  if (!groups.length || groups.some(({ items }) => items.some(([, d]) => missingFeedbackField(d)))) return
  const origin = active
  await actOnFeedback(async () => {
    await edits
    if (draftFailure) throw Error(draftFailure)
    const before = inboxRows()
    const batchFinished = new Set<string>()
    const results = await Promise.all(groups.map(async ({ id: projectId, items }) => {
      try {
        const rows = before.filter(r => r.projectId === projectId)
        const sent = await submitGroup(projectId, items, rows)
        const pending = new Set(inboxRows(projectId).map(row => row.id))
        for (const key of submittedRows(projectId, sent)) {
          if (pending.has(key)) continue
          batchFinished.add(key)
          const row = rows.find(row => row.id === key)
          if (row) finishing.set(key, { row, index: before.indexOf(row) })
        }
        return { sent: sent.length }
      } catch (e) { return { sent: 0, rejected: { projectId, reason: (e as Error).message } } }
    }))
    const sent = results.reduce((count, result) => count + result.sent, 0), rejected = results.flatMap(r => r.rejected ? [r.rejected] : [])
    trayOpen = false
    if (rejected.length) {
      error = rejected.filter(r => feedbackRequests[r.projectId]?.reason !== r.reason).map(r => `「${inboxProjectName(r.projectId)}」未确认提交：${r.reason}`).join('。')
      if (sent) notice = `其余已提交 ${sent} 条`
      const id = rejected[0].projectId
      if (!isRemote(id)) toastAction = { label: '去看看', run: () => { void go({ kind: 'project', projectId: id }) } }
    } else if (sent) notice = `已提交 ${sent} 条`
    if (batchFinished.size) setTimeout(() => {
      for (const id of batchFinished) finishing.delete(id)
      if (!closeClearedDetail(origin, batchFinished)) render()
    }, 700)
  }, () => groups.some(({ id }) => isRemote(id) || feedbackRequests[id]?.rejected))
}
const taskTone = { working: 'work', decision: 'need', review: 'need', rework: 'work', completed: 'ok', blocked: 'bad', paused: 'idle' }
function taskList(tasks: { id?: string; title: string; state: keyof typeof labels; updatedAt?: string; open?: () => any }[]) {
  return tasks.length ? tasks.map((t, i) => keyed(item(t.title, [labels[t.state], t.updatedAt && relative(t.updatedAt)].filter(Boolean).join(' · '), t.open, dot(taskTone[t.state])), t.id ?? String(i))) : emptyState('还没有任务')
}
function artifactTab(projectId: string, tasks: { id: string; title: string; artifacts: Artifact[]; updatedAt?: string }[], projectUpdatedAt?: string, revision?: number): ProjectTab {
  const latest = latestTaskArtifacts(tasks)
  return { count: latest.length, body: () => {
    if (!latest.length) return emptyState('还没有成果')
    return latest.map(([task, artifact]) => {
      const source = artifact.registeredAt ? '登记' : task.updatedAt ? '任务更新' : '项目更新'
      const summary = task.title + ' · ' + source + ' ' + relative(artifact.registeredAt || task.updatedAt || projectUpdatedAt)
      const key = JSON.stringify([projectId, task.id, artifact.id])
      const confirm = form.expiring === key
      const controls = revision === undefined ? null : confirm ? row(button('确认标为过期', () => act(async () => {
        const result = await req('project.expireArtifact', { projectId, revision, taskId: task.id, artifactId: artifact.id })
        updateSubmittedProject(result.project)
        delete form.expiring
      }), 'danger sm'), button('取消', () => { delete form.expiring; render() }, 'sm'))
        : button('标为过期', () => { form.expiring = key; render() }, 'sm')
      const entry = item(artifactTitle(artifact), summary, artifact.url || isRemote(projectId) ? () => launchArtifact(projectId, task.id, artifact) : undefined)
      return keyed(card(artifactEntry(entry, projectId, task.id, artifact), controls), key)
    })
  } }
}
function projectLeadRow(label: string, tone: string, description?: string, controls?: HTMLElement) {
  return el('div', { class: 'project-lead' },
    el('div', { class: 'project-lead-head row g2 wrap' },
      el('span', { class: 'h2 row g2 none' }, dot(tone), label),
      description ? el('span', { class: 'project-lead-desc any' }, description) : null),
    controls)
}
function projectPage() {
  if (!current) return skeleton()
  const p = current
  const reason = workspaceTarget && 'error' in workspaceTarget ? workspaceTarget.error : !workspaceTarget ? '正在查找项目工作区…' : ''
  const roleAgents = projectLeadPanel?.roleAgents
  if (page.kind === 'project-settings') return [projectLeadSettings(p.ref.id), sectionCard('分工', null, ...(roleAgents?.length ? Object.entries(roles).map(([k, title]) => agentSelect(roleAgents, title, p.roles[k as keyof typeof roles])) : [bodyText(catalogIssue(roleAgents))]), button('保存', () => act(async () => { const s = await req('project.settings', { projectId: p.ref.id, revision: p.revision, roles: { design: form['设计'], code: form['代码'], review: form['审查'] } }); current = s.project; if (projectLeadPanel) projectLeadPanel.binding.revision = s.project.revision; markSaved(); notice = '已保存' }), 'primary', !roleAgents?.length || Object.values(roles).some(label => !form[label]))),
    sectionCard('开放给了谁', null, peers().filter(peer => peer.state === 'active' && isProjectShared(p, peer)).map(peer => bodyText(peer.name))), mutedText(`目录：${p.ref.path}`), button('导出记录', () => orca.files?.saveAs({ suggestedName: 'project-record.json', mimeType: 'application/json', data: JSON.stringify(p, null, 2) })),
    button(p.hidden ? '恢复显示' : '隐藏项目', () => act(async () => { await req('project.visibility', { projectId: p.ref.id, revision: p.revision, hidden: !p.hidden }); await go({ kind: 'home' }, true); await refresh() })),
    sectionCard('删除项目', null, callout('先导出记录，再从 Orca 移除项目并删除工作间记录，磁盘文件保留。有打开的会话时会拒绝。'), check('确认删除这个项目的全部工作间记录', !!form.delete, v => { form.delete = v; render() }), button('删除项目', () => act(async () => { const result = await req('project.delete', { projectId: p.ref.id, revision: p.revision, confirm: p.ref.id }); clearChoices(p.ref.id); await go({ kind: 'home' }, true); await refresh(); notice = `已删除，记录已导出：${result.exportPath}` }), 'danger', !form.delete))]
  if (page.kind === 'task') {
    const t = p.tasks.find(t => t.id === page.id)
    if (!t) return callout('任务已不存在，请返回项目。')
    const artifact = latestTaskArtifacts([t])[0]?.[1]
    const workers = projectAgents(p.ref.id).filter(a => a.taskId === t.id)
    const historyRow = (title: string, h: Acceptance['history'][number], result: string, item: Pick<FeedbackTarget, 'itemId' | 'kind'>, artifactIds?: string[], noteLabel?: string) => {
      const decision = item.kind === 'decision'
      const summary = row(decision ? renderMarkdown(title) : el('strong', { class: 'any' }, title),
        decision ? renderMarkdown(result) : tag(result), h.source && bodyText(h.source), h.at && small(new Date(h.at).toLocaleString()))
      const note = h.note ? el('div', {}, noteLabel ? el('strong', {}, noteLabel + '：') : null, renderMarkdown(h.note)) : null
      const files = h.attachments?.length ? row(h.attachments.map(f => button(f.name, () =>
        previewFeedbackFile({ projectId: p.ref.id, taskId: t.id, ...item, itemRevision: h.revision }, f), 'sm'))) : null
      return card(summary, note, files, artifactButtons(p.ref.id, t, artifactIds))
    }
    const records = [...t.decisions.flatMap(d => {
      const h = d.history?.at(-1)
      return h ? [historyRow(d.question, h, d.answer === null ? '已丢弃' : h.result, { itemId: d.id, kind: 'decision' }, d.artifactIds)] : []
    }), ...t.acceptance.flatMap(a => {
      const h = a.history?.at(-1)
      return h?.revision === a.revision ? [historyRow(a.title, h, acceptanceStatuses[h.result],
        { itemId: a.id, kind: 'acceptance' }, a.artifactIds, h.result === 'passed' ? '通过留言' : undefined)] : []
    })]
    return [row(tag(labels[taskState(t)], taskTone[taskState(t)]), small(`${p.ref.name} · ${relative(t.updatedAt)}更新`)),
      page.fromInbox ? null : feedbackCards(p.ref.id, [t]),
      sectionCard('进展', null, renderMarkdown(t.progress)),
      sectionCard('现在谁在做', null, !live.ok ? bodyText(agentStatusText()) : workers.length ? workers.map(a => agentRow(a)) : emptyState('暂无执行者'),
        live.ok && live.truncated ? bodyText('agent 状态未全部读取') : null),
      fold(active.key + '-goal', '目标', () => renderMarkdown(t.goal), { defaultOpen: true }),
      artifact ? fold(active.key + '-artifacts', '成果', () => [
        artifactButton(p.ref.id, t.id, artifact, ''),
        page.fromInbox ? artifactButtons(p.ref.id, t, t.artifacts.filter(a => a.id !== artifact.id).map(a => a.id)) : null
      ]) : null,
      records.length ? fold(active.key + '-records', '反馈', () => records) : null]
  }
  const id = p.ref.id, w = projectLead ?? { runId: p.runId, revision: p.revision }
  const choose = (choice: ProjectSwitchChoice) => chooseProjectLead(id, p.revision, choice)
  const sending = w.takeover?.state === 'sending'
  const picker = (mode: 'existing' | 'new') => act(async () => {
    form.leadPicker = form.leadPicker === mode ? '' : mode
    delete form.unbindRun
    if (form.leadPicker) await loadPage()
  }, false)
  const data = projectLeadPanel
  const launch = button(p.runId || w.takeover && w.takeover.state !== 'expired' && Date.parse(w.takeover.expiresAt) > Date.now() ? '重开主会话' : '新建主会话', () => choose({ mode: 'new' }), p.runId ? 'sm' : 'primary sm', !!reason || sending, reason)
  const change = button('换代理或模型', () => picker('new'), 'sm', !!reason || sending, reason)
  const existing = button('绑定已有会话', () => picker('existing'), 'sm', !!reason || sending, reason)
  const agents = data?.availableAgents
  const chooser = !form.leadPicker ? null : !data ? detailReadState('会话') : form.leadPicker === 'existing'
    ? leadChoices(w, data.sessions, choose, true)
    : sectionCard('新会话', null, agents?.length ? [
        agentSelect(agents, '新会话代理', data.leadAgents.primary.agent),
        input('模型（可选）', '', 'text', undefined, '留空使用默认模型'),
        button('创建并绑定', () => choose({ mode: 'new', agent: form['新会话代理'], model: form['模型（可选）']?.trim() || undefined }), 'primary', !form['新会话代理'] || sending)
      ] : callout(data.workspaceError || catalogIssue(agents)))
  const openMain = button('打开会话', () => act(async () => {
    notice = ''
    try {
      const result = await req('project.openMain', { projectId: p.ref.id })
      notice = result.multipleConversations ? '已打开项目所在的工作区；如果有多个对话，点一下主会话的标签' : '已打开项目所在的工作区'
    } catch (e) { await loadPage(); throw e }
  }), 'primary sm', !!reason, reason)
  return [projectLeadRow('主会话', w.session?.online === 'online' ? 'ok' : '', p.runId ? leadDescription(w, '主会话') : undefined,
      el('div', { class: 'project-lead-actions row g2 wrap' }, p.runId ? openMain : null, launch, existing, change, p.runId ? unbindButton(w, true) : null)),
    confirmUnbind(w, id), pendingLead(w.takeover, () => choose({ mode: 'cancel' })), chooser,
    reason ? callout(reason) : null,
    !live.ok ? bodyText(agentStatusText()) : null,
    projectTabs(p.ref.id, {
      inbox: { count: projectCount(p.ref.id), body: () => inbox(p.ref.id) },
      tasks: { count: p.tasks.length, body: () => taskList(p.tasks.map(t => ({ ...t, state: taskState(t),
        open: () => go({ kind: 'task', projectId: p.ref.id, id: t.id }) }))) },
      artifacts: artifactTab(p.ref.id, p.tasks, p.updatedAt, p.ref.hostId === 'local' ? p.revision : undefined)
    })]
}
function sharingFields(p: LinksSnapshot['peers'][number]) {
  if (!form.sharing) form.sharingRevision = all.links!.revision
  const draft: Sharing = form.sharing ??= { scope: p.scope, allProjects: p.allProjects === true, projectIds: [...p.projectIds], delegateFeedback: p.delegateFeedback === true }
  const scope = select('开放范围', scopes, draft.scope, v => { draft.scope = v as Sharing['scope']; if (v !== 'details') draft.delegateFeedback = false; markDirty(); form.touched = true; render() })
  return [scope, check('允许对方代为处理', draft.delegateFeedback === true, v => { draft.delegateFeedback = v; markDirty(); form.touched = true; render() }, { disabled: p.state !== 'active' || draft.scope !== 'details' }),
    draft.scope === 'details' ? bodyText('对方提交的决定、验收和受阻答复会直接在本机生效。') : null,
    draft.scope !== 'none' ? sectionCard('开放哪些项目', null,
    row(check('全部项目', draft.allProjects, v => { markDirty(); form.touched = true; draft.allProjects = v; render() }, { 'data-focus': 'all-projects' }), bodyText('以后新加的项目也会自动开放给对方')),
    all.projects.map(pr => check(pr.ref.name, isProjectShared(pr, draft), v => {
      markDirty(); form.touched = true; draft.projectIds = v ? [...draft.projectIds, pr.ref.id] : draft.projectIds.filter(id => id !== pr.ref.id)
    }, { disabled: draft.allProjects }))) : null]
}
async function saveSharing(id: string, revision = form.sharingRevision) {
  all.links = await req('workspace.links', { operation: 'share', revision, id, ...form.sharing })
  form.sharingRevision = all.links!.revision
}
function peerPage() {
  if (all.linksError) return connectionDirectoryIssue(all.linksError)
  const p = peer()
  if (!p) return callout('连接不存在，请返回。')
  if (page.pid) {
    const key = remoteKey(p.id, page.pid!), report = p.status === 'connected' ? p.report : undefined
    const pr = report?.projects.find(pr => pr.id === page.pid)
    if (p.status !== 'connected') {
      const rows = inboxRows(key)
      return [callout(remoteUnavailable(key)), rows.length ? projectTabs(key, { inbox: { count: rows.length, body: () => inbox(key, rows) } }) : null]
    }
    if (!report || !pr) return callout('现在看不到这个项目')
    if (report.scope !== 'details') return [bodyText(`来自「${p.name}」，只读`), bodyText(`对方只开放了项目摘要 · ${Object.values(pr.counts).reduce((sum, n) => sum + n, 0)} 个任务 · 待处理 ${pr.pending} 项`)]
    const rows: DisplayRow[] = [...inboxRows(key)], agents = pr.activity?.agents.filter(isActiveAgent) ?? []
    const addReadOnly = (kind: DisplayRow['kind'], index: number, title: string, details: string[]) => {
      rows.push({ id: JSON.stringify(['readonly', key, kind === 'agent' ? 'agent' : 'task', index, title]), projectId: key, kind, title, details, count: details.length })
    }
    agents.forEach((agent, i) => {
      if (agent.state === 'need') addReadOnly('agent', i, agent.title, [agentName(agent.agent), agent.taskTitle ?? ''].filter(Boolean))
    })
    pr.tasks?.forEach((t, i) => {
      if (t.phase === 'blocked' && t.blockedPending && !pr.feedback) addReadOnly('blocked', i, t.title, ['任务受阻'])
      if (!pr.feedback || t.phase === 'paused') {
        if (t.decisions.length) addReadOnly('decision', i, t.title, t.decisions)
        if (t.acceptance.length) addReadOnly('review', i, t.title, t.acceptance)
      }
    })
    const displayRows = combineTaskRows(rows)
    const readOnly = !pr.feedback && (report.feedbackTruncated ? '待处理内容超过同步上限，本项目暂时只读' : '对方未开放代为处理')
    const lead = mainAgentInfo(report.mainAgent)
    return [projectLeadRow('主 agent', lead.tone, lead.title), bodyText(`来自「${p.name}」，${pr.feedback ? '可代为处理' : '只读'}`),
      projectTabs(key, {
        inbox: { count: displayRows.length, body: () => [readOnly ? bodyText(readOnly) : null, inbox(key, displayRows)] },
        tasks: { count: pr.tasks?.length ?? 0, body: () => taskList(pr.tasks ?? []) },
        ...(pr.feedback?.tasks.some(t => t.artifacts.length) && { artifacts: artifactTab(key, pr.feedback.tasks, pr.updatedAt) })
      })]
  }
  const original = p.relation ?? 'none'
  const relationship = form.relation ?? original
  const first = !p.relation && !p.sharingSet
  const editing = !p.sharingSet || form.editingSharing
  const changeRelation = (value: string) => {
    markDirty()
    form.relation = value
    if (first && !form.touched) {
      form.sharing = { scope: value === 'above' ? 'summary' : 'none', allProjects: value === 'above', projectIds: [...p.projectIds] }
      form['开放范围'] = form.sharing.scope
    }
    render()
  }
  const save = () => act(async () => {
    if (relationship !== original) {
      all.links = await req('workspace.links', { operation: 'relate', revision: form.sharingRevision ?? all.links!.revision,
        id: p.id, relation: relationship === 'none' ? null : relationship })
      form.sharingRevision = all.links!.revision
    }
    if (editing && (form.touched || first && relationship !== 'none' || !p.sharingSet && relationship === original)) {
      await saveSharing(p.id)
    }
    active.form = form = {}
    markSaved()
    notice = '已保存'
  })
  const summary = [scopes[p.scope], p.scope !== 'none' && (sharesAllProjects(p) ? '全部项目' : p.projectIds.length + ' 个项目'),
    p.scope === 'details' && (p.delegateFeedback ? '允许代为处理' : '仅查看')].filter(Boolean).join(' · ')
  return [row(tag(statuses[p.status], connectionTone(p.status) || 'idle'), small('最后同步 ' + relative(p.lastSyncAt))),
    sectionCard('组织关系', null, row(Object.entries({ above: '上级', peer: '平级', below: '下级', none: '不标' }).map(([value, title]) =>
      check(title, relationship === value, () => changeRelation(value), { type: 'radio', name: active.key + '-relation', value, disabled: p.state !== 'active' })))),
    sectionCard('向对方开放', null, editing ? sharingFields(p) : row(bodyText(summary),
      button('修改', () => { form.editingSharing = true; render(); root.querySelector<HTMLElement>('[data-focus="开放范围"]')?.focus() }, 'sm'))),
    editing || relationship !== original ? row(button('保存', save, 'primary', p.state !== 'active'),
      button('取消', () => { active.form = form = {}; markSaved(); render() })) : null,
    row(check('确认断开', !!form.revoke, v => { form.revoke = v; render() }), button('断开连接', () => act(async () => {
      all.links = await req('workspace.links', { operation: 'revoke', id: p.id }); back(false, true); await refresh()
    }), 'danger', !form.revoke))]
}
function linksPage() {
  if (all.linksError) return connectionDirectoryIssue(all.linksError)
  const s = all.links!
  const address = (host: string) => host.includes(':') ? `[${host}]` : host
  const host = s.detectedHost
  const name = input('工作间名称', s.name, 'text', () => render())
  const invitation: LinksSnapshot['invitation'] = form.invitation
  const code = invitation ? el('textarea', { class: 'in', rows: 2, readonly: true, 'aria-label': '邀请连接码', 'data-focus': '邀请连接码', value: invitation.code }) as HTMLTextAreaElement : null
  return [
    s.error ? card(callout(s.error, 'danger'), bodyText(`监听地址：${address(s.host)}:${s.port}`),
      row(button('重试监听', () => act(async () => {
        all.links = await req('workspace.links', { operation: 'retry-listen' })
        if (all.links?.listening) notice = '监听已恢复'
      }, false), 'primary'),
      host && host !== s.host ? button(`改用 ${host}`, () => act(async () => {
        const url = s.publicUrl ? new URL(s.publicUrl) : undefined
        if (url && url.hostname === new URL('http://' + address(s.host)).hostname) url.hostname = address(host)
        all.links = await req('workspace.links', { operation: 'configure', revision: s.revision, enabled: s.enabled,
          host, port: s.port, publicUrl: url?.origin ?? '', tls: s.tls })
        if (form['监听 IP'] === s.host) delete form['监听 IP']
        if (form['访问地址'] === s.publicUrl) delete form['访问地址']
        delete form.invitation
        if (all.links?.listening) notice = '监听地址已更新'
      }, false)) : null)) : null,
    card(name, button('保存名称', () => act(async () => {
      all.links = await req('workspace.links', { operation: 'rename', revision: s.revision, name: form['工作间名称'] })
      form['工作间名称'] = all.links!.name
      notice = '名称已保存'
    }), '', !form['工作间名称'].trim() || form['工作间名称'].trim() === s.name)),
    card(button('邀请', () => act(async () => {
      const { invitation, ...links } = await req('workspace.links', { operation: 'invite' })
      all.links = links
      for (const key of ['监听 IP', '端口', '访问地址', 'enabled']) delete form[key]
      form.invitation = invitation
      notice = '已生成连接码'
    }), s.error || form['对方的连接码']?.trim() ? '' : 'primary'),
    invitation && code && Date.parse(invitation.expiresAt) > Date.now() ? card(
      small(`有效至 ${new Date(invitation.expiresAt).toLocaleTimeString()}`), code,
      row(button('复制连接码', async () => {
        error = ''; notice = ''
        if (Date.parse(invitation.expiresAt) <= Date.now()) {
          delete form.invitation; error = '连接码已过期，请重新邀请'
        } else {
          try {
            await navigator.clipboard.writeText(invitation.code)
            notice = '已复制连接码'
          } catch {
            root.querySelector<HTMLTextAreaElement>('[aria-label="邀请连接码"]')?.select()
            if (document.execCommand('copy')) notice = '已复制连接码'
            else error = '无法自动复制，请复制选中的连接码'
          }
        }
        render()
      }), button('取消连接码', () => act(async () => {
        all.links = await req('workspace.links', { operation: 'cancel-invite' })
        delete form.invitation
        notice = '已取消连接码'
      })))) : null),
    card(input('对方的连接码', '', 'textarea', () => render()),
    button('加入', () => act(async () => {
      const previous = new Set(peers().map(p => p.id))
      all.links = await req('workspace.links', { operation: 'join', code: form['对方的连接码'].trim() })
      notice = peers().some(p => !previous.has(p.id) && p.status === 'pending') ? '连接结果待核对，请刷新原连接' : '已加入工作间'
      form['对方的连接码'] = ''
    }), !s.error && form['对方的连接码'].trim() ? 'primary' : '', !form['对方的连接码'].trim())),
    fold(active.key + '-advanced', '高级', () => [
      check('启用工作间连接', form.enabled ?? s.enabled, v => { markDirty(); form.enabled = v }),
      input('监听 IP', s.host), input('端口', String(s.port), 'number'), input('访问地址', s.publicUrl),
      check('TLS', form.tls ?? s.tls, v => { markDirty(); form.tls = v }),
      input('TLS 证书', '', 'textarea'), input('TLS 私钥', '', 'password'),
      button('保存连接设置', () => act(async () => {
        all.links = await req('workspace.links', { operation: 'configure', revision: s.revision, enabled: form.enabled ?? s.enabled, host: form['监听 IP'], port: Number(form['端口']), publicUrl: form['访问地址'], tls: form.tls ?? s.tls, certificate: form['TLS 证书'], privateKey: form['TLS 私钥'] })
        form['TLS 私钥'] = ''; form['TLS 证书'] = ''; delete form.invitation
        if (all.links?.error) throw new Error(all.links.error)
        markSaved()
        notice = '已保存'
      })),
      bodyText(s.listening || '未监听')]),
    peers().some(p => p.status === 'pending') ? button('核对连接', () => act(async () => { all.links = await req('workspace.links', { operation: 'refresh' }); await refresh() })) : null]
}
const a2aFinishedStates = new Set(['TASK_STATE_COMPLETED', 'TASK_STATE_CANCELED'])
const a2aStates: Record<string, string> = {
  TASK_STATE_SUBMITTED: '已提交', TASK_STATE_WORKING: '处理中', TASK_STATE_COMPLETED: '已完成',
  TASK_STATE_INPUT_REQUIRED: '等你回复', TASK_STATE_FAILED: '失败', TASK_STATE_CANCELED: '已取消',
  TASK_STATE_REJECTED: '已拒绝', TASK_STATE_AUTH_REQUIRED: '等待授权', TASK_STATE_UNSPECIFIED: '状态未知'
}
const exchangeLabel = (entry: any) => (entry.direction === 'incoming' ? '收到' : '发出') + ' · ' + (a2aStates[entry.task?.status?.state] ?? '状态未知')
function a2aCurrentSection(entries: any[] | undefined) {
  if (!entries?.length) return null
  const active = entries.filter(e =>
    Boolean(e.error) ||
    !a2aFinishedStates.has(e.task?.status?.state) ||
    (e.notification !== undefined && !['sent', 'none'].includes(e.notification))
  )
  if (active.length) {
    return sectionCard('当前往来', null, active.slice(-10).map((e: any) => card(
      exchangeLabel(e),
      e.error ? callout(e.error, 'danger') : null,
      e.task?.status?.timestamp ? small(relative(e.task.status.timestamp)) : null
    )))
  }
  const latest = entries.at(-1)
  return sectionCard('最近往来', null, row(bodyText(exchangeLabel(latest)), latest.task?.status?.timestamp && small(relative(latest.task.status.timestamp))))
}
function connectionPage() {
  if (all.connectionsError) return connectionDirectoryIssue(all.connectionsError)
  const c = detail?.connection, a = detail?.a2a, f = detail?.feishu, type = c?.type ?? form['类型'] ?? 'a2a'
  if (page.id && !c) {
    const saved = all.connections?.find(c => c.id === page.id)
    return [saved ? row(bodyText(saved.type === 'a2a' ? 'A2A agent' : '飞书'), bodyText(connectionStates[saved.state])) : null,
      detailReadState('连接设置')]
  }
  const approval = detail?.approvalMode || active.approvalMode
  const connected = c?.enabled && c.state === 'connected'
  const editing = !connected || form.editing
  const toggle = () => {
    active.form = form = editing ? {} : { editing: true }
    markSaved()
    render()
  }
  const checkConnection = () => act(async () => {
    detail = await req('workspace.connections', { operation: 'check', connectionId: c.id })
    if (active.data) active.data.connection = detail
    if (detail.connection.state === 'connected') notice = '检查完成'
  }, false)
  return [active.error ? detailReadState('连接设置') : null,
    c ? card(row(el('strong', { class: 'any' }, c.name), bodyText(type === 'a2a' ? 'A2A agent' : '飞书'),
      tag(connectionStates[c.state as keyof typeof connectionStates], connectionTone(c.state) || 'idle')),
      row(type === 'a2a' ? button('检查连接', checkConnection, 'sm', !c.enabled) : null,
        connected ? button(editing ? '取消编辑' : '编辑配置', toggle, 'sm') : null),
      !connected && c.message ? callout(c.message, 'danger') : null) : null,
    editing ? card(
      !c ? select('类型', { a2a: 'A2A agent（Hermes 等）', feishu: '飞书' }, 'a2a', () => render()) : null,
      input('名字', c?.name || ''), check('启用这个连接', form.enabled ?? c?.enabled ?? false, v => { markDirty(); form.enabled = v; render() }),
    type === 'a2a' ? [input('对方的地址', a?.url || ''), input('对方的令牌', '', 'password'), input('主 agent 监听端口', String(a?.port ?? 0), 'number'), input('主 agent 的令牌', '', 'password'), a?.listening ? bodyText(a.listening) : null, approval === null ? bodyText('正在读取审批方式…') : approval ? bodyText(`电脑操作的批准：${approval}`) : null, c && (a?.inboundSecretSaved || a?.outboundSecretSaved) ? bodyText('令牌已保存时，留空保留。') : null] : [input('App ID', f?.feishu.appId || ''), input('App Secret', '', 'password'), input('允许的用户', f?.feishu.senderIds.join('\n') || '', 'textarea'), input('允许的会话', f?.feishu.chatIds.join('\n') || '', 'textarea')],
    button('保存', () => act(async () => { const split = (s: string) => s.split(/[\n,，]/).map(s => s.trim()).filter(Boolean); const result = await req('workspace.connections', { operation: 'save', ...(c ? { connectionId: c.id } : { type }), name: form['名字'], ...(type === 'a2a' ? { revision: a?.revision ?? 0, enabled: form.enabled ?? c?.enabled ?? false, url: form['对方的地址'], port: Number(form['主 agent 监听端口']), inboundToken: form['主 agent 的令牌'], outboundToken: form['对方的令牌'] } : { revision: f?.revision ?? 0, feishu: { enabled: form.enabled ?? c?.enabled ?? false, appId: form['App ID'], senderIds: split(form['允许的用户']), chatIds: split(form['允许的会话']) }, appSecret: form['App Secret'] }) }); markSaved(); if (active.data) active.data.connection = result; active.form = {}; form = active.form; detail = result; active.page = { kind: 'connection', id: result.connection.id }; page = active.page; remember(); await refresh(); notice = '已保存' }), 'primary'),
    c ? [check('确认删除这个连接的设置、凭据和往来记录', !!form.delete, v => { form.delete = v; render() }), button('删除连接', () => act(async () => { await req('workspace.connections', { operation: 'delete', connectionId: c.id, confirm: true }); back(false, true); await refresh() }), 'danger', !form.delete)] : null) : null, a ? a2aCurrentSection(a.entries) : null]
}
function backupDescription(binding: WorkspaceBinding) {
  const b = binding.backup
  if (!b || b.phase === 'opening' || (b.phase === 'unavailable' && !b.problem)) return '备用正在启动'
  if (b.phase === 'single') return '只有一种 agent，不配备用'
  if (b.phase === 'unavailable' || b.phase === 'failed') return '没有备用' + (b.problem ? '：' + b.problem : '')
  if (b.phase === 'standby' && !backupInCharge(b)) return `备用 ${agentName(b.agent)} 待命`
  const phase = { standby: '待命', probing: '等待主用确认', taking: '正在接管', active: '处理中', handoff: '正在交接', returning: '等待主用接回' }[b.phase]
  return `备用 ${agentName(b.agent)} · ${phase} · 当前${backupInCharge(b) ? '备用' : '主用'}负责`
}
function backupStatus(w: WorkspaceBinding, projectId?: string) {
  const b = w.backup
  if (!b) return null
  const retry = projectId && b.phase === 'failed' ? [
    check('已核对工作区会话，确认重新开备用', !!form['retry-' + b.cycle], v => { form['retry-' + b.cycle] = v; render() }),
    button('重新开备用', () => act(async () => {
      await req('lead.retry', { projectId, revision: w.revision, confirm: true })
      delete form['retry-' + b.cycle]; await refresh(); await loadPage()
    }, false), '', !form['retry-' + b.cycle])
  ] : null
  return [retry, b.problem && b.phase !== 'unavailable' && b.phase !== 'failed' ? callout(b.problem, 'danger') : null]
}
function leadDescription(binding: WorkspaceBinding | undefined, label: string) {
  const s = binding?.session
  const backup = binding && (binding.backup || (binding.runId && label === '主会话')) ? backupDescription(binding) : ''
  if (!s) return binding?.runId ? ['已绑定' + label, backup].filter(Boolean).join(' · ') : `还没有${label}`
  const status = label === '主 agent' ? localMainStyle(s).label
    : s.online !== 'unknown' ? mainAgentStates[s.online] : live.ok || page.kind === 'project-settings' ? agentStatusText() : ''
  return [binding?.backup ? '主用 ' + agentName(s.agent) : agentName(s.agent), s.title, status, backup].filter(Boolean).join(' · ')
}
type SwitchChoice = WorkspaceSwitchChoice
type ProjectSwitchChoice = Omit<ProjectLeadSwitch, 'revision'> & { model?: string }
function pendingLead(t: MainTakeover | undefined, cancel?: () => unknown, workspace = false) {
  if (!t) return null
  const minutes = t.state === 'expired' ? 0 : Math.max(0, Math.ceil((Date.parse(t.expiresAt) - Date.now()) / 60000))
  const title = t.target.title || agentName(t.target.agent)
  const status = t.error || (workspace ? `${t.state === 'sending' && !t.target.handle ? '正在启动对话' : '等待接管绑定'} · ${title}` : `正在等 ${title} 接管`)
  return card(callout(minutes ? `${status}，还剩 ${minutes} 分钟` : '对方没在有效期内完成绑定', !minutes || t.error ? 'danger' : ''),
    minutes && t.backupAgent ? bodyText(`接管后会自动配一个 ${agentName(t.backupAgent)} 备用`) : null,
    cancel ? button('取消', cancel, '', workspace && t.state === 'sending' && t.target.workspace === '') : null)
}
function leadChoices(w: WorkspaceBinding, sessions: AgentSession[] | undefined, choose: (input: SwitchChoice & { mode: 'cancel' | 'existing' }) => unknown,
  project = false, firstSetup?: { confirmation?: string; blocked: boolean }) {
  const label = project ? '主会话' : '主 agent'
  return [
    sectionCard('在线会话', null, sessions?.map(s => card(row(el('span', { class: 'grow any' }, s.title || agentName(s.agent)),
      w.session?.handle === s.handle ? tag(`当前${label}`) : button(w.runId ? '换成它' : project ? '绑定' : '设为主 agent',
        () => choose({ mode: 'existing', handle: s.handle }), '', firstSetup?.blocked)),
    bodyText(project ? agentName(s.agent) : `${agentName(s.agent)} · ${s.workspaceName} · ${s.path}`))),
    !sessions ? detailReadState('在线会话') : !sessions.length ? emptyState('没有可接管的在线会话') : null)]
}
function chooseProjectLead(id: string, revision: number, input: ProjectSwitchChoice) {
  return act(async () => {
    const { binding, warning }: ProjectLead = await req('project.lead', { projectId: id, revision, ...input, replace: input.mode === 'new' || input.mode === 'existing' }, 90_000)
    if (warning) notice = warning
    delete form.leadPicker
    delete form.unbindRun
    for (const f of stack) {
      if (f.page.kind === 'project' && f.page.projectId === id && f.data?.current?.runId === binding.runId) f.data.lead = binding
    }
    markSaved(); await loadPage()
  }, false)
}
function unbindButton(w: WorkspaceBinding, project = false) {
  return button(project ? '解绑主会话' : '解绑', () => {
    form.unbindRun = w.runId
    form.closeTerminal = false
    delete form.editingMain
    delete form.leadPicker
    render()
  }, 'sm text', w.takeover?.state === 'sending')
}
function confirmUnbind(w: WorkspaceBinding, projectId?: string) {
  if (!w.runId || form.unbindRun !== w.runId) return null
  const terminal = !w.bot && w.session?.handle && !w.session.handle.startsWith('orca_session_id:')
  const cancel = () => { delete form.unbindRun; delete form.closeTerminal; render() }
  return el('div', { class: 'card stack g2 unbind' },
    bodyText(projectId ? '仅解除主会话绑定，保留项目代码、任务和验收历史。' : '仅解除绑定并清理 Bot 职责段，不删项目代码与任务记录。'),
    terminal ? check('同时关闭原会话终端', !!form.closeTerminal, value => { form.closeTerminal = value }) : null,
    row(button('确认解绑', () => act(async () => {
      const args = { revision: w.revision, closeTerminal: !!terminal && !!form.closeTerminal }
      const result = projectId ? await req('project.lead.unbind', { projectId, ...args }, 60_000) : await req('workspace.agent.unbind', args, 60_000)
      delete form.unbindRun; delete form.closeTerminal
      notice = result.botNote || result.warning || '已解绑'
      await refresh()
    }), 'danger', w.takeover?.state === 'sending'), button('取消', cancel)))
}
function projectLeadSettings(id: string) {
  const data = projectLeadPanel
  if (!data) return sectionCard('主会话', null, skeleton())
  const w = data.binding
  const choose = (input: ProjectSwitchChoice) => chooseProjectLead(id, w.revision, input)
  const actingBackup = data.backupPrimaryUnavailable ? w.backup : undefined
  const backupSession = data.sessions.find(s => s.handle === actingBackup?.handle)
  const primaryAgent = actingBackup ? backupSession?.agent || actingBackup.agent : w.session?.agent
  const agents = data.availableAgents ?? []
  const { primary, backup } = data.leadAgents
  const primaryLabel = '默认主用', backupLabel = '备用代理', newLabel = '新会话代理', noBackup = '(none)'
  const backupOptions = { [noBackup]: '不设备用', ...Object.fromEntries(agents.map(a => [a.id, a.name])) }
  const missingBackup = !!backup && !Object.hasOwn(backupOptions, backup.agent)
  if (!active.dirty || !Object.hasOwn(backupOptions, form[backupLabel])) form[backupLabel] = missingBackup ? '' : backup?.agent ?? noBackup
  const primarySelect = agentSelect(agents, primaryLabel, primary.agent)
  const launchSelect = agentSelect(agents, newLabel, primary.agent)
  const newPrimary = form[primaryLabel], newBackup = form[backupLabel]
  const changes = {
    ...(newPrimary && newPrimary !== primary.agent && { primary: { agent: newPrimary } }),
    ...(newBackup && newBackup !== (backup?.agent ?? noBackup) && { backup: newBackup === noBackup ? null : { agent: newBackup } })
  }
  const duplicate = changes.backup ? [newPrimary, primaryAgent].includes(newBackup)
    : !('backup' in changes) && !!newPrimary && current?.leadAgents?.backup?.agent === newPrimary
  return sectionCard('主会话', null, !w.runId && w.takeover ? null : el('p', { class: 'any' }, leadDescription(w, '主会话')),
    backupSession && w.takeover?.state !== 'sending' ? button('将当前代管备用转正为主会话', () => choose({ mode: 'promote' }), 'primary') : null,
    w.runId ? unbindButton(w, true) : null, confirmUnbind(w, id),
    pendingLead(w.takeover, () => choose({ mode: 'cancel' })), backupStatus(w, id), leadChoices(w, data.sessions.filter(s => s.handle !== backupSession?.handle), choose, true),
    agents.length ? section('启动偏好', primarySelect,
      select(backupLabel, backupOptions, form[backupLabel], () => render(), missingBackup ? `${agentName(backup.agent)} 已不可用，请选择` : undefined),
      duplicate ? callout('主用与备用需要选择不同的代理', 'danger') : null,
      button('保存主会话设置', () => act(async () => {
        await req('project.settings', { projectId: id, revision: w.revision, leadAgents: changes })
        delete form[newLabel]
        markSaved(); await loadPage(); notice = '已保存'
      }, false), '', duplicate || !Object.keys(changes).length)) : callout(data.workspaceError || catalogIssue(data.availableAgents)),
    section('新会话', agents.length ? launchSelect : null,
      button('新开一个主会话', () => choose({ mode: 'new', agent: form[newLabel] }), 'primary', !form[newLabel])))
}
function detailReadState(label: string) {
  if (!active.error) return skeleton()
  return row(callout(label + '暂时无法读取。' + active.error, 'danger'), button('重试', () => { active.error = undefined; render(); void loadPage().then(render) }, 'sm'))
}
function mainPage() {
  const w = all.workspace, workspaces = targets?.workspaces ?? []
  const setup: SetupPreview | undefined = targets?.setup
  const confirmation = setup?.confirmation
  const firstConfirmation = w.runId ? undefined : confirmation
  const codexHomeChanged = setup?.codexHome !== undefined && 'CODEX_HOME' in form && form.CODEX_HOME !== setup.codexHome
  const firstBlocked = !w.runId && (!!setup?.error || codexHomeChanged)
  const frame = active
  const mainAction = (action: () => Promise<unknown>) => act(async () => {
    delete frame.form.mainError
    try { await action(); frame.dirty = false }
    catch (e) { frame.form.mainError = (e as Error).message }
    await refresh()
  }, false)
  const switchMain = async (input: SwitchChoice) => {
    const setupConfirmation = input.mode === 'cancel' ? undefined : firstConfirmation
    const send = () => req('workspace.agent.switch', { revision: w.revision, ...input, setupConfirmation }, 90_000)
    return mainAction(async () => {
      const result = await send()
      if (result.warning) notice = result.warning
      delete frame.form.editingMain
    })
  }
  const bots: import('./model').BotTarget[] = targets?.bots ?? []
  const bot = bots.find(b => b.id === form.Bot) ?? bots.find(b => b.id === w.bot?.id) ?? bots.find(b => b.agents?.length) ?? bots[0]
  const botAgents = bot?.agents ?? []
  const currentBot = !!bot && bot.id === w.bot?.id
  const selected = botAgents.includes(form['Bot 代理']) ? form['Bot 代理'] : botAgents.find(a => a === (currentBot ? w.session?.agent : bot?.agent)) ?? botAgents[0]
  if (selected) form['Bot 代理'] = selected
  if (bot) form.Bot = bot.id
  const switching = !!(w.backup || w.switchingBotAgent)
  const mode = form.mainMode ?? (w.bot || !w.runId && bots.some(b => b.agents?.length) ? 'bot' : 'new')
  const loadingAgents = targets?.agentWorkspace !== form['工作区']
  const availableAgents = loadingAgents ? null : targets?.availableAgents
  const usesCodex = targets?.projectUsesCodex || w.session?.agent === 'codex' || w.takeover?.target.agent === 'codex'
    || (mode === 'bot' ? selected : form.Agent ?? defaultAgent(availableAgents ?? [])) === 'codex'
  const blocked = switching || !!w.takeover && w.takeover.state !== 'expired'
  const ready = !!w.runId
  const editing = !blocked && (!w.runId || w.botStopped || form.editingMain || !!form.mainError && !confirmation)
  const status = w.session?.online ?? 'unknown'
  const hooks = usesCodex && setup?.codexHooks ? bodyText('在 Codex CLI 输入 /hooks，信任 SessionStart、PreToolUse 和 Stop 后生效。请确认 Codex 会话所在 PATH 可运行 Node ≥22。 ' + setup.codexHooks) : null
  const toggle = () => {
    active.form = form = { 工作区: targets?.agentWorkspace, editingMain: !form.editingMain }
    markSaved()
    render()
  }
  return [ready ? card(row(el('strong', { class: 'any' }, w.bot?.name || w.session?.title || '主 agent'),
      w.session ? bodyText(agentName(w.session.agent)) : null, tag(mainAgentStates[status], status === 'online' ? 'ok' : 'idle')),
      w.bot?.reason ? bodyText(w.bot.reason) : null,
      row(button('打开会话', () => act(async () => {
        const result = await req('workspace.agent.openMain', { revision: w.revision })
        if (!result.opened) throw Error('无法打开会话，请检查在线状态')
        if (result.workspaceOnly) notice = '已打开工作区，请选择主会话标签'
      }, false), 'sm', !w.session), button(editing ? '取消更换' : '更换', toggle, 'sm', blocked), unbindButton(w)))
    : null, confirmUnbind(w),
    w.switchingBotAgent && !w.botStopped ? callout(`等待 ${agentName(w.switchingBotAgent)} 接管`) : null,
    w.backup ? callout('原接管正在处理，完成后可更换主 agent') : null,
    backupStatus(w),
    !targets || active.error ? detailReadState('在线会话') : null,
    form.mainError && form.mainError !== setup?.error ? callout(form.mainError, 'danger') : null,
    setup?.error ? callout(setup.error, 'danger') : null,
    editing && targets ? [
      tabButtons('切换方式', [{ id: 'bot', name: '本机 Bot' }, { id: 'new', name: '新建会话' }, { id: 'existing', name: '已有会话' }], mode, id => { form.mainMode = id; render() }),
      el('div', { class: 'sec sec-card lead-picker', role: 'tabpanel', id: active.key + '-tab' },
        mode === 'existing' ? leadChoices(w, targets.sessions, switchMain, false, { blocked: firstBlocked })
        : mode === 'bot' ? bot ? [
          select('Bot', Object.fromEntries(bots.map(b => [b.id, b.name])), bot.id, () => { delete form['Bot 代理']; render() }, undefined, !w.runId ? tag('推荐', 'ok') : undefined),
          botAgents.length ? select('Bot 代理', Object.fromEntries(botAgents.map(id => [id, agentName(id)])), selected ?? '', () => render()) : callout('该 Bot 暂无可启动的代理'),
          button(currentBot ? '切换代理' : '设为主 agent', () => switchMain({ mode: 'bot', botId: bot.id, agent: selected }), 'primary',
            !selected || firstBlocked || currentBot && selected === w.session?.agent && !w.botStopped)
        ] : bodyText('暂无可用 Bot。可在 Orca 创建 Bot，或选择新建会话。')
        : [!bots.some(b => b.agents?.length) ? bodyText('暂无可用 Bot，可直接新建会话。') : null,
          select('工作区', Object.fromEntries(workspaces.map((s: any) => [s.workspace, s.name + ' · ' + s.path])), targets.agentWorkspace, () => { delete form.Agent; render(); void loadPage().then(render) }),
          availableAgents?.length ? agentSelect(availableAgents) : bodyText(loadingAgents ? '正在读取可用代理…' : catalogIssue(availableAgents)),
          button('创建并绑定', () => switchMain({ mode: 'new', workspace: form['工作区'], agent: form.Agent }), 'primary', !availableAgents?.length || firstBlocked)])
    ] : null,
    w.takeover ? pendingLead(w.takeover, () => switchMain({ mode: 'cancel' }), true) : null,
    setup ? fold(frame.key + '-setup-options', '首次配置与高级选项', () => card(
      confirmation ? el('ul', { class: 'setup-paths' }, setup.paths.map(file => el('li', {}, file))) : null,
      mutedText('备份与执行记录：' + setup.backupRoot),
      w.runId && confirmation ? button('确认修复', () => mainAction(() => req('workspace.setup', { confirmation }, 60_000)), 'primary', codexHomeChanged) : null,
      setup.codexHome !== undefined ? [
        input('CODEX_HOME', setup.codexHome, 'text', () => render(), '留空使用默认目录'),
        button('保存 Codex 目录', () => mainAction(async () => {
          const result = await req('workspace.setup.codexHome', { path: frame.form.CODEX_HOME })
          frame.form.CODEX_HOME = result.path
        }), 'sm', !codexHomeChanged)] : null, hooks)) : null,
    w.runId ? fold(active.key + '-binding-' + (w.session?.handle ?? ''), '诊断与绑定详情', () => [
      w.bot?.soul ? bodyText('已写入职责说明' + (w.bot.soul.backup ? ' · 备份位置：' + w.bot.soul.backup : '')) : null,
      el('dl', { class: 'kv' }, Object.entries({ Run: w.runId || '未绑定', 会话: w.session?.handle || '未知', 目录: w.session?.path || '未知', 绑定时间: w.boundAt || '未知', 授权边界: w.securityBoundary || '未知' }).map(([k, v]) => [el('dt', {}, k), el('dd', {}, v)]))
    ]) : null]
}
const connectionDirectoryIssue = (message: string) => [callout(message, 'danger'), button('重试', () => refresh(), 'sm')]
function settingsPage() {
  return [
    all.versionLabel ? mutedText(all.versionLabel) : null,
    sectionCard('主 agent', null, mainAgentLine(all.workspace.session, () => go({ kind: 'main' }), !!all.workspace.runId, false)),
    sectionCard('外部连接', all.connectionsError ? null : button('添加连接', () => go({ kind: 'connection' }), 'sm'),
      all.connectionsError ? connectionDirectoryIssue(all.connectionsError) : all.connections?.length ? row(connectionChips()) : emptyState('暂无外部连接')),
    sectionCard('工作间连接', all.linksError ? null : button('邀请或加入', () => go({ kind: 'links' }), 'sm'),
      all.linksError ? connectionDirectoryIssue(all.linksError) : peers().length
        ? row(peers().map(p => keyed(entityChip(p.name, () => go({ kind: 'peer', id: p.id }), connectionTone(p.status), statuses[p.status]), p.id)))
        : emptyState('尚未连接其他工作间')),
    sectionCard('当前设备', null,
      select('我在哪台电脑上', Object.fromEntries((all.machines ?? []).map(m => [m.id, m.name])), 'local', v => { active.dirty = false; persist('panel.machine', v) })),
    sectionCard('隐藏的项目', null, all.hidden?.length ? all.hidden.map(p => keyed(item(p.name, p.path, () => go({ kind: 'project-settings', projectId: p.id })), p.id)) : emptyState('没有隐藏的项目'))]
}
function titleOf(f: Frame) {
  const p = f.page, project = f.data?.current, peer = all?.links?.peers.find(x => x.id === p.id)
  switch (p.kind) {
    case 'project': return p.pid ? (peer?.report?.projects ?? peer?.offlineFeedback)?.find(x => x.id === p.pid)?.name ?? '项目' : project?.ref.name ?? all?.projects.find(x => x.ref.id === p.projectId)?.ref.name ?? '项目'
    case 'task': return (p.projectId && isRemote(p.projectId) ? remoteFeedback(p.projectId)?.tasks.find(t => t.id === p.id)?.title : undefined) ?? f.data?.task?.title ?? project?.tasks.find(x => x.id === p.id)?.title ?? all?.attention.find(x => x.projectId === p.projectId && x.taskId === p.id)?.title ?? '任务'
    case 'peer': return peer?.name ?? '工作间连接'
    case 'connection': return !p.id ? '添加连接' : f.data?.connection?.connection?.name ?? all?.connections?.find(c => c.id === p.id)?.name ?? '连接'
    default: return ({ home: '工作间', settings: '设置', main: '主 agent', links: '邀请或加入', 'project-settings': '项目设置' } as Record<string, string>)[p.kind] ?? '工作间'
  }
}
const loadIssue = (f: Frame) => el('div', { class: 'card', role: 'alert' }, el('h2', { class: 'h2' }, '这一页没读出来'), el('p', { class: 'any' }, f.error),
  button('重试', () => { f.error = undefined; const ready = f === homeFrame ? refresh(true) : loadPage(f); render(); void ready.then(render) }, 'sm'))
const settingsDetail = (p: Page) => p.kind === 'connection' || p.kind === 'main'
function content(): any {
  if (page.kind === 'main') return mainPage()
  if (page.kind === 'connection') return connectionPage()
  if (active.error) return loadIssue(active)
  if (page.inboxRow) return inboxBody(active)
  if (!active.data) return skeleton()
  if (page.projectId) return current ? projectPage() : callout('项目已被移除或不可用')
  if (page.kind === 'peer' || page.pid) return peerPage()
  if (page.kind === 'links') return all.links || all.linksError ? linksPage() : callout('没有可用的工作间连接设置')
  if (page.kind === 'settings') return settingsPage()
  return null
}
function pageHeading(tag: string, f: Frame) { return heading(tag, f.key, titleOf(f)) }
function backButton() {
  const parent = stack.at(-2)!, title = wideInbox && parent === homeFrame ? '组织' : titleOf(parent)
  return returnButton(title, () => back(), !wideInbox && parent === homeFrame && all ? total() : 0)
}
const projectSettingsButton = () => page.kind === 'project' && !page.pid ? button('项目设置', () => go({ kind: 'project-settings', projectId: page.projectId }), 'text sm') : null
function layer(f: Frame, isTop: boolean) {
  const skip = !isTop && f.mounted
  const contents = skip ? null : isTop ? content() : null
  if (isTop) f.mounted = true
  return pageLayer(f.key, titleOf(f), isTop, f === leaving, direction, skip, contents)
}
function render() {
  if (searchRenderTimer) { clearTimeout(searchRenderTimer); searchRenderTimer = 0 }
  if (!all) {
    updateChildren(root, el('div', {}, toolbar(true, false, pageHeading('h1', homeFrame)),
      el('div', { class: 'initial' }, error || overviewIssue ? card(el('p', {}, error || overviewIssue), button('重试', () => refresh(true), 'sm')) : skeleton())))
    return
  }
  const animations: PendingAnimation[] = []
  renderCache = { inboxByProject: new Map(), projectCounts: new Map() }
  renderedInlineKeys.clear()
  try {
    beginRender()
    const atHome = active === homeFrame, depth = stack.length - 1, masked = !wideInbox && !atHome
    const manual = refreshing === 'manual'
    const refreshButton = button('', () => refresh(true), `text icon${manual ? ' spin' : ''}`, manual, '刷新', 'refresh')
    const homeButton = !wideInbox && depth > 1 ? button('', () => back(true), 'text sm', false, '回首页', 'home') : null
    if (homeButton && total()) homeButton.append(pill(total())!)
    const header = toolbar(true, busy,
      masked ? backButton() : null, pageHeading('h1', masked ? active : homeFrame),
      masked ? projectSettingsButton() : null, homeButton, refreshButton,
      !masked ? button('', () => go({ kind: 'settings' }, true), 'text icon', false, '设置', 'settings') : null)
    const skipHome = masked && homeFrame.mounted
    const homeLayer = pageLayer(homeFrame.key, '组织首页', !masked, leaving === homeFrame, atHome ? direction : '', skipHome, skipHome ? null : home(), true)
    if (!masked) homeFrame.mounted = true
    const frames = stack.slice(1)
    if (leaving && leaving !== homeFrame && !frames.includes(leaving)) frames.push(leaving)
    const pane = frames.length ? detailPane(wideInbox, atHome,
      !atHome ? toolbar(false, !wideInbox, backButton(), pageHeading('h2', active), projectSettingsButton(),
        depth > 1 ? button('', () => back(true), 'text sm icon', false, '关闭，回到组织', 'close') : null) : null,
      frames.map(f => layer(f, f === active))) : null
    root.setAttribute('aria-busy', String(busy))
    pendingAnimations = animations
    updateChildren(root, el('div', {}, header, el('div', { class: `layers${wideInbox && !atHome ? ' has-pane' : ''}`, 'data-key': 'layers', inert: busy }, homeLayer, wideInbox ? railSeparator() : null, pane), dock()))
    pendingAnimations = undefined
    flushAnimations(animations)
    observePendingPreviews()
    if (artifactMenu && (!artifactMenu.opener.isConnected || !artifactMenu.opener.hasAttribute('aria-haspopup') || artifactMenu.opener.closest('[inert]'))) closeArtifactMenu()
  } finally {
    renderCache = undefined
    pendingAnimations = undefined
  }
}
let railWidth: number | undefined
const minRail = 240
function railSize() {
  const width = root.clientWidth
  const max = Math.max(minRail, Math.floor(Math.min(width * .55, width - 404)))
  const value = Math.round(Math.max(minRail, Math.min(max, railWidth ?? Math.min(width * .33, 340))))
  return { max, value }
}
function resizeRail(next = railWidth) {
  railWidth = next
  const { max, value } = railSize()
  root.style.setProperty('--rail', value + 'px')
  const handle = root.querySelector('.rail-separator')
  handle?.setAttribute('aria-valuemax', String(max))
  handle?.setAttribute('aria-valuenow', String(value))
}
function railSeparator() {
  const { max, value } = railSize()
  return el('div', { class: 'rail-separator', role: 'separator', tabindex: 0, 'data-key': 'rail-separator',
    'aria-label': '调整待处理栏宽度', 'aria-orientation': 'vertical', 'aria-valuemin': minRail,
    'aria-valuemax': max, 'aria-valuenow': value, title: '拖动调整栏宽，双击恢复默认宽度',
    onkeydown: (e: KeyboardEvent) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(e.key) || e.altKey) return
      e.preventDefault()
      resizeRail(railSize().value + (e.key === 'ArrowLeft' ? -10 : 10))
      railWidth = railSize().value
      remember()
    } })
}
root.addEventListener('dblclick', e => {
  if (!(e.target as Element).matches('.rail-separator')) return
  railWidth = undefined; resizeRail(); remember()
})
root.addEventListener('pointerdown', e => {
  const handle = e.target as HTMLElement
  if (!handle.matches('.rail-separator') || e.button !== 0 || !e.isPrimary) return
  const start = railSize().value
  handle.setPointerCapture(e.pointerId)
  handle.classList.add('dragging')
  handle.onpointermove = event => {
    if (event.pointerId === e.pointerId) resizeRail(start + event.clientX - e.clientX)
  }
  handle.onlostpointercapture = () => {
    handle.onpointermove = handle.onlostpointercapture = null
    handle.classList.remove('dragging')
    if (wideInbox) { railWidth = railSize().value; remember() }
  }
})
document.addEventListener('pointerdown', e => { if (artifactMenu && !artifactMenu.node.contains(e.target as Node)) closeArtifactMenu() }, true)
window.addEventListener('resize', () => closeArtifactMenu())
window.addEventListener('scroll', () => closeArtifactMenu(), true)
document.addEventListener('keydown', e => {
  if (e.isComposing || e.keyCode === 229 || !(e.key === 'Escape' || e.altKey && e.key === 'ArrowLeft') || busy || document.querySelector('dialog[open]')) return
  if (e.key === 'Escape' && artifactMenu) closeArtifactMenu(true)
  else if (trayOpen) { trayOpen = false; render() }
  else if (active !== homeFrame) back()
  else if (e.key === 'Escape' && expandedRows.size && !wideInbox) { expandedRows.clear(); lastInline = ''; remember(); render() }
  else return
  e.preventDefault()
})
let panelHidden = false
new ResizeObserver(([entry]) => {
  if (!entry.contentRect.width) { panelHidden = true; return }
  if (panelHidden) { panelHidden = false; syncIfStale(2000) }
  const wide = entry.contentRect.width >= 620
  if (wide) resizeRail()
  if (wide === wideInbox) return
  wideInbox = wide
  if (wide && active === homeFrame && lastInline && expandedRows.has(lastInline)) {
    const detail = inlineRows.get(lastInline)
    const opener = detail && Array.from(root.querySelectorAll<HTMLElement>('[data-inbox-row]')).find(e => e.dataset.inboxRow === detail.page.inboxRow && !e.closest('[inert]'))
    if (detail && opener) {
      detail.opener = opener
      organizationScroll = root.querySelector<HTMLElement>('.home-layer')?.scrollTop ?? 0
      stack.push(detail); useFrame(detail); remember()
    }
  }
  if (all) render()
}).observe(root)
async function start() {
  try {
    const [saved] = await Promise.all([orca.storage.get('panel.home'), readSheets()]) as any[]
    if (Number.isFinite(saved?.railWidth)) resizeRail(saved.railWidth)
    if (Array.isArray(saved?.collapsedInboxGroups)) for (const id of saved.collapsedInboxGroups) collapsedInboxGroups.add(id)
    if (saved?.at && Date.now() - saved.at < 30 * 60_000) {
      opened = saved.opened ?? opened; Object.assign(tabsOf, saved.tabs); more = !!saved.more
      if (Array.isArray(saved.pages)) {
        const pages = saved.pages.slice(1).flatMap((p: any): Page[] => {
          if (p.kind === 'agents') return []
          if (p.kind === 'relation') return [{ kind: 'peer', id: p.id }]
          if (p.kind === 'peer-project') return [{ ...p, kind: 'project' }]
          if (p.kind === 'add-connection') return [{ kind: 'connection' }]
          if (p.kind === 'task' && p.inboxRow && p.projectId && p.id) p.inboxRow = inboxKey(p.projectId, p.id)
          return routes.includes(p.kind) && p.kind !== 'home' ? [p] : []
        })
        stack.push(...pages.slice(-2).map(frameFor)); useFrame(stack.at(-1)!)
      }
      if (Array.isArray(saved.inlineInbox)) for (const p of saved.inlineInbox as Page[]) {
        if (p?.kind !== 'task' || typeof p.inboxRow !== 'string' || !p.projectId || !p.id) continue
        p.inboxRow = inboxKey(p.projectId, p.id)
        lastInline = homeFrame.key + p.inboxRow
        expandedRows.add(lastInline)
        inlineRows.set(lastInline, frameFor(p))
      }
    }
    orca.plugin.on('panel.draftsChanged', () => {
      if (busy) return
      if (pendingEdits || bufferedDrafts.size) {
        draftsDirty = true
        if (pendingEdits) draftsNeedRead = true
        return
      }
      void readSheets().then(() => { render(); void cleanupStaleDrafts() }).catch(e => { error = e.message; render() })
    })
    orca.plugin.on('project.changed', ({ projectId }) => {
      if (changesDuringFeedback) changesDuringFeedback.set(projectId, (changesDuringFeedback.get(projectId) ?? 0) + 1)
      else refreshChanged([projectId])
    })
    orca.plugin.on('workspace.inboxChanged', () => refreshChanged())
    orca.plugin.on('workspace.agentsChanged', () => {
      if (readingAgents) agentsChangedWhileReading = true
      else loadAgents(false)
      scheduleAgentsPageReload()
    })
    orca.plugin.on('workspace.open', () => {
      if (stack.some(f => f.page.inboxRow)) { void refresh(); return }
      void go({ kind: 'home' }, true).then(() => refresh())
    })
    await refresh()
  } catch (e) { error = (e as Error).message; render() }
}
void start()
setInterval(() => syncIfStale(15000), 15000)
setInterval(() => {
  if (page.kind === 'main' && all?.workspace.takeover ||
    page.kind === 'project-settings' && projectLeadPanel?.binding.takeover ||
    page.kind === 'project' && projectLead?.takeover) render()
}, 30000)
