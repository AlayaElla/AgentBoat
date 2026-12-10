import { createHash } from 'node:crypto';
import { latestTaskArtifacts } from './artifact-versions.mjs';
import { taskState } from './task-state.mjs';

export function projectRead({ ref, revision, runId, roles, leadAgents, tasks, events }, lead, runtimeError) {
  const leadExtra = lead && typeof lead === 'object'
    ? Object.fromEntries(Object.entries(lead).filter(([k, v]) => k !== 'revision' && k !== 'runId' && v !== undefined))
    : undefined;
  return {
    project: {
      ref, revision, runId, roles, ...(leadAgents && { leadAgents }),
      tasks: tasks.map(task => ({
        id: task.id, title: task.title, state: taskState(task), updatedAt: task.updatedAt,
        pendingAcceptance: task.acceptance.filter(item => item.status === 'pending').map(item => item.id),
        pendingDecisions: task.decisions.filter(item => item.answer === undefined).map(item => item.id)
      })),
      events: events.filter(event => !event.taskId).map(({ id, source, receivedAt, text, worker }) =>
        ({ id, source, receivedAt, text: text.slice(0, 120), ...(worker && { worker }) }))
    },
    ...(leadExtra && Object.keys(leadExtra).length ? { lead: leadExtra } : {}),
    ...(runtimeError && { runtimeError })
  };
}

export function taskRead(project, task, full) {
  const { artifactOrder: _order, ...base } = task;
  const next = {
    ...base,
    acceptance: task.acceptance.map(({ archivedHistory: _ah, ...item }) => ({
      ...item,
      ...(Array.isArray(item.history) && { history: item.history.slice(-1) })
    })),
    decisions: task.decisions.map(({ archivedHistory: _ah, ...item }) => ({
      ...item,
      ...(Array.isArray(item.history) && { history: item.history.slice(-1) }),
      ...(item.answer === undefined && { fingerprint: createHash('sha256').update(JSON.stringify([item.question, item.options])).digest('hex') })
    }))
  };
  if (!full) {
    const recent = 3;
    const keep = new Set(next.acceptance.filter(a => a.status !== 'discarded').flatMap(a => a.artifactIds));
    for (const decision of next.decisions) if (decision.answer !== null) for (const id of decision.artifactIds ?? []) keep.add(id);
    const latest = latestTaskArtifacts([next])[0]?.[1];
    if (latest) keep.add(latest.id);
    const artifacts = next.artifacts.filter(a => !a.expired && keep.has(a.id));
    const omittedArtifacts = next.artifacts.length - artifacts.length;
    if (omittedArtifacts > 0) next.omittedArtifacts = omittedArtifacts;
    next.artifacts = artifacts;
    const omittedExecutions = Math.max(0, next.executions.length - recent);
    if (omittedExecutions > 0) next.omittedExecutions = omittedExecutions;
    next.executions = next.executions.slice(-recent);
  }
  return { projectId: project.ref.id, revision: project.revision, task: next };
}

const compactMail = ({ body, report, ...item }) => {
  const out = { ...item, ...(typeof body === 'string' && { body: body.length > 240 ? body.slice(0, 240) : body }) };
  if (report && typeof report === 'object') {
    const { id: _id, runId: _runId, from: _from, at: _at, body: _body, ...extra } = report;
    if (Object.keys(extra).length) out.report = extra;
  }
  return out;
};

export function briefOverview({ attention, questions, reports, projects, error }) {
  return {
    attention: attention.map(({ fingerprint, signature, ...item }) => item),
    ...(questions && { questions: questions.map(compactMail) }),
    ...(reports && { reports: reports.map(compactMail) }),
    projects: projects.map(({ ref, counts, revision, bound }) => ({
      id: ref.id, name: ref.name,
      counts: Object.fromEntries(Object.entries(counts ?? {}).filter(([, value]) => value > 0)),
      revision, bound
    })),
    ...(error !== undefined && { error })
  };
}

export function messageReceipt({ ref, revision, runId, events }, sourceId, nativeMail) {
  const native = nativeMail ?? (sourceId && events?.find(event => event.id === sourceId)?.nativeMail);
  return {
    project: { ref, revision, ...(runId !== undefined && { runId }) }, projectId: ref.id, revision,
    ...(native && { nativeMail: { sourceId, ...native, uncertain: !native.messageId } }),
    queued: runId ? false : '项目还没有主会话，已排队'
  };
}
