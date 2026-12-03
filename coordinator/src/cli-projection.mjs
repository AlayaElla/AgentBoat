import { createHash } from 'node:crypto';
import { latestArtifacts } from './artifact-versions.mjs';

export function taskRead(project, task, full, archiveStatus) {
  task = { ...task, decisions: task.decisions.map(item => ({ ...item,
    fingerprint: createHash('sha256').update(JSON.stringify([item.question, item.options])).digest('hex') })) };
  if (!full) {
    const recent = 3;
    const keep = new Set(task.acceptance.filter(a => a.status !== 'discarded').flatMap(a => a.artifactIds));
    for (const decision of task.decisions) if (decision.answer !== null) for (const id of decision.artifactIds ?? []) keep.add(id);
    for (const { artifact } of latestArtifacts([task]).slice(0, recent)) keep.add(artifact.id);
    const artifacts = task.artifacts.filter(a => !a.expired && keep.has(a.id));
    task.omittedArtifacts = task.artifacts.length - artifacts.length;
    task.artifacts = artifacts;
    task.omittedExecutions = Math.max(0, task.executions.length - recent);
    task.executions = task.executions.slice(-recent);
  }
  return { projectId: project.ref.id, revision: project.revision, task, ...(archiveStatus ? { archiveStatus } : {}) };
}

export function briefOverview({ attention, questions, reports, projects, error }) {
  return { attention: attention.map(({ fingerprint, ...item }) => item),
    ...(questions && { questions }), ...(reports && { reports }),
    projects: projects.map(({ ref, counts, revision, bound }) => ({ id: ref.id, name: ref.name, counts, revision, bound })),
    ...(error !== undefined && { error }) };
}

export function messageReceipt({ ref, revision, runId, events }, sourceId) {
  const native = sourceId && events?.find(event => event.id === sourceId)?.nativeMail;
  return { project: { ref, revision, ...(runId !== undefined && { runId }) }, projectId: ref.id, revision,
    ...(native && { nativeMail: { sourceId, ...native, uncertain: !native.messageId } }),
    queued: runId ? false : '项目还没有主会话，已排队' };
}
