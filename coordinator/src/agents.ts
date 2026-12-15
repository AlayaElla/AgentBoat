import { type Project, type LiveAgent, type AgentsSnapshot, type AgentSession, type MainStatus } from './model'
import type { HostApi, HostResult } from 'orca/host'
import type { TargetInventory } from './runtime'
import { compareTaskTime, projectKey } from './store'

export type { LiveAgent, AgentsSnapshot } from './model'
type Read = (args: string[]) => Promise<any>
export const maxAgentWorkspaces = 256, maxAgents = 2000

export function sessionTitle(agent: string | null, ...values: unknown[]) {
  const base = (value: string) => value.toLowerCase().replace(/[\s_-]+/g, '').replace(/\d+$/, '')
  for (const value of values) {
    if (typeof value !== 'string') continue
    const title = value.trim()
    if (title && !/^(?:会话|主会话|项目主会话|新会话|new chat|session)$/i.test(title) && base(title) !== base(agent || '')) return title
  }
}

function latestTaskTitle(project: Project) {
  let latest: Project['tasks'][number] | undefined
  for (const t of project.tasks) {
    if (t.phase !== 'working' && !(t.phase === 'ready' && t.acceptance.some(a => a.status === 'pending' || a.status === 'changes_requested'))) continue
    if (!latest || compareTaskTime(t, latest) >= 0) latest = t
  }
  return latest?.title
}

