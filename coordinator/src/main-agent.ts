import { botHomeHandle } from './bot-runtime'
import { pendingBotSwitch, type BackupLeads } from './backup-lead'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { promptClientPath } from '../scripts/orca-cli.mjs'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { actingMain, defaultAgent, type AgentSession, type Delivery, type LeadSwitch, type MainTakeover, type Project, type StoredTakeover, type WorkspaceBinding } from './model'
import type { CoordinatorRuntime } from './runtime'
import type { AgentLaunch } from '../../workspace/agent-launch.mjs'
import type { SetupPreview } from './protocol'
import { ProjectStore, fail, fingerprint, takeoverActive, text, revision } from './store'
import { roleReminder } from './role-registry'

const mainSecurityBoundary = '优先由插件绑定目标会话，代建失败时由目标会话凭一次性凭据接管。同一系统用户的本机程序可读写插件数据。'

export function takeoverView(t?: StoredTakeover): MainTakeover | undefined {
  if (!t) return
  const { id, target, expiresAt, state, error } = t
  return takeoverActive(t) ? { id, target, expiresAt, state, ...(error ? { error } : {}) }
    : { id, target, expiresAt, state: 'expired', error: '对方没在有效期内完成绑定' }
}
export function recoverTakeover(t?: StoredTakeover) {
  if (t?.state === 'sending') {
    t.state = 'uncertain'
    t.error = '插件重启，接管请求是否送达未知，请核对目标会话'
  }
}
type Inventory = Awaited<ReturnType<CoordinatorRuntime['targets']>>
type Binding = { takeover?: StoredTakeover; bot?: WorkspaceBinding['bot']; session?: AgentSession; mainAgentHandle?: string }
export async function switchLead(runtime: CoordinatorRuntime, input: LeadSwitch, options: {
  targets: () => Promise<Inventory>
  mutate: (update: (binding: Binding) => void | Promise<void>, expected?: number) => Promise<unknown>
  changed: () => void
  role: keyof typeof roleReminder
  objective: string
  projectId?: string
  context?: string
  replace?: boolean
  bind: (runId: string, session: AgentSession, token: string, id: string) => Promise<void>
  subject?: string
  launch?: AgentLaunch
  startOnly?: boolean
  prepare?: () => Promise<void>
}) {
  const expected = revision(input.revision), { mutate, changed } = options
  async function clearPendingSoul(w: Binding, nextId?: string) {
    const prior = w.takeover?.bot
    if (!prior) return
    if (w.takeover?.state === 'sending') fail('正在准备 bot 的接管通知，请稍后再切换')
    if (prior.soul && prior.id !== w.bot?.id && prior.id !== nextId) {
      await runtime.bots!.removeSoul(prior)
      delete w.takeover
    }
  }
  if (input.mode === 'cancel') {
    await mutate(async w => {
      if (options.role === 'project' && w.takeover?.state === 'sending') fail('正在启动项目主会话，请等启动回执')
      await clearPendingSoul(w)
      delete w.takeover
    }, expected)
    changed()
    return
  }
  const bot = input.mode === 'bot' && options.role === 'workspace' && input.botId ? await runtime.bots?.find(input.botId) : undefined
  if (input.mode === 'bot' && (!bot || bot.paused)) fail('所选 bot 不可用')
  if (!bot && input.mode !== 'existing' && input.mode !== 'new') fail('请选择切换方式')
  const targets = await options.targets()
  const existing = input.mode === 'existing'
  let target: AgentSession | undefined
  if (bot) {
    const agent = input.agent ?? bot.agent
    if (!(await runtime.bots!.choices(bot)).includes(agent)) fail('该代理在所选 bot 中不可用')
    target = { handle: '', title: bot.name, workspace: '', workspaceName: '', path: '', agent, online: 'unknown' }
  }
  else if (existing) target = targets.sessions.find(s => s.handle === input.handle && s.online === 'online')
  else {
    const w = targets.workspaces.find(w => w.workspace === input.workspace)
    if (!w) fail('目标工作区已不可用，请刷新后选择')
    const list = await runtime.installedAgents(w.workspace, true)
    const id = input.agent ?? options.launch?.agent ?? defaultAgent(list)
    const selected = list.find(a => a.id === id)
    if (!selected) fail(`代理 ${id || '未设置'} 在当前工作区不可用，请刷新后选择`)
    target = { handle: '', title: `新的 ${selected.name} 会话`, workspace: w.workspace, workspaceName: w.name, path: w.path, agent: selected.id, online: 'unknown' }
  }
  if (!target) fail('目标会话或工作区已不可用，请刷新后选择')
  if (!existsSync(promptClientPath())) fail('找不到接管脚本，请检查 AgentBoat 安装')
  if (options.prepare) await options.prepare()
  const token = randomBytes(32).toString('base64url'), id = randomUUID(), expiresAt = new Date(Date.now() + 10 * 60_000).toISOString()
  let preparationError: Error | undefined
  await mutate(async w => {
    if (target.handle && (w.session?.handle ?? w.mainAgentHandle) === target.handle) fail('该会话已经是主会话')
    const prior = w.takeover
    if (options.role === 'project' && prior?.state === 'sending' && takeoverActive(prior)) fail('正在启动项目主会话，请等启动回执')
    if (options.startOnly && (takeoverActive(prior) || prior?.state === 'uncertain')) fail('项目主会话的接管请求已发起，请核对原会话')
    if (!options.replace && prior && takeoverActive(prior) &&
      (bot ? prior.bot?.id === bot.id : existing ? prior.target.handle === target.handle : prior.mode === input.mode && prior.target.workspace === target.workspace && prior.target.agent === target.agent)) fail('该会话的接管请求已发起')
    if (!options.replace && options.role === 'project' && input.mode === 'new' && (takeoverActive(prior) || prior?.state === 'uncertain')) fail('请先核对并取消上一次接管请求')
    await clearPendingSoul(w, bot?.id)
    let binding: WorkspaceBinding['bot']
    if (bot) {
      const priorBot = prior?.bot?.id === bot.id ? prior.bot : w.bot
      try {
        const soul = await runtime.bots!.writeSoul(bot, targets.workspaces, priorBot?.id === bot.id ? priorBot.soul : undefined)
        const home = targets.workspaces.find(w => w.path === soul.home)
        target.path = soul.home
        target.workspace = home?.workspace ?? ''
        target.workspaceName = home?.name ?? bot.name
        binding = { id: bot.id, name: bot.name, soul, side: true }
      } catch (e) {
        if (!prior || w.takeover) throw e
        // The previous pending bot was already cleaned up. Persist its cancellation.
        preparationError = e as Error
        return
      }
    }
    w.takeover = { id, target, expiresAt, tokenHash: fingerprint(token), state: 'sending', mode: bot ? 'bot' : existing ? 'existing' : 'new',
      ...(options.replace ? { replace: true } : {}), ...(binding ? { bot: binding } : {}) }
  }, expected)
  changed()
  if (preparationError) throw preparationError
  const role = options.role === 'project' ? '项目主会话' : '工作间主 agent'
  const client = `node ${JSON.stringify(promptClientPath())}`
  const read = options.projectId ? `read ${options.projectId}` : 'overview --brief'
  let handle = target.handle
  let stage: 'launch' | 'bind' | 'handoff' = 'launch'
  try {
    if (bot) {
      handle = await runtime.bots!.startChat(bot, target.agent)
      if (!botHomeHandle(handle)) fail('bot 对话的启动回执无效')
    } else if (!existing) {
      handle = await runtime.launchMain(target.workspace, target.agent, `正在配置${role}，请等待 AgentBoat 的交接消息。`,
        options.launch?.agent === target.agent ? options.launch : undefined)
    }
    if (!handle) fail('未确认目标会话')
    if (!existing) await mutate(w => {
      if (w.takeover?.id !== id) fail('接管请求已变化')
      w.takeover.target.handle = handle
    })
    const runId = await runtime.createRun(options.objective, handle).catch(() => undefined)
    if (runId) {
      stage = 'bind'
      await options.bind(runId, { ...target, handle }, token, id)
      stage = 'handoff'
      changed()
    }
    const cmd = options.projectId ? `project-lead-bind --auto ${options.projectId}` : 'main-bind --auto'
    const prompt = (runId
      ? `你已成为${role}，已绑定 ${runId}。请用 ${client} ${read} 读取待办并接手。`
      : `请在本会话执行一次：${client} ${cmd} ${token}\n凭据仅本次有效，勿保存或转发。完成后读取 ${read}。`)
      + (options.context ?? '') + '\n' + roleReminder[options.role]
    const subject = runId ? `已绑定${role}` : options.subject ?? `请接管${role}`
    if (bot) {
      const receipt = await runtime.botMail!(handle, subject, prompt, 'handoff')
      if (receipt.recipient !== handle) fail('未确认 bot 对话的收件地址')
    } else await runtime.requestTakeover(handle, prompt, subject)
  } catch (e) {
    if (stage === 'handoff') return '已绑定，交接消息送达待核对，请打开会话查看'
    let current = false
    await mutate(w => {
      if (w.takeover?.id !== id) return
      current = true
      w.takeover.state = 'uncertain'
      w.takeover.error ??= bot && !handle ? '职责说明已写入，bot 对话启动未确认。请在 Orca 核对该 bot 的对话' : '接管请求未能确认送达，请核对目标会话后重试'
    })
    changed()
    if (current && stage === 'bind') throw e
    return
  }
  if (stage === 'handoff') return
  await mutate(w => {
    if (w.takeover?.id === id) w.takeover.state = 'waiting'
  })
  changed()
}

