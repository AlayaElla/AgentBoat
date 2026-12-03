import type { Project, Task, Overview, WorkspaceBinding } from './model'

export interface ProjectRead {
  project: Pick<Project, 'ref' | 'revision' | 'runId' | 'roles' | 'leadAgents'> & {
    tasks: (Pick<Task, 'id' | 'title' | 'updatedAt'> & { state: ReturnType<typeof import('./model').taskState>; pendingAcceptance: string[]; pendingDecisions: string[] })[]
    events: Pick<Project['events'][number], 'id' | 'source' | 'receivedAt' | 'text' | 'worker'>[]
  }
  lead: WorkspaceBinding & { backup?: NonNullable<WorkspaceBinding['backup']> & { historyTotal: number } }; runtimeError?: string; hint: string
}

export interface TaskRead { projectId: string; revision: number; task: Omit<Task, 'decisions'> & {
  decisions: (Task['decisions'][number] & { fingerprint: string })[]; omittedArtifacts?: number; omittedExecutions?: number
}; archiveStatus?: '已归档' }
export interface BriefOverview {
  attention: Omit<Overview['attention'][number], 'fingerprint'>[]; questions?: Overview['questions']; reports?: Overview['reports']; error?: string
  projects: (Pick<Overview['projects'][number], 'counts' | 'revision' | 'bound'> & { id: string; name: string })[]
}
export interface MessageReceipt { project: Pick<Project, 'ref' | 'revision' | 'runId'>; projectId: string; revision: number; queued: false | string
  nativeMail?: { sourceId: string; runId: string; messageId?: string; requestId?: string; uncertain: boolean } }
export function taskRead(project: Pick<Project, 'ref' | 'revision'>, task: Task, full?: boolean, archiveStatus?: '已归档'): TaskRead
export function projectRead(project: Project, lead: WorkspaceBinding, runtimeError?: string): ProjectRead
export function briefOverview(view: Pick<Overview, 'attention' | 'questions' | 'reports' | 'projects' | 'error'>): BriefOverview
export function messageReceipt(project: Pick<Project, 'ref' | 'revision' | 'runId'> & Partial<Pick<Project, 'events'>>, sourceId?: string): MessageReceipt