// Host status is authoritative; worker history only identifies a saved execution.
export async function readAgents(host: HostApi<'worker'>, read: Read, projects: Project[], main?: AgentSession,
  targets?: Promise<TargetInventory | undefined>): Promise<AgentsSnapshot> {
  const at = Date.now()
  try {
    const signal = AbortSignal.timeout(12_000)
    const list = await host.call('workspace.list', {}, { signal })
    const visible = new Map(projects.filter(p => !p.hidden).map(p => [p.ref.id, p]))
    const workspaceId = main?.workspace.replace(/^id:/, '')
    const mainWorkspace = list.workspaces.find(w => (w.hostId ?? 'local') === 'local' && w.id === workspaceId)
    let status: MainStatus = { state: 'unknown' }
    const sample = (state: string, since: number): MainStatus => {
      if (!Number.isFinite(since) || since <= 0 || !['working', 'blocked', 'waiting', 'done'].includes(state)) return { state: 'unknown' }
      const mapped = agentState(state as HostResult<'agents.list'>['agents'][number]['state'])
      return mapped === 'done' ? { state: 'idle' } : { state: mapped, since }
    }
    if (main && main.handle.startsWith('orca_session_id:')) {
      try {
        const matches = targets ? (await targets)?.sessions.filter(s => s.handle === main.handle && s.workspace === main.workspace)
          : await read(['worktree', 'ps', '--limit', '10000']).then(inventory => {
            if (inventory.truncated || inventory.hostScope?.omittedHostIds?.includes('local')) return
            return inventory.worktrees.filter((w: any) => w.address?.environment === 'local' && (w.hostId ?? 'local') === 'local' && !w.isArchived && w.address.worktree === main.workspace)
              .flatMap((w: any) => w.agents ?? []).filter((a: any) => !a.parentPaneKey && main.handle === 'orca_session_id:' + /^structured-agent-session-(.+):[^:]+$/.exec(a.paneKey ?? '')?.[1])
              .map((a: any) => ({ state: a.state, stateStartedAt: a.stateStartedAt, online: a.subagentObservation === 'live' ? 'online' : a.subagentObservation === 'exited' ? 'offline' : 'unknown' }))
          })
        if (matches?.length === 1) {
          const [match] = matches
          if (match.online === 'offline') status = { state: 'offline' }
          else if (match.online === 'online') status = sample(match.state, match.stateStartedAt)
        }
      } catch { status = { state: 'unknown' } }
    }
    const local = list.workspaces.filter(w => (w.hostId ?? 'local') === 'local' && w.projectId && visible.has(projectKey('local', w.projectId)))
    if (mainWorkspace) { const index = local.indexOf(mainWorkspace); if (index >= 0) local.splice(index, 1); local.unshift(mainWorkspace) }
    let truncated = list.truncated || local.length > maxAgentWorkspaces
    const workers = new Map<string, any[]>(), agents: LiveAgent[] = []
    const targetsList = local.slice(0, maxAgentWorkspaces)
    const listed = new Array<HostResult<'agents.list'>>(targetsList.length)
    const fetchController = new AbortController()
    const fetchSignal = AbortSignal.any([signal, fetchController.signal])
    let nextIndex = 0
    const fetchWorkspace = async () => {
      while (!fetchSignal.aborted && nextIndex < targetsList.length) {
        const index = nextIndex++
        const w = targetsList[index]
        const project = visible.get(projectKey('local', w.projectId!))
        fetchSignal.throwIfAborted()
        try {
          listed[index] = await host.call('agents.list', { workspaceId: w.id }, { signal: fetchSignal }).catch(error => {
            if (w === mainWorkspace && !project && !fetchSignal.aborted) return { agents: [] }
            throw error
          })
        } catch (error) {
          fetchController.abort(error)
          throw error
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, targetsList.length) }, fetchWorkspace))
    const sessions = (await targets?.catch(() => undefined))?.sessions ?? []
    workspaces: for (let i = 0; i < targetsList.length; i++) {
      const w = targetsList[i], result = listed[i]
      const projectId = projectKey('local', w.projectId!), project = visible.get(projectId)
      if (main && w === mainWorkspace && !main.handle.startsWith('orca_session_id:')) {
        const matches = result.agents.filter(a => a.terminalId === main.handle)
        if (matches.length === 1 && result.agents.length < 50) status = sample(matches[0].state, matches[0].stateStartedAt)
      }
      if (!project) continue
      // Host caps each workspace at 50 without a truncation flag; do not present that boundary as a full count.
      if (result.agents.length >= 50) truncated = true
      const active = result.agents.filter(a => a.state !== 'done')
      const workspaceSessions = sessions.filter(s => s.workspace.replace(/^(?:id|folder):/, '') === w.id)
      const projectTitle = latestTaskTitle(project)
      if (!workers.has(projectId) && active.some(a => a.terminalId)) {
        let rows: any[] = []
        if (project?.runId && project.tasks.some(t => t.executions.length)) {
          try {
            const list = await read(['orchestration', 'worker-list', '--run', project.runId])
            if (!list.nextCursor && !list.truncated && Array.isArray(list.workers)) rows = list.workers
          } catch { /* Status remains readable when execution history is unavailable. */ }
        }
        workers.set(projectId, rows)
      }
      for (const a of active) {
        const since = a.stateStartedAt
        if (!Number.isFinite(since) || !['working', 'waiting', 'blocked', 'done'].includes(a.state)) throw Error('实时状态无效')
        const state = agentState(a.state)
        if (agents.length >= maxAgents) { truncated = true; break workspaces }
        const identity = a.terminalId || a.sessionId
        const matches = (workers.get(projectId) ?? []).filter(d =>
          a.terminalId && [d.agentTerminalHandle, d.terminal, d.resource?.terminalHandle].includes(a.terminalId))
        const dispatch = matches.length === 1 ? matches[0] : undefined
        const tasks = dispatch ? project?.tasks.filter(t => t.executions.some(e => e.dispatchId === (dispatch.dispatchId ?? dispatch.dispatch?.id))) ?? [] : []
        const task = tasks.length === 1 ? tasks[0] : undefined
        const extra = a as typeof a & { taskTitle?: string; conversationName?: string; displayName?: string; paneTitle?: string }
        const taskTitle = task?.title || sessionTitle(a.agent, a.task?.title, extra.taskTitle)
        const handle = a.terminalId || (a.sessionId && 'orca_session_id:' + a.sessionId)
        const candidates = workspaceSessions.filter(s => s.handle === handle)
        const title = taskTitle || sessionTitle(a.agent, extra.conversationName, extra.displayName, extra.paneTitle, a.title,
          candidates.length === 1 ? candidates[0].title : undefined)
        // Project context is display-only. Only a verified dispatch may assign a taskId.
        const mainHandle = project.mainAgentHandle || project.mainSession?.handle
        const sameWorkspace = !project.mainSession || project.mainSession.workspace.replace(/^(?:id|folder):/, '') === w.id
        const projectSession = !dispatch && (!mainHandle || mainHandle === handle || !a.terminalId && active.length === 1 && sameWorkspace)
        const fallback = dispatch ? '执行者会话' : projectSession ? projectTitle || '项目主会话' : '项目会话'
        agents.push({ id: `${w.id}:${identity ?? agents.length}`, projectId, agent: a.agent || '', role: dispatch ? 'worker' : 'session',
          state, rawState: a.state, workspaceId: w.id, ...(a.terminalId ? { terminalId: a.terminalId } : {}),
          title: title || fallback, ...(task ? { taskId: task.id } : {}), ...(taskTitle ? { taskTitle } : {}), since })
      }
    }
    if (main && !main.handle.startsWith('orca_session_id:') && status.state === 'unknown') {
      try {
        if (targets) {
          const inventory = await targets
          if (inventory?.disconnectedTerminalHandles?.filter(handle => handle === main.handle).length === 1 &&
            !inventory.listedTerminalHandles?.includes(main.handle)) status = { state: 'offline' }
        } else {
          const inventory = await read(['terminal', 'list', '--limit', '10000'])
          const matches = inventory.terminals.filter((terminal: any) => terminal.handle === main.handle)
          if (!inventory.truncated && !inventory.hostScope?.omittedHostIds?.includes('local') && matches.length === 1 && matches[0].connected === false) status = { state: 'offline' }
        }
      } catch { status = { state: 'unknown' } }
    }
    return { ok: true, at, agents, ...(main ? { main: { handle: main.handle, status } } : {}), ...(truncated ? { truncated: true } : {}) }
  } catch { return { ok: false, at, agents: [], error: 'agent 状态读不到' } }
}
export function agentState(state: HostResult<'agents.list'>['agents'][number]['state']): LiveAgent['state'] {
  return state === 'waiting' || state === 'blocked' ? 'need' : state === 'working' ? 'work' : 'done'
}