export async function authorizeWorkspace(store: ProjectStore, runtime: CoordinatorRuntime, input: { runId?: string; caller?: string }) {
  const { runId, caller } = input, w = await store.workspace()
  if (!runId || !caller || w.runId !== runId || actingMain(w)?.handle !== caller) fail('请使用已绑定的工作间主 agent Run')
  const { owner } = await runtime.runBinding(runId)
  if (owner !== caller && !(owner === null && caller.startsWith('orca_session_id:'))) fail('当前会话不是工作间 Run 的协调者')
  return w
}
export async function closePrevious(runtime: CoordinatorRuntime, handle?: string, close?: boolean) {
  if (!handle || close !== true || handle.startsWith('orca_session_id:')) return {}
  return runtime.closeTerminal(handle).catch(() => ({ closed: false, warning: '已解绑，无法关闭原终端' }))
}

export type WorkspaceSetup = { preview: () => SetupPreview | Promise<SetupPreview>; apply: (confirmation: string) =>
  { completed: string[]; backup?: string } | Promise<{ completed: string[]; backup?: string }>; saveCodexHome?: (value: unknown) => Promise<string> }
function requireSetupPanel(panel: PanelRequestContext['panel']) {
  if (panel.id === 'orca-cli' || panel.surface !== 'panel' || panel.contributionId !== 'project-coordinator') fail('请在工作间主 agent 页面确认首次设置')
}
function confirmSetup(panel: PanelRequestContext['panel'], confirmation: unknown): string {
  requireSetupPanel(panel)
  if (typeof confirmation !== 'string' || !/^[a-f0-9]{64}$/.test(confirmation)) fail('请刷新并确认首次设置路径')
  return confirmation
}

