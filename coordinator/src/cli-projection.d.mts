import type { Project, Task, Overview, WorkspaceBinding, OwnerQuestion } from './model'

export interface ProjectRead {
  project: Pick<Project, 'ref' | 'revision' | 'runId' | 'roles' | 'leadAgents'> & {
    tasks: (Pick<Task, 'id' | 'title' | 'updatedAt'> & { state: ReturnType<typeof import('./model').taskState>; pendingAcceptance: string[]; pendingDecisions: string[] })[]
    events: Pick<Project['events'][number], 'id' | 'source' | 'receivedAt' | 'text' | 'worker'>[]
  }
  lead?: Omit<WorkspaceBinding, 'revision' | 'runId'>
  runtimeError?: string
}

export interface TaskRead {
  projectId: string; revision: number
  task: Omit<Task, 'decisions'> & {
    decisions: (Task['decisions'][number] & { fingerprint?: string })[]
    omittedArtifacts?: number; omittedExecutions?: number
  }
}

export type BriefOwnerMail = Omit<OwnerQuestion, 'report'> & {
  report?: Omit<NonNullable<OwnerQuestion['report']>, 'id' | 'runId' | 'from' | 'at' | 'body'>
}

export interface BriefOverview {
  attention: Omit<Overview['attention'][number], 'fingerprint' | 'signature'>[]
  questions?: BriefOwnerMail[]
  reports?: BriefOwnerMail[]
  error?: string
  projects: (Pick<Overview['projects'][number], 'revision' | 'bound'> & {
    id: string; name: string; counts: Partial<Overview['projects'][number]['counts']>
  })[]
}

export interface MessageReceipt {
  project: Pick<Project, 'ref' | 'revision' | 'runId'>; projectId: string; revision: number; queued: false | string
  nativeMail?: { sourceId: string; runId: string; messageId?: string; requestId?: string; uncertain: boolean }
}

export function taskRead(project: Pick<Project, 'ref' | 'revision'>, task: Task, full?: boolean): TaskRead
export function projectRead(project: Project, lead?: WorkspaceBinding, runtimeError?: string): ProjectRead
export function briefOverview(view: Pick<Overview, 'attention' | 'questions' | 'reports' | 'projects' | 'error'>): BriefOverview
export function messageReceipt(project: Pick<Project, 'ref' | 'revision' | 'runId'> & Partial<Pick<Project, 'events'>>, sourceId?: string, nativeMail?: Project['events'][number]['nativeMail']): MessageReceipt
