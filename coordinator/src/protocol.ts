import type { Snapshot, Project, ProjectRef, Overview, WorkspaceBinding, MessagingSnapshot, LeadSwitch, ProjectLead } from './model'
import type { DelegatedFeedback, FeedbackReply, LinksSnapshot, Sharing } from './links'
import type { FeedbackAttachment, FeedbackTarget } from './feedback-drafts'
export type ProjectLeadSwitch = Omit<LeadSwitch, 'mode'> & { mode: Exclude<LeadSwitch['mode'], 'bot'> | 'promote' }
export type ProjectLeadRequest = ProjectLeadSwitch & { replace?: boolean; model?: string; startOnly?: boolean; template?: string; goal?: string; introduction?: string }
export type SetupPreview = { paths: string[]; backupRoot: string; codexHooks: string; codexHome?: string; confirmation?: string; error?: string }
type Owner = { runId: string; caller: string }
type Unbind = { revision: number; closeTerminal?: boolean } | (Owner & { closeTerminal?: boolean; confirm?: boolean })
export type WorkspaceSwitchChoice = Omit<LeadSwitch, 'revision'> & { setupConfirmation?: string }
export type ProjectArtifactRef = import('./link-artifacts').ArtifactRef
export type SummaryImageRef = { projectId: string; taskId: string; kind: 'acceptance' | 'decision'; itemId: string }
type ArtifactPreviewInfo = { name: string; type: string; size: number; key: string }
declare module 'orca' {
  interface PluginRequests {
    'panel.feedbackState': { input: { change?: import('./feedback-drafts').Delta }; output: import('./feedback-drafts').Sheets }
    'panel.feedbackFile': { input: FeedbackTarget & { file: FeedbackAttachment; offset: number; data: string | null; fingerprint: string }; output: { saved: true } }
    'panel.feedbackDraftFile': { input: { projectId: string; key: string; attachmentId: string; offset?: number }; output: string | (FeedbackAttachment & { type: string }) }
    'project.feedbackFile': { input: FeedbackTarget & { attachmentId: string; offset?: number }; output: string | (FeedbackAttachment & { type: string }) }
    'project.locateFeedbackFile': { input: FeedbackTarget & { attachmentId: string; runId: string; caller: string }; output: { name: string; path: string } }
    'workspace.hermesApprovalMode': { output: string }
    'workspace.connections': { input: import('./connections').ConnectionsInput; output: import('./connections').Connection[] | import('./connections').ConnectionDetail }
    'workspace.agents': { input: { refresh?: boolean }; output: import('./model').AgentsSnapshot }
    'workspace.agent.open': { input: { id: string }; output: { opened: boolean; focusedTerminal: boolean } }
    'project.visibility': { input: { projectId: string; revision: number; hidden: boolean; runId?: string; caller?: string }; output: Snapshot }
    'project.delete': { input: { projectId: string; revision: number; confirm: string }; output: { deleted: string; exportPath: string } }
    'workspace.links': { input: { operation: 'read' | 'retry-listen' | 'configure' | 'rename' | 'invite' | 'cancel-invite' | 'join' | 'share' | 'revoke' | 'refresh' | 'relate' | 'send'; runId?: string; requestId?: string; text?: string; files?: string[]; relation?: 'above' | 'below' | 'peer' | null; revision?: number; id?: string; code?: string; name?: string; enabled?: boolean; host?: string; port?: number; publicUrl?: string; tls?: boolean; certificate?: string; privateKey?: string; scope?: Sharing['scope']; allProjects?: boolean; projectIds?: string[]; delegateFeedback?: boolean }; output: LinksSnapshot }
    'workspace.linkArtifact': { input: import('./link-artifacts').ArtifactRef & { id: string }; output: { name: string; size: number; type: string; key: string; method: import('./link-artifacts').StreamMethod } }
    'workspace.readLinkArtifact': { input: { id: string; key: string; offset: number }; output: string }
    'workspace.linkFeedback': { input: DelegatedFeedback & { id: string }; output: FeedbackReply }
    'workspace.reply': { input: { runId: string; eventId: string; requestId: string; text: string }; output: MessagingSnapshot }
    'workspace.overview': { output: Overview }
    'workspace.overview.brief': { output: import('./cli-projection.mjs').BriefOverview }
    'workspace.agent': { input: { operation: 'read' | 'bind'; revision?: number; requestId?: string; runId?: string; caller?: string; currentRunId?: string; token?: string; checkOnly?: boolean }; output: WorkspaceBinding }
    'lead.retry': { input: { projectId?: string; revision: number; confirm: boolean }; output: { accepted: boolean } }
    'lead.control': { input: { runId: string; action: import('./model').LeadAction; caller: string; token: string; confirm?: boolean; currentRunId?: string; generation?: number; standbyRunId?: string; note?: string }; output: { useRun?: string; checkRun?: string; park?: string; done?: boolean } }
    'workspace.agent.targets': { input: { workspace?: string } | undefined; output: { agentWorkspace: string; availableAgents: import('./model').InstalledAgent[] | null; bots?: import('./model').BotTarget[]; sessions: import('./model').AgentSession[]; workspaces: { workspace: string; name: string; path: string }[]; setup?: SetupPreview; projectUsesCodex?: boolean } }
    'workspace.agent.openMain': { input: { revision: number }; output: { opened: boolean; workspaceOnly?: boolean } }
    'workspace.agent.unbind': { input: Unbind; output: WorkspaceBinding }
    'project.lead.unbind': { input: Unbind & { projectId: string }; output: ProjectLead }
    'workspace.manageProjectLead': { input: Owner & { projectId: string; mode: 'new' | 'existing'; agent?: string; goal?: string; handle?: string; replace?: boolean }; output: ProjectLead }
    'workspace.agent.switch': { input: WorkspaceSwitchChoice & { revision: number }; output: WorkspaceBinding }
    'workspace.setup': { input: { confirmation: string }; output: { completed: string[]; backup?: string } }
    'workspace.setup.codexHome': { input: { path: string }; output: { path: string } }
    'workspace.projectLead': { input: ProjectLeadSwitch & { projectId: string; runId: string }; output: ProjectLead }
    'workspace.message.receipt': { input: { projectId: string; revision?: number; requestId: string; runId: string; text: string; caller?: string; ownerDecision?: NonNullable<import('./model').SourceEvent['ownerDecision']> }; output: import('./cli-projection.mjs').MessageReceipt }
    'projects.list': { output: { projects: ProjectRef[]; error?: string } }
    'project.read': { input: { projectId: string }; output: Snapshot }
    'project.task': { input: { projectId: string; taskId: string }; output: Project['tasks'][number] | null }
    'project.lead': { input: { projectId: string } | (ProjectLeadRequest & { projectId: string }); output: ProjectLead }
    'project.openMain': { input: { projectId: string }; output: { opened: boolean; multipleConversations?: boolean } }
    'project.settings': { input: { projectId: string; revision: number; roles?: Project['roles']; leadAgents?: Project['leadAgents']; template?: string; runId?: string; caller?: string }; output: Snapshot }
    'project.feedback': { input: { projectId: string; revision?: number; requestId?: string; runId?: string; caller?: string; items: import('./store').FeedbackItem[]; ownerSource?: { eventId: string } | { messageId: string } }; output: Snapshot }
    'project.workerFeedback': { input: { projectId: string; projectTaskId: string; taskId: string; dispatchId: string; sourceId: string; caller: string }; output: { sourceId: string; requestId: string; state: import('./model').Delivery['state'] | 'recorded' } }
    'project.expireArtifact': { input: { projectId: string; revision: number; taskId: string; artifactId: string }; output: Snapshot }
    'project.openArtifact': { input: ProjectArtifactRef & { connectionId?: string }; output: { opened: boolean } }
    'project.openArtifactFolder': { input: ProjectArtifactRef; output: { opened: boolean } }
    'project.artifactPreview': { input: ProjectArtifactRef & { reader?: boolean; offset?: number; key?: string }; output: ArtifactPreviewInfo | string }
    'project.summaryImagePreview': { input: SummaryImageRef & { offset?: number; key?: string }; output: ArtifactPreviewInfo | string }
    'project.bind': { input: { operation: 'bind'; projectId: string; revision: number; requestId: string; runId: string; caller?: string; currentRunId?: string; token?: string }; output: Snapshot }
    'project.agent.read': { input: { projectId: string; taskId?: string; sourceId?: string; full?: boolean }; output: import('./cli-projection.mjs').ProjectRead | import('./cli-projection.mjs').TaskRead | Snapshot | { source: import('./model').SourceEvent } }
    'project.agent.submit': { input: { operation: 'submit'; projectId: string; revision: number; requestId: string; runId?: string; caller?: string; task: unknown }; output: {
      project: Pick<Project, 'ref' | 'revision' | 'runId' | 'requests'>; submitted: import('./model').TaskSubmission
    } }
    'project.decisionReply': { input: { projectId: string; taskId: string; decisionId: string; runId: string; caller: string }; output: {
      projectId: string; taskId: string; runId: string; decision: Pick<import('./model').Task['decisions'][number], 'id' | 'answer' | 'history' | 'orcaQuestions'>
    } }
  }
  interface PluginPanelEvents { 'workspace.artifactProgress': import('./link-artifacts').ArtifactProgress; 'project.changed': { projectId: string }; 'workspace.agentsChanged': {}; 'workspace.inboxChanged': {}; 'panel.draftsChanged': {}; 'workspace.open': {} }
}