export function mainAgent(orca: OrcaWorkerApi, store: ProjectStore, runtime: CoordinatorRuntime, changed: () => void, bound: () => void, projects: () => Promise<Project[]>, backups: BackupLeads, sample: () => import('./model').AgentsSnapshot, setup?: WorkspaceSetup) {
  async function read(sample?: import('./model').AgentsSnapshot, list?: Project[]): Promise<WorkspaceBinding> {
    const w = await store.workspace()
    const takeover = takeoverView(w.takeover)
    const switching = pendingBotSwitch(w)
    const s = w.session
    const activity = sample?.ok && sample.main?.handle === s?.handle ? sample.main?.status : undefined
    const online = sample ? activity?.state === 'offline' ? 'offline' : activity && activity.state !== 'unknown' ? 'online' : 'unknown' : s ? await runtime.targets().then(t => t.sessions.find(x => x.handle === s.handle)?.online ?? 'offline' as const).catch(() => 'unknown' as const) : 'unknown'
    const current = w.bot && await runtime.bots?.find(w.bot.id).catch(() => undefined)
    return { revision: w.revision, runId: w.runId, ...(w.bot ? { bot: { ...w.bot, ...current, ...(w.bot.side && s ? { agent: s.agent } : {}) } } : {}),
      ...(switching ? { switchingBotAgent: switching.agent } : {}), ...(w.botStopped ? { botStopped: true } : {}),
      securityBoundary: mainSecurityBoundary,
      ...(s ? { session: { ...s, online: switching ? 'unknown' : online } } : {}), ...(w.boundAt ? { boundAt: w.boundAt } : {}),
      ...(w.runId ? { projectNames: (list ?? await projects()).filter(p => !p.hidden && p.runId === w.runId).map(p => p.ref.name) } : {}),
      ...(takeover ? { takeover } : {}) }
  }
  const waitingForBot = (w: import('./model').Workspace) => !!(w.botSwitch || w.botQuota || w.botStopped)
  async function deliver(run: string, d: Delivery, fromQueue = false): Promise<{ requestId?: string }> {
    const w = await store.workspace()
    if (!w.bot || w.runId !== run) return runtime.send(run, d)
    const waiting = waitingForBot(w)
    if (!fromQueue && (d.informational || waiting)) {
      await store.mutateWorkspace(row => {
        if (row.runId !== run) fail('工作间绑定已变化')
        const queue = row.retired ??= [], id = 'bot-mail:' + d.id
        if (!queue.some(x => x.id === id)) queue.push({ ...d, id, createdAt: Date.now(), targetRunId: run, state: 'pending' })
      })
      return {}
    }
    const receipt = await runtime.botMail!('run:' + run, d.subject, d.body, d.informational ? 'status' : 'handoff', w.session?.handle)
    if (receipt.quota) await backups.saveQuota(run, receipt.quota)
    return {}
  }
  let flushing: Promise<void> | undefined
  function flushRetired(): Promise<void> {
    if (flushing) return flushing
    flushing = (async () => {
      while (true) {
        const w = await store.workspace()
        const waiting = waitingForBot(w)
        const eligible = (d: Delivery) => d.state === 'pending' && backups.canSend(w, d) &&
          !(w.bot && waiting && !d.control && !d.ownerAlert && d.targetRunId === w.runId)
        const d = w.retired?.find(d => eligible(d) && (!d.informational || Date.now() - (d.createdAt ?? 0) >= 5 * 60_000))
        if (!d) break
        const batch = d.informational ? w.retired!.filter(x => x.informational && x.targetRunId === d.targetRunId && eligible(x)).slice(0, 20) : [d]
        const ids = new Set(batch.map(x => x.id))
        await store.mutateWorkspace(w => { for (const x of w.retired ?? []) if (ids.has(x.id)) x.state = 'sending' })
        let state: 'sent' | 'uncertain' = 'sent'
        try {
          if (d.ownerAlert) {
            await store.mutateMessaging(m => {
              if (m.feishu.enabled) for (const chatId of m.feishu.chatIds) {
                const id = d.id + ':' + chatId
                if (!m.deliveries.some(x => x.id === id)) m.deliveries.push({ ...d, id, external: { channel: 'feishu', appId: m.feishu.appId, chatId } })
              }
            })
            bound()
          } else if (d.control) await backups.send('', d)
          else await deliver(d.targetRunId!, d.informational ? { ...d, subject: '工作间进展摘要', body: batch.map(x => x.subject).join('\n') } : d, true)
        } catch { state = 'uncertain' }
        await store.mutateWorkspace(w => {
          for (const x of w.retired ?? []) if (ids.has(x.id)) x.state = state
          if (state === 'sent' && w.retired) w.retired = w.retired.filter(x => !ids.has(x.id) || !x.id.startsWith('bot-mail:'))
        })
      }
    })().finally(() => { flushing = undefined })
    return flushing
  }
  orca.panels.handle('workspace.agent', async (input): Promise<WorkspaceBinding> => {
    if (input.operation === 'bind') {
      const runId = text(input.runId, 'Run 编号', 200), caller = text(input.caller, '调用会话', 500)
      if (input.checkOnly !== undefined && typeof input.checkOnly !== 'boolean') fail('checkOnly 必须是布尔值；检查请用 main-bind --check')
      await runtime.verifyRun(runId, caller)
      const session = await runtime.identify(caller, runId, input.currentRunId)
      const pending = (await store.workspace()).takeover?.bot
      if (pending) {
        if (!pending.soul) fail('此接管请求尚未写入职责说明，请在面板重新选择 bot')
        const current = await runtime.bots?.find(pending.id)
        if (!current || current.paused || !await runtime.bots!.hasSideChat(current, caller)) fail('当前会话不属于所选 bot 的接管对话')
      }
      await store.bindWorkspace(revision(input.revision), runId, { id: text(input.requestId, '请求编号', 200), input }, session, input.token, input.checkOnly, runtime.bots)
      if (input.checkOnly) return { ...await read(), check: { canTakeOver: true, message: '可以接管；本次只核实，凭据和绑定均未改变', runId, session } }
      bound()
      await flushRetired(); changed()
    } else if (input.operation !== 'read') fail('不支持的工作间操作')
    return read(input.operation === 'read' ? sample() : undefined)
  })
  orca.panels.handle('workspace.agent.targets', async input => {
    const t = await runtime.targets('display')
    const agentWorkspace = (t.workspaces.find(w => w.workspace === input?.workspace) ?? t.workspaces[0])?.workspace ?? ''
    const [bots, availableAgents] = await Promise.all([runtime.bots?.list().catch(() => undefined),
      agentWorkspace ? runtime.installedAgents(agentWorkspace, true).catch(() => null) : []])
    const projectUsesCodex = setup && (await store.all()).some(p => !p.hidden && p.ref.hostId === 'local' &&
      [p.leadAgents?.primary?.agent, p.leadAgents?.backup?.agent, p.mainSession?.agent, p.backup?.agent].includes('codex'))
    return { workspaces: t.workspaces, agentWorkspace, availableAgents, ...(bots ? { bots } : {}), sessions: t.sessions.filter(s => s.online === 'online'),
      ...(setup ? { setup: await setup.preview(), projectUsesCodex: !!projectUsesCodex } : {}) }
  })
  orca.panels.handle('workspace.setup', async (input, { panel }) => {
    if (!setup) fail('首次设置不可用，请检查 AgentBoat 安装')
    const result = await setup.apply(confirmSetup(panel, input?.confirmation))
    changed()
    return result
  })
  orca.panels.handle('workspace.setup.codexHome', async (input, { panel }) => {
    requireSetupPanel(panel)
    if (!setup?.saveCodexHome) fail('无法保存 CODEX_HOME，请检查 AgentBoat 安装')
    const path = await setup.saveCodexHome(input?.path)
    changed()
    return { path }
  })
  orca.panels.handle('workspace.agent.openMain', async input => {
    const w = await store.workspace(), session = w.session
    if (!session || w.revision !== input.revision) fail('工作间绑定已变化，请刷新')
    if (!w.bot && session.handle.startsWith('orca_session_id:')) {
      const { opened } = await orca.host.call('workspace.open', { workspaceId: session.workspace.replace(/^id:/, '') })
      return { opened, workspaceOnly: true }
    }
    await runtime.openMainSession(session, w.bot?.id)
    return { opened: true }
  })
  orca.panels.handle('workspace.agent.unbind', async (input, { panel }) => {
    const cli = panel.id === 'orca-cli' || 'runId' in input
    if (cli && (!('confirm' in input) || input.confirm !== true)) fail('解绑工作间主 agent 需要 --confirm')
    const before = cli ? await authorizeWorkspace(store, runtime, 'runId' in input ? input : {}) : await store.workspace()
    const expected = 'revision' in input ? revision(input.revision) : before.revision
    await store.mutateWorkspace(async w => {
      if (w.takeover?.state === 'sending') fail('正在发送接管请求，请稍后解绑')
      const pending = w.takeover?.bot
      if ((w.bot || pending) && !runtime.bots) fail('无法清理 Bot 职责说明，请检查 Orca 后重试')
      if (pending?.soul && pending.id !== w.bot?.id) await runtime.bots!.removeSoul(pending)
      if (w.bot) await runtime.bots!.removeSoul(w.bot, w.session?.path)
      w.runId = ''
      delete w.session; delete w.bot; delete w.boundAt; delete w.takeover; delete w.backup
      delete w.botSwitch; delete w.botQuota; delete w.botStopped; delete w.retired; delete w.originalBot; delete w.botReceipt
    }, expected)
    changed()
    const result = before.bot ? { botNote: '已解除工作间绑定并清理职责说明；如需彻底删除该 Bot 本体，请在 Orca 左侧 Bots 列表右键删除' }
      : await closePrevious(runtime, before.session?.handle, input.closeTerminal)
    return { ...await read(), ...result }
  })
  orca.panels.handle('workspace.agent.switch', async (input, { panel }) => {
    const w = await store.workspace()
    const expected = revision(input.revision)
    if (w.revision !== expected) fail('工作间已更新，请刷新后再提交')
    if (input.mode === 'bot' && w.runId && w.bot && w.bot.id === input.botId) {
      try { await backups.chooseBotAgent(w, w.bot.id, text(input.agent, '代理', 100)) }
      finally { await flushRetired() }
      return read()
    }
    const warning = await switchLead(runtime, input, {
      role: 'workspace',
      prepare: setup && input.mode !== 'cancel' && (!w.runId || input.setupConfirmation !== undefined) ? async () => {
        if (input.setupConfirmation !== undefined) {
          await setup.apply(confirmSetup(panel, input.setupConfirmation))
          return
        }
        const preview = await setup.preview()
        if (preview.error) fail(preview.error)
        if (preview.confirmation) fail('请刷新并确认首次设置路径')
      } : undefined,
      targets: () => runtime.targets(), mutate: (update, expected) => store.mutateWorkspace(row => {
        if (input.mode !== 'cancel' && pendingBotSwitch(row)) fail('请等当前工作间接管结束')
        return update(row)
      }, expected), changed,
      objective: '管理 AgentBoat 工作间',
      bind: async (runId, session, token, id) => {
        const current = await store.workspace()
        if (current.takeover?.id !== id) fail('接管请求已变化')
        await store.bindWorkspace(current.revision, runId, { id, input: { runId, session } }, session, token, false, runtime.bots)
        bound()
      }
    })
    await flushRetired()
    return { ...await read(), ...(warning && { warning }) }
  })
  async function recover() {
    const w = await store.workspace()
    if (w.takeover?.state === 'sending' || w.retired?.some(d => d.state === 'sending')) await store.mutateWorkspace(w => {
      recoverTakeover(w.takeover)
      for (const d of w.retired ?? []) if (d.state === 'sending') d.state = 'uncertain'
    })
    void flushRetired().catch(() => {})
  }
  return { read, recover, flushRetired, deliver }
}
