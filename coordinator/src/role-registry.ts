import { botHomeHandle } from './bot-runtime'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { actingMain, backupInCharge, workspaceBackupInFlight, type Project, type Workspace } from './model'

export const roleReminder = {
  workspace: '你是工作间管理员。先读 $agentboat-workspace，核对绑定后用 client.mjs message 转达用户原话，由项目主会话组织执行。禁用 Computer Use 及其他真实桌面、窗口或键鼠操控工具；决定和验收沿用原项。',
  project: '先读 $orca-project-coordinator，按已绑定角色处理项目请求。核对当前会话、原 Run 和 Task，保留用户原话，派工、回报和验收沿用原任务及事项。禁用 Computer Use 及其他真实桌面、窗口或键鼠操控工具。'
}

export const projectDeliveryBody = (body: string) => `${body}\n\n${roleReminder.project}`

type Role = { bot?: boolean; standby?: boolean; role: 'workspace-main'; directory: string } | { standby?: boolean; role: 'project-lead'; projectId: string; runId: string; agent?: string }
const uuid = /^orca_session_id:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const chat = (value?: string, agent?: string) => /^orca_session_id:(?:claude|codex)_[\w-]+$/.test(value ?? '') ||
  agent === 'codex' && uuid.test(value ?? '')
const projectChat = (value: string, agent?: string) => chat(value, agent) || agent === 'antigravity' && uuid.test(value)
type RoleEntry = [handle: string, role: Role]

export function projectRoleEntries(p: Project): RoleEntry[] {
  if (!p.runId) return []
  const primary = p.mainSession?.handle ?? p.mainAgentHandle, taken = backupInCharge(p.backup)
  const standby = taken ? primary : p.backup?.handle, handle = taken ? p.backup?.handle : primary
  const standbyAgent = taken ? p.mainSession?.agent : p.backup?.agent, agent = taken ? p.backup?.agent : p.mainSession?.agent
  const role = { role: 'project-lead' as const, projectId: p.ref.id, runId: p.runId }
  const entries: RoleEntry[] = []
  if (standby && projectChat(standby, standbyAgent)) entries.push([standby, { ...role, agent: standbyAgent, standby: true }])
  if (handle && projectChat(handle, agent)) entries.push([handle, { ...role, agent }])
  return entries
}

export function workspaceRoleEntries(w: Workspace): RoleEntry[] {
  const entries: RoleEntry[] = []
  const spare = !w.bot && workspaceBackupInFlight(w.backup) && w.backup
  if (spare && spare.handle && w.session && chat(spare.handle, spare.agent)) entries.push([spare.handle, { role: 'workspace-main', directory: w.session.path, standby: true }])
  const main = actingMain(w)
  const botHome = w.bot && botHomeHandle(w.session?.handle) ? w.session : undefined
  if (w.runId && main && (chat(main.handle, main.agent) || botHome?.handle === main.handle)) {
    if (!botHome && w.session && w.session.handle !== main.handle) entries.push([w.session.handle, { role: 'workspace-main', directory: main.path, standby: true }])
    entries.push([main.handle, { role: 'workspace-main', directory: main.path, ...(botHome?.handle === main.handle ? { bot: true } : {}) }])
  }
  return entries
}

export function roleRegistry(file: string, read: () => Promise<{
  workspace: Workspace; projects: Project[]
}>) {
  let chain = Promise.resolve()
  return () => {
    chain = chain.then(async () => {
      const { workspace, projects } = await read()
      const sessions: Record<string, Role> = Object.fromEntries(workspaceRoleEntries(workspace))
      for (const p of projects) {
        for (const [handle, role] of projectRoleEntries(p)) {
          const previous = sessions[handle]
          if (!previous || !role.standby && previous.role !== 'workspace-main') sessions[handle] = role
        }
      }
      const json = JSON.stringify({ version: 1, sessions }) + '\n'
      if (json === await readFile(file, 'utf8').catch(e => { if (e.code !== 'ENOENT') throw e })) return
      await mkdir(path.dirname(file), { recursive: true })
      const temporary = path.join(path.dirname(file), '.roles-' + randomUUID())
      try {
        await writeFile(temporary, json, { flag: 'wx', mode: 0o600, flush: true })
        await rename(temporary, file)
      } finally { await rm(temporary, { force: true }) }
    }).catch(async () => {
      // A failed refresh must not leave an obsolete role enforcing policy.
      await rm(file, { force: true }).catch(() => {})
      console.error('AgentBoat: 角色表刷新失败')
    })
    return chain
  }
}
